import type { doctorInpatientHistoryRecordSchema } from '@clinmesh/contracts/agent'
import type {
  inpatientCatalogSchema,
  inpatientCommandResponseSchema,
  inpatientDetailSchema,
  inpatientListSchema,
  inpatientReferralListSchema,
  inpatientReferralResponseSchema,
  inpatientRegistrationInputSchema,
  inpatientSwapResponseSchema,
  advanceVirtualTimeResponseSchema,
} from '@clinmesh/contracts/inpatient'
import type {
  inpatientCatalogSearchSchema,
  inpatientDiagnosisSchema,
  inpatientFullClinicalResponseSchema,
} from '@clinmesh/contracts/inpatient-clinical'
import type {
  InpatientMonitoringBundle,
  InpatientWardMonitoringOverview,
} from '@clinmesh/contracts/inpatient-monitoring'
import type {
  inpatientDischargeEventsSchema,
  inpatientDischargeResponseSchema,
  inpatientSettlementPreviewSchema,
  inpatientSettlementResponseSchema,
} from '@clinmesh/contracts/inpatient-discharge'
import type {
  inpatientIntraoperativePlanSchema,
  inpatientIntraoperativeReviewSchema,
} from '@clinmesh/contracts/inpatient-drg-agent'
import type {
  inpatientDrgFollowupSchema,
  InpatientDrgFollowupTask,
} from '@clinmesh/contracts/inpatient-drg-followup'
import type { InpatientDrgSimulation } from '@clinmesh/contracts/inpatient-drg-simulation'
import type {
  inpatientPciDataPackageSchema,
  inpatientPciDataSchema,
} from '@clinmesh/contracts/inpatient-pci-data'
import type {
  InpatientPciSelection,
  inpatientPciSelectionConfirmationSchema,
  inpatientPciSelectionDraftSchema,
  pciSelectionEvidenceSchema,
} from '@clinmesh/contracts/inpatient-pci-selection'
import type {
  inpatientRecordSchema,
  inpatientRecordSnapshotSchema,
} from '@clinmesh/contracts/inpatient-record'
import type {
  inpatientSurgeryCatalogSchema,
  inpatientSurgeryCompletionPreviewSchema,
  inpatientSurgeryExecutionSchema,
  inpatientSurgeryRequestReasonSchema,
  inpatientSurgerySchema,
} from '@clinmesh/contracts/inpatient-surgery'
import type {
  inpatientIncomingTransfersSchema,
  inpatientTransferCatalogSchema,
  inpatientTransfersSchema,
} from '@clinmesh/contracts/inpatient-transfer'
import type { ModelUsageContext } from '@clinmesh/contracts/model-usage'
import { z } from 'zod'
import {
  createPortToken,
  defineDomainEvent,
  type ActorContext,
  type CommandEffect,
  type CommandResponse,
  type CommandTransaction,
  type DomainEventBus,
  type OutboxHandlerInput,
  type OutboxHandlerResult,
  type RepositoryContext,
} from '../../kernel/index.ts'
import type { DrgAgentAnalysisRow, DrgAgentAnalysisStatus } from '../billing/ports.ts'
import { InpatientError, type InpatientErrorStatus } from './domain/inpatient-error.ts'
import type { InpatientAdmissionBinding, InpatientAdmissionRow } from './domain/inpatient-rules.ts'

export {
  InpatientError,
  type InpatientErrorStatus,
  type InpatientAdmissionBinding,
  type InpatientAdmissionRow,
}

// ── Typed Domain Events (5 Inpatient Events) ────────────────────────────────

export const inpatientAdmissionCreatedPayloadSchema = z.object({
  admissionId: z.string().min(1),
  patientId: z.string().min(1),
  inpatientNumber: z.string().min(1),
  wardId: z.string().min(1),
  organizationId: z.string().min(1),
  admissionRoute: z.enum(['direct', 'outpatient', 'transfer']),
  referralId: z.string().min(1).nullable(),
  registeredAt: z.iso.datetime({ offset: true }),
}).strict()

export const inpatientTransferCompletedPayloadSchema = z.object({
  transferId: z.string().min(1),
  admissionId: z.string().min(1),
  sourceWardId: z.string().min(1),
  targetWardId: z.string().min(1),
  targetOrganizationId: z.string().min(1),
  bedId: z.string().min(1),
  receivedAt: z.iso.datetime({ offset: true }),
}).strict()

export const inpatientSurgeryCompletedPayloadSchema = z.object({
  admissionId: z.string().min(1),
  requestId: z.string().min(1),
  executionId: z.string().min(1),
  executionStage: z.enum(['primary', 'ad-hoc-pci']),
  procedureCode: z.string().min(1),
  procedureDisplay: z.string().min(1),
  completedAt: z.iso.datetime({ offset: true }),
}).strict()

export const inpatientDischargeSettledPayloadSchema = z.object({
  admissionId: z.string().min(1),
  settlementId: z.string().min(1),
  chargesFen: z.number().int().nonnegative(),
  depositFen: z.number().int().nonnegative(),
  balanceFen: z.number().int(),
  settledAt: z.iso.datetime({ offset: true }),
}).strict()

export const inpatientRecordArchivedPayloadSchema = z.object({
  admissionId: z.string().min(1),
  archiveId: z.string().min(1),
  revision: z.number().int().positive(),
  reviewId: z.string().min(1),
  sourcesHash: z.string().min(1),
  archivedAt: z.iso.datetime({ offset: true }),
  hasFrozenDrg: z.boolean(),
}).strict()

export type InpatientAdmissionCreatedPayload = z.infer<typeof inpatientAdmissionCreatedPayloadSchema>
export type InpatientTransferCompletedPayload = z.infer<typeof inpatientTransferCompletedPayloadSchema>
export type InpatientSurgeryCompletedPayload = z.infer<typeof inpatientSurgeryCompletedPayloadSchema>
export type InpatientDischargeSettledPayload = z.infer<typeof inpatientDischargeSettledPayloadSchema>
export type InpatientRecordArchivedPayload = z.infer<typeof inpatientRecordArchivedPayloadSchema>

export const INPATIENT_ADMISSION_CREATED_EVENT = defineDomainEvent(
  'inpatient.admission.created',
  inpatientAdmissionCreatedPayloadSchema,
  { producerModuleId: 'inpatient' },
)

export const INPATIENT_TRANSFER_COMPLETED_EVENT = defineDomainEvent(
  'inpatient.transfer.completed',
  inpatientTransferCompletedPayloadSchema,
  { producerModuleId: 'inpatient' },
)

export const INPATIENT_SURGERY_COMPLETED_EVENT = defineDomainEvent(
  'inpatient.surgery.completed',
  inpatientSurgeryCompletedPayloadSchema,
  { producerModuleId: 'inpatient' },
)

export const INPATIENT_DISCHARGE_SETTLED_EVENT = defineDomainEvent(
  'inpatient.discharge.settled',
  inpatientDischargeSettledPayloadSchema,
  { producerModuleId: 'inpatient' },
)

export const INPATIENT_RECORD_ARCHIVED_EVENT = defineDomainEvent(
  'inpatient.record.archived',
  inpatientRecordArchivedPayloadSchema,
  { producerModuleId: 'inpatient' },
)

export const INPATIENT_DOMAIN_EVENTS = [
  INPATIENT_ADMISSION_CREATED_EVENT,
  INPATIENT_TRANSFER_COMPLETED_EVENT,
  INPATIENT_SURGERY_COMPLETED_EVENT,
  INPATIENT_DISCHARGE_SETTLED_EVENT,
  INPATIENT_RECORD_ARCHIVED_EVENT,
] as const

// ── Narrow External & Optional DRG Ports ────────────────────────────────────

export interface InpatientPciSelectionEvidenceItem {
  readonly category: 'guidewire' | 'guiding-catheter' | 'balloon' | 'stent'
  readonly materialId: string
  readonly materialVersion: number
  readonly evidence: z.infer<typeof pciSelectionEvidenceSchema>
}

export interface InpatientPciSelectionEvidenceData {
  readonly evidencePackage: {
    readonly id: string
    readonly version: string
    readonly synthetic: true
    readonly limitation: string
  }
  readonly evidence: readonly InpatientPciSelectionEvidenceItem[]
  readonly alternatives: readonly InpatientPciSelectionEvidenceItem[]
  readonly equivalentGroups: ReadonlyArray<{
    readonly id: string
    readonly category: string
    readonly specification: string
    readonly unit: string
    readonly members: ReadonlyArray<{ readonly materialId: string; readonly version: number }>
  }>
}

export interface InpatientExternalContextPort {
  assertWorkspaceActive(context: ActorContext): void
  assertWorkspaceCurrent(context: ActorContext): void
  virtualTime(context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>): string
  advanceVirtualTimeClock(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    targetIso: string,
    changed: boolean,
  ): number
  findSyntheticCaseMaterializationIds(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
    sourceEncounterId?: string,
  ): string[]
  consistentRead<T>(work: () => T): T
  runTransaction<T>(work: () => T): T
  runImmediateTransaction<T>(work: () => T): T
  inTransaction(): boolean
  enqueueOutboxInCurrentTransaction(
    context: ActorContext,
    event: {
      readonly kind: string
      readonly dedupKey: string
      readonly payload: Record<string, unknown>
    },
  ): void
  resolvePractitionerRoleDisplayName(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    practitionerRoleId: string,
  ): string | undefined
  resolveActorDisplayName(actorId: string): string | undefined
  readonly pciDataPackage: z.infer<typeof inpatientPciDataPackageSchema>
  readonly pciSelectionEvidence: InpatientPciSelectionEvidenceData
}

/**
 * Optional bridge to `drg-cn` (attached ONLY when `drg-cn` is enabled in ModuleHost).
 * `inpatient` has ZERO static import of `modules/drg-cn` and runs cleanly when `drg-cn` is disabled.
 */
export interface InpatientDrgBridgePort {
  freezeForArchive(
    recordRevision: number,
    snapshot: z.infer<typeof inpatientRecordSnapshotSchema>,
  ): string | null
  readFollowupState(context: ActorContext, admissionId: string): z.infer<typeof inpatientDrgFollowupSchema>
  currentFollowup(taskId: string): {
    readonly task: InpatientDrgFollowupTask
    readonly context: ActorContext
    readonly simulation: InpatientDrgSimulation | null
    readonly errorCode: string | null
    readonly fingerprint: string
  }
  listActiveFollowupTaskIds(workspaceId?: string, epoch?: string): string[]
  listAgentAnalyses(workspaceId: string, epoch: string, taskId: string): DrgAgentAnalysisRow[]
  findAuxiliaryAnalysis(
    workspaceId: string,
    epoch: string,
    taskId: string,
    analysisId: string,
  ): DrgAgentAnalysisRow | undefined
  listAuxiliaryAnalysesByKind(
    context: RepositoryContext,
    admissionId: string,
    kind: 'intraoperative-review' | 'surgery-request-reason',
  ): DrgAgentAnalysisRow[]
  findLatestSurgeryRequestReasonTaskId(
    context: RepositoryContext,
    admissionId: string,
    actorId: string,
    practitionerRoleId: string | undefined,
  ): string | undefined
  ownsAuxiliaryAnalysisTask(
    workspaceId: string,
    epoch: string,
    taskId: string,
    kind: 'intraoperative-review' | 'surgery-request-reason',
  ): boolean
  hasIntraoperativeReviewForMaterialUse(
    context: RepositoryContext,
    admissionId: string,
    materialUseId: string,
  ): boolean
  insertAuxiliaryAnalysis(input: {
    workspaceId: string
    epoch: string
    analysisId: string
    taskId: string
    admissionId: string
    revision: number
    taskVersion: number
    basisFingerprint: string
    stage: 'preoperative' | 'intraoperative' | 'postoperative'
    inputJson: string
    createdAt: string
  }): void
  updateAuxiliaryAnalysis(input: {
    workspaceId: string
    epoch: string
    analysisId: string
    status: DrgAgentAnalysisStatus
    errorCode: string | null
    resultJson: string | null
  }): void
}

export interface InpatientJsonChatCompletionsProvider {
  readonly supportsUsageAccounting?: boolean | undefined
  completeJson(input: {
    readonly model: string
    readonly schemaName: string
    readonly jsonSchema: Record<string, unknown>
    readonly systemPrompt: string
    readonly userPayload: unknown
    readonly usageContext: ModelUsageContext
    readonly signal: AbortSignal
    readonly maxAttempts?: 1 | 2
    readonly onBeforeRequest?: () => void
    readonly validate?: (raw: unknown) => boolean
  }): Promise<{ readonly content: string }>
}

export interface InpatientModelExecutionOptions {
  readonly bindModel: (
    workspaceId: string,
    taskId: string,
    requestedModel: string,
    signal: AbortSignal,
  ) => Promise<string>
  readonly deferOnError: (
    event: OutboxHandlerInput,
    error: unknown,
    waitUntil?: 'runtime-restart',
  ) => OutboxHandlerResult | undefined
  readonly createMeteringUnavailableError: () => Error
  readonly isOutcomeUnknown: (error: unknown) => boolean
  readonly usageControlFailure: (error: unknown) => { readonly code: string } | undefined
  readonly isWorkspaceContextError: (error: unknown) => boolean
  readonly provider?: InpatientJsonChatCompletionsProvider | undefined
  readonly model?: string | undefined
  readonly signal: AbortSignal
}

// ── Public InpatientPort ────────────────────────────────────────────────────

export interface InpatientPort {
  attachEventBus(eventBus: DomainEventBus): void
  detachEventBus(): void
  attachDrgBridge(bridge: InpatientDrgBridgePort | undefined): void
  readonly drgEnabled: boolean

  // Access control, context, and cross-module binding helpers
  assertRole(context: ActorContext, roles: readonly string[]): void
  assertReadRole(context: ActorContext, roles: readonly string[]): void
  assertNotArchived(context: ActorContext, admissionId: string): void
  admissionBinding(context: ActorContext, admissionId: string): InpatientAdmissionBinding
  readAdmissionBinding(context: ActorContext, admissionId: string): InpatientAdmissionBinding
  virtualTime(context: ActorContext): string
  readDiagnosis(context: ActorContext, admissionId: string): z.infer<typeof inpatientDiagnosisSchema>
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
  ): void
  confirmDiagnosis(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientFullClinicalResponseSchema.shape.data>>

  // Admissions, Referrals, Beds, Catalog & Virtual Time
  list(context: ActorContext): z.infer<typeof inpatientListSchema>
  detail(context: ActorContext, admissionId: string): z.infer<typeof inpatientDetailSchema>
  catalog(context: ActorContext): z.infer<typeof inpatientCatalogSchema>
  searchCatalog(context: ActorContext, raw: unknown): z.infer<typeof inpatientCatalogSearchSchema>
  referrals(context: ActorContext): z.infer<typeof inpatientReferralListSchema>
  issueReferral(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientReferralResponseSchema.shape.data>>
  register(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientCommandResponseSchema.shape.data>>
  applyRegister(
    transaction: CommandTransaction,
    context: ActorContext,
    input: z.infer<typeof inpatientRegistrationInputSchema>,
    admissionId?: string,
  ): { data: z.infer<typeof inpatientDetailSchema>; effects: CommandEffect[] }
  assignBed(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
    action: 'receive' | 'move-bed',
  ): CommandResponse<z.infer<typeof inpatientDetailSchema>>
  swapBeds(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientSwapResponseSchema.shape.data>>
  advanceTime(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof advanceVirtualTimeResponseSchema.shape.data>>

  // Transfers
  transferCatalog(context: ActorContext): z.infer<typeof inpatientTransferCatalogSchema>
  readTransfers(context: ActorContext, admissionId: string): z.infer<typeof inpatientTransfersSchema>
  incomingTransfers(context: ActorContext): z.infer<typeof inpatientIncomingTransfersSchema>
  requestTransfer(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientTransfersSchema>>
  actionTransfer(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
    action: 'handover' | 'receive' | 'cancel',
  ): CommandResponse<z.infer<typeof inpatientTransfersSchema>>

  // Surgery & PCI
  surgeryCatalog(context: ActorContext): z.infer<typeof inpatientSurgeryCatalogSchema>
  readSurgery(context: ActorContext, admissionId: string): z.infer<typeof inpatientSurgerySchema>
  executedSurgeries(
    context: ActorContext,
    admissionId: string,
  ): Array<z.infer<typeof inpatientSurgeryExecutionSchema>>
  surgeryExecutionFacts(
    context: RepositoryContext,
    admissionId: string,
    status: 'in-progress' | 'completed',
  ): Array<z.infer<typeof inpatientSurgeryExecutionSchema>>
  assertSurgeryExecution(context: ActorContext, admissionId: string, executionId: string): void
  requestSurgery(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientSurgerySchema>>
  confirmSurgeryConsent(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientSurgerySchema>>
  prepareSurgery(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
    action: 'check-preop' | 'cancel',
  ): CommandResponse<z.infer<typeof inpatientSurgerySchema>>
  convertSurgeryToPci(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientSurgerySchema>>
  finalizeSurgeryStandby(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientSurgerySchema>>
  executeSurgery(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientSurgerySchema>>
  startSurgery(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientSurgerySchema>>
  recordSurgeryMaterial(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientSurgerySchema>>
  recordSurgeryMedication(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientSurgerySchema>>
  supplementSurgeryMaterial(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientSurgerySchema>>
  correctSurgeryMaterial(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientSurgerySchema>>
  previewSurgeryCompletion(
    context: ActorContext,
    raw: unknown,
  ): z.infer<typeof inpatientSurgeryCompletionPreviewSchema>
  completeSurgery(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientSurgerySchema>>
  readSurgeryRequestReason(
    context: ActorContext,
    admissionId: string,
  ): z.infer<typeof inpatientSurgeryRequestReasonSchema>
  requestSurgeryRequestReason(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientSurgeryRequestReasonSchema>>
  ownsSurgeryRequestReasonTask(workspaceId: string, epoch: string, taskId: string): boolean
  processSurgeryRequestReasonEvent(
    event: OutboxHandlerInput,
    options: InpatientModelExecutionOptions,
  ): Promise<OutboxHandlerResult>

  // PCI Data & Selection & Intraoperative Review
  readPciData(context: ActorContext): z.infer<typeof inpatientPciDataSchema>
  preparePciData(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientPciDataSchema>>
  readPciSelection(
    context: ActorContext,
    admissionId: string,
    requestId?: string,
    source?: 'current' | 'confirmation',
  ): InpatientPciSelection
  listPciSelectionDrafts(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): Array<z.infer<typeof inpatientPciSelectionDraftSchema>>
  preparePendingPciSelections(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): void
  savePciSelection(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<InpatientPciSelection>
  confirmPciSelection(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<InpatientPciSelection>
  confirmPciSelectionDraftInTransaction(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    materialIds: string[],
    effects: CommandEffect[],
  ): z.infer<typeof inpatientPciSelectionConfirmationSchema> | null
  readIntraoperativeReviews(
    context: ActorContext,
    admissionId: string,
  ): {
    readonly intraoperativePlans: z.infer<typeof inpatientIntraoperativePlanSchema>[]
    readonly intraoperativeReviews: z.infer<typeof inpatientIntraoperativeReviewSchema>[]
  }
  refreshPendingIntraoperativeReviews(workspaceId?: string, epoch?: string, preloadedTaskIds?: readonly string[]): void
  ownsIntraoperativeReviewTask(workspaceId: string, epoch: string, taskId: string): boolean
  processIntraoperativeReviewEvent(
    event: OutboxHandlerInput,
    options: InpatientModelExecutionOptions,
  ): Promise<OutboxHandlerResult>

  // Discharge & Settlement
  readDischarge(context: ActorContext, admissionId: string): z.infer<typeof inpatientDischargeEventsSchema>
  actionDischarge(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
    action: 'issue' | 'depart' | 'recall' | 'clear',
  ): CommandResponse<z.infer<typeof inpatientDischargeResponseSchema.shape.data>>
  previewDischargeSettlement(
    context: ActorContext,
    admissionId: string,
  ): z.infer<typeof inpatientSettlementPreviewSchema>
  dischargeSnapshot(
    context: ActorContext,
    admissionId: string,
  ): z.infer<typeof inpatientSettlementPreviewSchema>
  settleDischarge(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientSettlementResponseSchema.shape.data>>

  // Daily Care & Health Monitoring
  readMonitoring(context: ActorContext, admissionId: string): InpatientMonitoringBundle
  readWardMonitoringOverview(context: ActorContext, wardId?: string): InpatientWardMonitoringOverview
  recordFluidIo(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<InpatientMonitoringBundle>
  recordGlucose(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<InpatientMonitoringBundle>
  recordDailyCare(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<InpatientMonitoringBundle>

  // Medical Record Front Page & Archive
  readRecord(context: ActorContext, admissionId: string): z.infer<typeof inpatientRecordSchema>
  submitRecord(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientRecordSchema>>
  reviewRecord(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientRecordSchema>>
  archiveRecord(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof inpatientRecordSchema>>

  // Outpatient Cross-Module Read Helpers (wired into OutpatientExternalContextPort)
  isInpatientCase(context: RepositoryContext, caseId: string): boolean
  hasActiveInpatientWork(context: RepositoryContext): boolean
  hasActiveInpatientAdmission(context: RepositoryContext, patientId: string): boolean
  listInpatientHistoryItems(
    context: ActorContext,
    patientId: string,
  ): Array<{
    entryId: string
    clinicalDate: string
    source: 'local-completed'
    resourceType: string
    title: string
  }>
  readInpatientHistoryDetail(
    context: ActorContext,
    patientId: string,
    entryId: string,
  ): {
    source: 'local-completed'
    entryId: string
    clinicalDate: string
    title: string
    record: z.infer<typeof doctorInpatientHistoryRecordSchema>
  } | undefined
}

export const INPATIENT_PORT = createPortToken<InpatientPort>('inpatient.service', {
  owner: 'inpatient',
  description: 'Inpatient admissions, ward/bed occupancy, transfers, referrals, surgery/PCI, discharge/settlement, medical record review/archive, and outpatient inpatient-history projection',
})
