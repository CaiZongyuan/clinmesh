import {
  inpatientIncomingTransfersSchema,
  inpatientTransferActionInputSchema,
  inpatientTransferCatalogSchema,
  inpatientTransferReceiveInputSchema,
  inpatientTransferRequestInputSchema,
  inpatientTransferSchema,
  inpatientTransfersSchema,
} from '@clinmesh/contracts/inpatient-transfer'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { ActorContext, CommandEffect } from '../../../kernel/index.ts'
import { InpatientError } from '../domain/inpatient-error.ts'
import type { InpatientTransferRow } from '../infra/inpatient-admission-repository.ts'
import { INPATIENT_TRANSFER_COMPLETED_EVENT } from '../ports.ts'
import type { InpatientSurgeryService } from './inpatient-surgery.ts'
import type { InpatientUnitContext } from './inpatient-unit-context.ts'

export class InpatientTransfersService {
  readonly #unit: InpatientUnitContext
  readonly #surgery: InpatientSurgeryService

  constructor(unit: InpatientUnitContext, surgery: InpatientSurgeryService) {
    this.#unit = unit
    this.#surgery = surgery
  }

  catalog(context: ActorContext) {
    this.#unit.assertReadRole(context, ['inpatient-doctor', 'ward-nurse'])
    const wards = this.#unit.catalogRepository.listInpatientWards(context.workspaceId, context.epoch)
    const beds = this.#unit.catalogRepository.listInpatientBeds(context.workspaceId, context.epoch)
    const activeOccupancyByBed = this.#unit.admissionRepo.listActiveOccupancyByBed(context)
    return inpatientTransferCatalogSchema.parse({
      wards: wards.map(row => ({ id: row.ward_id, name: row.name, organizationId: row.organization_id })),
      beds: beds.map(row => ({
        id: row.bed_id,
        wardId: row.ward_id,
        name: row.name,
        available: !activeOccupancyByBed.has(row.bed_id),
      })),
    })
  }

  #row(context: ActorContext, admissionId: string, transferId: string): InpatientTransferRow {
    const row = this.#unit.admissionRepo.findTransfer(context, admissionId, transferId)
    if (row === undefined) {
      throw new InpatientError('INPATIENT_TRANSFER_NOT_FOUND', '未找到本次住院的转科任务', 404)
    }
    return row
  }

  #dto(context: ActorContext, row: InpatientTransferRow) {
    return inpatientTransferSchema.parse({
      id: row.transfer_id,
      admissionId: row.admission_id,
      sourceWardId: row.source_ward_id,
      sourceOrganizationId: row.source_organization_id,
      targetWardId: row.target_ward_id,
      targetOrganizationId: row.target_organization_id,
      reason: row.reason,
      status: row.status,
      version: row.version,
      taskVersion: this.#unit.fhir.read(context, 'Task', row.transfer_id).meta!.versionId,
      requestedAt: row.requested_at,
      ...(row.handed_over_at === null ? {} : { handedOverAt: row.handed_over_at }),
      ...(row.received_at === null ? {} : { receivedAt: row.received_at }),
      ...(row.bed_id === null ? {} : { bedId: row.bed_id }),
    })
  }

  read(context: ActorContext, admissionId: string) {
    this.#unit.assertRole(context, ['inpatient-doctor', 'ward-nurse'])
    this.#unit.admissionBinding(context, admissionId)
    const rows = this.#unit.admissionRepo.listTransfersForAdmission(context, admissionId)
    return inpatientTransfersSchema.parse({
      admissionId,
      transfers: rows.map(row => this.#dto(context, row)),
    })
  }

  incoming(context: ActorContext) {
    this.#unit.assertReadRole(context, ['ward-nurse'])
    const rows = this.#unit.admissionRepo.listIncomingTransfers(
      context,
      context.locationId ?? '',
      context.organizationId ?? '',
    )
    return inpatientIncomingTransfersSchema.parse({
      items: rows.map((row) => {
        const admission = this.#unit.admissionRepo.findAdmission(context, row.admission_id)!
        const patient = this.#unit.fhir.read(context, 'Patient', admission.patient_id)
        const name = z.array(z.object({ text: z.string().optional() })).optional().parse(patient.name)?.[0]?.text ?? admission.patient_id
        return {
          admissionId: row.admission_id,
          patientName: name,
          inpatientNumber: admission.inpatient_number,
          encounterVersion: this.#unit.fhir.read(context, 'Encounter', row.admission_id).meta!.versionId,
          transfer: this.#dto(context, row),
        }
      }),
    })
  }

  assertNoPending(context: ActorContext, admissionId: string): void {
    if (this.#unit.admissionRepo.hasPendingTransfer(context, admissionId)) {
      throw new InpatientError('INPATIENT_TRANSFER_PENDING', '仍有未接收或未取消的转科任务')
    }
  }

  assertHandoverReady(context: ActorContext, admissionId: string): void {
    this.#surgery.assertNoPending(context, admissionId)
    if (this.#unit.pharmacy.hasPendingInpatientOrders(context, admissionId)) {
      throw new InpatientError('INPATIENT_TRANSFER_ORDERS_PENDING', '原科医嘱须停嘱并由护士核停')
    }
    if (this.#unit.pharmacy.hasPendingInpatientExecutions(context, admissionId)) {
      throw new InpatientError('INPATIENT_TRANSFER_EXECUTIONS_PENDING', '原科未执行任务须明确取消')
    }
    if (this.#unit.diagnostics.hasUnsentInpatientInvestigations(context, admissionId)) {
      throw new InpatientError('INPATIENT_TRANSFER_INVESTIGATIONS_PENDING', '原科未送检申请须送检或取消')
    }
  }

  request(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientTransferRequestInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.transfer.request',
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      dataSchema: inpatientTransfersSchema,
      authorize: () => {
        this.#unit.assertRole(context, ['inpatient-doctor'])
        this.#unit.assertAdmitted(context, input.admissionId)
      },
    }, (transaction) => {
      this.#unit.assertNotArchived(context, input.admissionId)
      const admission = this.#unit.admissionBinding(context, input.admissionId)
      this.assertNoPending(context, input.admissionId)
      const ward = this.catalog(context).wards.find(item => item.id === input.targetWardId && item.id !== admission.row.ward_id)
      if (ward === undefined) {
        throw new InpatientError('INPATIENT_TRANSFER_TARGET_INVALID', '请选择不同的目标病区')
      }
      const id = uuidv7()
      const now = this.#unit.virtualTime(context)
      this.#unit.admissionRepo.insertTransfer(context, {
        transferId: id,
        admissionId: input.admissionId,
        sourceWardId: admission.row.ward_id,
        sourceOrganizationId: admission.organizationId,
        targetWardId: ward.id,
        targetOrganizationId: ward.organizationId,
        reason: input.reason,
        requestedAt: now,
        requestedBy: context.actorId,
      })
      const task = transaction.fhir.create(context, {
        resourceType: 'Task',
        id,
        status: 'requested',
        intent: 'order',
        code: {
          coding: [{ system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/task-kind', code: 'inpatient-transfer' }],
          text: '住院转科',
        },
        for: { reference: `Patient/${admission.patientId}` },
        encounter: { reference: `Encounter/${input.admissionId}` },
        requester: { reference: `PractitionerRole/${context.practitionerRoleId}` },
        owner: { reference: `Organization/${ward.organizationId}` },
        authoredOn: now,
        description: input.reason,
      })
      return {
        data: this.read(context, input.admissionId),
        effects: [{ kind: 'created' as const, reference: `Task/${id}`, versionId: task.meta!.versionId! }],
      }
    })
  }

  action(context: ActorContext, raw: unknown, idempotencyKey: string, action: 'handover' | 'receive' | 'cancel') {
    const input = (action === 'receive' ? inpatientTransferReceiveInputSchema : inpatientTransferActionInputSchema).parse(raw)
    let completedTransferPayload: {
      transferId: string
      admissionId: string
      sourceWardId: string
      targetWardId: string
      targetOrganizationId: string
      bedId: string
      receivedAt: string
    } | undefined

    const authorize = () => {
      this.#unit.assertRole(context, action === 'cancel' ? ['inpatient-doctor'] : ['ward-nurse'])
      const transfer = this.#row(context, input.admissionId, input.transferId)
      if (action === 'receive') {
        if (transfer.target_organization_id !== context.organizationId || transfer.target_ward_id !== context.locationId) {
          throw new InpatientError('INPATIENT_SCOPE_FORBIDDEN', '仅目标病区护士可以接收转科', 403)
        }
        if (transfer.status === 'completed') this.#unit.admissionBinding(context, input.admissionId)
      } else {
        this.#unit.assertAdmitted(context, input.admissionId)
      }
    }

    const response = this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: `inpatient.transfer.${action}`,
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      dataSchema: inpatientTransfersSchema,
      authorize,
    }, (transaction) => {
      this.#unit.assertNotArchived(context, input.admissionId)
      const row = this.#row(context, input.admissionId, input.transferId)
      const task = transaction.fhir.read(context, 'Task', row.transfer_id)
      if (row.version !== input.expectedTransferVersion || task.meta!.versionId !== String(row.version)) {
        throw new InpatientError('INPATIENT_TRANSFER_VERSION_CONFLICT', '转科任务版本已变化')
      }
      const admission = this.#unit.admissionRepo.findAdmission(context, input.admissionId)
      if (
        admission === undefined
        || admission.status !== 'admitted'
        || admission.financial_status !== 'open'
        || admission.ward_id !== row.source_ward_id
        || admission.organization_id !== row.source_organization_id
      ) {
        throw new InpatientError('INPATIENT_TRANSFER_STATE_CONFLICT', '本次住院已不在原病区或不能转科')
      }
      if (
        (action === 'handover' && row.status !== 'requested')
        || (action === 'receive' && row.status !== 'handed-over')
        || (action === 'cancel' && !['requested', 'handed-over'].includes(row.status))
      ) {
        throw new InpatientError('INPATIENT_TRANSFER_STATE_CONFLICT', '请按申请、原科交接、目标科接收顺序办理')
      }
      const now = this.#unit.virtualTime(context)
      const effects: CommandEffect[] = []
      if (action !== 'cancel') this.assertHandoverReady(context, input.admissionId)
      let receivedBedId: string | null = null
      if (action === 'receive') {
        const bedId = inpatientTransferReceiveInputSchema.parse(input).bedId
        const bed = this.catalog(context).beds.find(item => item.id === bedId && item.wardId === row.target_ward_id && item.available)
        if (bed === undefined) {
          throw new InpatientError('INPATIENT_BED_UNAVAILABLE', '目标病区床位已占用或不属于目标病区')
        }
        receivedBedId = bedId
        const encounter = this.#unit.applyTransfer(
          context,
          input.admissionId,
          { bedId, wardId: row.target_ward_id, organizationId: row.target_organization_id },
          input.encounterVersion,
          now,
        )
        effects.push({ kind: 'updated', reference: `Encounter/${input.admissionId}`, versionId: encounter.meta!.versionId! })
      }
      const next = action === 'handover' ? 'handed-over' : action === 'receive' ? 'completed' : 'cancelled'
      const updatedOk = this.#unit.admissionRepo.updateTransferStatusOptimistic(context, {
        transferId: row.transfer_id,
        expectedVersion: row.version,
        action,
        nextStatus: next,
        now,
        actorId: context.actorId,
        bedId: receivedBedId,
      })
      if (!updatedOk) {
        throw new InpatientError('INPATIENT_TRANSFER_VERSION_CONFLICT', '转科任务版本已变化')
      }
      const updated = transaction.fhir.update(
        context,
        { ...task, status: action === 'handover' ? 'in-progress' : next, lastModified: now },
        String(row.version),
      )
      effects.push({ kind: 'updated', reference: `Task/${row.transfer_id}`, versionId: updated.meta!.versionId! })
      if (action === 'receive' && receivedBedId !== null) {
        completedTransferPayload = {
          transferId: row.transfer_id,
          admissionId: input.admissionId,
          sourceWardId: row.source_ward_id,
          targetWardId: row.target_ward_id,
          targetOrganizationId: row.target_organization_id,
          bedId: receivedBedId,
          receivedAt: now,
        }
      }
      return { data: this.read(context, input.admissionId), effects }
    })

    if (completedTransferPayload !== undefined) {
      this.#unit.events.publish(INPATIENT_TRANSFER_COMPLETED_EVENT, completedTransferPayload, context)
    }
    return response
  }
}
