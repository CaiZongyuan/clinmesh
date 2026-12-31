import type { doctorInpatientHistoryRecordSchema } from '@clinmesh/contracts/agent'
import type { ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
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
import type { z } from 'zod'
import {
  createPortToken,
  type ActorContext,
  type CommandEffect,
  type CommandResponse,
  type CommandTransaction,
  type OutboxHandlerInput,
  type OutboxHandlerResult,
  type RepositoryContext,
} from '../../kernel/index.ts'
import type {
  BillingAdmissionBinding,
  BillingInpatientChargeFacts,
  BillingInpatientOrderFacts,
  DrgAgentAnalysisRow,
  DrgAgentAnalysisStatus,
  InpatientDiagnosisRecord,
  InpatientSurgeryCatalogView,
  InpatientSurgeryView,
} from '../billing/ports.ts'
import { InpatientError, type InpatientErrorStatus } from './domain/inpatient-error.ts'
import type { InpatientAdmissionBinding, InpatientAdmissionRow } from './domain/inpatient-rules.ts'

export {
  InpatientError,
  type InpatientErrorStatus,
  type InpatientAdmissionBinding,
  type InpatientAdmissionRow,
}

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
  processDrgAgentEvent?(
    event: OutboxHandlerInput,
    options: InpatientModelExecutionOptions,
  ): Promise<OutboxHandlerResult>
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

// ── Clinical Changeset Discharge Extension Point (Injected by L3 in link()) ──

export interface InpatientDischargeChangesetExtension {
  countUnsignedOrderDrafts(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): number
  onPatientDeparted(
    context: ActorContext,
    input: {
      readonly admissionId: string
      readonly departedAt: string
      readonly departureMethod?: string | undefined
    },
  ): void
}

// ── Public InpatientPort ────────────────────────────────────────────────────

export interface InpatientPort {
  attachDrgBridge(bridge: InpatientDrgBridgePort | undefined): void
  readonly drgEnabled: boolean
  setDischargeChangesetExtension?(extension: InpatientDischargeChangesetExtension | undefined): void

  // Access control, context, and cross-module binding helpers
  assertRole(context: ActorContext, roles: readonly string[]): void
  assertReadRole(context: ActorContext, roles: readonly string[]): void
  assertNotArchived(context: ActorContext, admissionId: string): void
  admissionBinding(
    context: ActorContext,
    admissionId: string,
    options?: { readonly allowCompletedContext?: boolean | undefined },
  ): InpatientAdmissionBinding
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
  ): CommandEffect[]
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

// ── Consumer-Defined Peer & Reverse Ports ───────────────────────────────────

export interface InpatientSimulationMaterializationPort {
  findSyntheticCaseMaterializationIds(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
    sourceEncounterId?: string,
  ): string[]
}

export interface InpatientScopeLookupPort {
  findAdmissionScope(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): { readonly organizationId: string; readonly wardId: string } | undefined
  findAdmissionPatientScope(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    admissionId: string,
  ): { readonly caseId: string; readonly encounterId: string; readonly patientId: string; readonly sourceCaseId: string | null } | undefined
  hasAdmissionForPatient(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    patientId: string,
  ): boolean
  listAdmissionIdsForScope(
    context: Pick<RepositoryContext, 'workspaceId' | 'epoch'>,
    scope?: { readonly organizationId: string; readonly wardId: string },
  ): string[]
}

export interface InpatientDrgAdmissionBinding extends BillingAdmissionBinding {
  readonly admittedAt: string | null
}

export interface InpatientDrgContextPort {
  assertRole(context: ActorContext, roles: readonly string[]): void
  assertReadRole(context: ActorContext, roles: readonly string[]): void
  assertNotArchived(context: ActorContext, admissionId: string): void
  assertAdmitted(context: ActorContext, admissionId: string): InpatientDrgAdmissionBinding
  admissionBinding(
    context: ActorContext,
    admissionId: string,
    options?: { readonly allowCompletedContext?: boolean | undefined },
  ): InpatientDrgAdmissionBinding
  readAdmissionBinding(context: ActorContext, admissionId: string): InpatientDrgAdmissionBinding
  readAdmissionRecordStatus(context: RepositoryContext, admissionId: string): string | undefined
  virtualTime(context: ActorContext): string
  readEncounterVersion(context: RepositoryContext, admissionId: string): string
  readRecord(context: ActorContext, admissionId: string): z.infer<typeof inpatientRecordSchema>
  readLatestRecordArchive(
    context: RepositoryContext,
    admissionId: string,
  ): { readonly drg_result_json: string | null; readonly sources_hash: string; readonly snapshot_json: string } | undefined
  readLatestRecordRevision(
    context: RepositoryContext,
    admissionId: string,
  ): { readonly revision: number; readonly snapshot_json: string } | undefined
  readOrderFacts(context: ActorContext, admissionId: string): BillingInpatientOrderFacts
  readOrderChargeFacts(context: ActorContext, admissionId: string): BillingInpatientChargeFacts
  readOrderDiagnosis(context: ActorContext, admissionId: string): InpatientDiagnosisRecord
  readSurgery(context: ActorContext, admissionId: string): InpatientSurgeryView
  readSurgeryCatalog(context: ActorContext): InpatientSurgeryCatalogView
  readExecutedSurgeries(context: ActorContext, admissionId: string): InpatientSurgeryView['executions']
  readSurgeryExecutionFacts(
    context: RepositoryContext,
    admissionId: string,
    status: 'completed' | 'in-progress',
  ): InpatientSurgeryView['executions']
  readPatientDemographics(
    context: ActorContext,
    patientId: string,
  ): {
    readonly patientVersion: string
    readonly gender: string | undefined
    readonly birthDate: string
    readonly birthWeightGrams: number | null
    readonly birthWeightObservations: Array<{ readonly id: string; readonly version: string }>
  }
  readActiveDeparture(
    context: ActorContext,
    admissionId: string,
  ): { readonly virtualTime: string; readonly departureMethod: string } | undefined
  readSimulationDependencyFacts(
    context: ActorContext,
    admissionId: string,
  ): {
    readonly encounterVersion: string
    readonly orders: Array<{ readonly order_id: string; readonly version: number; readonly state: string }>
    readonly executions: Array<{ readonly execution_id: string; readonly version: number; readonly status: string }>
    readonly requests: Array<{ readonly request_id: string; readonly version: number; readonly status: string }>
    readonly surgeryExecutions: Array<{ readonly execution_id: string }>
    readonly catalogPrices: {
      readonly medications: unknown
      readonly services: unknown
    }
  }
  readPciSelection(context: ActorContext, admissionId: string): InpatientPciSelection
  readPciSelectionRequestId(
    context: RepositoryContext,
    admissionId: string,
    selectionId: string,
    version: number,
  ): string | undefined
  listCompletedSurgeryAdmissions(
    workspaceId?: string,
    epoch?: string,
  ): Array<{ readonly workspaceId: string; readonly epoch: string; readonly admissionId: string }>
  readIntraoperativeReview(
    context: ActorContext,
    admissionId: string,
  ): {
    readonly intraoperativePlans: z.infer<typeof inpatientIntraoperativePlanSchema>[]
    readonly intraoperativeReviews: z.infer<typeof inpatientIntraoperativeReviewSchema>[]
  }
  refreshIntraoperativeReviews(workspaceId?: string, epoch?: string, preloadedTaskIds?: readonly string[]): void
}

export const INPATIENT_DRG_BRIDGE_PORT = createPortToken<InpatientDrgBridgePort>('inpatient.drg-bridge', {
  owner: 'inpatient',
  description: 'Optional DRG bridge port implemented by drg-cn when enabled',
})

export const INPATIENT_SIMULATION_MATERIALIZATION_PORT = createPortToken<InpatientSimulationMaterializationPort>(
  'inpatient.simulation-materialization',
  {
    owner: 'inpatient',
    description: 'Consumer-defined sandbox materialization lookup port implemented by case-simulation in sandbox world only',
  },
)

export const INPATIENT_DRG_CONTEXT_PORT = createPortToken<InpatientDrgContextPort>('inpatient.drg-context', {
  owner: 'inpatient',
  description: 'Read-only inpatient context & auxiliary review hooks consumed by drg-cn when enabled',
})

export const INPATIENT_SCOPE_LOOKUP_PORT = createPortToken<InpatientScopeLookupPort>('inpatient.scope-lookup', {
  owner: 'inpatient',
  description: 'Read-only inpatient admission scope lookups for agent-runtime patient scope guard',
})

export interface InpatientChangesetSignBaseline {
  readonly admissionId: string
  readonly encounterId: string
  readonly encounterVersion: string
  readonly patientId: string
  readonly status: InpatientAdmissionRow['status']
  readonly financialStatus: InpatientAdmissionRow['financial_status']
}

export interface InpatientChangesetExecutionResult {
  readonly catalogOperationId: string
  readonly commandOperation: string
  readonly data: Record<string, unknown>
  readonly effects: readonly CommandEffect[]
  readonly warnings: readonly string[]
  readonly updatedVersions: Readonly<Record<string, string>>
}

export interface InpatientChangesetExecutorPort {
  readInpatientSignBaseline(
    context: ActorContext,
    admissionId: string,
  ): InpatientChangesetSignBaseline
  executeInpatientDischargeGroup(input: {
    readonly context: ActorContext
    readonly admissionId: string
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly clinicalOverride?: ClinicalOverrideInput | undefined
    readonly draftingAgentActorIds?: readonly string[] | undefined
  }): InpatientChangesetExecutionResult
}

export const INPATIENT_CHANGESET_EXECUTOR_PORT = createPortToken<InpatientChangesetExecutorPort>(
  'inpatient.changeset-executor',
  {
    owner: 'inpatient',
    description: 'Internal changeset group executor for inpatient-discharge groups and inpatient baseline reads',
  },
)
