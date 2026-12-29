import type { FetchFunction } from '@earendil-works/pi-ai'
import type { AmbientView } from '@clinmesh/contracts/voice'
import type { ClinicalChangesetSubjectKind } from '@clinmesh/contracts/clinical-proposal'
import type {
  AmbientTriggerActionResponse,
  AmbientTriggerKind,
  AmbientTriggerRun,
  EncounterReviewResponse,
} from '@clinmesh/contracts/encounter-review'
import type {
  AgentDevReflectionSettings,
  AgentExecutionPolicy,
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
  UpdateAgentExecutionPolicyRequest,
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
  ModelUsageControlScope,
  ModelUsageControlUpdate,
  ModelUsageFeature,
  ModelUsageFeatureQuotaUpdateInput,
  ModelUsageFeatureQuotaUpdateResponse,
  ModelUsageFeatureQuotasResponse,
  ModelUsageFilter,
  ModelUsageOutcome,
  ModelUsageRejectionDimension,
  ModelUsageReservationBoundary,
  ModelUsageRetentionUpdate,
  ModelUsageUrgency,
  modelUsageControlCodeSchema,
  modelUsageReconcileSchema,
  modelUsageRepriceSchema,
} from '@clinmesh/contracts/model-usage'
import type { ModelPricingConfig } from '@clinmesh/contracts/model-pricing'
import type {
  OpenArtifactConfig,
  OpenArtifactListResponse,
  OpenArtifactOpenResponse,
  OpenArtifactSseEvent,
  OpenArtifactStatusResponse,
  OpenArtifactSummary,
  OpenArtifactWakeAnswer,
  OpenArtifactWakeDeliverParams,
  UpdateOpenArtifactConfigRequest,
  UpdateOpenArtifactMetadataRequest,
} from '@clinmesh/contracts/open-artifact'
import type {
  ConversationId,
  Extension,
  ToolRegistration,
} from '@earendil-works/pi-durable'
import type {
  RoleCode,
  retryConsultationReplyResponseSchema,
  consultationQuestionResponseSchema,
} from '@clinmesh/contracts/his'
import type { ContractModuleId, WorldMode } from '@clinmesh/contracts/runtime-assembly'
import type { z } from 'zod'
import { createPortToken, type ActorContext, type RecoveredCommandReceipt } from '../../kernel/index.ts'
import type { ChatCompletionsErrorCode } from '../../infrastructure/ai/openai-chat-completions.ts'

export type AgentSessionActor = ActorContext & {
  /**
   * Authenticated clinician role grants visible together in unified doctor history
   * (e.g. a doctor holding both `outpatient-doctor` and `inpatient-doctor`).
   */
  readonly accessibleRoleCodes?: readonly string[] | undefined
  /** 当前账号在工作区内全部处于 active 状态的执业岗位角色编码（跨页切岗后用于核验自有锁定会话访问权）。 */
  readonly availableRoleCodes?: readonly string[] | undefined
}

/**
 * 内置临床助手委托会话执行上下文（不含任何医生 Cookie 或口令凭据）。
 * 持久化自对话创建时锁定的请求级执业岗位，用于进程内不可伪造的委托会话分发。
 */
export interface DelegatedHisSessionContext {
  readonly actorId: string
  readonly delegatingActorId: string
  readonly delegatedSessionId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly scenarioRunId: string
  readonly practitionerRoleId: string
  readonly practitionerId: string
  readonly roleCode: RoleCode
  readonly organizationId: string
  readonly locationId: string
  readonly origin: string
  readonly caseId: string | null
  readonly encounterId: string | null
  readonly patientId?: string | null
}

export interface AssistantSessionScope {
  readonly origin: string
  readonly practitionerRoleId?: string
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

export interface ResolvedClinicalSubject {
  readonly subjectKind: 'outpatient' | 'inpatient' | 'patient'
  readonly subjectId: string
  readonly patientId: string
}

export interface AgentScopeResolverPort {
  resolveAuthoritativeSessionScope(input: {
    workspaceId: string
    epoch: string
    patientId: string | null
    encounterId: string | null
    caseId: string | null
  }): ResolvedPatientScope
  resolveClinicalSubject?(input: {
    workspaceId: string
    epoch: string
    patientId: string | null
    encounterId: string | null
    caseId: string | null
  }): ResolvedClinicalSubject | null
  assertBoundPatientScopeForOperation(
    auth: AssistantSessionScope,
    operationId: string | undefined,
    rawArgs: unknown,
  ): void
  normalizeAndAssertBoundPatientScopeForOperation?(
    auth: AssistantSessionScope,
    operationId: string,
    rawArgs: Record<string, unknown>,
  ): Record<string, unknown>
}

export interface OpenArtifactOwnerScope {
  readonly actorId: string
  readonly sessionId: string
  readonly workspaceId?: string | undefined
  readonly roleCode?: string | undefined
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
  actorId?: string | null | undefined
  actorKind?: 'human' | 'agent' | 'system' | undefined
  delegatingActorId?: string | null | undefined
  delegatedSessionId?: string | null | undefined
  practitionerId?: string | null | undefined
  practitionerRoleId?: string | null | undefined
  organizationId?: string | null | undefined
  locationId?: string | null | undefined
  scenarioRunId?: string | null | undefined
}

/**
 * Strictly clinician-visible read-only clinical data port for Clinician Assistant
 * tools and `@` clinical entity mentions. Never accesses hidden Case Truth or raw pixels.
 */
export type VisibleClinicalSection = 'summary' | 'labs' | 'imaging' | 'medications' | 'vitals'

export interface VisibleClinicalSectionOutcome {
  readonly ok: boolean
  readonly text: string
  readonly code?: 'UNBOUND_CASE' | 'UNAUTHORIZED' | 'NOT_FOUND' | 'READ_FAILED'
}

export interface VisibleCaseReader {
  readVisibleCaseSummary(scope: VisibleClinicalScope): string
  readVisiblePatientName?(scope: VisibleClinicalScope): string | null
  readLabResults?(scope: VisibleClinicalScope): string
  readImagingReports?(scope: VisibleClinicalScope): string
  readMedicationOrders?(scope: VisibleClinicalScope): string
  readVitalTrends?(scope: VisibleClinicalScope): string
  readVisibleClinicalSection?(section: VisibleClinicalSection, scope: VisibleClinicalScope): VisibleClinicalSectionOutcome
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
    urgency?: ModelUsageUrgency
    /** Trusted task state, read inside admission and consumed by the task reservation. */
    hasManualRetryAuthorization?: () => boolean
    reservationBoundary?: ModelUsageReservationBoundary
  }, reserve?: () => void): string
  /** Persist observed consumption without declaring the external request complete. */
  checkpoint(attemptId: string, usage: ModelTokenUsage, configuration?: ModelUsageConfiguration): void
  settle(attemptId: string, outcome: ModelUsageOutcome): void
}

export interface ModelUsageMeterPort extends ModelUsageRecorder {
  assertAdmissible(input: {
    workspaceId: string
    kind: 'initial' | 'format-repair' | 'rate-limit-retry'
    provider: string
    model: string
    feature?: ModelUsageFeature
    urgency?: ModelUsageUrgency
    reservationBoundary?: ModelUsageReservationBoundary
  }): void
  run<T>(workspaceId: string, signal: AbortSignal | undefined, invoke: (signal: AbortSignal) => Promise<T>): Promise<T>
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
  | 'AGENT_SESSION_RECOVERY_PENDING'
  | 'AGENT_SESSION_UNRECOVERABLE'
  | 'AGENT_SESSION_RETRY_UNAVAILABLE'
  | 'AGENT_SESSION_INVALID'
  | 'AGENT_APPROVAL_NOT_FOUND'

export class AgentSessionError extends Error {
  readonly code: AgentSessionErrorCode
  readonly status: 400 | 401 | 403 | 404 | 409 | 503

  constructor(code: AgentSessionErrorCode, message: string, status?: 400 | 401 | 403 | 404 | 409 | 503) {
    super(message)
    this.name = 'AgentSessionError'
    this.code = code
    this.status = status ?? (
      code === 'AGENT_AUTH_CONTEXT_EXPIRED'
        ? 401
        : code === 'LLM_PROVIDER_UNCONFIGURED' || code === 'LLM_TIMEOUT' || code === 'LLM_REQUEST_FAILED' || code === 'LLM_RATE_LIMITED' || code === 'LLM_AUTH_FAILED'
          ? 503
          : code === 'AGENT_SESSION_NOT_FOUND'
            ? 404
            : code === 'AGENT_SESSION_FORBIDDEN'
              ? 403
              : code === 'AGENT_SESSION_BUSY' || code === 'AGENT_SESSION_RETRY_UNAVAILABLE' || code === 'AGENT_SESSION_RECOVERY_PENDING' || code === 'AGENT_SESSION_UNRECOVERABLE'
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

export interface ModelUsageControlErrorDetails {
  readonly dimension?: ModelUsageRejectionDimension | null | undefined
  readonly remaining?: number | null | undefined
  readonly required?: number | null | undefined
  readonly recoveryState?: string | undefined
  readonly feature?: ModelUsageFeature | null | undefined
}

export class ModelUsageControlError extends Error {
  readonly status = 409
  readonly dimension: ModelUsageRejectionDimension | null
  readonly remaining: number | null
  readonly required: number | null
  readonly recoveryState: string | undefined
  readonly feature: ModelUsageFeature | null

  constructor(
    readonly code: z.infer<typeof modelUsageControlCodeSchema>,
    readonly scope: ModelUsageControlScope,
    details: ModelUsageControlErrorDetails = {},
  ) {
    super('The model request is waiting for its execution policy')
    this.name = 'ModelUsageControlError'
    this.dimension = details.dimension ?? null
    this.remaining = details.remaining ?? null
    this.required = details.required ?? null
    this.recoveryState = details.recoveryState
    this.feature = details.feature ?? null
  }

  withFeature(feature: ModelUsageFeature): ModelUsageControlError {
    return new ModelUsageControlError(this.code, this.scope, {
      dimension: this.dimension,
      remaining: this.remaining,
      required: this.required,
      recoveryState: this.recoveryState,
      feature,
    })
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
    readonly code: 'ROLE_NOT_ALLOWED' | 'OPERATION_IDENTITY_NOT_ALLOWED' | 'EXPECTED_VERSION_CONFLICT' | 'NOT_FOUND' | 'MODEL_USAGE_CORRECTION_INVALID',
    readonly status: 403 | 404 | 409,
  ) {
    super(
      code === 'ROLE_NOT_ALLOWED'
        ? 'An administrator role is required'
        : code === 'OPERATION_IDENTITY_NOT_ALLOWED'
          ? 'Only a human administrator is allowed to perform this operation'
          : 'The model policy changed; reload before saving',
    )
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
  readonly actorKind?: ActorContext['actorKind'] | undefined
  readonly agentGrantId?: string | undefined
  readonly agentGrantPurpose?: ActorContext['agentGrantPurpose'] | undefined
  readonly autoProposalId?: string | undefined
  readonly delegatedSessionId?: string | null | undefined
  readonly delegatingActorId?: string | null | undefined
  readonly locationId?: string | undefined
  readonly organizationId?: string | undefined
  readonly practitionerId?: string | undefined
  readonly practitionerRoleId?: string | undefined
  readonly scenarioRunId?: string | undefined
  readonly systemScope?: ActorContext['systemScope'] | undefined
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
  ): Promise<unknown>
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

export interface AgentCollaborationCanvasSessionContext {
  readonly sessionId: string
  readonly actorId: string
  readonly workspaceId?: string | undefined
  readonly roleCode?: string | undefined
  readonly kind: 'clinician-assistant' | 'patient-agent'
  readonly presentationEnabled: boolean
  readonly isClinicalDrawer: boolean
}

export interface AgentCollaborationCanvasToolsBundle {
  readonly extension: Extension
  readonly tools: readonly ToolRegistration[]
  readonly systemPromptGuidance: string
}

export interface AgentCollaborationCanvasServicePort extends OpenArtifactRouterPort {
  isEnabled(): boolean
  applyConfig(patch: UpdateOpenArtifactConfigRequest): OpenArtifactConfig
  resetConfig(): OpenArtifactConfig
  startDaemon(): Promise<OpenArtifactStatusResponse>
  stopDaemon(): Promise<OpenArtifactStatusResponse>
  restartDaemon(): Promise<OpenArtifactStatusResponse>
  setWakeHandler(
    handler: (params: OpenArtifactWakeDeliverParams) => OpenArtifactWakeAnswer | Promise<OpenArtifactWakeAnswer>,
  ): void
  attachSession(sessionId: string, title?: string, status?: 'idle' | 'running' | 'waiting' | 'error'): Promise<void>
  setSessionStatus(sessionId: string, status: 'idle' | 'running' | 'waiting' | 'error'): Promise<void>
  detachSession(sessionId: string): Promise<void>
  close(): void
}

export interface AgentCollaborationCanvasBridgePort {
  readonly service: AgentCollaborationCanvasServicePort
  createToolsBundle(
    resolveSessionContext: (conversationId: ConversationId) => Promise<AgentCollaborationCanvasSessionContext | undefined>,
  ): AgentCollaborationCanvasToolsBundle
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

export interface AgentActiveAssemblyFilter {
  readonly enabledModules?: readonly ContractModuleId[] | undefined
  readonly worldMode?: WorldMode | undefined
}

export interface AgentOutputTelemetryEvent {
  readonly workspaceId: string
  readonly epoch: string
  readonly actorId: string
  readonly operation: string
  readonly outcome: 'success' | 'failed'
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
}

export interface AgentOutputTelemetryPort {
  record(event: AgentOutputTelemetryEvent): void
}

export const AGENT_OUTPUT_TELEMETRY_PORT = createPortToken<AgentOutputTelemetryPort>(
  'agent-runtime.output-telemetry',
  {
    owner: 'agent-runtime',
    description: 'Optional telemetry hook port for recording clinician assistant output evaluation and turn outcomes',
  },
)

export interface AgentSessionRecoveryReader {
  readChangeset(scope: { workspaceId: string; epoch: string }, query:
    { changesetId: string } | { subjectKind: ClinicalChangesetSubjectKind; subjectId: string }
  ): { readonly changesetId: string; readonly patientId: string; readonly subjectKind: ClinicalChangesetSubjectKind;
    readonly subjectId: string; readonly groupIds: readonly string[] } | undefined
  lookupReceipt(identity: {
    workspaceId: string; epoch: string; actorId: string; practitionerRoleId: string | null;
    delegatingActorId: string | null; delegatedSessionId: string | null; operation: string; idempotencyKey: string
  }): RecoveredCommandReceipt | undefined
  readProposal(scope: { workspaceId: string; epoch: string }, proposalId: string): {
    readonly patientId: string | null; readonly subjectKind: string | null; readonly subjectId: string | null
  } | undefined
}

export interface PrevisitMultiStepTraceToolResult {
  readonly toolName: string
  readonly ok: boolean
  readonly summary: string
}

export interface PrevisitMultiStepTraceEntry {
  readonly requestId: string
  readonly status: 'completed' | 'budget_exhausted' | 'invalid_format' | 'preview_mismatch' | 'unavailable' | 'aborted'
  readonly stepsUsed: number
  readonly toolCallsUsed: number
  readonly skills: readonly string[]
  readonly toolsUsed: readonly string[]
  readonly model: string | null
  readonly provider: string | null
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly totalTokens: number | null
  readonly reason: string | null
  readonly at: string
  readonly durationMs?: number | null | undefined
  readonly toolResults?: readonly PrevisitMultiStepTraceToolResult[] | undefined
  readonly authorizedContextSummary?: string | null | undefined
  readonly patientText?: string | null | undefined
  readonly assistantReply?: string | null | undefined
}

export interface AgentSessionsRouterPort {
  readonly providers: {
    readonly serverDefaultStatus: unknown
    readonly localProvidersEnabled: boolean
    getInferenceFetch?(isServerDefault: boolean): FetchFunction
    getCatalog(options?: { force?: boolean; includeLocalProviders?: boolean }): unknown
    testConnection(
      body: unknown,
      headers: Headers,
      signal: AbortSignal,
      options?: {
        allowLocalProviders?: boolean
        usageActor?: Pick<ActorContext, 'workspaceId' | 'epoch' | 'actorId' | 'practitionerRoleId'>
      },
    ): Promise<unknown>
  }
  isDevReflectionMounted?(): boolean
  readPrevisitMultiStepTrace?(taskKey: string): Promise<readonly PrevisitMultiStepTraceEntry[]>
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
  isCodeExecutionEnabled(workspaceId: string): boolean
  getExecutionPolicy(actor: AgentSessionActor): AgentExecutionPolicy
  updateExecutionPolicy(actor: AgentSessionActor, body: UpdateAgentExecutionPolicyRequest): Promise<AgentExecutionPolicy>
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
  attachCollaborationCanvasBridge?(bridge: AgentCollaborationCanvasBridgePort | undefined): Promise<void> | void
  setActiveAssemblyFilter?(filter: AgentActiveAssemblyFilter | undefined): void
  getActiveAssemblyFilter?(): AgentActiveAssemblyFilter | undefined
  getRoleAllowedHisToolNames?(roleCode: string): readonly string[]
  getRoleDelegatedHisToolNames?(roleCode: string): readonly string[]
  completeStartupRecovery?(reader: AgentSessionRecoveryReader): Promise<void>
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
  openArtifact(
    artifactId: string,
    options?: { readonly roleCode?: string | undefined },
  ): Promise<OpenArtifactOpenResponse>
  updateArtifactMetadata(artifactId: string, patch: UpdateOpenArtifactMetadataRequest): Promise<OpenArtifactSummary>
  deleteArtifact(artifactId: string): Promise<{ deleted: true; id: string }>
  fetchArtifactThumbnail(
    artifactId: string,
    version?: string,
    options?: { readonly roleCode?: string | undefined },
  ): Promise<{ bytes: Uint8Array; contentType: string } | null>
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
  featureQuotas(context: ActorContext): ModelUsageFeatureQuotasResponse
  updateFeatureQuota(
    context: ActorContext,
    input: ModelUsageFeatureQuotaUpdateInput,
    key: string,
  ): ModelUsageFeatureQuotaUpdateResponse
  overview(context: ActorContext, filter: ModelUsageFilter): unknown
  list(context: ActorContext, filter: ModelUsageFilter): unknown
  detail(context: ActorContext, attemptId: string): ModelUsageAttempt | undefined
}

export interface ConsultationDialoguePort {
  readonly askPatient?: {
    state(context: ActorContext, encounterId: string, change?: { enabled: boolean; key: string }): { available: boolean; enabled: boolean }
  } | undefined
  readonly configured: boolean
  ask(input: {
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    expectedConsultationVersion: number
    idempotencyKey: string
    message: string
    llmHeaders?: Headers
  }): Promise<z.infer<typeof consultationQuestionResponseSchema>>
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

export interface AmbientVoiceReaderPort {
  readAmbientScribe(actor: ActorContext, caseId: string): AmbientView | undefined
  onAmbientSegmentSaved?(listener: (payload: { readonly actor: ActorContext; readonly caseId: string }) => void): () => void
}

export interface AmbientRunStatusEvent {
  readonly scope: { readonly workspaceId: string; readonly epoch: string }
  readonly caseId: string
  readonly runId?: string | undefined
  readonly status?: AmbientTriggerRun['status'] | undefined
}

export interface AmbientTriggerPort {
  readEncounterReview(actor: ActorContext, caseId: string): Promise<EncounterReviewResponse>
  retry(actor: ActorContext, caseId: string, options?: { readonly turnId?: string }): AmbientTriggerActionResponse
  setPaused(actor: ActorContext, caseId: string, paused: boolean): AmbientTriggerActionResponse
  schedule(actor: ActorContext, caseId: string, triggerKind: AmbientTriggerKind, options?: { readonly force?: boolean; readonly turnId?: string }): AmbientTriggerRun | undefined
  onRunUpdated?(listener: (event: AmbientRunStatusEvent) => void): () => void
  attachAmbientVoiceReader?(reader: AmbientVoiceReaderPort | undefined): void
  waitForIdle(scope: { workspaceId: string; epoch: string }, caseId: string): Promise<void>
  stopAll(): void
}

export interface AgentRuntimePort {
  readonly agentSessions: AgentSessionsRouterPort
  readonly artifacts?: ArtifactsRouterPort | undefined
  readonly openArtifact?: OpenArtifactRouterPort | undefined
  readonly modelUsage?: ModelUsageRouterPort | undefined
  readonly modelUsageMeter?: ModelUsageMeterPort | undefined
  readonly consultationDialogue?: ConsultationDialoguePort | undefined
  readonly agentOutputScorer?: AgentOutputScorerRouterPort | undefined
  readonly visibleCaseReader?: VisibleCaseReader | undefined
  readonly ambientTrigger?: AmbientTriggerPort | undefined
  attachOperationClient(client: OperationClient): void
  attachMirageBridge?(bridge: AgentMirageToolBridgePort | undefined): void
  attachLakehouseBridge?(bridge: AgentLakehouseToolBridgePort | undefined): void
  attachCollaborationCanvasBridge?(bridge: AgentCollaborationCanvasBridgePort | undefined): Promise<void> | void
  attachAmbientVoiceReader?(reader: AmbientVoiceReaderPort | undefined): void
  close(): Promise<void>
}

export const AGENT_RUNTIME_PORT = createPortToken<AgentRuntimePort>('agent-runtime.port', {
  owner: 'agent-runtime',
  description: 'L4 Agent runtime, OperationClient tool projections, artifacts, model usage, and patient consultation dialogue',
})
