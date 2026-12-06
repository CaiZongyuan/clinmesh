import type {
  InvestigationGenerationCapability,
} from '@clinmesh/contracts/his'
import type {
  administratorImagingPreparationSchema,
  ImagingCoverage,
  imagingPreparationBatchSchema,
} from '@clinmesh/contracts/imaging'
import type { advanceVirtualTimeResponseSchema } from '@clinmesh/contracts/inpatient'
import type {
  authoredCasePackPrepareRequestSchema,
  authoredCasePackSummarySchema,
  pciCaseSourcePrepareRequestSchema,
  pciCaseSourceSchema,
  startSyntheticInpatientCaseRequestSchema,
  startSyntheticInpatientCaseResultSchema,
} from '@clinmesh/contracts/inpatient-pci-data'
import type {
  administratorPathologyPreparationSchema,
  PathologyCoverage,
  PathologyExamCode,
  pathologyPreparationBatchSchema,
  PathologySourceProcedure,
} from '@clinmesh/contracts/pathology'
import type { referenceConceptSnapshotSchema } from '@clinmesh/contracts/reference-data'
import type {
  administratorCaseTruthSchema,
  InvestigationResultSnapshot,
  PatientPersonaContent,
  PatientPersonaJob,
  PatientPersonaRevision,
  patientPersonaRevisionListSchema,
  ScenarioGenerationJob,
  ScenarioGenerationRequest,
  startSyntheticCaseRequestSchema,
  SyntheticCaseInstance,
  SyntheticCaseRegistrationList,
  SyntheticPatientIdentity,
  syntheticPatientProfileDetailSchema,
  syntheticPatientProfileListSchema,
  SyntheticSourceHistoryGroupList,
  SyntheticSourceResourceDetail,
} from '@clinmesh/contracts/scenario'
import { z } from 'zod'
import type { JsonChatCompletionsProvider } from '../../infrastructure/ai/openai-chat-completions.ts'
import {
  createPortToken,
  defineDomainEvent,
  type ActorContext,
  type CommandExecutor,
  type CommandResponse,
  type CommandTransaction,
  type DomainEventBus,
  type OutboxHandlerInput,
  type OutboxHandlerResult,
} from '../../kernel/index.ts'
import type { CdsInpatientDataPort } from '../cds/ports.ts'
import type {
  ExaminationResult,
  ImagingResult,
  PathologyResult,
} from '../diagnostics/ports.ts'
import type {
  InstalledCasePackResolver,
  MaterializeCasePackRequest,
  MaterializedCasePackResult,
  ResolvedInstalledCasePack,
} from './application/case-pack-materializer-service.ts'
import {
  AuthoredCasePackCompileError,
  AuthoredCasePackError,
  ClinicalBenchmarkError,
  GoldenCaseCompileError,
  ImagingPreparationError,
  ImagingResultUnavailableError,
  InvestigationGenerationError,
  PathologyPreparationError,
  PathologyResultUnavailableError,
  PatientPersonaError,
  PatientPersonaLeakError,
  PciCaseSourceError,
  ScenarioDataError,
  ScenarioError,
  SyntheaIndexCaseError,
  SyntheaIndexCaseReferenceError,
  SyntheticCaseVisitError,
  VirtualPatientError,
  type ClinicalBenchmarkErrorCode,
  type ImagingPreparationErrorCode,
  type ImagingResultUnavailableReason,
  type InvestigationGenerationErrorCode,
  type PathologyPreparationErrorCode,
  type PathologyResultUnavailableReason,
  type PatientPersonaErrorCode,
  type ScenarioDataErrorCode,
  type ScenarioErrorCode,
  type SyntheticCaseVisitErrorCode,
  type VirtualPatientErrorCode,
} from './domain/errors.ts'

export {
  AuthoredCasePackCompileError,
  AuthoredCasePackError,
  ClinicalBenchmarkError,
  GoldenCaseCompileError,
  ImagingPreparationError,
  ImagingResultUnavailableError,
  InvestigationGenerationError,
  PathologyPreparationError,
  PathologyResultUnavailableError,
  PatientPersonaError,
  PatientPersonaLeakError,
  PciCaseSourceError,
  ScenarioDataError,
  ScenarioError,
  SyntheaIndexCaseError,
  SyntheaIndexCaseReferenceError,
  SyntheticCaseVisitError,
  VirtualPatientError,
  type ClinicalBenchmarkErrorCode,
  type ImagingPreparationErrorCode,
  type ImagingResultUnavailableReason,
  type InvestigationGenerationErrorCode,
  type PathologyPreparationErrorCode,
  type PathologyResultUnavailableReason,
  type PatientPersonaErrorCode,
  type ScenarioDataErrorCode,
  type ScenarioErrorCode,
  type SyntheticCaseVisitErrorCode,
  type VirtualPatientErrorCode,
  type InstalledCasePackResolver,
  type MaterializeCasePackRequest,
  type MaterializedCasePackResult,
  type ResolvedInstalledCasePack,
}

export interface ScenarioState {
  clinicalReview: null | Record<string, unknown>
  epoch: string
  initialStateHash: string
  kind: 'candidate' | 'density' | 'golden'
  scenarioId: string
  scenarioRunId: string
  seed: number
  status: 'active' | 'closed' | 'completed'
  virtualTime: string
  workspaceId: string
}

// ── Typed Domain Events ─────────────────────────────────────────────────────

export const scenarioEpochResetPayloadSchema = z.object({
  workspaceId: z.string().min(1),
  fromEpoch: z.string().min(1),
  toEpoch: z.string().min(1),
  scenarioRunId: z.string().min(1),
  scenarioId: z.string().min(1),
  clearPatientLibrary: z.boolean(),
}).strict()

export const scenarioInstalledPayloadSchema = z.object({
  workspaceId: z.string().min(1),
  fromEpoch: z.string().min(1),
  toEpoch: z.string().min(1),
  scenarioRunId: z.string().min(1),
  scenarioId: z.string().min(1),
  kind: z.enum(['candidate', 'density']),
}).strict()

export const syntheticCaseStartedPayloadSchema = z.object({
  workspaceId: z.string().min(1),
  epoch: z.string().min(1),
  syntheticCaseId: z.string().min(1),
  visitKind: z.enum(['outpatient', 'inpatient']),
  patientId: z.string().min(1),
  encounterId: z.string().min(1),
}).strict()

export type ScenarioEpochResetPayload = z.infer<typeof scenarioEpochResetPayloadSchema>
export type ScenarioInstalledPayload = z.infer<typeof scenarioInstalledPayloadSchema>
export type SyntheticCaseStartedPayload = z.infer<typeof syntheticCaseStartedPayloadSchema>

export const SCENARIO_EPOCH_RESET_EVENT = defineDomainEvent(
  'case-simulation.scenario.reset',
  scenarioEpochResetPayloadSchema,
  { producerModuleId: 'case-simulation' },
)

export const SCENARIO_INSTALLED_EVENT = defineDomainEvent(
  'case-simulation.scenario.installed',
  scenarioInstalledPayloadSchema,
  { producerModuleId: 'case-simulation' },
)

export const SYNTHETIC_CASE_STARTED_EVENT = defineDomainEvent(
  'case-simulation.synthetic-case.started',
  syntheticCaseStartedPayloadSchema,
  { producerModuleId: 'case-simulation' },
)

export const CASE_SIMULATION_DOMAIN_EVENTS = [
  SCENARIO_EPOCH_RESET_EVENT,
  SCENARIO_INSTALLED_EVENT,
  SYNTHETIC_CASE_STARTED_EVENT,
] as const

// ── Narrow Injected AI / Model Governance Port (bridged until M4b) ──────────

export interface CaseSimulationAiPort {
  readonly chatCompletions?: JsonChatCompletionsProvider | undefined
  readonly bindModel?: (
    workspaceId: string,
    taskId: string,
    requestedModel: string,
    signal?: AbortSignal,
  ) => Promise<string>
  readonly canResumeTask?: (workspaceId: string, taskId: string) => boolean
  readonly deferOutboxOnError?: (
    event: OutboxHandlerInput,
    error: unknown,
  ) => OutboxHandlerResult | undefined
  readonly automaticRetries?: (workspaceId: string) => boolean
  readonly isModelTaskOutcomeUnknown?: (error: unknown) => boolean
  readonly modelUsageControlFailure?: (error: unknown) => { readonly code: string } | undefined
  readonly contextStatus?: (context: ActorContext) => string
}

export interface DsapInpatientOrderFact {
  readonly id: string
  readonly kind: string
  readonly catalogItemId: string
  readonly display: string
  readonly signedAt: string
  readonly state: string
  readonly stoppedAt?: string | null | undefined
}

/**
 * Structural host interface for inpatient access inside L3 DSAP services so
 * `modules/case-simulation/` never imports the composition-root `InpatientService` facade.
 */
export interface DsapInpatientHost {
  readonly commands: CommandExecutor
  readonly cdsInpatientPort?: CdsInpatientDataPort | undefined
  readonly orders: {
    assertAdmitted(context: ActorContext, admissionId: string): unknown
    facts(context: ActorContext, admissionId: string): {
      readonly orders: readonly DsapInpatientOrderFact[]
    }
  }
  assertRole(context: ActorContext, roles: readonly string[]): void
  assertReadRole(context: ActorContext, roles: readonly string[]): void
  assertNotArchived(context: ActorContext, admissionId: string): void
  admissionBinding(context: ActorContext, admissionId: string): {
    readonly id: string
    readonly patientId: string
    readonly status: string
    readonly versionId?: string | undefined
  }
  readAdmissionBinding(context: ActorContext, admissionId: string): {
    readonly id: string
    readonly patientId: string
    readonly status: string
    readonly versionId?: string | undefined
  }
  virtualTime(context: ActorContext): string
}

/**
 * Structural outpatient context contract satisfied by L2 `OutpatientWorkflowContext`
 * and lightweight ephemeral DSAP exam harnesses.
 */
export interface DsapOutpatientContext {
  assertRole(context: ActorContext, roles: readonly string[]): void
  requireDoctorCase(context: ActorContext, caseId: string): void
  assertCaseResponsibility(context: ActorContext, caseId: string): void
  patientAllergyCodes(context: ActorContext, patientId: string): Set<string>
  virtualTime(context: ActorContext): string
}

// ── Public CaseSimulationPort ───────────────────────────────────────────────

export interface CaseSimulationPort {
  attachEventBus(eventBus: DomainEventBus): void
  detachEventBus(): void

  // Scenario lifecycle & virtual time
  ensureInitialEpoch(input: {
    epoch: string
    scenarioRunId: string
    workspaceId: string
  }): void
  currentScenario(context: ActorContext): ScenarioState
  virtualTime(context: Pick<ActorContext, 'workspaceId' | 'epoch' | 'scenarioRunId'>): string
  resetScenario(input: {
    clearPatientLibrary?: boolean | undefined
    context: ActorContext
    idempotencyKey: string
    scenarioRunId: string
  }): CommandResponse<ScenarioState>
  installScenario(input: {
    context: ActorContext
    idempotencyKey: string
    kind: 'candidate' | 'density'
  }): CommandResponse<ScenarioState>
  advanceVirtualTime(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof advanceVirtualTimeResponseSchema.shape.data>>

  // Authored Case Pack, PCI Case Source, Synthetic Patients & Case Truth
  preparePciCaseSource(
    context: ActorContext,
    input: z.infer<typeof pciCaseSourcePrepareRequestSchema>['input'],
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof pciCaseSourceSchema>>
  readAuthoredCasePack(context: ActorContext): z.infer<typeof authoredCasePackSummarySchema>
  prepareAuthoredCasePack(
    context: ActorContext,
    input: z.infer<typeof authoredCasePackPrepareRequestSchema>['input'],
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof authoredCasePackSummarySchema>>
  readGoldenCasePack(context: ActorContext): z.infer<typeof authoredCasePackSummarySchema>
  prepareGoldenCasePack(
    context: ActorContext,
    input: z.infer<typeof authoredCasePackPrepareRequestSchema>['input'],
    idempotencyKey: string,
  ): CommandResponse<z.infer<typeof authoredCasePackSummarySchema>>
  materializeCasePack(input: {
    readonly context: ActorContext
    readonly request: MaterializeCasePackRequest
    readonly idempotencyKey: string
  }): Promise<CommandResponse<MaterializedCasePackResult>>
  listSyntheticPatients(
    context: ActorContext,
    input: { page: number; pageSize: number; search?: string },
  ): z.infer<typeof syntheticPatientProfileListSchema>
  getSyntheticPatient(
    context: ActorContext,
    profileId: string,
  ): z.infer<typeof syntheticPatientProfileDetailSchema>
  updateSyntheticPatient(input: {
    context: ActorContext
    expectedRevision: number
    idempotencyKey: string
    identity: SyntheticPatientIdentity
    profileId: string
  }): CommandResponse<z.infer<typeof syntheticPatientProfileDetailSchema>>
  getSyntheticCase(context: ActorContext, caseId: string): SyntheticCaseInstance
  listSyntheticCaseHistory(
    context: ActorContext,
    input: { caseId: string; page: number; pageSize: number },
  ): SyntheticSourceHistoryGroupList
  getSyntheticCaseHistoryDetail(
    context: ActorContext,
    caseId: string,
    sourceReference: string,
  ): SyntheticSourceResourceDetail
  getAdministratorCaseTruth(
    context: ActorContext,
    caseId: string,
  ): z.infer<typeof administratorCaseTruthSchema>
  enqueueGeneration(input: {
    context: ActorContext
    idempotencyKey: string
    request: ScenarioGenerationRequest
  }): Promise<CommandResponse<ScenarioGenerationJob>>
  getGenerationJob(context: ActorContext, jobId: string): ScenarioGenerationJob
  processNextGenerationJob(signal?: AbortSignal): Promise<ScenarioGenerationJob | undefined>

  // Patient Persona
  enqueuePersona(input: {
    caseId: string
    context: ActorContext
    idempotencyKey: string
  }): Promise<CommandResponse<PatientPersonaJob>>
  getPersonaJob(context: ActorContext, jobId: string): PatientPersonaJob
  listPersonaRevisions(
    context: ActorContext,
    caseId: string,
  ): z.infer<typeof patientPersonaRevisionListSchema>
  selectPersonaRevision(input: {
    personaRevision: number
    caseId: string
    context: ActorContext
    expectedCaseRevision: number
    idempotencyKey: string
  }): CommandResponse<SyntheticCaseInstance>
  createPersonaRevisionFromEdit(input: {
    caseId: string
    content: PatientPersonaContent
    context: ActorContext
    forceDiagnosisLeakOverride: boolean
    idempotencyKey: string
  }): CommandResponse<PatientPersonaRevision>
  processNextPersonaJob(signal?: AbortSignal): Promise<PatientPersonaJob | undefined>
  listActivePersonaJobIds(workspaceId: string): readonly string[]

  // Synthetic Case Registration & Visit Materialization
  listReadyForRegistration(input: {
    context: ActorContext
    page: number
    pageSize: number
    search?: string
  }): SyntheticCaseRegistrationList
  startOutpatientVisit(input: {
    caseId: string
    context: ActorContext
    idempotencyKey: string
    request: z.infer<typeof startSyntheticCaseRequestSchema>
  }): CommandResponse<{
    encounterId: string
    outpatientCaseId: string
    patientId: string
    queueTaskId: string
    registrationId: string
    status: 'awaiting-triage'
    syntheticCaseId: string
  }>
  startInpatientVisit(input: {
    caseId: string
    context: ActorContext
    idempotencyKey: string
    request: z.infer<typeof startSyntheticInpatientCaseRequestSchema>
  }): CommandResponse<z.infer<typeof startSyntheticInpatientCaseResultSchema>>
  replayInpatientCases(input: {
    fromContext: ActorContext
    toContext: ActorContext
    transaction: CommandTransaction
  }): void

  // Imaging & Pathology Preparations
  prepareImagingBatch(input: {
    caseIds?: string[] | undefined
    context: ActorContext
    idempotencyKey: string
  }): Promise<CommandResponse<z.infer<typeof imagingPreparationBatchSchema>>>
  imagingCoverage(context: ActorContext): Promise<ImagingCoverage>
  getImagingCasePreparation(
    context: ActorContext,
    caseId: string,
  ): z.infer<typeof administratorImagingPreparationSchema>
  preparePathologyBatch(input: {
    caseIds?: string[] | undefined
    context: ActorContext
    idempotencyKey: string
  }): Promise<CommandResponse<z.infer<typeof pathologyPreparationBatchSchema>>>
  pathologyCoverage(context: ActorContext): Promise<PathologyCoverage>
  getPathologyCasePreparation(
    context: ActorContext,
    caseId: string,
  ): z.infer<typeof administratorPathologyPreparationSchema>
  pathologyOffering(
    context: Pick<ActorContext, 'epoch' | 'workspaceId'>,
    visit: { encounterId: string } | { outpatientCaseId: string },
  ): Promise<{
    readyExamCodes: Set<PathologyExamCode>
    sourceProcedures: Map<PathologyExamCode, PathologySourceProcedure[]>
  }>

  // Simulator Result Resolvers (consumed by outbox handlers & diagnostics external resolvers)
  generationCapabilityForCase(
    workspaceId: string,
    epoch: string,
    outpatientCaseId: string,
    concept: z.infer<typeof referenceConceptSnapshotSchema>,
  ): InvestigationGenerationCapability
  resolveLaboratoryRequest(
    workspaceId: string,
    epoch: string,
    requestId: string,
    signal?: AbortSignal,
    generationAttempt?: number,
  ): Promise<InvestigationResultSnapshot | undefined>
  resolveExaminationRequest(
    workspaceId: string,
    epoch: string,
    requestId: string,
  ): ExaminationResult
  resolveImagingRequest(
    workspaceId: string,
    epoch: string,
    requestId: string,
  ): Promise<ImagingResult>
  resolveImagingCorrection(
    workspaceId: string,
    epoch: string,
    requestId: string,
    reportRevision: number,
  ): Promise<ImagingResult>
  imagingStudyAvailable(
    workspaceId: string,
    epoch: string,
    requestId: string,
  ): Promise<boolean>
  resolvePathologyRequest(
    workspaceId: string,
    epoch: string,
    requestId: string,
  ): Promise<PathologyResult>
  resolvePathologyCorrection(
    workspaceId: string,
    epoch: string,
    requestId: string,
    reportRevision: number,
  ): Promise<PathologyResult>
  pathologyStudyAvailable(
    workspaceId: string,
    epoch: string,
    requestId: string,
  ): Promise<boolean>
}

export const CASE_SIMULATION_PORT = createPortToken<CaseSimulationPort>('case-simulation.service', {
  owner: 'case-simulation',
  description: 'L3 Case Simulation: Scenario lifecycle, GoldenCaseCompiler, Authored Case Packs, Synthetic Patients/Cases, Patient Personas, Imaging/Pathology Preparations, and Simulator Result Resolvers',
})
