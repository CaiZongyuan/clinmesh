import type { CoronarySelection } from '@clinmesh/contracts/inpatient-pci-data'
import type {
  administratorImagingPreparationSchema,
  ImagingCoverage,
  imagingPreparationBatchSchema,
} from '@clinmesh/contracts/imaging'
import type { advanceVirtualTimeResponseSchema } from '@clinmesh/contracts/inpatient'
import type {
  authoredCasePackPrepareRequestSchema,
  goldenCasePackPrepareRequestSchema,
  authoredCasePackSummarySchema,
  inpatientMonitoringDemoPrepareRequestSchema,
  inpatientMonitoringDemoSummarySchema,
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
import type { z } from 'zod'
import type { JsonChatCompletionsProvider } from '../../infrastructure/ai/openai-chat-completions.ts'
import {
  createPortToken,
  type ActorContext,
  type CommandResponse,
  type CommandTransaction,
  type OutboxHandlerInput,
  type OutboxHandlerResult,
} from '../../kernel/index.ts'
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
  type ImagingPreparationErrorCode,
  type ImagingResultUnavailableReason,
  type InvestigationGenerationErrorCode,
  type PathologyPreparationErrorCode,
  type PathologyResultUnavailableReason,
  type PatientPersonaErrorCode,
  type ScenarioDataErrorCode,
  type ScenarioErrorCode,
  type SyntheticCaseVisitErrorCode,
} from './domain/errors.ts'

export {
  AuthoredCasePackCompileError,
  AuthoredCasePackError,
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
  type ImagingPreparationErrorCode,
  type ImagingResultUnavailableReason,
  type InvestigationGenerationErrorCode,
  type PathologyPreparationErrorCode,
  type PathologyResultUnavailableReason,
  type PatientPersonaErrorCode,
  type ScenarioDataErrorCode,
  type ScenarioErrorCode,
  type SyntheticCaseVisitErrorCode,
  type InstalledCasePackResolver,
  type MaterializeCasePackRequest,
  type MaterializedCasePackResult,
  type ResolvedInstalledCasePack,
}

export type ScenarioState = import('@clinmesh/contracts/his').ScenarioState

// ── Narrow Injected AI / Model Governance Port ──────────────────────────────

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

// ── Public CaseSimulationPort ───────────────────────────────────────────────

export type InvestigationOrderingCapability =
  | { readonly supported: true }
  | {
      readonly reason: 'agent-unavailable' | 'metadata-incomplete' | 'no-case-source'
      readonly supported: false
    }

export interface CaseSimulationPort {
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
  prepareInpatientMonitoringDemo?(
    context: ActorContext,
    input: z.infer<typeof inpatientMonitoringDemoPrepareRequestSchema>['input'],
    idempotencyKey: string,
  ): Promise<CommandResponse<z.infer<typeof inpatientMonitoringDemoSummarySchema>>>
  readGoldenCasePack(context: ActorContext, selection?: CoronarySelection): z.infer<typeof authoredCasePackSummarySchema>
  unfinishedGoldenCases?(context: ActorContext): CoronarySelection[]
  activeGoldenCases?(context: ActorContext): import('@clinmesh/contracts/inpatient-pci-data').CoronaryActiveRun[]
  archivedGoldenCases?(context: ActorContext): import('@clinmesh/contracts/inpatient-pci-data').CoronaryActiveRun[]
  endGoldenCase?(
    context: ActorContext,
    selection: CoronarySelection,
    expectedEpoch: string,
    idempotencyKey: string,
    options?: { readonly archiveOtherCaseIds?: string[] | undefined; readonly confirmPending?: boolean | undefined },
  ): CommandResponse<z.infer<typeof authoredCasePackSummarySchema>>
  waitForPrevisit?(caseId: string): Promise<void> | undefined
  prepareGoldenCasePack(
    context: ActorContext,
    input: z.infer<typeof goldenCasePackPrepareRequestSchema>['input'],
    idempotencyKey: string,
  ): Promise<CommandResponse<z.infer<typeof authoredCasePackSummarySchema>>>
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
  advanceHandoffs?(): void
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
  orderingCapabilityForCase(
    workspaceId: string,
    epoch: string,
    outpatientCaseId: string,
    concept: z.infer<typeof referenceConceptSnapshotSchema>,
  ): InvestigationOrderingCapability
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
