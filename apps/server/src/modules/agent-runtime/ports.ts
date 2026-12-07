import type {
  AgentAttachment,
  AgentDevReflectionSettings,
  ClinicalEntitiesResponse,
  ClinicalEntityMention,
  CompactAgentSessionRequest,
  CreateAgentSessionRequest,
  CreateClinicianMemoryRequest,
  ExportAgentSessionResponse,
  ForkAgentSessionRequest,
  ListAgentDevReflectionsResponse,
  ModelCallDetail,
  RenameAgentSessionRequest,
  ResetAgentSessionRequest,
  ResolveAgentApprovalRequest,
  ResolveAgentDevReflectionRequest,
  ResolveAgentDevReflectionResponse,
  SearchAgentSessionsResponse,
  SendAgentMessageRequest,
  SessionContextResponse,
  SideChatRequest,
  SideChatResponse,
  SubmitAgentUiBridgeResultRequest,
  UpdateAgentDevReflectionSettingsRequest,
  UpdateClinicianMemoryRequest,
  AgentSessionDetail,
  AgentSessionSseEvent,
  AgentSessionSummary,
  ClinicianMemoryItem,
} from '@clinmesh/contracts/agent-sessions'
import type {
  ArtifactKind,
  ArtifactMutationResponse,
  ArtifactSource,
  GetArtifactDetailResponse,
  GetArtifactVersionResponse,
  ListArtifactVersionsResponse,
  ListArtifactsResponse,
  RestoreArtifactVersionRequest,
  WidgetContentResponse,
} from '@clinmesh/contracts/artifacts'
import type {
  ModelTokenUsage,
  ModelUsageAttempt,
  ModelUsageConfiguration,
  ModelUsageContext,
  ModelUsageControlUpdate,
  ModelUsageFilter,
  ModelUsageOutcome,
  ModelUsageReservationBoundary,
  ModelUsageRetentionUpdate,
  modelUsageControlCodeSchema,
  modelUsageReconcileSchema,
  modelUsageRepriceSchema,
} from '@clinmesh/contracts/model-usage'
import type { ModelPricingConfig } from '@clinmesh/contracts/model-pricing'
import type {
  OpenArtifactListResponse,
  OpenArtifactOpenResponse,
  OpenArtifactSseEvent,
  OpenArtifactStatusResponse,
  OpenArtifactSummary,
  UpdateOpenArtifactConfigRequest,
  UpdateOpenArtifactMetadataRequest,
} from '@clinmesh/contracts/open-artifact'
import type { ToolCallResult } from '@open-artifact/protocol'
import type {
  retryConsultationReplyResponseSchema,
  sendConsultationMessageResponseSchema,
} from '@clinmesh/contracts/his'
import type {
  DraftAssistRequest,
  DraftAssistResponse,
} from '@clinmesh/contracts/virtual-patient'
import type {
  ActorInboxItem,
  ActorInboxState,
  AutomationSchedule,
  CreateAutomationScheduleRequest,
} from '@clinmesh/contracts/automation'
import type {
  MosaicQueryRequest,
  MosaicQueryResponse,
  PerspectiveVirtualRequest,
  PerspectiveVirtualResponse,
} from '@clinmesh/contracts/analytics'
import type {
  CancelComputeJobResponse,
  ComputeJobLogBatch,
  ComputeJobSpecInput,
  ComputeLogStream,
  ComputeProvidersResponse,
  GetComputeJobResponse,
  ListComputeJobsQuery,
  ListComputeJobsResponse,
  SubmitComputeJobResponse,
} from '@clinmesh/contracts/compute-job'
import type {
  TrajectoryDetail,
  TrajectoryListResponse,
} from '@clinmesh/contracts/clinical-trajectory'
import type {
  ExportPatientRecordRequest,
  PatientRecordListResponse,
  PatientRecordSnapshotDetail,
} from '@clinmesh/contracts/patient-record'
import type {
  ActorFeedStatus,
  ContentRightsEvaluationResult,
  CreateResearchSubscriptionRequest,
  ResearchActorFeedItem,
  ResearchDigest,
  ResearchPushMode,
  ResearchSubscription,
  RetrievalIdentifiers,
  RetrievalItem,
  RetrievalProviderId,
  RetrievalSearchRequest,
  RetrievalSearchResponse,
} from '@clinmesh/contracts/retrieval'
import type {
  AcademicApiSourceKind,
  CreateEvidenceRecordRequest,
  EvidenceRecord,
  LlmWikiPage,
  LlmWikiSearchHit,
  UnifiedResearchSearchResult,
  UpsertLlmWikiPageRequest,
} from '@clinmesh/contracts/research'
import type {
  CreateResearchExperimentRequest,
  CreateResearchProjectRequest,
  ResearchAppDraftHandoffResponse,
  ResearchExperiment,
  ResearchModelRegistryEntry,
  ResearchOpenArtifactHandoffResponse,
  ResearchProject,
  StudyFeasibilityReport,
  StudyProtocol,
  VerifyAndBundleExperimentRequest,
  VerifyAndBundleExperimentResponse,
} from '@clinmesh/contracts/research-studio'
import type { z } from 'zod'
import { createPortToken, type ActorContext } from '../../kernel/index.ts'
import type { ChatCompletionsErrorCode } from '../../infrastructure/ai/openai-chat-completions.ts'

export type AgentSessionActor = ActorContext & {
  /**
   * Authenticated clinician role grants visible together in unified doctor history
   * (e.g. a doctor holding both `outpatient-doctor` and `inpatient-doctor`).
   */
  readonly accessibleRoleCodes?: readonly string[] | undefined
}

export interface EphemeralHisAuthContext {
  readonly cookie?: string
  readonly authorization?: string
  readonly origin: string
  readonly roleCode: string
  readonly workspaceId: string
  readonly epoch: string
  readonly actorId?: string | null
  readonly caseId: string | null
  readonly encounterId: string | null
  readonly patientId?: string | null
}

export interface ResolvedPatientScope {
  readonly patientId: string | null
  readonly encounterId: string | null
  readonly caseId: string | null
}

export interface AgentScopeResolverPort {
  resolveAuthoritativeSessionScope(input: {
    workspaceId: string
    epoch: string
    patientId: string | null
    encounterId: string | null
    caseId: string | null
  }): ResolvedPatientScope
  assertBoundPatientScopeForOperation(
    auth: EphemeralHisAuthContext,
    operationId: string | undefined,
    rawArgs: unknown,
  ): void
}

export interface OpenArtifactOwnerScope {
  readonly actorId: string
  readonly sessionId: string
  readonly workspaceId?: string | undefined
}

export interface ArtifactSessionScope {
  encounterId: string | null
  caseId: string | null
  patientId?: string | null | undefined
}

/**
 * Explicit in-process HIS Operation client port used by Clinician Assistant tools.
 * Routes all clinical reads/writes through authenticated HIS routes / Operation Catalog
 * boundaries rather than bypassing modules with raw SQL.
 */
export interface OperationClient {
  dispatch(request: Request): Promise<Response>
}

/** Backwards-compatible alias for `OperationClient`. */
export type InProcessHisDispatcher = OperationClient

export function createOperationClient(dispatch: (request: Request) => Promise<Response>): OperationClient {
  return { dispatch }
}

export interface VisibleClinicalScope {
  workspaceId: string
  epoch: string
  roleCode: string
  encounterId: string | null
  caseId: string | null
}

/**
 * Strictly clinician-visible read-only clinical data port for Clinician Assistant
 * tools and `@` clinical entity mentions. Never accesses hidden Case Truth or raw pixels.
 */
export interface VisibleCaseReader {
  readVisibleCaseSummary(scope: VisibleClinicalScope): string
  readVisiblePatientName?(scope: VisibleClinicalScope): string | null
  readLabResults?(scope: VisibleClinicalScope): string
  readImagingReports?(scope: VisibleClinicalScope): string
  readMedicationOrders?(scope: VisibleClinicalScope): string
  readVitalTrends?(scope: VisibleClinicalScope): string
  listVisibleMentions?(scope: VisibleClinicalScope): ClinicalEntityMention[]
}

export interface ModelUsageScopeReadPort {
  findActiveAdmissionScope(
    workspaceId: string,
    epoch: string,
    admissionId: string,
  ): { readonly organizationId: string; readonly wardId: string } | undefined
  listResponsibleOutpatientCaseIds(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    practitionerRoleId: string,
  ): readonly string[]
  listVisibleInpatientAdmissionIds(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    scope?: { readonly organizationId: string; readonly wardId: string },
  ): readonly string[]
}

export interface ModelTaskWaitingReadPort {
  getActiveEpoch(workspaceId: string): string | undefined
  listActivePersonaJobIds(workspaceId: string): readonly string[]
  listActivePublicationJobIds(workspaceId: string, epoch: string): readonly string[]
  listFailedOrClaimedOutboxEventIds(workspaceId: string, epoch: string): readonly string[]
}

/** Unified read-only clinical & scope projection port consumed by `agent-runtime`. */
export interface ClinicalReadPort extends VisibleCaseReader {
  readonly usageScope?: ModelUsageScopeReadPort
}

export interface ModelUsageRecorder {
  /** Reservation and the existing task request gate commit or roll back together. */
  begin(input: {
    context: ModelUsageContext
    feature: string
    provider: string
    model: string
    reasoningEffort?: string
    outputLimit: number | null
    kind: 'initial' | 'format-repair' | 'rate-limit-retry'
    /** Trusted task state, read inside admission and consumed by the task reservation. */
    hasManualRetryAuthorization?: () => boolean
    reservationBoundary?: ModelUsageReservationBoundary
  }, reserve?: () => void): string
  /** Persist observed consumption without declaring the external request complete. */
  checkpoint(attemptId: string, usage: ModelTokenUsage, configuration?: ModelUsageConfiguration): void
  settle(attemptId: string, outcome: ModelUsageOutcome): void
}

export type AgentSessionErrorCode =
  | 'AGENT_AUTH_CONTEXT_EXPIRED'
  | 'LLM_PROVIDER_UNCONFIGURED'
  | 'LLM_SSRF_BLOCKED'
  | 'LLM_AUTH_FAILED'
  | 'LLM_RATE_LIMITED'
  | 'LLM_TIMEOUT'
  | 'LLM_REQUEST_FAILED'
  | 'AGENT_SESSION_NOT_FOUND'
  | 'AGENT_SESSION_FORBIDDEN'
  | 'AGENT_SESSION_BUSY'
  | 'AGENT_SESSION_RETRY_UNAVAILABLE'
  | 'AGENT_SESSION_INVALID'
  | 'AGENT_APPROVAL_NOT_FOUND'
  | 'POLICY_LLM_EGRESS_BLOCKED'
  | 'ATTACHMENT_EMPTY'
  | 'ATTACHMENT_TOO_LARGE'
  | 'ATTACHMENT_UNSUPPORTED_TYPE'
  | 'ATTACHMENT_INVALID_FORMAT'
  | 'ATTACHMENT_PARSE_FAILED'
  | 'ATTACHMENT_LIMIT_EXCEEDED'
  | 'ATTACHMENT_NOT_FOUND'

export class AgentSessionError extends Error {
  readonly code: AgentSessionErrorCode
  readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 503

  constructor(code: AgentSessionErrorCode, message: string, status?: 400 | 401 | 403 | 404 | 409 | 413 | 503) {
    super(message)
    this.name = 'AgentSessionError'
    this.code = code
    this.status = status ?? (
      code === 'AGENT_AUTH_CONTEXT_EXPIRED'
        ? 401
        : code === 'LLM_PROVIDER_UNCONFIGURED' || code === 'LLM_TIMEOUT' || code === 'LLM_REQUEST_FAILED' || code === 'LLM_RATE_LIMITED' || code === 'LLM_AUTH_FAILED'
          ? 503
          : code === 'AGENT_SESSION_NOT_FOUND' || code === 'ATTACHMENT_NOT_FOUND'
            ? 404
            : code === 'ATTACHMENT_TOO_LARGE'
              ? 413
              : code === 'AGENT_SESSION_FORBIDDEN' || code === 'POLICY_LLM_EGRESS_BLOCKED'
                ? 403
                : code === 'AGENT_SESSION_BUSY' || code === 'AGENT_SESSION_RETRY_UNAVAILABLE'
                  ? 409
                  : 400
    )
  }
}

export type ArtifactServiceErrorCode =
  | 'ARTIFACT_NOT_FOUND'
  | 'ARTIFACT_FORBIDDEN'
  | 'ARTIFACT_CONFLICT'
  | 'ARTIFACT_INVALID'
  | 'WIDGET_NOT_FOUND'
  | 'WIDGET_NOT_READY'

export class ArtifactServiceError extends Error {
  readonly code: ArtifactServiceErrorCode
  readonly status: 400 | 403 | 404 | 409
  readonly currentVersionId?: string

  constructor(
    code: ArtifactServiceErrorCode,
    message: string,
    status?: 400 | 403 | 404 | 409,
    currentVersionId?: string,
  ) {
    super(message)
    this.name = 'ArtifactServiceError'
    this.code = code
    this.status = status ?? (
      code === 'ARTIFACT_NOT_FOUND' || code === 'WIDGET_NOT_FOUND'
        ? 404
        : code === 'ARTIFACT_FORBIDDEN'
          ? 403
          : code === 'ARTIFACT_CONFLICT' || code === 'WIDGET_NOT_READY'
            ? 409
            : 400
    )
    if (currentVersionId !== undefined) {
      this.currentVersionId = currentVersionId
    }
  }
}

export class OpenArtifactServiceError extends Error {
  readonly code: string
  readonly status: 400 | 403 | 404 | 409 | 502 | 503

  constructor(
    code: string,
    message: string,
    status: 400 | 403 | 404 | 409 | 502 | 503 = 400,
  ) {
    super(message)
    this.name = 'OpenArtifactServiceError'
    this.code = code
    this.status = status
  }
}

export type ConsultationDialogueErrorCode =
  | ChatCompletionsErrorCode
  | 'CONSULTATION_CASE_NOT_FOUND'
  | 'CONSULTATION_PERSONA_OUTDATED'
  | 'CONSULTATION_REPLY_PENDING'
  | 'CONSULTATION_REPLY_UNAVAILABLE'
  | 'CONSULTATION_REPLY_UNKNOWN'
  | 'LLM_PROVIDER_UNCONFIGURED'
  | 'MODEL_CONTROL_BLOCKED'

export class ConsultationDialogueError extends Error {
  readonly code: ConsultationDialogueErrorCode
  readonly status: 404 | 409 | 503
  readonly replyOutcome: 'failed' | 'unknown' | 'blocked'

  constructor(
    code: ConsultationDialogueErrorCode,
    message: string,
    replyOutcome: 'failed' | 'unknown' | 'blocked' = code === 'MODEL_CONTROL_BLOCKED'
      ? 'blocked'
      : code === 'AI_TIMEOUT' || code === 'CONSULTATION_REPLY_UNKNOWN'
        ? 'unknown'
        : 'failed',
  ) {
    super(message)
    this.name = 'ConsultationDialogueError'
    this.code = code
    this.replyOutcome = replyOutcome
    this.status = code === 'CONSULTATION_REPLY_UNAVAILABLE'
      || code === 'CONSULTATION_REPLY_UNKNOWN'
      || code === 'LLM_PROVIDER_UNCONFIGURED'
      || code.startsWith('AI_')
      ? 503
      : code === 'CONSULTATION_CASE_NOT_FOUND'
        ? 404
        : 409
  }
}

export class ModelUsageControlError extends Error {
  readonly status = 409
  constructor(
    readonly code: z.infer<typeof modelUsageControlCodeSchema>,
    readonly scope: 'workspace' | 'deployment',
    readonly dimension: 'requests' | 'tokens' | 'cny' | null = null,
    readonly remaining: number | null = null,
    readonly required: number | null = null,
    readonly recoveryState?: string,
  ) {
    super('The model request is waiting for its execution policy')
    this.name = 'ModelUsageControlError'
  }
}

export function modelUsageControlFailure(error: unknown): ModelUsageControlError | undefined {
  const seen = new Set<unknown>()
  while (error instanceof Error && !seen.has(error)) {
    if (error instanceof ModelUsageControlError) return error
    seen.add(error)
    error = error.cause
  }
  return undefined
}

export class ModelUsagePolicyError extends Error {
  constructor(
    readonly code: 'ROLE_NOT_ALLOWED' | 'EXPECTED_VERSION_CONFLICT' | 'NOT_FOUND' | 'MODEL_USAGE_CORRECTION_INVALID',
    readonly status: 403 | 404 | 409,
  ) {
    super(code === 'ROLE_NOT_ALLOWED' ? 'An administrator role is required' : 'The model policy changed; reload before saving')
    this.name = 'ModelUsagePolicyError'
  }
}

export class ModelTaskOutcomeUnknownError extends Error {
  constructor(cause?: unknown) {
    super('The model task has an unresolved request', { cause })
    this.name = 'ModelTaskOutcomeUnknownError'
  }
}

export function modelTaskOutcomeUnknown(error: unknown): boolean {
  const seen = new Set<unknown>()
  while (error instanceof Error && !seen.has(error)) {
    if (error instanceof ModelTaskOutcomeUnknownError) return true
    seen.add(error)
    error = error.cause
  }
  return false
}

export type ArtifactActorContext = Pick<ActorContext, 'workspaceId' | 'epoch' | 'roleCode' | 'actorId'> & {
  readonly accessibleRoleCodes?: readonly string[] | undefined
}

/** Narrow port consumed by pure domain presentation tools (`createPresentationToolsBundle`). */
export interface ArtifactToolPort {
  createArtifact(input: {
    actor: ArtifactActorContext
    scope: ArtifactSessionScope
    originatingSessionId: string
    originatingCallId: string | null
    kind: ArtifactKind
    title: string
    content: string
    language?: string | null | undefined
    runtimeVersion?: string | undefined
    sources?: readonly ArtifactSource[] | undefined
    idempotencyScope: string
    idempotencyKey: string
  }): ArtifactMutationResponse
  getArtifactVersion(
    actor: ArtifactActorContext,
    artifactId: string,
    versionId: string,
    sessionScope?: ArtifactSessionScope,
  ): GetArtifactVersionResponse
  getArtifactDetail(
    actor: ArtifactActorContext,
    artifactId: string,
    sessionScope?: ArtifactSessionScope,
  ): GetArtifactDetailResponse
  updateArtifact(input: {
    actor: ArtifactActorContext
    sessionScope?: ArtifactSessionScope | undefined
    sourceSessionId: string | null
    artifactId: string
    expectedVersionId: string
    title?: string | undefined
    content: string
    language?: string | null | undefined
    runtimeVersion?: string | undefined
    sources?: readonly ArtifactSource[] | undefined
    idempotencyScope: string
    idempotencyKey: string
  }): ArtifactMutationResponse
}

/** Narrow port consumed by pure domain OpenArtifact tools (`createOpenArtifactToolsBundle`). */
export interface OpenArtifactToolPort {
  isEnabledForSession(options: {
    presentationEnabled: boolean
    isClinicalDrawer?: boolean
  }): boolean
  callTool(
    toolName: 'Artifact' | 'ArtifactData' | 'ArtifactComments',
    args: Record<string, unknown>,
    owner: OpenArtifactOwnerScope,
  ): Promise<ToolCallResult>
  listArtifactFiles(
    dirPath: string,
    owner?: OpenArtifactOwnerScope,
  ): Promise<Array<{ path: string; kind: 'file' | 'dir'; bytes: number }>>
  readArtifactFile(
    filePath: string,
    owner?: OpenArtifactOwnerScope,
  ): Promise<{ path: string; content: string; bytes: number }>
  writeArtifactFile(
    filePath: string,
    content: string,
    owner: OpenArtifactOwnerScope | string,
  ): Promise<{ path: string; bytes: number; notifiedDaemon: boolean }>
}

export interface AgentMirageToolBridgePort {
  getStatus(): {
    readonly enabled: true
    readonly mounts: readonly string[]
    readonly hidePatterns: readonly string[]
    readonly virtualCli: 'clinmesh'
    readonly lakehouseAttached: boolean
    readonly operationClientAttached: boolean
  }
  exec(input: {
    readonly actor: ActorContext
    readonly headers: Headers
    readonly cliMode?: 'full' | 'inspect-only' | undefined
    readonly request: {
      readonly command: string
      readonly encounterId?: string | undefined
      readonly caseId?: string | undefined
    }
  }): Promise<{
    readonly stdout: string
    readonly stderr: string
    readonly exitCode: number
    readonly decision: {
      readonly kind: 'deny' | 'pending' | 'failed'
      readonly reason: string
      readonly policy: string
      readonly askId: string | null
    } | null
  }>
}

export interface AgentLakehouseToolBridgePort {
  getStatus(): Promise<{
    readonly engineMode: string
    readonly duckdbVersion: string
    readonly tableCount: number
    readonly snapshotCount: number
  }>
  listTables(): readonly {
    readonly tableName: string
    readonly description?: string | undefined
    readonly currentVersion: number
    readonly latestRowCount: number
    readonly columns: readonly {
      readonly name: string
      readonly type: string
      readonly nullable: boolean
    }[]
  }[]
  listSnapshots(tableName: string): readonly {
    readonly tableName: string
    readonly snapshotVersion: number
    readonly rowCount: number
    readonly parquetSha256: string
    readonly parquetByteLength: number
    readonly engineMode: string
    readonly createdAt: string
  }[]
  queryTable(
    tableName: string,
    query?: {
      readonly snapshotVersion?: number | undefined
      readonly columns?: readonly string[] | undefined
      readonly whereSql?: string | undefined
      readonly limit?: number | undefined
      readonly offset?: number | undefined
    },
  ): Promise<{
    readonly tableName: string
    readonly snapshotVersion: number
    readonly engineMode: string
    readonly columns: readonly {
      readonly name: string
      readonly type: string
      readonly nullable: boolean
    }[]
    readonly rows: readonly Record<string, unknown>[]
    readonly rowCount: number
  }>
}

export interface AgentApplicationsActor {
  readonly actorId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
  readonly displayName?: string
}

export interface AgentApplicationsToolBridgePort {
  listApps(actor: AgentApplicationsActor): Promise<{
    readonly apps: readonly {
      readonly appId: string
      readonly slug: string
      readonly title: string
      readonly specialty: string
      readonly runtimeMode: string
      readonly shareScope: string
      readonly latestVersionNumber: number
      readonly publishedVersionNumber: number
    }[]
    readonly models: readonly {
      readonly id: string
      readonly title: string
      readonly sourceKind: string
      readonly grain: string
      readonly rowCount: number
      readonly columns: readonly {
        readonly name: string
        readonly type: string
        readonly label: string
        readonly isDimension: boolean
        readonly isMetric: boolean
      }[]
    }[]
    readonly playbooks: readonly {
      readonly id: string
      readonly title: string
      readonly category: string
    }[]
  }>
  getAppDetail(
    actor: AgentApplicationsActor,
    appId: string,
    versionNumber?: number,
  ): Promise<{
    readonly app: unknown
    readonly activeVersion: { readonly versionNumber: number; readonly hasCompiledBundle: boolean }
    readonly manifest: unknown
    readonly sourceFiles: Record<string, string>
    readonly validation: unknown
    readonly telemetry: unknown
    readonly matchedDiseasePacks: readonly unknown[]
  }>
  createApp(
    actor: AgentApplicationsActor,
    input: {
      readonly title: string
      readonly specialty?: string | undefined
      readonly runtimeMode?: 'host-native' | 'sandbox-tsx' | undefined
      readonly manifest?: unknown
      readonly sourceFiles?: Record<string, string> | undefined
      readonly changeSummary?: string | undefined
      readonly authoredByKind?: 'human' | 'agent' | undefined
    },
  ): Promise<{
    readonly app: { readonly appId: string; readonly slug: string; readonly title: string }
    readonly activeVersion: { readonly versionNumber: number; readonly hasCompiledBundle: boolean }
    readonly validation: unknown
  }>
  saveDraft(
    actor: AgentApplicationsActor,
    appId: string,
    input: {
      readonly manifest: unknown
      readonly sourceFiles?: Record<string, string> | undefined
      readonly changeSummary?: string | undefined
      readonly authoredByKind?: 'human' | 'agent' | undefined
      readonly compileTsx?: boolean | undefined
    },
  ): Promise<{
    readonly app: { readonly appId: string }
    readonly activeVersion: { readonly versionNumber: number; readonly hasCompiledBundle: boolean }
    readonly validation: unknown
  }>
  validateApp(
    actor: AgentApplicationsActor,
    appId: string,
  ): Promise<unknown>
  compileTsx(
    actor: AgentApplicationsActor,
    input: { readonly entryFile?: string | undefined; readonly sourceFiles: Record<string, string> },
  ): Promise<{
    readonly ok: boolean
    readonly bundleBytes: number
    readonly durationMs: number
    readonly diagnostics: readonly unknown[]
  }>
  runBatchQueries(
    actor: AgentApplicationsActor,
    input: { readonly queries: readonly unknown[]; readonly includeProfile?: boolean | undefined },
  ): Promise<{
    readonly results: Readonly<Record<string, unknown>>
  }>
}

export interface AgentDataStudioActor {
  readonly actorId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
  readonly displayName?: string
}

export interface AgentDataStudioToolBridgePort {
  searchDatasets(
    actor: AgentDataStudioActor,
    input: {
      readonly query?: string | undefined
      readonly category?: string | undefined
      readonly nature?: string | undefined
      readonly classification?: string | undefined
      readonly limit?: number | undefined
    },
  ): Promise<{
    readonly assets: readonly {
      readonly assetId: string
      readonly version: string
      readonly title: string
      readonly description?: string | undefined
      readonly category: string
      readonly packKind: string
      readonly classification: string
      readonly nature: string
      readonly storageFormat: string
    }[]
    readonly datasets: readonly {
      readonly datasetKey: string
      readonly sourceKind: string
      readonly title: string
      readonly nature: string
      readonly classification: string
      readonly rowCountEstimate?: number | undefined
      readonly format?: string | undefined
      readonly columnCount: number
    }[]
  }>
  inspectDataset(
    actor: AgentDataStudioActor,
    input: {
      readonly datasetKey?: string | undefined
      readonly assetId?: string | undefined
      readonly version?: string | undefined
      readonly modelId?: string | undefined
    },
  ): Promise<{
    readonly kind: 'catalog-asset' | 'semantic-model'
    readonly datasetKey: string
    readonly title: string
    readonly description?: string | undefined
    readonly nature: string
    readonly classification: string
    readonly license?: string | undefined
    readonly attribution?: string | undefined
    readonly storageFormat?: string | undefined
    readonly usagePolicy?: unknown
    readonly columns: readonly {
      readonly name: string
      readonly type: string
      readonly label?: string | undefined
    }[]
    readonly upstreamLineage?: readonly string[] | undefined
    readonly downstreamLineage?: readonly string[] | undefined
  }>
  profileAsset(
    actor: AgentDataStudioActor,
    input: {
      readonly assetId: string
      readonly version?: string | undefined
      readonly forceRefresh?: boolean | undefined
    },
  ): Promise<unknown>
  draftVirtualPatient?(
    actor: AgentDataStudioActor,
    input: DraftAssistRequest,
  ): Promise<DraftAssistResponse>
  executePerspectiveVirtual?(
    actor: AgentDataStudioActor,
    input: PerspectiveVirtualRequest,
  ): Promise<{ readonly response: PerspectiveVirtualResponse; readonly arrowIpcBytes?: Uint8Array }>
  executeMosaicQuery?(
    actor: AgentDataStudioActor,
    input: MosaicQueryRequest,
  ): Promise<{ readonly response: MosaicQueryResponse; readonly arrowIpcBytes?: Uint8Array }>
  listDataSources?(
    actor: AgentDataStudioActor,
  ): Promise<unknown> | unknown
  getWorkspacePolicy?(
    actor: AgentDataStudioActor,
  ): Promise<unknown> | unknown
}

export interface AgentResearchStudioActor {
  readonly actorId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
  readonly displayName?: string
}

export interface AgentResearchStudioToolBridgePort {
  searchLiterature(
    actor: AgentResearchStudioActor,
    options: {
      readonly query: string
      readonly sources?: readonly AcademicApiSourceKind[] | undefined
      readonly includeExternal?: boolean | undefined
      readonly includeSaved?: boolean | undefined
      readonly includeGuidelines?: boolean | undefined
      readonly limitPerSource?: number | undefined
      readonly population?: 'adult' | 'pediatric' | 'all-only' | undefined
    },
  ): Promise<UnifiedResearchSearchResult>
  listEvidence(
    actor: AgentResearchStudioActor,
    filter?: {
      readonly paperId?: string | undefined
      readonly reviewStatus?: 'draft' | 'reviewed' | 'rejected' | undefined
      readonly query?: string | undefined
    },
  ): EvidenceRecord[] | Promise<EvidenceRecord[]>
  createEvidence(
    actor: AgentResearchStudioActor,
    input: CreateEvidenceRecordRequest,
  ): EvidenceRecord | Promise<EvidenceRecord>
  checkProjectFeasibility(
    actor: AgentResearchStudioActor,
    projectId: string,
    protocolOverride?: StudyProtocol,
  ): Promise<StudyFeasibilityReport>
  evaluateProtocolFeasibility(
    actor: AgentResearchStudioActor,
    protocol: StudyProtocol,
  ): Promise<StudyFeasibilityReport>
  listProjects?(
    actor: AgentResearchStudioActor,
  ): ResearchProject[] | Promise<ResearchProject[]>
  getProjectDetail?(
    actor: AgentResearchStudioActor,
    projectId: string,
  ):
    | {
        readonly project: ResearchProject
        readonly experiments: readonly ResearchExperiment[]
        readonly models: readonly ResearchModelRegistryEntry[]
      }
    | Promise<{
        readonly project: ResearchProject
        readonly experiments: readonly ResearchExperiment[]
        readonly models: readonly ResearchModelRegistryEntry[]
      }>
  createProject(
    actor: AgentResearchStudioActor,
    input: CreateResearchProjectRequest,
  ): ResearchProject | Promise<ResearchProject>
  createExperiment?(
    actor: AgentResearchStudioActor,
    projectId: string,
    input: CreateResearchExperimentRequest,
  ): ResearchExperiment | Promise<ResearchExperiment>
  verifyExperiment(
    actor: AgentResearchStudioActor,
    experimentId: string,
    input?: VerifyAndBundleExperimentRequest,
  ): Promise<VerifyAndBundleExperimentResponse>
  handoffAppDraft(
    actor: AgentResearchStudioActor,
    experimentId: string,
  ): Promise<ResearchAppDraftHandoffResponse>
  handoffOpenArtifact(
    actor: AgentResearchStudioActor,
    experimentId: string,
  ): Promise<ResearchOpenArtifactHandoffResponse>
  // Radar & LLM Wiki optional bridge methods
  listRadarFeed?(
    actor: AgentResearchStudioActor,
    options?: { readonly status?: ActorFeedStatus | 'all' | undefined; readonly limit?: number | undefined },
  ): readonly ResearchActorFeedItem[] | Promise<readonly ResearchActorFeedItem[]>
  listRadarSubscriptions?(
    actor: AgentResearchStudioActor,
  ): readonly ResearchSubscription[] | Promise<readonly ResearchSubscription[]>
  createRadarSubscription?(
    actor: AgentResearchStudioActor,
    input: CreateResearchSubscriptionRequest,
  ): ResearchSubscription | Promise<ResearchSubscription>
  updateRadarSubscription?(
    actor: AgentResearchStudioActor,
    subscriptionId: string,
    patch: {
      readonly enabled?: boolean | undefined
      readonly pushMode?: ResearchPushMode | undefined
      readonly filterKeywords?: readonly string[] | undefined
      readonly cadence?: string | undefined
    },
  ): ResearchSubscription | Promise<ResearchSubscription>
  deleteRadarSubscription?(
    actor: AgentResearchStudioActor,
    subscriptionId: string,
  ): { readonly deleted: boolean; readonly subscriptionId: string } | Promise<{ readonly deleted: boolean; readonly subscriptionId: string }>
  listRadarDigests?(
    actor: AgentResearchStudioActor,
  ): readonly ResearchDigest[] | Promise<readonly ResearchDigest[]>
  generateRadarDigest?(
    actor: AgentResearchStudioActor,
    period: 'daily' | 'weekly',
  ): Promise<ResearchDigest>
  listWikiPages?(
    actor: AgentResearchStudioActor,
    query?: string,
  ): { readonly pages: readonly LlmWikiPage[]; readonly hits?: readonly LlmWikiSearchHit[] | undefined } | Promise<{ readonly pages: readonly LlmWikiPage[]; readonly hits?: readonly LlmWikiSearchHit[] | undefined }>
  getWikiPage?(
    actor: AgentResearchStudioActor,
    slug: string,
  ): LlmWikiPage | Promise<LlmWikiPage>
  upsertWikiPage?(
    actor: AgentResearchStudioActor,
    slug: string,
    input: UpsertLlmWikiPageRequest,
  ): LlmWikiPage | Promise<LlmWikiPage>
}

export interface AgentComputeActor {
  readonly actorId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
}

export interface AgentComputeToolBridgePort {
  listProviders(actor: AgentComputeActor): Promise<ComputeProvidersResponse>
  listJobs(actor: AgentComputeActor, query?: ListComputeJobsQuery): ListComputeJobsResponse
  getJob(actor: AgentComputeActor, jobId: string): GetComputeJobResponse
  getJobLogs(
    actor: AgentComputeActor,
    jobId: string,
    options?: { readonly cursor?: number; readonly limit?: number; readonly stream?: ComputeLogStream },
  ): Promise<ComputeJobLogBatch>
  submitJob(
    actor: AgentComputeActor,
    spec: ComputeJobSpecInput,
    options?: { readonly waitForCompletion?: boolean },
  ): Promise<SubmitComputeJobResponse>
  cancelJob(actor: AgentComputeActor, jobId: string): Promise<CancelComputeJobResponse>
}

export interface AgentClinicalDataActor {
  readonly actorId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
  readonly patientId?: string | null | undefined
  readonly encounterId?: string | null | undefined
}

export interface AgentClinicalDataToolBridgePort {
  listPatientRecords(
    actor: AgentClinicalDataActor,
    filter?: {
      readonly patientId?: string | undefined
      readonly encounterId?: string | undefined
      readonly sourceEpoch?: string | undefined
    },
  ): PatientRecordListResponse
  inspectPatientRecord(
    actor: AgentClinicalDataActor,
    exportId: string,
  ): Promise<PatientRecordSnapshotDetail>
  exportPatientRecord(
    actor: AgentClinicalDataActor,
    input: ExportPatientRecordRequest,
  ): Promise<PatientRecordSnapshotDetail>
  listTrajectories(
    actor: AgentClinicalDataActor,
    filter?: {
      readonly runId?: string | undefined
      readonly patientId?: string | undefined
      readonly encounterId?: string | undefined
      readonly sourceEpoch?: string | undefined
    },
  ): TrajectoryListResponse
  inspectTrajectory(
    actor: AgentClinicalDataActor,
    exportId: string,
  ): Promise<TrajectoryDetail>
}

export interface AgentSessionsRouterPort {
  readonly providers: {
    readonly serverDefaultStatus: unknown
    readonly localProvidersEnabled: boolean
    getCatalog(options?: { force?: boolean; includeLocalProviders?: boolean }): unknown
    testConnection(
      body: unknown,
      headers: Headers,
      signal: AbortSignal,
      options?: { allowLocalProviders?: boolean },
    ): Promise<unknown>
  }
  listClinicianSessions(actor: AgentSessionActor, filter: { encounterId?: string | null }): Promise<AgentSessionSummary[]>
  searchClinicianSessions(actor: AgentSessionActor, query: string, filter: { encounterId?: string | null }): Promise<SearchAgentSessionsResponse>
  listClinicalEntitiesForScope(actor: AgentSessionActor, scope: { encounterId: string | null; caseId: string | null }): ClinicalEntitiesResponse
  runStandaloneSideChatQuestion(actor: AgentSessionActor, body: SideChatRequest, headers: Headers, signal: AbortSignal): Promise<SideChatResponse>
  listClinicianMemories(actor: AgentSessionActor): Promise<ClinicianMemoryItem[]>
  createClinicianMemory(actor: AgentSessionActor, body: CreateClinicianMemoryRequest): Promise<ClinicianMemoryItem[]>
  updateClinicianMemory(actor: AgentSessionActor, memoryId: string, body: UpdateClinicianMemoryRequest): Promise<ClinicianMemoryItem[]>
  deleteClinicianMemory(actor: AgentSessionActor, memoryId: string): Promise<ClinicianMemoryItem[]>
  createClinicianSession(actor: AgentSessionActor, body: CreateAgentSessionRequest): Promise<AgentSessionDetail>
  getClinicianSession(actor: AgentSessionActor, sessionId: string): Promise<AgentSessionDetail>
  assertClinicianSessionAccess(actor: AgentSessionActor, sessionId: string): Promise<void>
  getClinicianSessionContext(actor: AgentSessionActor, sessionId: string): Promise<SessionContextResponse>
  getClinicianModelCallDetail(actor: AgentSessionActor, sessionId: string, callId: string): Promise<ModelCallDetail>
  getCompletedWidgetContent(actor: AgentSessionActor, sessionId: string, callId: string): Promise<WidgetContentResponse>
  getCompletedWidgetForPromotion(actor: AgentSessionActor, sessionId: string, callId: string): Promise<{
    sessionId: string
    callId: string
    roleCode: string
    scope: ArtifactSessionScope
    title: string
    html: string
    sources: ArtifactSource[]
    runtimeVersion: string
  }>
  updateClinicianSession(actor: AgentSessionActor, sessionId: string, body: RenameAgentSessionRequest): Promise<AgentSessionSummary>
  deleteClinicianSession(actor: AgentSessionActor, sessionId: string): Promise<void>
  sendClinicianMessage(actor: AgentSessionActor, sessionId: string, body: SendAgentMessageRequest, headers: Headers): Promise<AgentSessionDetail>
  uploadClinicianAttachment(
    actor: AgentSessionActor,
    input: { readonly fileName: string; readonly declaredMimeType?: string | undefined; readonly bytes: Uint8Array },
  ): Promise<AgentAttachment>
  readClinicianAttachment(
    actor: AgentSessionActor,
    attachmentId: string,
  ): {
    readonly name: string
    readonly mimeType: string
    readonly kind: AgentAttachment['kind']
    readonly bytes: Uint8Array
  }
  readSessionEntryImage(
    actor: AgentSessionActor,
    sessionId: string,
    entryId: number,
    imageIndex: number,
  ): Promise<{ readonly mimeType: string; readonly bytes: Uint8Array }>
  recallQueuedClinicianInput(actor: AgentSessionActor, sessionId: string, submissionId: number): Promise<unknown>
  compactClinicianSession(actor: AgentSessionActor, sessionId: string, body: CompactAgentSessionRequest, headers: Headers): Promise<AgentSessionDetail>
  resetClinicianSession(actor: AgentSessionActor, sessionId: string, body: ResetAgentSessionRequest): Promise<AgentSessionDetail>
  runSideChatQuestion(actor: AgentSessionActor, sessionId: string, body: SideChatRequest, headers: Headers, signal: AbortSignal): Promise<SideChatResponse>
  listClinicalEntities(actor: AgentSessionActor, sessionId: string): Promise<ClinicalEntitiesResponse>
  exportClinicianSessionMarkdown(actor: AgentSessionActor, sessionId: string): Promise<ExportAgentSessionResponse>
  stopClinicianSession(actor: AgentSessionActor, sessionId: string): Promise<AgentSessionDetail>
  retryLatestClinicianMessage(actor: AgentSessionActor, sessionId: string, headers: Headers): Promise<AgentSessionDetail>
  resolveClinicianApproval(actor: AgentSessionActor, sessionId: string, approvalId: string, body: ResolveAgentApprovalRequest, headers: Headers): Promise<AgentSessionDetail>
  submitUiBridgeResult(actor: AgentSessionActor, sessionId: string, requestId: string, body: SubmitAgentUiBridgeResultRequest, headers: Headers): Promise<unknown>
  listDevReflections(actor: AgentSessionActor, query: { status: 'all' | 'pending' | 'saved' | 'dismissed' }): Promise<ListAgentDevReflectionsResponse>
  updateDevReflectionSettings(actor: AgentSessionActor, body: UpdateAgentDevReflectionSettingsRequest): Promise<AgentDevReflectionSettings>
  resetDevReflectionSettings(actor: AgentSessionActor): Promise<AgentDevReflectionSettings>
  resolveDevReflection(actor: AgentSessionActor, sessionId: string, reflectionId: string, body: ResolveAgentDevReflectionRequest): Promise<ResolveAgentDevReflectionResponse>
  forkClinicianSession(actor: AgentSessionActor, sessionId: string, body: ForkAgentSessionRequest): Promise<AgentSessionDetail>
  watchClinicianSession(actor: AgentSessionActor, sessionId: string, signal: AbortSignal, onEvent: (event: AgentSessionSseEvent) => void): Promise<void>
  canAccessClinicianSession(actor: AgentSessionActor, sessionId: string): Promise<boolean>
  updateOpenArtifactConfig(actor: AgentSessionActor, patch: UpdateOpenArtifactConfigRequest): Promise<OpenArtifactStatusResponse>
  resetOpenArtifactConfig(actor: AgentSessionActor): Promise<OpenArtifactStatusResponse>
  startOpenArtifactDaemon(actor: AgentSessionActor): Promise<OpenArtifactStatusResponse>
  stopOpenArtifactDaemon(actor: AgentSessionActor): Promise<OpenArtifactStatusResponse>
  restartOpenArtifactDaemon(actor: AgentSessionActor): Promise<OpenArtifactStatusResponse>
  dismissPendingOpenArtifactWake(actor: AgentSessionActor, sessionId: string, wakeId: string): Promise<AgentSessionDetail>
  attachHttpDispatcher(dispatcher: OperationClient): void
  attachMirageBridge?(bridge: AgentMirageToolBridgePort | undefined): void
  attachLakehouseBridge?(bridge: AgentLakehouseToolBridgePort | undefined): void
  attachApplicationsBridge?(bridge: AgentApplicationsToolBridgePort | undefined): void
  attachDataStudioBridge?(bridge: AgentDataStudioToolBridgePort | undefined): void
  attachResearchStudioBridge?(bridge: AgentResearchStudioToolBridgePort | undefined): void
  attachRetrievalBridge?(bridge: AgentRetrievalToolBridgePort | undefined): void
  attachAutomationBridge?(bridge: AgentAutomationToolBridgePort | undefined): void
  attachComputeBridge?(bridge: AgentComputeToolBridgePort | undefined): void
  attachClinicalDataBridge?(bridge: AgentClinicalDataToolBridgePort | undefined): void
  close(): Promise<void>
}

export interface ArtifactsRouterPort extends ArtifactToolPort {
  listArtifacts(actor: ArtifactActorContext, filter?: {
    encounterId?: string | null | undefined
    caseId?: string | null | undefined
    kind?: ArtifactKind | undefined
    search?: string | undefined
    limit?: number | undefined
    cursor?: string | undefined
  }): ListArtifactsResponse
  listArtifactVersions(
    actor: ArtifactActorContext,
    artifactId: string,
    options?: {
      sessionScope?: ArtifactSessionScope | undefined
      limit?: number | undefined
      cursor?: string | undefined
      offset?: number | undefined
    },
  ): ListArtifactVersionsResponse
  promoteWidgetToArtifact(input: {
    actor: ArtifactActorContext
    roleCode?: string | undefined
    sessionId: string
    callId: string
    scope: ArtifactSessionScope
    title: string
    html: string
    sources: readonly ArtifactSource[]
    runtimeVersion: string
    idempotencyKey?: string | undefined
  }): ArtifactMutationResponse
  restoreArtifactVersion(
    actor: ArtifactActorContext,
    artifactId: string,
    versionId: string,
    body: RestoreArtifactVersionRequest,
  ): ArtifactMutationResponse
}

export interface OpenArtifactRouterPort extends OpenArtifactToolPort {
  getStatus(): Promise<OpenArtifactStatusResponse>
  getArtifactSummary(artifactId: string, options?: { startIfStopped?: boolean }): Promise<OpenArtifactSummary | null>
  listArtifactsAndTypes(): Promise<OpenArtifactListResponse>
  openArtifact(artifactId: string): Promise<OpenArtifactOpenResponse>
  updateArtifactMetadata(artifactId: string, patch: UpdateOpenArtifactMetadataRequest): Promise<OpenArtifactSummary>
  deleteArtifact(artifactId: string): Promise<{ deleted: true; id: string }>
  fetchArtifactThumbnail(artifactId: string, version?: string): Promise<{ bytes: Uint8Array; contentType: string } | null>
  subscribe(listener: (event: OpenArtifactSseEvent) => void): () => void
}

export interface ModelUsageRouterPort {
  retention(workspaceId: string): unknown
  updateRetention(context: ActorContext, input: ModelUsageRetentionUpdate, key: string): unknown
  pricing(): ModelPricingConfig
  reconcile(
    context: ActorContext,
    attemptId: string,
    input: z.infer<typeof modelUsageReconcileSchema>,
    key: string,
    administratorAuthorized?: boolean,
  ): ModelUsageAttempt
  reprice(
    context: ActorContext,
    attemptId: string,
    input: z.infer<typeof modelUsageRepriceSchema>,
    key: string,
    administratorAuthorized?: boolean,
  ): ModelUsageAttempt
  controlFor(context: ActorContext): unknown
  updateControl(context: ActorContext, input: ModelUsageControlUpdate, key: string): unknown
  overview(context: ActorContext, filter: ModelUsageFilter): unknown
  list(context: ActorContext, filter: ModelUsageFilter): unknown
  detail(context: ActorContext, attemptId: string): ModelUsageAttempt | undefined
}

export interface ConsultationDialoguePort {
  readonly configured: boolean
  ask(input: {
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    expectedConsultationVersion: number
    idempotencyKey: string
    message: string
    llmHeaders?: Headers
  }): Promise<z.infer<typeof sendConsultationMessageResponseSchema>>
  retryReply(input: {
    context: ActorContext
    encounterId: string
    expectedConsultationVersion: number
    idempotencyKey: string
    llmHeaders?: Headers
  }): Promise<z.infer<typeof retryConsultationReplyResponseSchema>>
  resumePending(): Promise<void>
  close(): Promise<void>
}

export interface AgentOutputScorerRouterPort {
  evaluateHttp(input: {
    context: ActorContext
    rawBody: unknown
  }): unknown
}

export interface AgentRetrievalToolBridgePort {
  search(
    actor: { readonly actorId: string; readonly workspaceId: string; readonly epoch: string; readonly roleCode: string },
    request: RetrievalSearchRequest,
  ): Promise<RetrievalSearchResponse>
  fetchItem(
    actor: { readonly actorId: string; readonly workspaceId: string; readonly epoch: string; readonly roleCode: string },
    input: {
      readonly itemId?: string | undefined
      readonly identifiers?: RetrievalIdentifiers | undefined
      readonly url?: string | undefined
      readonly providerId?: RetrievalProviderId | undefined
    },
  ): Promise<{ readonly item: RetrievalItem; readonly fromCache: boolean }>
  retainItem(
    actor: { readonly actorId: string; readonly workspaceId: string; readonly epoch: string; readonly roleCode: string },
    input: {
      readonly itemId?: string | undefined
      readonly identifiers?: RetrievalIdentifiers | undefined
      readonly url?: string | undefined
    },
  ): Promise<{ readonly retained: boolean; readonly item: RetrievalItem; readonly rightsDecision: ContentRightsEvaluationResult }>
  getItemSection(
    actor: { readonly actorId: string; readonly workspaceId: string; readonly epoch: string; readonly roleCode: string },
    itemId: string,
    locator?: string,
  ): { readonly item: RetrievalItem; readonly locator: string; readonly heading: string; readonly text: string } | undefined
}

export interface AgentAutomationToolBridgePort {
  createSchedule(
    actor: { readonly actorId: string; readonly workspaceId: string; readonly epoch: string; readonly roleCode: string },
    input: CreateAutomationScheduleRequest,
  ): AutomationSchedule
  listSchedules?(
    workspaceId: string,
    options?: { readonly actorId?: string | undefined },
  ): readonly AutomationSchedule[]
  pauseSchedule?(
    actor: { readonly actorId: string; readonly workspaceId: string; readonly epoch: string; readonly roleCode: string },
    scheduleId: string,
  ): AutomationSchedule
  resumeSchedule?(
    actor: { readonly actorId: string; readonly workspaceId: string; readonly epoch: string; readonly roleCode: string },
    scheduleId: string,
  ): AutomationSchedule
  deleteSchedule?(
    actor: { readonly actorId: string; readonly workspaceId: string; readonly epoch: string; readonly roleCode: string },
    scheduleId: string,
  ): { readonly deleted: boolean; readonly scheduleId: string }
  listInbox?(
    workspaceId: string,
    actorId: string,
    options?: { readonly state?: ActorInboxState | 'all' | undefined; readonly limit?: number | undefined },
  ): readonly ActorInboxItem[]
  unreadInboxCount?(workspaceId: string, actorId: string): number
  markInboxState?(
    actor: { readonly actorId: string; readonly workspaceId: string; readonly epoch: string; readonly roleCode: string },
    inboxItemId: string,
    state: ActorInboxState,
  ): ActorInboxItem
  snoozeInboxItem?(
    actor: { readonly actorId: string; readonly workspaceId: string; readonly epoch: string; readonly roleCode: string },
    inboxItemId: string,
    minutes: number,
  ): ActorInboxItem
}

export interface AgentRuntimePort {
  readonly agentSessions: AgentSessionsRouterPort
  readonly artifacts?: ArtifactsRouterPort | undefined
  readonly openArtifact?: OpenArtifactRouterPort | undefined
  readonly modelUsage?: ModelUsageRouterPort | undefined
  readonly consultationDialogue?: ConsultationDialoguePort | undefined
  readonly agentOutputScorer?: AgentOutputScorerRouterPort | undefined
  attachOperationClient(client: OperationClient): void
  attachMirageBridge?(bridge: AgentMirageToolBridgePort | undefined): void
  attachLakehouseBridge?(bridge: AgentLakehouseToolBridgePort | undefined): void
  attachApplicationsBridge?(bridge: AgentApplicationsToolBridgePort | undefined): void
  attachDataStudioBridge?(bridge: AgentDataStudioToolBridgePort | undefined): void
  attachResearchStudioBridge?(bridge: AgentResearchStudioToolBridgePort | undefined): void
  attachRetrievalBridge?(bridge: AgentRetrievalToolBridgePort | undefined): void
  attachAutomationBridge?(bridge: AgentAutomationToolBridgePort | undefined): void
  attachComputeBridge?(bridge: AgentComputeToolBridgePort | undefined): void
  attachClinicalDataBridge?(bridge: AgentClinicalDataToolBridgePort | undefined): void
  close(): Promise<void>
}

export const AGENT_RUNTIME_PORT = createPortToken<AgentRuntimePort>('agent-runtime.port', {
  owner: 'agent-runtime',
  description: 'L4 Agent runtime, OperationClient tool projections, artifacts, model usage, and patient consultation dialogue',
})
