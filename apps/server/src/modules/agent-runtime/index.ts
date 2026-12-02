export {
  AGENT_RUNTIME_PORT,
  AgentSessionError,
  ArtifactServiceError,
  ConsultationDialogueError,
  ModelTaskOutcomeUnknownError,
  ModelUsageControlError,
  ModelUsagePolicyError,
  OpenArtifactServiceError,
  createOperationClient,
  modelTaskOutcomeUnknown,
  modelUsageControlFailure,
  type AgentRuntimePort,
  type AgentSessionActor,
  type AgentSessionErrorCode,
  type AgentSessionsRouterPort,
  type ArtifactServiceErrorCode,
  type ArtifactSessionScope,
  type ArtifactToolPort,
  type ArtifactsRouterPort,
  type ClinicalReadPort,
  type ConsultationDialogueErrorCode,
  type ConsultationDialoguePort,
  type InProcessHisDispatcher,
  type ModelTaskWaitingReadPort,
  type ModelUsageRecorder,
  type ModelUsageRouterPort,
  type ModelUsageScopeReadPort,
  type OpenArtifactRouterPort,
  type OpenArtifactToolPort,
  type OperationClient,
  type VisibleCaseReader,
  type VisibleClinicalScope,
} from './ports.ts'

// ── Domain Exports ──────────────────────────────────────────────────────────
export {
  freezeModelPrice,
  priceModelReservation,
  priceModelUsage,
} from './domain/model-usage-pricing.ts'
export {
  CLINICAL_CONTEXT_MARKER,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
  MAX_FULL_MODEL_CALLS_PER_SESSION,
  appendContextEvent,
  appendModelCallSnapshot,
  buildExcludedItemsFromEntries,
  buildIncludedItemsFromRequestMessages,
  createInitialContextSnapshotsDoc,
  estimateTextTokens,
  extractAssistantItems,
  hydrateModelCallDetail,
  summarizeSessionContext,
  toPublicModelCallSummary,
  type ContextItemInput,
  type StoredContextSnapshotsDoc,
} from './domain/agent-context-snapshots.ts'
export {
  createPresentationToolsBundle,
  foldPresentationToolArgumentsForTrace,
  parseVerifiedArtifactReceipt,
  parseVerifiedWidgetReceipt,
  type PresentationSessionContext,
  type PresentationToolsBundle,
  type VerifiedArtifactReceipt,
  type VerifiedWidgetReceipt,
} from './domain/agent-presentation-tools.ts'
export {
  createOpenArtifactToolsBundle,
  parseVerifiedOpenArtifactReceipt,
  type OpenArtifactSessionContext,
  type OpenArtifactToolsBundle,
  type VerifiedOpenArtifactReceipt,
} from './domain/open-artifact-tools.ts'

// ── Infra Exports ───────────────────────────────────────────────────────────
export {
  ArtifactRepository,
  computeArtifactContentHash,
  generateArtifactId,
  generateArtifactVersionId,
  mapArtifactRow,
  mapVersionDetailRow,
  mapVersionSummaryRow,
  type ArtifactRow,
  type ArtifactVersionRow,
} from './infra/artifact-repository.ts'
export { ModelBindingRepository } from './infra/model-binding-repository.ts'
export { ModelReplyWaitRepository, type ModelReplyWaitRow } from './infra/model-reply-wait-repository.ts'
export { ModelTaskRepository, type ModelTaskStepRow, type ModelTaskWaitRow } from './infra/model-task-repository.ts'
export { ModelUsageControlRepository } from './infra/model-usage-control-repository.ts'
export { ModelUsageRepository } from './infra/model-usage-repository.ts'
export { ModelUsageRetentionRepository } from './infra/model-usage-retention-repository.ts'

// ── Application Exports ─────────────────────────────────────────────────────
export {
  createVisibleCaseReader,
  type ReadableDoctorCaseDetail,
} from './application/agent-clinical-reader.ts'
export {
  ClinMeshDevReflectionConfigDoc,
  ClinMeshDevReflectionsDoc,
  DEFAULT_ALLOW_MODEL_SELF_REFLECTION,
  DEFAULT_CONSECUTIVE_ERROR_THRESHOLD,
  DEFAULT_COOLDOWN_MINUTES,
  DEFAULT_MAX_TURN_APPROVALS,
  DEFAULT_MAX_TURN_DURATION_SEC,
  DEFAULT_MAX_TURN_TOOL_CALLS,
  DEFAULT_MIN_TOOL_CALLS_FOR_SLOW_TRIGGER,
  buildDefaultDevReflectionSettings,
  createDevReflectionRuntime,
  extractErrorCodeFromText,
  formatDevReflectionMarkdown,
  isDevReflectionEnabled,
  persistDevReflectionToDisk,
  redactSensitiveDevText,
  resolveDevReflectionDir,
  type DevReflectionConfig,
  type DevReflectionRuntime,
  type StoredDevReflection,
  type StoredDevReflectionConfigDoc,
  type StoredDevReflectionsDoc,
} from './application/agent-dev-reflection.ts'
export {
  APPROVAL_SUMMARY_MAP,
  APPROVAL_TITLE_MAP,
  ClinMeshPendingApprovalsDoc,
  ClinMeshUiBridgeDoc,
  ClinicianApprovalSignal,
  UiBridgeResultSignal,
  createProductionHisToolsBundle,
  deriveDeterministicIdempotencyKey,
  formatApprovalSummary,
  formatApprovalTitle,
  hisOpToToolName,
  type EphemeralHisAuthContext,
  type ExecuteHisOperationOptions,
  type HisToolsBundleOptions,
  type ProductionHisToolsBundle,
  type StoredApprovalDetailItem,
  type StoredCompletedBatchResult,
  type StoredPendingApproval,
  type StoredPendingApprovalsDoc,
  type StoredUiBridgeDoc,
} from './application/agent-his-tools.ts'
export {
  AgentSessionService,
  type AgentSessionServiceOptions,
} from './application/agent-session-service.ts'
export { ArtifactService } from './application/artifact-service.ts'
export {
  ConsultationDialogueService,
  type ConsultationDialogueOutpatientPort,
} from './application/consultation-dialogue-service.ts'
export { GenerationModelBinding } from './application/generation-model-binding.ts'
export {
  ModelTaskRecovery,
  modelControlWaitingCount,
} from './application/model-task-recovery.ts'
export { ModelUsageControl } from './application/model-usage-control.ts'
export { ModelUsageRetention } from './application/model-usage-retention.ts'
export { ModelUsageService } from './application/model-usage-service.ts'
export {
  ClinMeshOpenArtifactConfigDoc,
  ClinMeshOpenArtifactPendingWakesDoc,
  OpenArtifactService,
  discoverBundledOpenArtifactRuntime,
  type BundledOpenArtifactRuntime,
  type OpenArtifactServiceOptions,
  type StoredOpenArtifactConfigDoc,
  type StoredOpenArtifactPendingWakesDoc,
} from './application/open-artifact-service.ts'
export {
  AgentRuntimeService,
  type AgentRuntimeServiceOptions,
} from './application/agent-runtime-service.ts'

// ── HTTP & Module Exports ───────────────────────────────────────────────────
export {
  createAgentRuntimeRouter,
  type AgentRuntimeRouterDeps,
} from './http/routes.ts'
export {
  agentRuntimeModule,
  createAgentRuntimeModule,
  type CreateAgentRuntimeModuleOptions,
} from './module.ts'
