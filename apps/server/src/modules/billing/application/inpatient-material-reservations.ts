import {
  inpatientMaterialReservationBatchInputSchema,
  inpatientMaterialReservationCreateInputSchema,
  inpatientMaterialReservationListSchema,
  inpatientMaterialReservationReleaseInputSchema,
  type InpatientDrgSimulation,
  type InpatientDrgSimulationInput,
  type InpatientMaterialReservationBatchInput,
  type InpatientMaterialReservationList,
} from '@clinmesh/contracts/inpatient-drg-simulation'
import {
  inpatientAdHocPciConversionSchema,
  inpatientMaterialItemSchema,
  type SurgeryExecutionStage,
} from '@clinmesh/contracts/inpatient-surgery'
import { linkedNursingForProcedureId } from '@clinmesh/core/inpatient-surgery-medications'
import { medicationScheduledHours } from '@clinmesh/core/medication-safety'
import { v7 as uuidv7 } from 'uuid'
import type {
  ActorContext,
  CommandEffect,
  CommandExecutor,
  FhirRepository,
  RepositoryContext,
} from '../../../kernel/index.ts'
import { COVERAGE_NOTE } from '../domain/inpatient-cost-helpers.ts'
import type { InpatientBillingRepository } from '../infra/inpatient-billing-repository.ts'
import {
  BillingError,
  type BillingCostProjectionResult,
  type BillingInpatientContextPort,
  type BillingInpatientOrderFacts,
  type BillingPlannedMaterialInput,
  type BillingReservationDependencyRow,
  type InpatientSurgeryView,
} from '../ports.ts'
import { canonicalJsonHash } from './canonical-json.ts'

function reservationSetFingerprint(
  context: ActorContext,
  admissionId: string,
  requestId: string,
  rows: ReadonlyArray<{ reservation_id: string; version: number }>,
): string {
  return canonicalJsonHash({
    workspaceId: context.workspaceId,
    epoch: context.epoch,
    admissionId,
    requestId,
    reservations: rows
      .map(row => ({ id: row.reservation_id, version: row.version }))
      .toSorted((a, b) => a.id.localeCompare(b.id)),
  })
}

export interface InpatientMaterialReservationsOptions {
  readonly repository: InpatientBillingRepository
  readonly inpatientContext: BillingInpatientContextPort
  readonly commands: CommandExecutor
  readonly fhir: FhirRepository
}

/**
 * Owns `inpatient_material_reservation` lifecycle and deterministic inpatient cost projections.
 * Lives in `billing` so inpatient billing, surgery, and material estimates operate cleanly even when `drg-cn` is disabled.
 */
export class InpatientMaterialReservations {
  readonly #repository: InpatientBillingRepository
  readonly #inpatientContext: BillingInpatientContextPort
  readonly #commands: CommandExecutor
  readonly #fhir: FhirRepository

  constructor(options: InpatientMaterialReservationsOptions) {
    this.#repository = options.repository
    this.#inpatientContext = options.inpatientContext
    this.#commands = options.commands
    this.#fhir = options.fhir
  }

  #auditedRead<T>(context: ActorContext, operation: string, admissionId: string, query: () => T): T {
    let result: T
    try {
      result = query()
    } catch (error) {
      try { this.#commands.auditRead(context, operation, { admissionId }, 'failed') }
      catch { /* Preserve the original rejection when its audit cannot be stored. */ }
      throw error
    }
    this.#commands.auditRead(context, operation, { admissionId }, 'success')
    return result
  }

  #activePlanEntries(surgery: InpatientSurgeryView) {
    return surgery.requests.flatMap(request => {
      if (request.status === 'requested' || request.status === 'ready') {
        const ongoing = surgery.inProgress.find(
          execution => execution.requestId === request.id && (execution.executionStage ?? 'primary') === 'primary',
        )
        return [{ request, stage: 'primary' as SurgeryExecutionStage, procedure: ongoing?.actualProcedure ?? request.plannedProcedure }]
      }
      if (request.status === 'standby-pci' && request.adHocPci?.status === 'converted') {
        const ongoing = surgery.inProgress.find(
          execution => execution.requestId === request.id && execution.executionStage === 'ad-hoc-pci',
        )
        return [{ request, stage: 'ad-hoc-pci' as SurgeryExecutionStage, procedure: ongoing?.actualProcedure ?? request.adHocPci.procedure }]
      }
      return []
    })
  }

  listDependencyRows(context: RepositoryContext, admissionId: string): BillingReservationDependencyRow[] {
    return this.#repository.listMaterialReservationDependencies(context, admissionId)
  }

  readReservations(context: ActorContext, admissionId: string): InpatientMaterialReservationList {
    return this.#auditedRead(context, 'inpatient.drg.reservations.read', admissionId, () => this.reservations(context, admissionId))
  }

  /** 在调用方事务内释放指定手术阶段的全部有效预留（例如放弃已转换的同台 PCI 计划）。 */
  releaseStageReservationsInTransaction(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    stage: SurgeryExecutionStage,
    releaseReason: string,
    effects: CommandEffect[],
  ): void {
    const active = this.#repository.listActiveStageReservations(context, admissionId, requestId, stage)
    for (const reservation of active) {
      this.#repository.releaseMaterialReservationVersioned(context, reservation.reservation_id, reservation.version, releaseReason)
      effects.push({
        kind: 'updated',
        reference: `InpatientMaterialReservation/${reservation.reservation_id}`,
        versionId: String(reservation.version + 1),
      })
    }
  }

  /** 费用与分组共用计价事实；未启用分组规则时仍能展示正式费用和后续承诺。 */
  costProjection(
    context: ActorContext,
    admissionId: string,
    draft?: InpatientDrgSimulationInput,
    planned?: BillingPlannedMaterialInput,
    loaded?: { facts: BillingInpatientOrderFacts; surgery: InpatientSurgeryView },
  ): BillingCostProjectionResult {
    this.#inpatientContext.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    if (loaded === undefined) this.#inpatientContext.readAdmissionBinding(context, admissionId)
    const facts = loaded?.facts ?? this.#inpatientContext.readOrderFacts(context, admissionId)
    const surgery = loaded?.surgery ?? this.#inpatientContext.readSurgery(context, admissionId)
    const requestProcedures = this.#activePlanEntries(surgery)
    const nursingBindings = requestProcedures.length === 0 ? [] : this.#inpatientContext.readSurgeryCatalog(context).nursingBindings
    const chargesFen = facts.charges.reduce((sum, charge) => sum + charge.amountFen, 0)
    const quantities = new Map([
      ...facts.dispenses.map(item => [item.id, item.quantity] as const),
      ...[...surgery.executions, ...surgery.inProgress].flatMap(execution => (
        (execution.materialHistory.length > 0 ? execution.materialHistory : execution.materials).map(item => [item.id, item.quantity] as const)
      )),
      ...[...surgery.executions, ...surgery.inProgress].flatMap(execution => (
        (execution.medications ?? []).map(item => [item.id, item.quantity] as const)
      )),
      ...facts.executions.map(execution => [
        execution.id,
        facts.orders.find(order => order.id === execution.orderId)?.doseQuantity ?? 1,
      ] as const),
    ])
    const chargesById = new Map(facts.charges.map(charge => [charge.id, charge]))
    const scheduledOrderIds = new Set(facts.executions.map(execution => execution.orderId))
    const pendingOrders = this.#inpatientContext.listPendingOrders(context, admissionId)
    const committed = [
      // 首次排程前长期医嘱按一个给药日频次折算；临时/PRN保留一剂，排程后只计待执行。
      ...pendingOrders.map(row => {
        const quantity = (
          scheduledOrderIds.has(row.orderId)
            ? row.pendingExecutions
            : row.duration === 'long'
              ? Math.max(1, medicationScheduledHours(row.frequencyCode).length)
              : 1
        ) * row.doseQuantity
        return {
          kind: row.kind as 'medication' | 'service',
          id: row.orderId,
          display: row.display,
          quantity,
          estimatedFen: quantity * row.priceFen,
        }
      }).filter(item => item.quantity > 0),
      ...requestProcedures.flatMap(({ request, stage, procedure }) => {
        const linked = linkedNursingForProcedureId(nursingBindings, procedure.id)
        const nursingAlreadyBilledInSameSession = stage === 'ad-hoc-pci'
          && linked !== undefined
          && surgery.executions.some(
            execution => execution.requestId === request.id
              && (execution.executionStage ?? 'primary') === 'primary'
              && execution.linkedNursing?.serviceId === linked.serviceId,
          )
        return [
          {
            kind: 'surgery' as const,
            id: request.id,
            display: procedure.coding.display,
            quantity: 1,
            estimatedFen: procedure.chargeDefinition.priceFen,
          },
          ...(linked === undefined || nursingAlreadyBilledInSameSession
            ? []
            : [{
                kind: 'surgery' as const,
                id: `${request.id}.nursing`,
                display: linked.display,
                quantity: 1,
                estimatedFen: linked.priceFen,
              }]),
        ]
      }),
    ]
    const reserved = this.#repository.listActiveReservedMaterialsForProjection(context, admissionId)
      .filter(row => planned === undefined || row.request_id !== planned.requestId || row.surgery_stage !== (planned.surgeryStage ?? 'primary'))
      .map(row => ({
        kind: 'material' as const,
        id: row.reservation_id,
        display: row.material_display,
        quantity: row.quantity,
        estimatedFen: row.price_fen * row.quantity,
      }))
    for (const item of planned?.items ?? []) {
      reserved.push({
        kind: 'material',
        id: item.materialId,
        display: item.display,
        quantity: item.quantity,
        estimatedFen: item.unitPriceFen * item.quantity,
      })
    }
    const draftGroups = this.#priceDraft(context, draft)
    const estimatedAdditionalFen = [...committed, ...reserved, ...draftGroups.items]
      .reduce((sum, item) => sum + (item.estimatedFen ?? 0), 0)
    const estimatedTotalFen = chargesFen + estimatedAdditionalFen
    return {
      formal: {
        chargesFen,
        items: facts.charges.map(charge => ({
          kind: (charge.reversalOf === undefined ? charge : chargesById.get(charge.reversalOf) ?? charge).kind as
            'medication' | 'service' | 'surgery' | 'material' | 'bed' | 'laboratory' | 'imaging' | 'examination',
          id: charge.id,
          display: charge.label,
          quantity: quantities.get((charge.reversalOf === undefined ? charge : chargesById.get(charge.reversalOf) ?? charge).sourceId) ?? 1,
          estimatedFen: charge.amountFen,
        })),
      },
      committed: { items: committed },
      reserved: { items: reserved },
      draft: draftGroups,
      coverage: {
        coveredFen: chargesFen,
        estimatedTotalFen,
        coveredRatioBp: estimatedTotalFen > 0 ? Math.max(0, Math.min(10_000, Math.round(chargesFen / estimatedTotalFen * 10_000))) : null,
        note: COVERAGE_NOTE,
      },
    }
  }

  /** 草稿计价：按目录 id+版本定位，未命中显式列出不完整，不以零值或跨版本价格填充。 */
  #priceDraft(context: ActorContext, draft: InpatientDrgSimulationInput | undefined): InpatientDrgSimulation['draft'] {
    const items: InpatientDrgSimulation['draft']['items'] = []
    const missing: InpatientDrgSimulation['draft']['missing'] = []
    if (draft !== undefined && (draft.medications.length > 0 || draft.services.length > 0)) {
      const catalog = this.#inpatientContext.readOrdersCatalog(context)
      for (const entry of draft.medications) {
        const medication = catalog.medications.find(item => item.id === entry.catalogItemId && item.version === entry.catalogVersion)
        if (medication === undefined) {
          missing.push({ kind: 'medication', id: entry.catalogItemId })
          continue
        }
        items.push({
          kind: 'medication',
          id: entry.catalogItemId,
          display: `${medication.display} ${entry.doseText} ${entry.frequencyCode}`,
          quantity: entry.doseQuantity,
          estimatedFen: medication.priceFen * entry.doseQuantity,
        })
      }
      for (const entry of draft.services) {
        const service = catalog.services.find(item => item.id === entry.serviceId && item.version === entry.serviceVersion)
        if (service === undefined) {
          missing.push({ kind: 'service', id: entry.serviceId })
          continue
        }
        items.push({
          kind: 'service',
          id: entry.serviceId,
          display: service.display,
          quantity: entry.quantity,
          estimatedFen: service.priceFen * entry.quantity,
        })
      }
    }
    return { items, missing }
  }

  reservations(context: ActorContext, admissionId: string): InpatientMaterialReservationList {
    this.#inpatientContext.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    this.#inpatientContext.readAdmissionBinding(context, admissionId)
    const rows = this.#repository.listMaterialReservations(context, admissionId)
    const requests = this.#inpatientContext.listSurgeryRequests(context, admissionId)
    return inpatientMaterialReservationListSchema.parse({
      admissionId,
      encounterVersion: this.#fhir.read(context, 'Encounter', admissionId).meta!.versionId,
      reservationSets: requests.map(request => {
        const adHocConverted = request.status === 'standby-pci' && request.adHocPciJson !== null
          && inpatientAdHocPciConversionSchema.parse(JSON.parse(request.adHocPciJson)).status === 'converted'
        const stage: SurgeryExecutionStage = adHocConverted ? 'ad-hoc-pci' : 'primary'
        return {
          requestId: request.requestId,
          fingerprint: reservationSetFingerprint(
            context,
            admissionId,
            request.requestId,
            rows.filter(row => row.request_id === request.requestId && row.surgery_stage === stage && row.status === 'reserved'),
          ),
        }
      }),
      reservations: rows.map(row => {
        const used = row.material_snapshot_json === null
          ? this.#inpatientContext.findUsedMaterialSnapshots(context, admissionId, row.material_use_id, row.reservation_id)
          : []
        const frozen = row.material_snapshot_json ?? (used.length === 1 ? used[0] : undefined)
        const snapshot = frozen === undefined || frozen === null ? undefined : inpatientMaterialItemSchema.parse(JSON.parse(frozen))
        if (snapshot !== undefined && (snapshot.id !== row.material_id || snapshot.version !== row.catalog_version)) {
          throw new BillingError('INPATIENT_RESERVATION_CONFLICT', '原预留的冻结耗材身份或版本不一致')
        }
        const material = snapshot
        return {
          id: row.reservation_id,
          admissionId,
          materialId: row.material_id,
          materialDisplay: row.material_display,
          unit: material !== undefined && 'chargeDefinition' in material ? material.chargeDefinition.unit : null,
          specification: material?.reference?.specification ?? null,
          quantity: row.quantity,
          catalogVersion: row.catalog_version,
          consumedQuantity: row.consumed_quantity,
          remainingQuantity: row.status === 'reserved' ? row.quantity - row.consumed_quantity : 0,
          version: row.version,
          releaseReason: row.release_reason,
          priceFen: row.price_fen,
          status: row.status as 'reserved' | 'replaced' | 'released',
          reason: row.reason,
          createdAt: row.created_at,
          ...(row.request_id === null ? {} : { requestId: row.request_id }),
          ...(row.surgery_stage === 'ad-hoc-pci' ? { surgeryStage: 'ad-hoc-pci' as const } : {}),
          ...(row.material_use_id === null ? {} : { replacedByMaterialUseId: row.material_use_id }),
        }
      }),
    })
  }

  createReservation(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientMaterialReservationCreateInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.drg.reservation.create',
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      dataSchema: inpatientMaterialReservationListSchema,
      authorize: () => {
        this.#inpatientContext.assertRole(context, ['inpatient-doctor'])
        this.#inpatientContext.admissionBinding(context, input.admissionId)
      },
    }, () => {
      this.#inpatientContext.assertNotArchived(context, input.admissionId)
      const admission = this.#inpatientContext.assertAdmitted(context, input.admissionId)
      const material = this.#inpatientContext.readSurgeryCatalog(context).materials
        .find(item => item.id === input.materialId && item.version === input.catalogVersion)
      if (material === undefined || !('chargeDefinition' in material)) {
        throw new BillingError('CATALOG_CONFLICT', '耗材目录、版本或计价单位不可用')
      }
      let surgeryStage: SurgeryExecutionStage = 'primary'
      if (input.requestId !== undefined) {
        const request = this.#inpatientContext.readSurgeryRequest(context, input.admissionId, input.requestId)
        const adHocConverted = request?.status === 'standby-pci' && request.adHocPciJson !== null
          && inpatientAdHocPciConversionSchema.parse(JSON.parse(request.adHocPciJson)).status === 'converted'
        if (request === undefined || (!['requested', 'ready'].includes(request.status) && !adHocConverted)) {
          throw new BillingError('INPATIENT_SURGERY_NOT_FOUND', '预留须引用本次住院未实施或未取消的手术申请', 404)
        }
        if (adHocConverted) surgeryStage = 'ad-hoc-pci'
      }
      const id = uuidv7()
      this.#repository.insertMaterialReservation(context, {
        reservationId: id,
        admissionId: admission.id,
        requestId: input.requestId ?? null,
        surgeryStage,
        materialId: input.materialId,
        catalogVersion: input.catalogVersion,
        materialDisplay: material.display,
        priceFen: material.chargeDefinition.priceFen,
        quantity: input.quantity,
        reason: input.reason,
        actorId: context.actorId,
        practitionerRoleId: context.practitionerRoleId,
        createdAt: this.#inpatientContext.virtualTime(context),
        materialSnapshotJson: JSON.stringify(material),
      })
      return {
        data: this.reservations(context, input.admissionId),
        effects: [{ kind: 'created' as const, reference: `InpatientMaterialReservation/${id}`, versionId: '1' }],
      }
    })
  }

  batchReservations(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientMaterialReservationBatchInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.drg.reservation.replace-batch',
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      dataSchema: inpatientMaterialReservationListSchema,
      authorize: () => {
        this.#inpatientContext.assertRole(context, ['inpatient-doctor'])
        this.#inpatientContext.admissionBinding(context, input.admissionId)
      },
    }, () => {
      const effects: CommandEffect[] = []
      const data = this.replaceReservationsInTransaction(context, input, effects)
      return { data, effects }
    })
  }

  /** 外层 Command 持有事务；同计划原预留与整份新清单一起提交。 */
  replaceReservationsInTransaction(
    context: ActorContext,
    input: InpatientMaterialReservationBatchInput,
    effects: CommandEffect[],
  ): InpatientMaterialReservationList {
    this.#inpatientContext.assertNotArchived(context, input.admissionId)
    this.#inpatientContext.assertAdmitted(context, input.admissionId)
    const request = this.#inpatientContext.readSurgeryRequest(context, input.admissionId, input.requestId)
    const adHocConverted = request?.status === 'standby-pci' && request.adHocPciJson !== null
      && inpatientAdHocPciConversionSchema.parse(JSON.parse(request.adHocPciJson)).status === 'converted'
    if (request === undefined || request.version !== input.expectedRequestVersion || (!['requested', 'ready'].includes(request.status) && !adHocConverted)) {
      throw new BillingError('INPATIENT_SURGERY_CONFLICT', '计划已变化、取消或实施，请刷新后重新审阅')
    }
    const stage: SurgeryExecutionStage = adHocConverted ? 'ad-hoc-pci' : 'primary'
    if (this.#inpatientContext.hasSurgeryExecutionForStage(context, input.admissionId, input.requestId, stage)) {
      throw new BillingError('INPATIENT_SURGERY_IN_PROGRESS', '手术已经开始，不能整批调整术前预留')
    }
    const current = this.#repository.listActiveStageReservations(context, input.admissionId, input.requestId, stage)
    if (reservationSetFingerprint(context, input.admissionId, input.requestId, current) !== input.expectedReservationFingerprint) {
      throw new BillingError('INPATIENT_RESERVATION_CONFLICT', '本计划的有效预留已变化，请重新审阅完整清单')
    }
    if (current.some(row => row.consumed_quantity !== 0)) {
      throw new BillingError('INPATIENT_RESERVATION_CONFLICT', '已部分使用的预留不能整批替换，请转入实际用量工作流')
    }
    const catalog = this.#inpatientContext.readSurgeryCatalog(context).materials
    const selections = input.items.map(item => {
      const material = catalog.find(candidate => candidate.id === item.materialId && candidate.version === item.catalogVersion)
      if (material === undefined || !('chargeDefinition' in material)) {
        throw new BillingError('CATALOG_CONFLICT', '耗材目录、版本或计价单位不可用，请重新审阅整份清单')
      }
      if (material.chargeDefinition.priceFen <= 0 || !Number.isSafeInteger(material.chargeDefinition.priceFen * item.quantity)) {
        throw new BillingError('INPATIENT_RESERVATION_AMOUNT_INVALID', '预留耗材缺少有效正数目录价或金额超出安全范围')
      }
      return { item, material }
    })
    if (selections.reduce((sum, { item, material }) => sum + BigInt(material.chargeDefinition.priceFen) * BigInt(item.quantity), 0n) > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new BillingError('INPATIENT_RESERVATION_AMOUNT_INVALID', '整批预留总金额超出安全范围')
    }
    for (const row of current) {
      this.#repository.releaseMaterialReservationVersioned(context, row.reservation_id, row.version, input.reason)
      effects.push({
        kind: 'updated',
        reference: `InpatientMaterialReservation/${row.reservation_id}`,
        versionId: String(row.version + 1),
      })
    }
    for (const { item, material } of selections) {
      const id = uuidv7()
      this.#repository.insertMaterialReservation(context, {
        reservationId: id,
        admissionId: input.admissionId,
        requestId: input.requestId,
        surgeryStage: stage,
        materialId: item.materialId,
        catalogVersion: item.catalogVersion,
        materialDisplay: material.display,
        priceFen: material.chargeDefinition.priceFen,
        quantity: item.quantity,
        reason: item.reason,
        actorId: context.actorId,
        practitionerRoleId: context.practitionerRoleId,
        createdAt: this.#inpatientContext.virtualTime(context),
        materialSnapshotJson: JSON.stringify(material),
      })
      effects.push({ kind: 'created', reference: `InpatientMaterialReservation/${id}`, versionId: '1' })
    }
    return this.reservations(context, input.admissionId)
  }

  releaseReservation(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientMaterialReservationReleaseInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.drg.reservation.release',
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      dataSchema: inpatientMaterialReservationListSchema,
      authorize: () => {
        this.#inpatientContext.assertRole(context, ['inpatient-doctor'])
        this.#inpatientContext.admissionBinding(context, input.admissionId)
      },
    }, () => {
      this.#inpatientContext.admissionBinding(context, input.admissionId)
      const row = this.#repository.findMaterialReservationStatus(context, input.admissionId, input.reservationId)
      if (row === undefined) {
        throw new BillingError('INPATIENT_RESERVATION_NOT_FOUND', '未找到本次住院的耗材预留', 404)
      }
      if (row.status !== 'reserved') {
        throw new BillingError('INPATIENT_RESERVATION_CONFLICT', '仅预留中的耗材可以释放', 409, 'RESERVATION_NOT_RELEASABLE')
      }
      if (input.expectedReservationVersion !== undefined && row.version !== input.expectedReservationVersion) {
        throw new BillingError('INPATIENT_RESERVATION_CONFLICT', '耗材预留已变化，请重新审阅剩余数量后释放', 409, 'RESERVATION_REMAINDER_CHANGED')
      }
      this.#inpatientContext.assertNotArchived(context, input.admissionId)
      this.#inpatientContext.assertAdmitted(context, input.admissionId)
      this.#repository.releaseMaterialReservation(context, input.reservationId, input.reason)
      return {
        data: this.reservations(context, input.admissionId),
        effects: [{ kind: 'updated' as const, reference: `InpatientMaterialReservation/${input.reservationId}`, versionId: String(row.version + 1) }],
      }
    })
  }
}
