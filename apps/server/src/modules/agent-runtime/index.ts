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
  type AgentApplicationsActor,
  type AgentApplicationsToolBridgePort,
  type AgentDataStudioActor,
  type AgentDataStudioToolBridgePort,
  type AgentResearchStudioActor,
  type AgentResearchStudioToolBridgePort,
  type AgentLakehouseToolBridgePort,
  type AgentMirageToolBridgePort,
  type AgentOutputScorerRouterPort,
  type AgentRuntimePort,
  type AgentScopeResolverPort,
  type AgentSessionActor,
  type AgentSessionErrorCode,
  type AgentSessionsRouterPort,
  type ArtifactActorContext,
  type ArtifactServiceErrorCode,
  type ArtifactSessionScope,
  type ArtifactToolPort,
  type ArtifactsRouterPort,
  type ClinicalReadPort,
  type ConsultationDialogueErrorCode,
  type ConsultationDialoguePort,
  type EphemeralHisAuthContext,
  type InProcessHisDispatcher,
  type ModelTaskWaitingReadPort,
  type ModelUsageRecorder,
  type ModelUsageRouterPort,
  type ModelUsageScopeReadPort,
  type OpenArtifactOwnerScope,
  type OpenArtifactRouterPort,
  type OpenArtifactToolPort,
  type OperationClient,
  type ResolvedPatientScope,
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
export { CLINICAL_PLAYBOOK_IDS } from './domain/clinical-playbooks.ts'
export {
  filterSkillMarkdownBySurface,
  parsePlatformSkillDocument,
  parsePlatformSkillFrontmatter,
  PlatformSkillRegistry,
  splitMarkdownH2Sections,
  type ParsedPlatformSkill,
  type RawPlatformSkillInput,
} from './domain/platform-skill-parser.ts'
export {
  getDefaultPlatformSkillRegistry,
  getRuntimeClinicalPlaybookById as getClinicalPlaybookById,
  listRuntimeClinicalPlaybooks as listClinicalPlaybooks,
  loadPlatformSkillRegistryFromDir,
  resetPlatformSkillRegistryCache,
} from './infra/platform-skill-loader.ts'
export {
  createPlatformSkillToolsBundle,
  type PlatformSkillToolsBundle,
} from './application/platform-skill-tools.ts'
export {
  buildClinMeshOpenUiGuideline,
  getClinMeshServerOpenUiLibrary,
  validateClinMeshOpenUiProgram,
  type OpenUiValidationMetrics,
  type OpenUiValidationOptions,
  type OpenUiValidationResult,
} from './domain/openui-validator.ts'
export {
  assertSafeOpenArtifactToolArgs,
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
  DEFAULT_MAX_INDEX_BYTES,
  DEFAULT_MAX_INDEX_LINES,
  DEFAULT_MAX_REFLECTION_FILE_BYTES,
  DEFAULT_MAX_REFLECTION_FILES,
  DEFAULT_MAX_TURN_APPROVALS,
  DEFAULT_MAX_TURN_DURATION_SEC,
  DEFAULT_MAX_TURN_TOOL_CALLS,
  DEFAULT_MIN_TOOL_CALLS_FOR_SLOW_TRIGGER,
  buildDefaultDevReflectionSettings,
  createDevReflectionRuntime,
  extractErrorCodeFromText,
  formatDevReflectionMarkdown,
  isDevReflectionDiskWriteAllowed,
  isDevReflectionEnabled,
  persistDevReflectionToDisk,
  redactDevReflection,
  redactSensitiveDevText,
  resolveDevReflectionDir,
  type DevReflectionConfig,
  type DevReflectionDiskWriteOptions,
  type DevReflectionDiskWritePolicyOptions,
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
  canonicalIdempotencyInputHash,
  createProductionHisToolsBundle,
  deriveDeterministicIdempotencyKey,
  formatApprovalSummary,
  formatApprovalTitle,
  hisOpToToolName,
  stripDynamicVersionFields,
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
  AgentOutputScorerService,
  AgentOutputScorerServiceError,
  type AgentOutputScorerReadPort,
  type AgentOutputScorerServiceOptions,
} from './application/agent-output-scorer-service.ts'
export {
  AgentDoc,
  AgentSessionService,
  SESSION_HISTORY_WINDOW_LIMIT,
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
  buildDefaultOpenArtifactConfig,
  bundledOpenArtifactPackageSchema,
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
export {
  buildValidatedExplorerViewSpec,
  createDataStudioToolsBundle,
  DATA_STUDIO_SYSTEM_PROMPT_GUIDANCE,
  type DataStudioToolsActor,
  type DataStudioToolsBundle,
} from './application/data-studio-tools.ts'
export {
  createResearchStudioToolsBundle,
  RESEARCH_STUDIO_SYSTEM_PROMPT_GUIDANCE,
  RESEARCH_TOOL_MUTATION_ROLES,
  RESEARCH_TOOL_READ_ROLES,
  type ResearchStudioToolsActor,
  type ResearchStudioToolsBundle,
} from './application/research-studio-tools.ts'
export {
  assertAgentAssetEgressAllowed,
  evaluateAgentAssetEgress,
  type AgentEgressAssetInput,
  type AgentEgressProviderDescriptor,
  type EvaluateAgentAssetEgressInput,
} from './application/agent-egress-policy.ts'
export {
  classifyProviderEgressZone,
  resolveEndpointEgressZoneOverride,
  type ClassifyProviderEgressZoneInput,
} from '../../infrastructure/agents/provider-egress-zone.ts'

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
