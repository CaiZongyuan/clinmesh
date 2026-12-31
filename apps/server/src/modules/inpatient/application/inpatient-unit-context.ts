import { inpatientDetailSchema } from '@clinmesh/contracts/inpatient'
import { inpatientDiagnosisSchema } from '@clinmesh/contracts/inpatient-clinical'
import {
  inpatientProcedureItemSchema,
  inpatientSurgeryCatalogSchema,
} from '@clinmesh/contracts/inpatient-surgery'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type {
  ActorContext,
  AgentActionProposalSubjectLifecyclePort,
  CommandExecutor,
  FhirRepository,
  RepositoryContext,
} from '../../../kernel/index.ts'
import type { BillingPort } from '../../billing/ports.ts'
import type { CdsPort } from '../../cds/ports.ts'
import type { DiagnosticsPort } from '../../diagnostics/ports.ts'
import type { AccessJudgmentPort, CareTeamWritePort } from '../../identity/ports.ts'
import {
  readMaterialSnapshot,
  type ConceptMappingPort,
  type HospitalCatalogRepository,
  type ReferenceDataService,
} from '../../hospital-catalog/index.ts'
import type { OutpatientPort } from '../../outpatient/ports.ts'
import type { PharmacyPort } from '../../pharmacy/ports.ts'
import {
  parseInpatientBirthWeightObservations,
  type InpatientBirthWeightResult,
} from '../domain/inpatient-birth-weight.ts'
import { InpatientError } from '../domain/inpatient-error.ts'
import {
  INPATIENT_READERS,
  assertInpatientReadRole,
  assertInpatientWardScope,
  assertInpatientWriteRole,
  assertRecordNotArchived,
  parseArchivedDrgCode,
  resolveActiveDepartureEvent,
  type InpatientAdmissionBinding,
  type InpatientDischargeEventList,
} from '../domain/inpatient-rules.ts'
import type { InpatientAdmissionRepository } from '../infra/inpatient-admission-repository.ts'
import type { InpatientMonitoringRepository } from '../infra/inpatient-monitoring-repository.ts'
import type { InpatientRecordRepository } from '../infra/inpatient-record-repository.ts'
import type { InpatientSurgeryRepository } from '../infra/inpatient-surgery-repository.ts'
import type {
  InpatientDrgBridgePort,
  InpatientExternalContextPort,
} from '../ports.ts'

const cachedSurgeryCatalogSchema = inpatientSurgeryCatalogSchema.pick({
  procedures: true,
  materials: true,
})

export interface InpatientUnitContextDeps {
  readonly accessJudgment?: AccessJudgmentPort | undefined
  readonly agentActionProposalLifecycle?: AgentActionProposalSubjectLifecyclePort | undefined
  readonly admissionRepo: InpatientAdmissionRepository
  readonly monitoringRepo: InpatientMonitoringRepository
  readonly surgeryRepo: InpatientSurgeryRepository
  readonly recordRepo: InpatientRecordRepository
  readonly fhir: FhirRepository
  readonly commands: CommandExecutor
  readonly catalogRepository: HospitalCatalogRepository
  readonly conceptMappings?: Pick<ConceptMappingPort, 'hasApprovedExactDiagnosisMapping'> | undefined
  readonly referenceData: Pick<ReferenceDataService, 'diagnosisInRelease'>
  readonly billing: BillingPort
  readonly careTeamWrite?: CareTeamWritePort | undefined
  readonly cds: CdsPort
  readonly diagnostics: DiagnosticsPort
  readonly pharmacy: PharmacyPort
  readonly outpatient: OutpatientPort
  readonly external: InpatientExternalContextPort
  readonly estimateContextStatus: (
    context: ActorContext,
    operations: readonly string[],
  ) => 'active' | 'inactive' | 'superseded'
  readonly catalogSearch?: {
    search(context: ActorContext, raw: unknown): ReturnType<import('../../hospital-catalog/index.ts').InpatientCatalogSearch['search']>
  } | undefined
}

/**
 * Shared bottom-level unit context for all Inpatient application services.
 * Strictly depends ONLY downward on `infra/`, `domain/`, `ports.ts`, and L1/L2 ports —
 * NEVER imports any sibling inpatient feature service (guarantees a 100% acyclic internal DAG).
 */
export class InpatientUnitContext {
  packSelection: import('../../clinical-evidence/ports.ts').PackSelectionPort | undefined

  reviewFacts(context: ActorContext, id: string) {
    return this.packSelection?.factsChanged(context, { kind: 'inpatient', id, patientId: this.admissionBinding(context, id).patientId }) ?? []
  }
  readonly admissionRepo: InpatientAdmissionRepository
  readonly monitoringRepo: InpatientMonitoringRepository
  readonly surgeryRepo: InpatientSurgeryRepository
  readonly recordRepo: InpatientRecordRepository
  readonly fhir: FhirRepository
  readonly commands: CommandExecutor
  readonly catalogRepository: HospitalCatalogRepository
  readonly conceptMappings: Pick<ConceptMappingPort, 'hasApprovedExactDiagnosisMapping'> | undefined
  readonly referenceData: Pick<ReferenceDataService, 'diagnosisInRelease'>
  readonly billing: BillingPort
  #accessJudgment: AccessJudgmentPort | undefined
  #agentActionProposalLifecycle: AgentActionProposalSubjectLifecyclePort | undefined
  #careTeamWrite: CareTeamWritePort | undefined
  readonly cds: CdsPort
  readonly diagnostics: DiagnosticsPort
  readonly pharmacy: PharmacyPort
  readonly outpatient: OutpatientPort
  readonly external: InpatientExternalContextPort
  readonly estimateContextStatus: InpatientUnitContextDeps['estimateContextStatus']
  readonly catalogSearch: InpatientUnitContextDeps['catalogSearch']
  #drgBridge: InpatientDrgBridgePort | undefined
  #surgeryCatalogCache: {
    key: string
    procedures: z.infer<typeof inpatientProcedureItemSchema>[]
    materials: z.infer<typeof inpatientSurgeryCatalogSchema>['materials']
  } | undefined

  constructor(deps: InpatientUnitContextDeps) {
    this.admissionRepo = deps.admissionRepo
    this.monitoringRepo = deps.monitoringRepo
    this.surgeryRepo = deps.surgeryRepo
    this.recordRepo = deps.recordRepo
    this.fhir = deps.fhir
    this.commands = deps.commands
    this.catalogRepository = deps.catalogRepository
    this.conceptMappings = deps.conceptMappings
    this.referenceData = deps.referenceData
    this.billing = deps.billing
    this.#accessJudgment = deps.accessJudgment
    this.#agentActionProposalLifecycle = deps.agentActionProposalLifecycle
    this.#careTeamWrite = deps.careTeamWrite
    this.cds = deps.cds
    this.diagnostics = deps.diagnostics
    this.pharmacy = deps.pharmacy
    this.outpatient = deps.outpatient
    this.external = deps.external
    this.estimateContextStatus = deps.estimateContextStatus
    this.catalogSearch = deps.catalogSearch
  }

  get accessJudgment(): AccessJudgmentPort | undefined {
    return this.#accessJudgment
  }

  attachAccessJudgment(port: AccessJudgmentPort | undefined): void {
    this.#accessJudgment = port
  }

  get agentActionProposalLifecycle(): AgentActionProposalSubjectLifecyclePort | undefined {
    return this.#agentActionProposalLifecycle
  }

  attachAgentActionProposalLifecycle(port: AgentActionProposalSubjectLifecyclePort | undefined): void {
    this.#agentActionProposalLifecycle = port
  }

  get careTeamWrite(): CareTeamWritePort | undefined {
    return this.#careTeamWrite
  }

  attachCareTeamWrite(port: CareTeamWritePort | undefined): void {
    this.#careTeamWrite = port
  }

  get drgBridge(): InpatientDrgBridgePort | undefined {
    return this.#drgBridge
  }

  get drgEnabled(): boolean {
    return this.#drgBridge !== undefined
  }

  attachDrgBridge(bridge: InpatientDrgBridgePort | undefined): void {
    this.#drgBridge = bridge
  }

  assertRole(context: ActorContext, roles: readonly string[]): void {
    assertInpatientWriteRole(context.roleCode, roles)
    this.external.assertWorkspaceActive(context)
  }

  assertReadRole(context: ActorContext, roles: readonly string[]): void {
    assertInpatientReadRole(context.roleCode, roles)
    this.external.assertWorkspaceCurrent(context)
  }

  assertNotArchived(context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>, admissionId: string): void {
    assertRecordNotArchived(this.admissionRepo.findAdmissionRecordStatus(context, admissionId))
  }

  admissionScope(
    context: ActorContext,
    admissionId: string,
    mode: 'read' | 'write' = 'write',
  ): InpatientAdmissionBinding {
    const row = this.admissionRepo.findAdmission(context, admissionId)
    if (row === undefined) {
      throw new InpatientError('INPATIENT_NOT_FOUND', '未找到本次住院', 404)
    }
    if (this.#accessJudgment !== undefined) {
      if (mode === 'read') {
        this.#accessJudgment.assertSubjectRead(context, {
          subjectKind: 'inpatient',
          subjectId: admissionId,
          patientId: row.patient_id,
        })
      } else {
        this.#accessJudgment.assertSubjectWrite(context, {
          subjectKind: 'inpatient',
          subjectId: admissionId,
          patientId: row.patient_id,
        })
      }
    } else {
      assertInpatientWardScope(context.roleCode, context.organizationId, context.locationId, row)
    }
    return {
      id: row.admission_id,
      patientId: row.patient_id,
      organizationId: row.organization_id,
      status: row.status,
      financialStatus: row.financial_status,
      row,
    }
  }

  admissionBinding(
    context: ActorContext,
    admissionId: string,
    options?: { readonly allowCompletedContext?: boolean | undefined },
  ): InpatientAdmissionBinding {
    if (options?.allowCompletedContext === true) {
      this.assertReadRole(context, [...INPATIENT_READERS, 'pharmacist'])
    } else {
      this.assertRole(context, [...INPATIENT_READERS, 'pharmacist'])
    }
    return this.admissionScope(context, admissionId, 'write')
  }

  readAdmissionBinding(context: ActorContext, admissionId: string): InpatientAdmissionBinding {
    this.assertReadRole(context, [...INPATIENT_READERS, 'pharmacist'])
    return this.admissionScope(context, admissionId, 'read')
  }

  assertAdmitted(context: ActorContext, admissionId: string): InpatientAdmissionBinding {
    const admission = this.admissionBinding(context, admissionId)
    if (admission.status !== 'admitted') {
      throw new InpatientError('INPATIENT_STATE_CONFLICT', '仅在院且未办理出院的住院可以操作医嘱')
    }
    return admission
  }

  virtualTime(context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>): string {
    return this.external.virtualTime(context)
  }

  listDischargeEvents(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): InpatientDischargeEventList {
    return this.admissionRepo.listDischargeEvents(context, admissionId).map(row => ({
      id: row.event_id,
      kind: row.kind,
      reason: row.reason,
      bedId: row.bed_id,
      ...(row.departure_method === null ? {} : { departureMethod: row.departure_method }),
      ...(row.reverses_event_id === null ? {} : { reversesEventId: row.reverses_event_id }),
      actorId: row.actor_id,
      practitionerRoleId: row.practitioner_role_id,
      virtualTime: row.virtual_time,
    }))
  }

  activeDeparture(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): InpatientDischargeEventList[number] | undefined {
    return resolveActiveDepartureEvent(this.listDischargeEvents(context, admissionId))
  }

  readDiagnosis(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): z.infer<typeof inpatientDiagnosisSchema> {
    const latest = this.admissionRepo.findLatestDiagnosisConfirmation(context, admissionId)
    const revision = latest?.revision ?? 0
    const rows = revision === 0 ? [] : this.admissionRepo.listDiagnosisEntries(context, admissionId, revision)
    return inpatientDiagnosisSchema.parse({
      revision,
      entries: rows.map(row => ({
        conditionId: row.condition_id,
        role: row.role,
        admissionCondition: row.admission_condition,
        ordinal: row.ordinal,
        coding: JSON.parse(row.coding_json),
        ...(row.note === null ? {} : { note: row.note }),
      })),
    })
  }

  recordDiagnosisConfirmation(
    context: ActorContext,
    input: {
      readonly admissionId: string
      readonly revision: number
      readonly recordedAt: string
      readonly entries: ReadonlyArray<{
        readonly conditionId: string
        readonly role: 'primary' | 'secondary'
        readonly codingJson: string
        readonly note: string | null
        readonly admissionCondition: '1' | '2' | '3' | '4'
        readonly ordinal: number
      }>
    },
  ) {
    this.admissionRepo.insertDiagnosisConfirmation(context, {
      admissionId: input.admissionId,
      revision: input.revision,
      recordedAt: input.recordedAt,
      actorId: context.actorId,
      entries: input.entries,
    })
    return this.reviewFacts(context, input.admissionId)
  }

  detailUnchecked(
    context: ActorContext,
    admissionId: string,
    outstandingFen?: number | null,
    options?: { readonly skipAccessCheck?: boolean },
  ): z.infer<typeof inpatientDetailSchema> {
    const row = options?.skipAccessCheck === true
      ? this.admissionRepo.findAdmission(context, admissionId)
      : this.admissionScope(context, admissionId, 'read').row
    if (row === undefined) {
      throw new InpatientError('INPATIENT_NOT_FOUND', '未找到本次住院', 404)
    }
    const access = options?.skipAccessCheck === true
      ? undefined
      : this.#accessJudgment?.evaluateSubjectAccess(context, {
          subjectKind: 'inpatient',
          subjectId: admissionId,
          patientId: row.patient_id,
        })
    const patient = this.fhir.read(context, 'Patient', row.patient_id)
    const names = z.array(z.object({ text: z.string().optional() })).optional().parse(patient.name)
    const patientGender = z.enum(['female', 'male', 'other', 'unknown']).optional().safeParse(patient.gender).data
    const patientBirthDate = z.iso.date().optional().safeParse(patient.birthDate).data
    const occupancyBedId = this.admissionRepo.findActiveOccupancyBedId(context, admissionId)
    const lastOccupancyBedId = occupancyBedId !== undefined
      ? undefined
      : this.admissionRepo.findLastOccupancyBedId(context, admissionId)
    const departure = this.activeDeparture(context, admissionId)
    const recordNumber = this.admissionRepo.findRecordNumber(context, row.patient_id)
    const referralReason = row.referral_id === null
      ? undefined
      : this.admissionRepo.findReferral(context, row.referral_id)?.reason
    const archiveRow = row.record_status !== 'archived'
      ? undefined
      : this.recordRepo.findLatestArchiveSummary(context, admissionId)
    const archivedDrgCode = archiveRow === undefined ? undefined : parseArchivedDrgCode(archiveRow.drg_result_json)
    const depositFen = this.billing.sumInpatientDepositsFen(context, admissionId)
    const chargesFen = this.billing.sumInpatientChargesFen(context, admissionId)
    return inpatientDetailSchema.parse({
      admission: {
        id: row.admission_id,
        patientId: row.patient_id,
        patientName: names?.[0]?.text ?? row.patient_id,
        ...(patientGender === undefined ? {} : { patientGender }),
        ...(patientBirthDate === undefined ? {} : { patientBirthDate }),
        inpatientNumber: row.inpatient_number,
        admissionRoute: row.admission_route,
        ...(row.referral_id === null ? {} : { referralId: row.referral_id }),
        ...(referralReason === undefined ? {} : { referralReason }),
        wardId: row.ward_id,
        organizationId: row.organization_id,
        ...(occupancyBedId === undefined ? {} : { bedId: occupancyBedId }),
        ...(lastOccupancyBedId === undefined ? {} : { lastBedId: lastOccupancyBedId }),
        status: row.status,
        financialStatus: row.financial_status,
        recordStatus: row.record_status,
        ...(row.admitted_at === null ? {} : { admittedAt: row.admitted_at }),
        ...(departure === undefined
          ? {}
          : {
              departedAt: departure.virtualTime,
              ...(departure.departureMethod === undefined ? {} : { departureMethod: departure.departureMethod }),
            }),
        ...(recordNumber === undefined ? {} : { recordNumber }),
        ...(archiveRow === undefined ? {} : { archivedAt: archiveRow.recorded_at, archivedDrgCode }),
        registeredAt: row.registered_at,
        depositFen,
        chargesFen,
        ...(outstandingFen === undefined ? {} : { outstandingFen }),
        versionId: this.fhir.read(context, 'Encounter', admissionId).meta!.versionId,
        ...(access === undefined
          ? {}
          : {
              careTeamAccess: {
                canWrite: access.canWrite,
                handoffReadonly: access.handoffReadonly,
                ...(access.readonlyUntil === undefined ? {} : { readonlyUntil: access.readonlyUntil }),
              },
            }),
      },
    })
  }

  detail(context: ActorContext, admissionId: string): z.infer<typeof inpatientDetailSchema> {
    this.assertReadRole(context, INPATIENT_READERS)
    return this.external.consistentRead(() =>
      this.detailUnchecked(context, admissionId, this.billing.readInpatientOutstandingFen(context, admissionId)),
    )
  }

  assertBedAvailableInWard(context: ActorContext, bedId: string, wardId: string): void {
    const bed = this.catalogRepository.findInpatientBed(context.workspaceId, context.epoch, bedId)
    if (bed === undefined || bed.ward_id !== wardId) {
      throw new InpatientError('INPATIENT_BED_INVALID', '床位不存在或不属于当前病区')
    }
    if (this.admissionRepo.isBedOccupied(context, bedId)) {
      throw new InpatientError('INPATIENT_BED_OCCUPIED', '床位已被占用')
    }
  }

  endOccupancy(context: ActorContext, admissionId: string, time: string): void {
    this.admissionRepo.endActiveOccupancy(context, admissionId, time)
  }

  startOccupancy(context: ActorContext, admissionId: string, bedId: string, time: string): void {
    this.admissionRepo.startOccupancy(context, uuidv7(), bedId, admissionId, time)
  }

  updateBedProjection(
    context: ActorContext,
    admissionId: string,
    bedId: string,
    version: string,
    time: string,
    organizationId?: string,
  ) {
    const existing = this.fhir.read(context, 'Encounter', admissionId)
    const locations = z.array(z.object({
      location: z.object({ reference: z.string() }),
      status: z.string(),
      period: z.object({ start: z.string(), end: z.string().optional() }),
    })).optional().parse(existing.location) ?? []
    return this.fhir.update(context, {
      ...existing,
      status: 'in-progress',
      ...(organizationId === undefined ? {} : { serviceProvider: { reference: `Organization/${organizationId}` } }),
      actualPeriod: existing.actualPeriod ?? { start: time },
      extension: [{
        url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/inpatient-administrative-status',
        valueCode: 'admitted',
      }],
      location: [
        ...locations.map(location =>
          location.status === 'active'
            ? { ...location, status: 'completed', period: { ...location.period, end: time } }
            : location,
        ),
        { location: { reference: `Location/${bedId}` }, status: 'active', period: { start: time } },
      ],
    }, version)
  }

  applyTransfer(
    context: ActorContext,
    admissionId: string,
    target: { readonly wardId: string; readonly organizationId: string; readonly bedId: string },
    expectedVersion: string,
    time: string,
  ) {
    this.assertNotArchived(context, admissionId)
    this.endOccupancy(context, admissionId, time)
    this.startOccupancy(context, admissionId, target.bedId, time)
    this.admissionRepo.updateAdmissionWard(context, admissionId, target.wardId, target.organizationId)
    return this.updateBedProjection(context, admissionId, target.bedId, expectedVersion, time, target.organizationId)
  }

  readBirthWeight(context: RepositoryContext, patientId: string): InpatientBirthWeightResult {
    return readInpatientBirthWeight(this.fhir, context, patientId)
  }

  readSurgeryCatalogProceduresAndMaterials(context: RepositoryContext): {
    readonly procedures: z.infer<typeof inpatientProcedureItemSchema>[]
    readonly materials: z.infer<typeof inpatientSurgeryCatalogSchema>['materials']
  } {
    const rows = this.catalogRepository.listInpatientSurgeryCatalog(context.workspaceId, context.epoch)
    const key = rows.map(row => `${row.kind}:${row.snapshot_json}`).join('\n')
    if (this.#surgeryCatalogCache?.key !== key) {
      const parsed = cachedSurgeryCatalogSchema.parse({
        procedures: rows.filter(row => row.kind === 'procedure').map(row => JSON.parse(row.snapshot_json)),
        materials: rows
          .filter(row => row.kind === 'material')
          .map(row => readMaterialSnapshot(JSON.parse(row.snapshot_json))),
      })
      this.#surgeryCatalogCache = { key, procedures: parsed.procedures, materials: parsed.materials }
    }
    return this.#surgeryCatalogCache
  }
}

export function readInpatientBirthWeight(
  fhir: FhirRepository,
  context: RepositoryContext,
  patientId: string,
): InpatientBirthWeightResult {
  const allResources: ReturnType<FhirRepository['search']>['resources'] = []
  const query = new URLSearchParams({ patient: `Patient/${patientId}`, _count: '100' })
  let cursor: string | undefined
  do {
    const page = fhir.search(context, 'Observation', query)
    allResources.push(...page.resources)
    cursor = page.nextCursor
    if (cursor !== undefined) query.set('_cursor', cursor)
  } while (cursor !== undefined)
  return parseInpatientBirthWeightObservations(allResources)
}
