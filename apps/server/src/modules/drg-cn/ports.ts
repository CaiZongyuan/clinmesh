import type { DrgGroupingResult, DrgRules } from '@clinmesh/contracts/drg'
import type { inpatientOrderIssueInputSchema } from '@clinmesh/contracts/inpatient-clinical'
import type { InpatientDrgPregroupResult } from '@clinmesh/contracts/inpatient-drg'
import type {
  inpatientDrgAgentSchema,
  inpatientDrgAgentPlanSchema,
  inpatientIntraoperativePlanSchema,
  inpatientIntraoperativeReviewSchema,
} from '@clinmesh/contracts/inpatient-drg-agent'
import type { inpatientDrgExplanationSchema } from '@clinmesh/contracts/inpatient-drg-explanation'
import type {
  inpatientDrgFollowupSchema,
  InpatientDrgFollowupTask,
} from '@clinmesh/contracts/inpatient-drg-followup'
import type {
  inpatientDrgPayerReviewPreviewSchema,
  InpatientDrgPayerReviewList,
} from '@clinmesh/contracts/inpatient-drg-payer'
import type {
  InpatientDrgRecordChecks,
  inpatientDrgReviewSchema,
} from '@clinmesh/contracts/inpatient-drg-review'
import type {
  InpatientDrgSimulation,
  InpatientDrgSimulationInput,
  InpatientMaterialReservationList,
} from '@clinmesh/contracts/inpatient-drg-simulation'
import type {
  inpatientRecordSchema,
  inpatientRecordSnapshotSchema,
} from '@clinmesh/contracts/inpatient-record'
import type { InpatientPciSelection } from '@clinmesh/contracts/inpatient-pci-selection'
import type { ModelUsageContext } from '@clinmesh/contracts/model-usage'
import type { z } from 'zod'
import {
  createPortToken,
  type ActorContext,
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
  DrgMaterialEstimateReadPort,
  InpatientDiagnosisRecord,
  InpatientSurgeryCatalogView,
  InpatientSurgeryView,
} from '../billing/ports.ts'

export type DrgCnErrorStatus = 400 | 403 | 404 | 409 | 503

export class DrgCnError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: DrgCnErrorStatus = 409,
    readonly reason?: string,
  ) {
    super(message)
    this.name = 'DrgCnError'
  }
}

export type InpatientRecordSnapshot = z.infer<typeof inpatientRecordSnapshotSchema>
export type InpatientRecordView = z.infer<typeof inpatientRecordSchema>
export type InpatientDrgAgentView = z.infer<typeof inpatientDrgAgentSchema>
export type InpatientDrgAgentPlan = z.infer<typeof inpatientDrgAgentPlanSchema>
export type InpatientDrgReviewView = z.infer<typeof inpatientDrgReviewSchema>
export type InpatientDrgExplanationView = z.infer<typeof inpatientDrgExplanationSchema>
export type InpatientDrgFollowupView = z.infer<typeof inpatientDrgFollowupSchema>
export type InpatientDrgPayerReviewPreview = z.infer<typeof inpatientDrgPayerReviewPreviewSchema>

export interface DrgAdmissionBinding extends BillingAdmissionBinding {
  readonly admittedAt: string | null
}

export interface DrgRecordArchiveRow {
  readonly drg_result_json: string | null
  readonly sources_hash: string
  readonly snapshot_json: string
}

export interface DrgRecordRevisionRow {
  readonly revision: number
  readonly snapshot_json: string
}

export interface DrgPatientDemographics {
  readonly patientVersion: string
  readonly gender: string | undefined
  readonly birthDate: string
  readonly birthWeightGrams: number | null
  readonly birthWeightObservations: Array<{ readonly id: string; readonly version: string }>
}

export interface DrgSimulationDependencyFacts {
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

export interface DrgInpatientContextPort {
  assertRole(context: ActorContext, roles: readonly string[]): void
  assertReadRole(context: ActorContext, roles: readonly string[]): void
  assertNotArchived(context: ActorContext, admissionId: string): void
  assertAdmitted(context: ActorContext, admissionId: string): DrgAdmissionBinding
  admissionBinding(context: ActorContext, admissionId: string): DrgAdmissionBinding
  readAdmissionBinding(context: ActorContext, admissionId: string): DrgAdmissionBinding
  readAdmissionRecordStatus(context: RepositoryContext, admissionId: string): string | undefined
  virtualTime(context: ActorContext): string
  readEncounterVersion(context: RepositoryContext, admissionId: string): string
  readRecord(context: ActorContext, admissionId: string): InpatientRecordView
  readLatestRecordArchive(context: RepositoryContext, admissionId: string): DrgRecordArchiveRow | undefined
  readLatestRecordRevision(context: RepositoryContext, admissionId: string): DrgRecordRevisionRow | undefined
  readOrderFacts(context: ActorContext, admissionId: string): BillingInpatientOrderFacts
  readOrderChargeFacts(context: RepositoryContext, admissionId: string): BillingInpatientChargeFacts
  readOrderDiagnosis(context: ActorContext, admissionId: string): InpatientDiagnosisRecord
  readSurgery(context: ActorContext, admissionId: string): InpatientSurgeryView
  readSurgeryCatalog(context: ActorContext): InpatientSurgeryCatalogView
  readExecutedSurgeries(context: ActorContext, admissionId: string): InpatientSurgeryView['executions']
  readSurgeryExecutionFacts(
    context: RepositoryContext,
    admissionId: string,
    status: 'completed' | 'in-progress',
  ): InpatientSurgeryView['executions']
  readPatientDemographics(context: ActorContext, patientId: string): DrgPatientDemographics
  readActiveDeparture(
    context: ActorContext,
    admissionId: string,
  ): { readonly virtualTime: string; readonly departureMethod: string } | undefined
  readSimulationDependencyFacts(context: ActorContext, admissionId: string): DrgSimulationDependencyFacts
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
}

export interface DrgRuntimeContextPort {
  transaction<T>(work: () => T): T
  hasPendingModelTaskStep(workspaceId: string, epoch: string, taskId: string): boolean
  requeueOrEnqueueOutbox(input: {
    readonly context: ActorContext
    readonly kind: 'inpatient.drg.followup' | 'inpatient.drg.agent.analyze'
    readonly dedupKey: string
    readonly payload: Record<string, unknown>
    readonly transaction?: CommandTransaction
  }): void
  requeueOutboxIfTerminal(input: {
    readonly workspaceId: string
    readonly epoch: string
    readonly kind: 'inpatient.drg.agent.analyze'
    readonly dedupKey: string
  }): void
}

export interface DrgJsonChatCompletionsProvider {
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

export interface DrgModelExecutionOptions {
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
  readonly provider?: DrgJsonChatCompletionsProvider | undefined
  readonly model?: string | undefined
  readonly signal: AbortSignal
}

export interface DrgAuxiliaryTaskPort {
  readIntraoperativeReview(
    context: ActorContext,
    admissionId: string,
  ): {
    readonly intraoperativePlans: z.infer<typeof inpatientIntraoperativePlanSchema>[]
    readonly intraoperativeReviews: z.infer<typeof inpatientIntraoperativeReviewSchema>[]
  }
  refreshIntraoperativeReviews(workspaceId?: string, epoch?: string, preloadedTaskIds?: readonly string[]): void
  tryProcessDelegatedEvent(
    event: OutboxHandlerInput,
    options: DrgModelExecutionOptions,
  ): Promise<OutboxHandlerResult | undefined>
}

export interface DrgCnPort {
  readonly rules: DrgRules | null
  readonly materialEstimateReadPort: DrgMaterialEstimateReadPort

  // Core DRG pregrouping, simulation, reservations & payer review
  readPregroup(context: ActorContext, admissionId: string): InpatientDrgPregroupResult
  pregroup(context: ActorContext, admissionId: string): InpatientDrgPregroupResult
  readSimulation(
    context: ActorContext,
    admissionId: string,
    draft: InpatientDrgSimulationInput | undefined,
  ): InpatientDrgSimulation
  simulate(
    context: ActorContext,
    admissionId: string,
    draft: InpatientDrgSimulationInput | undefined,
  ): InpatientDrgSimulation
  assertOrderReview(
    context: ActorContext,
    admissionId: string,
    selection: z.infer<typeof inpatientOrderIssueInputSchema>['selection'],
    fingerprint: string,
  ): void
  freezeForArchive(recordRevision: number, snapshot: InpatientRecordSnapshot): string | null
  paymentReference(result: DrgGroupingResult): InpatientDrgSimulation['paymentReference']
  readReservations(context: ActorContext, admissionId: string): InpatientMaterialReservationList
  createReservation(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<InpatientMaterialReservationList>
  batchReservations(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<InpatientMaterialReservationList>
  releaseReservation(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<InpatientMaterialReservationList>
  readPayerReviewPreview(context: ActorContext, admissionId: string): InpatientDrgPayerReviewPreview
  payerReview(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<InpatientDrgPayerReviewList>
  readPayerReviews(context: ActorContext, admissionId: string): InpatientDrgPayerReviewList

  // Followup
  readFollowup(context: ActorContext, admissionId: string): InpatientDrgFollowupView
  startFollowup(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<InpatientDrgFollowupView>
  stopFollowup(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<InpatientDrgFollowupView>
  currentFollowup(taskId: string): {
    readonly task: InpatientDrgFollowupTask
    readonly context: ActorContext
    readonly simulation: InpatientDrgSimulation | null
    readonly errorCode: string | null
    readonly fingerprint: string
  }
  processFollowupEvent(event: OutboxHandlerInput): Promise<OutboxHandlerResult>

  // Postoperative review & record checks
  readReview(context: ActorContext, admissionId: string): InpatientDrgReviewView
  readRecordChecks(context: ActorContext, admissionId: string): InpatientDrgRecordChecks
  actReviewTodo(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<InpatientDrgReviewView>
  handoffReview(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<InpatientDrgReviewView>

  // Record check explanations
  readExplanation(context: ActorContext, admissionId: string): InpatientDrgExplanationView
  requestExplanation(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<InpatientDrgExplanationView>
  processExplanationEvent(
    event: OutboxHandlerInput,
    options: DrgModelExecutionOptions,
  ): Promise<OutboxHandlerResult>

  // Agent recommendations & plans
  readAgent(context: ActorContext, admissionId: string): InpatientDrgAgentView
  confirmAgentPlan(context: ActorContext, raw: unknown, idempotencyKey: string): CommandResponse<InpatientDrgAgentView>
  listAgentPlans(context: ActorContext, admissionId: string): InpatientDrgAgentPlan[]
  listAgentAnalyses(workspaceId: string, epoch: string, taskId: string): DrgAgentAnalysisRow[]
  processAgentEvent(
    event: OutboxHandlerInput,
    options: DrgModelExecutionOptions,
  ): Promise<OutboxHandlerResult>

  // Auxiliary inpatient DRG-linked analyses (surgery-request-reason & intraoperative-review)
  readFollowupState(context: ActorContext, admissionId: string): InpatientDrgFollowupView
  listActiveFollowupTaskIds(workspaceId?: string, epoch?: string): string[]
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

  // Lifecycle
  refreshPending(workspaceId?: string, epoch?: string): void
  refreshPendingReviews(workspaceId?: string, epoch?: string): void
  close(): void
}

export const DRG_CN_PORT = createPortToken<DrgCnPort>('drg-cn.port', { owner: 'drg-cn' })
