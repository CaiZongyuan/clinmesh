import { inpatientSettlementPreviewSchema } from '@clinmesh/contracts/inpatient-discharge'
import {
  inpatientRecordArchiveInputSchema,
  inpatientRecordArchiveSchema,
  inpatientRecordReviewInputSchema,
  inpatientRecordReviewSchema,
  inpatientRecordRevisionSchema,
  inpatientRecordSchema,
  inpatientRecordSnapshotSchema,
  inpatientRecordSubmitInputSchema,
} from '@clinmesh/contracts/inpatient-record'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { ActorContext } from '../../../kernel/index.ts'
import { canonicalJsonHash } from '../domain/canonical-json.ts'
import { InpatientError } from '../domain/inpatient-error.ts'
import {
  INPATIENT_RECORD_READERS,
  assertRecordRevisionExpected,
  assertRecordSnapshotCoreComplete,
} from '../domain/inpatient-rules.ts'
import { INPATIENT_RECORD_ARCHIVED_EVENT } from '../ports.ts'
import type { InpatientDischargeService } from './inpatient-discharge.ts'
import type { InpatientSurgeryService } from './inpatient-surgery.ts'
import type { InpatientTransfersService } from './inpatient-transfers.ts'
import type { InpatientUnitContext } from './inpatient-unit-context.ts'

/** 首页只引用正式事实；首页工作流本身不改变 Encounter 或来源指纹。 */
export class InpatientRecordsService {
  readonly #unit: InpatientUnitContext
  readonly #surgery: InpatientSurgeryService
  readonly #transfers: InpatientTransfersService
  readonly #discharge: InpatientDischargeService

  constructor(
    unit: InpatientUnitContext,
    surgery: InpatientSurgeryService,
    transfers: InpatientTransfersService,
    discharge: InpatientDischargeService,
  ) {
    this.#unit = unit
    this.#surgery = surgery
    this.#transfers = transfers
    this.#discharge = discharge
  }

  #stored(context: ActorContext, admissionId: string) {
    const common = (row: Record<string, string | number | null>) => ({
      revision: row.revision,
      sourcesHash: row.sources_hash,
      actorId: row.actor_id,
      practitionerRoleId: row.practitioner_role_id,
      recordedAt: row.recorded_at,
    })
    const latest = this.#unit.recordRepo.listRevisionRows(context, admissionId).at(-1)
    const revision = latest === undefined
      ? undefined
      : inpatientRecordRevisionSchema.parse({
          ...common(latest),
          snapshot: JSON.parse(z.string().parse(latest.snapshot_json)),
        })
    const reviews = this.#unit.recordRepo.listReviewRows(context, admissionId).map(row =>
      inpatientRecordReviewSchema.parse({
        ...common(row),
        id: row.review_id,
        outcome: row.outcome,
        ...(row.reason === null ? {} : { reason: row.reason }),
      }),
    )
    const archived = this.#unit.recordRepo.listArchiveRows(context, admissionId)[0]
    const archive = archived === undefined
      ? undefined
      : inpatientRecordArchiveSchema.parse({
          ...common(archived),
          id: archived.archive_id,
          reviewId: archived.review_id,
          snapshot: JSON.parse(z.string().parse(archived.snapshot_json)),
        })
    return { revision, reviews, archive }
  }

  #collect(context: ActorContext, admissionId: string, mainProcedureExecutionId: string | null) {
    const { row: admission } = this.#unit.admissionBinding(context, admissionId)
    const patient = this.#unit.fhir.read(context, 'Patient', admission.patient_id)
    const birthWeight = this.#unit.readBirthWeight(context, admission.patient_id)
    const identity = z.object({
      name: z.array(z.object({ text: z.string().optional() })).optional(),
      gender: z.string().optional(),
      birthDate: z.string().optional(),
      identifier: z.array(z.object({ value: z.string().optional() })).optional(),
    }).parse(patient)
    const recordNumber = this.#unit.admissionRepo.findRecordNumber(context, admission.patient_id)
    const count = this.#unit.admissionRepo.countPatientAdmissionsUpTo(
      context,
      admission.patient_id,
      admission.registered_at,
      admissionId,
    )
    const bedsById = new Map(
      this.#unit.catalogRepository
        .listInpatientBeds(context.workspaceId, context.epoch)
        .map(bed => [bed.bed_id, bed]),
    )
    const wardsById = new Map(
      this.#unit.catalogRepository
        .listInpatientWards(context.workspaceId, context.epoch)
        .map(ward => [ward.ward_id, ward]),
    )
    const occupancy = this.#unit.admissionRepo.listRawOccupancyRows(context, admissionId).flatMap((row) => {
      const bed = typeof row.bed_id === 'string' ? bedsById.get(row.bed_id) : undefined
      const ward = bed !== undefined ? wardsById.get(bed.ward_id) : undefined
      if (bed === undefined || ward === undefined) return []
      return [{ ...row, ward_id: bed.ward_id, organization_id: ward.organization_id }]
    })
    const transfers = this.#unit.admissionRepo.listCompletedTransferRawRows(context, admissionId)
    const events = this.#discharge.events(context, admissionId)
    const departure = this.#discharge.activeDeparture(context, admissionId)
    const diagnosis = this.#unit.readDiagnosis(context, admissionId)
    const executions = this.#surgery.executedForAdmission(context, admissionId)
    const fees = this.#discharge.snapshot(context, admissionId)
    const settlements = this.#unit.billing.listInpatientSettlementRawRows(context, admissionId)

    const versions = new Map<string, string>()
    const addResource = (type: string, id: string) => {
      const resource = this.#unit.fhir.read(context, type, id)
      versions.set(`${type}/${id}`, resource.meta!.versionId!)
      return resource
    }
    addResource('Encounter', admissionId)
    addResource('Account', admissionId)
    for (const entry of diagnosis.entries) {
      addResource('Condition', entry.conditionId)
    }
    const operations = executions.map((item) => {
      for (const med of item.medications ?? []) {
        addResource('MedicationAdministration', med.administrationId)
      }
      return {
        ...item,
        procedureVersion: addResource('Procedure', item.id).meta!.versionId!,
        primary: item.id === mainProcedureExecutionId,
      }
    })
    for (const charge of fees.charges) {
      addResource('ChargeItem', charge.id)
    }
    const { requests, revisions, acknowledgements } = this.#unit.diagnostics.readInpatientRecordLaboratorySources(
      context,
      admissionId,
    )
    const reports = new Set<string>()
    for (const request of requests) {
      addResource('ServiceRequest', z.string().parse(request.service_request_id))
      addResource('Task', z.string().parse(request.execution_task_id))
      if (request.diagnostic_report_id !== null) {
        reports.add(z.string().parse(request.diagnostic_report_id))
      }
    }
    for (const revision of revisions) {
      reports.add(z.string().parse(revision.diagnostic_report_id))
      reports.add(z.string().parse(revision.revision_of_diagnostic_report_id))
    }
    for (const id of [...reports].sort()) {
      const report = addResource('DiagnosticReport', id)
      for (const ref of z.array(z.object({ reference: z.string() })).parse(report.result ?? [])) {
        const [type, resourceId] = ref.reference.split('/')
        if (type === 'Observation' && resourceId) addResource(type, resourceId)
      }
      for (const study of z.array(z.object({ reference: z.string() })).parse(report.study ?? [])) {
        const [type, resourceId] = study.reference?.split('/') ?? []
        if (type === 'ImagingStudy' && resourceId) addResource(type, resourceId)
      }
    }

    const chargeCategories = new Map(fees.charges.map(item => [item.id, item.kind]))
    const snapshot = inpatientRecordSnapshotSchema.parse({
      patient: {
        patientId: admission.patient_id,
        patientVersion: patient.meta!.versionId!,
        identifier: identity.identifier?.[0]?.value ?? '',
        name: identity.name?.[0]?.text ?? '',
        gender: identity.gender ?? '',
        birthDate: identity.birthDate ?? '',
        recordNumber: recordNumber ?? null,
        admissionCount: count,
        ...(birthWeight.snapshot === undefined ? {} : { birthWeight: birthWeight.snapshot }),
      },
      stay: {
        admissionId,
        inpatientNumber: admission.inpatient_number,
        admissionRoute: admission.admission_route,
        registeredAt: admission.registered_at,
        ...(admission.admitted_at === null ? {} : { admittedAt: admission.admitted_at }),
        ...(occupancy[0] === undefined
          ? {}
          : { initialWardId: occupancy[0].ward_id, initialOrganizationId: occupancy[0].organization_id }),
        dischargeWardId: admission.ward_id,
        dischargeOrganizationId: admission.organization_id,
        transfers: transfers.map(row => ({
          id: row.transfer_id,
          sourceWardId: row.source_ward_id,
          targetWardId: row.target_ward_id,
          receivedAt: row.received_at,
        })),
        events,
        ...(departure === undefined
          ? {}
          : { departedAt: departure.virtualTime, departureMethod: departure.departureMethod }),
      },
      clinical: { diagnosis, operations, mainProcedureExecutionId },
      fees: {
        ...fees,
        categoryNetFen: fees.charges.reduce<Record<string, number>>((sum, item) => {
          const kind = item.reversalOf ? chargeCategories.get(item.reversalOf) : item.kind
          if (!kind) {
            throw new InpatientError('INPATIENT_RECORD_FINANCIAL_CONFLICT', '冲正缺少原费用类别')
          }
          sum[kind] = (sum[kind] ?? 0) + item.amountFen
          return sum
        }, {}),
      },
    })
    // 主操作选择属于首页修订；来源指纹与查询者、当前目录及首页工作流无关。
    const sources = {
      patient,
      ...(birthWeight.snapshot === undefined ? {} : { birthWeight: birthWeight.resources }),
      admission: { ...admission, record_status: undefined },
      occupancy,
      transfers,
      events,
      diagnosis,
      executions,
      fees,
      settlements,
      requests,
      revisions,
      acknowledgements,
      versions: [...versions].sort(([a], [b]) => a.localeCompare(b)),
    }
    return { snapshot, sources, sourcesHash: canonicalJsonHash(sources) }
  }

  #read(context: ActorContext, admissionId: string) {
    const stored = this.#stored(context, admissionId)
    if (stored.archive) {
      return inpatientRecordSchema.parse({
        admissionId,
        recordNumber: stored.archive.snapshot.patient.recordNumber,
        snapshot: stored.archive.snapshot,
        sourcesHash: stored.archive.sourcesHash,
        ...stored,
        reviewCurrent: true,
      })
    }
    const current = this.#collect(context, admissionId, stored.revision?.snapshot.clinical.mainProcedureExecutionId ?? null)
    const review = stored.reviews.at(-1)
    return inpatientRecordSchema.parse({
      admissionId,
      recordNumber: current.snapshot.patient.recordNumber,
      snapshot: current.snapshot,
      sourcesHash: current.sourcesHash,
      ...stored,
      reviewCurrent: review?.outcome === 'approved'
        && review.revision === stored.revision?.revision
        && review.sourcesHash === current.sourcesHash
        && stored.revision?.sourcesHash === current.sourcesHash,
    })
  }

  read(context: ActorContext, admissionId: string) {
    this.#unit.assertReadRole(context, INPATIENT_RECORD_READERS)
    this.#unit.readAdmissionBinding(context, admissionId)
    return this.#unit.external.consistentRead(() => this.#read(context, admissionId))
  }

  submit(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientRecordSubmitInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.record.submit',
      expectedVersions: {},
      dataSchema: inpatientRecordSchema,
      authorize: () => this.#unit.assertRole(context, ['inpatient-doctor']),
    }, () => {
      const admission = this.#unit.admissionBinding(context, input.admissionId)
      this.#unit.assertNotArchived(context, input.admissionId)
      if (admission.status === 'registered') {
        throw new InpatientError('INPATIENT_STATE_CONFLICT', '尚未入科，不能提交首页')
      }
      const stored = this.#stored(context, input.admissionId)
      const current = this.#collect(context, input.admissionId, input.mainProcedureExecutionId)
      assertRecordRevisionExpected(input, stored.revision?.revision ?? 0, current.sourcesHash)
      const operations = current.snapshot.clinical.operations
      if (
        (operations.length === 0 && input.mainProcedureExecutionId !== null)
        || (operations.length > 0 && !operations.some(item => item.id === input.mainProcedureExecutionId))
      ) {
        throw new InpatientError('INPATIENT_RECORD_MAIN_PROCEDURE_REQUIRED', '请明确选择本次实际实施的主操作；无操作时明确为空')
      }
      const now = this.#unit.virtualTime(context)
      const departed = admission.status === 'departed' || admission.status === 'cleared'
      const latestIssue = !departed
        ? undefined
        : this.#discharge.events(context, input.admissionId).filter(event => event.kind === 'issue').at(-1)
      const quality = !departed
        ? { effects: [] }
        : this.#unit.cds.enforceClinicalQuality(context, {
            check: this.#unit.cds.evaluateInpatientDischargeQuality(context, {
              admissionId: input.admissionId,
              patientId: admission.patientId,
              cutoff: latestIssue?.virtualTime ?? now,
              issueEventId: latestIssue?.id,
            }),
            operation: 'inpatient.record.submit',
            override: input.clinicalOverride,
            patientId: admission.patientId,
            subjectReference: `Encounter/${input.admissionId}`,
          })
      const revision = input.expectedRevision + 1
      this.#unit.recordRepo.insertRevision(context, {
        admissionId: input.admissionId,
        revision,
        sourcesHash: current.sourcesHash,
        snapshotJson: JSON.stringify(current.snapshot),
        sourcesJson: JSON.stringify(current.sources),
        actorId: context.actorId,
        practitionerRoleId: context.practitionerRoleId,
        recordedAt: now,
      })
      this.#unit.admissionRepo.updateAdmissionRecordStatus(context, input.admissionId, 'open')
      return {
        data: this.#read(context, input.admissionId),
        effects: [
          { kind: 'created' as const, reference: `InpatientRecordRevision/${input.admissionId}.${revision}`, versionId: '1' },
          ...quality.effects,
        ],
        ...(quality.receipt === undefined ? {} : { clinicalQuality: quality.receipt }),
      }
    })
  }

  #validate(snapshot: z.infer<typeof inpatientRecordSnapshotSchema>): void {
    assertRecordSnapshotCoreComplete(snapshot)
    for (const entry of snapshot.clinical.diagnosis.entries) {
      const coding = entry.coding
      const reference = coding.releaseId === undefined
        ? undefined
        : this.#unit.referenceData.diagnosisInRelease(coding.releaseId, coding.id)
      if (
        !reference
        || coding.version !== '2022'
        || !coding.id.startsWith('nhsa-diagnosis:nhc-icd10-clinical@2022.r4:')
        || !coding.sourceLocator.startsWith('cn-health:nhc-icd10-clinical@2022.r4:diagnosis:')
        || ['id', 'system', 'version', 'code', 'display', 'sourceLocator'].some(
          key => Reflect.get(reference, key) !== Reflect.get(coding, key),
        )
      ) {
        throw new InpatientError(
          'INPATIENT_RECORD_CODING_UNSUPPORTED',
          '诊断须通过正式诊断入口确认有完整来源的固定临床版编码；院内备用编码不能通过审核',
        )
      }
    }
  }

  review(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientRecordReviewInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.record.review',
      expectedVersions: {},
      dataSchema: inpatientRecordSchema,
      authorize: () => this.#unit.assertRole(context, ['medical-records']),
    }, () => {
      this.#unit.assertNotArchived(context, input.admissionId)
      const current = this.#read(context, input.admissionId)
      assertRecordRevisionExpected(input, current.revision?.revision ?? 0, current.sourcesHash)
      if (!current.revision || current.revision.sourcesHash !== current.sourcesHash) {
        throw new InpatientError('INPATIENT_RECORD_STALE', '来源已变化，请医生重新提交首页修订')
      }
      if (!current.revision.snapshot.stay.departedAt || !current.revision.snapshot.stay.departureMethod) {
        throw new InpatientError('INPATIENT_RECORD_INCOMPLETE', '患者尚未离院，不能审核病案首页')
      }
      if (input.outcome === 'approved') {
        this.#validate(current.revision.snapshot)
      }
      const id = uuidv7()
      this.#unit.recordRepo.insertReview(context, {
        admissionId: input.admissionId,
        reviewId: id,
        revision: input.expectedRevision,
        sourcesHash: input.expectedSourcesHash,
        outcome: input.outcome,
        reason: input.reason ?? null,
        actorId: context.actorId,
        practitionerRoleId: context.practitionerRoleId,
        recordedAt: this.#unit.virtualTime(context),
      })
      this.#unit.admissionRepo.updateAdmissionRecordStatus(
        context,
        input.admissionId,
        input.outcome === 'approved' ? 'reviewed' : 'open',
      )
      return {
        data: this.#read(context, input.admissionId),
        effects: [{ kind: 'created' as const, reference: `InpatientRecordReview/${id}`, versionId: '1' }],
      }
    })
  }

  archive(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientRecordArchiveInputSchema.parse(raw)
    let archivedEventPayload: {
      admissionId: string
      archiveId: string
      revision: number
      reviewId: string
      sourcesHash: string
      archivedAt: string
      hasFrozenDrg: boolean
    } | undefined

    const response = this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.record.archive',
      expectedVersions: {},
      dataSchema: inpatientRecordSchema,
      authorize: () => this.#unit.assertRole(context, ['medical-records']),
    }, () => {
      this.#unit.assertNotArchived(context, input.admissionId)
      const current = this.#read(context, input.admissionId)
      const admission = this.#unit.admissionBinding(context, input.admissionId)
      assertRecordRevisionExpected(input, current.revision?.revision ?? 0, current.sourcesHash)
      if (!current.reviewCurrent || !current.revision) {
        throw new InpatientError('INPATIENT_RECORD_REVIEW_REQUIRED', '当前首页及来源须经编码审核通过')
      }
      if (admission.status !== 'cleared' || admission.financialStatus !== 'settled') {
        throw new InpatientError('INPATIENT_RECORD_DISCHARGE_REQUIRED', '结算并清床后才可归档')
      }
      this.#validate(current.revision.snapshot)
      this.#surgery.assertNoPending(context, input.admissionId)
      this.#unit.diagnostics.assertNoPendingInpatientInvestigations(context, input.admissionId)
      this.#transfers.assertNoPending(context, input.admissionId)
      this.#discharge.assertOrdersFinished(context, input.admissionId)
      const fees = current.snapshot.fees
      const storedSettlement = this.#unit.billing.readInpatientSettlementLedger(context, input.admissionId).settlementRow
      if (storedSettlement === undefined) {
        throw new InpatientError('INPATIENT_RECORD_FINANCIAL_CONFLICT', '缺少正式出院结算记录')
      }
      const settledPreview = inpatientSettlementPreviewSchema.parse(JSON.parse(storedSettlement.preview_json))
      if (
        canonicalJsonHash(settledPreview.charges) !== canonicalJsonHash(fees.charges)
        || canonicalJsonHash(settledPreview.transactions) !== canonicalJsonHash(fees.transactions.filter(item => item.kind === 'deposit'))
      ) {
        throw new InpatientError('INPATIENT_RECORD_FINANCIAL_CONFLICT', '当前逐项账与原结算账不一致')
      }
      const insuranceFen = (settledPreview.insurance?.fundFen ?? 0) + (settledPreview.insurance?.accountFen ?? 0)
      if (
        fees.settlement?.chargesFen !== fees.chargesFen
        || canonicalJsonHash(fees.insurance ?? null) !== canonicalJsonHash(settledPreview.insurance ?? null)
        || fees.transactions.reduce((sum, item) => sum + item.amountFen, 0) + insuranceFen !== fees.chargesFen
      ) {
        throw new InpatientError('INPATIENT_RECORD_FINANCIAL_CONFLICT', '当前费用与结算资金不一致')
      }
      const id = uuidv7()
      const review = current.reviews.at(-1)!
      const archivedAt = this.#unit.virtualTime(context)
      // 归档冻结分组与首页快照同事务落盘；规则包未配置或 drg-cn 未启用时为 null，归档不受 DRG 仿真可用性阻塞。
      const drgResultJson = this.#unit.drgBridge !== undefined
        ? this.#unit.drgBridge.freezeForArchive(input.expectedRevision, current.revision.snapshot)
        : null
      this.#unit.recordRepo.insertArchive(context, {
        admissionId: input.admissionId,
        archiveId: id,
        revision: input.expectedRevision,
        reviewId: review.id,
        sourcesHash: input.expectedSourcesHash,
        snapshotJson: JSON.stringify(current.revision.snapshot),
        actorId: context.actorId,
        practitionerRoleId: context.practitionerRoleId,
        recordedAt: archivedAt,
        drgResultJson,
      })
      this.#unit.admissionRepo.updateAdmissionRecordStatus(context, input.admissionId, 'archived')
      archivedEventPayload = {
        admissionId: input.admissionId,
        archiveId: id,
        revision: input.expectedRevision,
        reviewId: review.id,
        sourcesHash: input.expectedSourcesHash,
        archivedAt,
        hasFrozenDrg: drgResultJson !== null,
      }
      return {
        data: this.#read(context, input.admissionId),
        effects: [{ kind: 'created' as const, reference: `InpatientRecordArchive/${id}`, versionId: '1' }],
      }
    })

    if (archivedEventPayload !== undefined) {
      this.#unit.events.publish(INPATIENT_RECORD_ARCHIVED_EVENT, archivedEventPayload, context)
    }
    return response
  }
}
