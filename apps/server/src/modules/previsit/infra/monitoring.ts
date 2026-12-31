import { createHash } from 'node:crypto'
import { z } from 'zod'
import type {
  ContextItem,
  ModelCallDetail,
  ModelCallSummary,
} from '@clinmesh/contracts/agent-sessions'
import {
  previsitMonitorAttachmentSummarySchema,
  previsitMonitorAuthorizedContextSchema,
  previsitMonitorContextResponseSchema,
  previsitMonitorFactChangeSchema,
  previsitMonitorSessionDetailSchema,
  previsitMonitorSessionListResponseSchema,
  previsitMonitorSessionSummarySchema,
  previsitMonitorSupplementSchema,
  previsitMonitorTokenUsageSchema,
  previsitMonitorTurnSchema,
  previsitResolvedServiceModelSchema,
  previsitServiceModelEntrySchema,
  previsitServiceModelsResponseSchema,
  previsitServiceProviderSchema,
  validatePrevisitServiceModelResponseSchema,
  type PrevisitMonitorAuthorizedContext,
  type PrevisitMonitorFactChange,
  type PrevisitMonitorSessionDetail,
  type PrevisitMonitorSessionListResponse,
  type PrevisitMonitorSessionSummary,
  type PrevisitMonitorTokenUsage,
  type PrevisitMonitorToolResultSummary,
  type PrevisitMonitorTurn,
  type PrevisitResolvedServiceModel,
  type PrevisitServiceCapability,
  type PrevisitServiceModelEntry,
  type PrevisitServiceModelPatchEntry,
  type PrevisitServiceModelsResponse,
  type PrevisitServiceProvider,
  type ValidatePrevisitServiceModelRequest,
  type ValidatePrevisitServiceModelResponse,
} from '@clinmesh/contracts/previsit-monitor'
import { previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import {
  ByokSsrfError,
  createByokSsrfGuard,
  type ByokSsrfGuard,
} from '../../../infrastructure/agents/byok-ssrf-guard.ts'
import { redactLlmSecrets } from '../../../infrastructure/agents/byok-provider-resolver.ts'
import {
  WorkspaceContextError,
  createPortToken,
  maskCredentialPreview,
  resolveActorKind,
  type ActorContext,
  type DeploymentPolicyGuard,
  type KernelModelExecutionPort,
  type PrevisitRuntimeLlmTarget,
  type PrevisitRuntimeVoiceTarget,
  type PrevisitServiceModelResolverPort,
  type ServerCredentialStorePort,
  type UnitOfWork,
} from '../../../kernel/index.ts'
import type {
  ClinicalEvidenceOutpatientContext,
  ClinicalEvidencePort,
  OutpatientSubjectResolverPort,
  VisitFactsPort,
} from '../../clinical-evidence/ports.ts'
import type { PatientChannelPort } from '../../identity/ports.ts'
import { fallbackReasonSchema } from '../fallback.ts'
import { processingSchema } from '../diagnostics.ts'
import type {
  EphemeralPrevisitTaskStore,
  PrevisitTrialMonitorSnapshot,
} from './ephemeral-tasks.ts'

export type PrevisitMonitorErrorCode =
  | 'PREVISIT_MONITOR_NOT_FOUND'
  | 'PREVISIT_MONITOR_FORBIDDEN'
  | 'PREVISIT_SERVICE_MODEL_INVALID'
  | 'PREVISIT_SERVICE_MODEL_UNAVAILABLE'

export class PrevisitMonitorError extends Error {
  readonly code: PrevisitMonitorErrorCode
  readonly status: 400 | 403 | 404 | 503

  constructor(code: PrevisitMonitorErrorCode, message: string) {
    super(message)
    this.name = 'PrevisitMonitorError'
    this.code = code
    this.status = code === 'PREVISIT_MONITOR_NOT_FOUND'
      ? 404
      : code === 'PREVISIT_MONITOR_FORBIDDEN'
        ? 403
        : code === 'PREVISIT_SERVICE_MODEL_UNAVAILABLE'
          ? 503
          : 400
  }
}

export interface AgentRuntimeTraceToolResult {
  readonly toolName: string
  readonly ok: boolean
  readonly summary: string
}

export interface AgentRuntimeTraceEntry {
  readonly requestId: string
  readonly status: string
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
  readonly toolResults?: readonly AgentRuntimeTraceToolResult[] | undefined
  readonly authorizedContextSummary?: string | null | undefined
  readonly patientText?: string | null | undefined
  readonly assistantReply?: string | null | undefined
}

export interface AgentRuntimeBridgeView {
  readonly agentSessions: {
    readonly providers: {
      readonly serverDefaultStatus: unknown
      getServerDefaultConfig?(): {
        readonly provider: 'openai-compatible'
        readonly baseUrl: string
        readonly apiKey: string
        readonly defaultModel: string
        readonly consultationModel?: string | undefined
        readonly patientModel?: string | undefined
        readonly timeoutMs: number
        readonly maxResponseBytes?: number | undefined
      } | undefined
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
    readPrevisitMultiStepTrace?(taskKey: string): Promise<readonly AgentRuntimeTraceEntry[]>
  }
}

export interface VoiceBridgeView {
  getConfig(overrides?: { readonly apiKey?: string | undefined; readonly workspace?: string | undefined }): {
    readonly sttProvider: string
    readonly ttsProvider: string
    readonly sttAvailable: boolean
    readonly ttsAvailable: boolean
    readonly defaultVoice?: string | undefined
  }
}

export const AGENT_RUNTIME_TRACE_TOKEN = createPortToken<AgentRuntimeBridgeView>('agent-runtime.port')
export const VOICE_SERVICE_TOKEN = createPortToken<VoiceBridgeView>('voice.port')

export interface PrevisitTurnObservationInput {
  readonly workspaceId: string
  readonly epoch: string
  readonly scopeId: string
  readonly patientId: string
  readonly sessionId: string
  readonly turnIndex: number
  readonly at: string
  readonly provider?: string | null | undefined
  readonly model?: string | null | undefined
  readonly durationMs?: number | null | undefined
  readonly inputTokens?: number | null | undefined
  readonly outputTokens?: number | null | undefined
  readonly totalTokens?: number | null | undefined
  readonly skills?: readonly string[] | null | undefined
  readonly toolsUsed?: readonly string[] | null | undefined
  readonly toolResults?: readonly PrevisitMonitorToolResultSummary[] | null | undefined
  readonly authorizedContextSummary?: string | null | undefined
}

export interface PrevisitServiceModelValidatorInput {
  readonly workspaceId: string
  readonly capability: PrevisitServiceCapability
  readonly mode: 'inherit' | 'custom'
  readonly effectiveSource: PrevisitResolvedServiceModel['effectiveSource']
  readonly effectiveProvider: string | null
  readonly effectiveModelId: string | null
  readonly baseUrl: string | null
  readonly hasApiKey: boolean
  readonly signal?: AbortSignal | undefined
}

export type PrevisitServiceModelValidator = (
  input: PrevisitServiceModelValidatorInput,
) => Promise<{
  readonly ok: boolean
  readonly message: string
  readonly verifiedBy?: ValidatePrevisitServiceModelResponse['verifiedBy'] | undefined
  readonly errorCode?: string | null | undefined
  readonly latencyMs?: number | undefined
}>

const CAPABILITIES: readonly PrevisitServiceCapability[] = ['intake', 'vision', 'stt', 'tts']
const LLM_PROVIDERS = new Set<PrevisitServiceProvider>(['openai-compatible', 'anthropic', 'gemini'])
const SUPPORTED_RUNTIME_VOICE_PROVIDERS = new Set<PrevisitServiceProvider>(['bailian', 'mock'])
const CAPABILITY_ALLOWED_PROVIDERS: Readonly<Record<PrevisitServiceCapability, ReadonlySet<PrevisitServiceProvider>>> = {
  intake: new Set(['openai-compatible', 'anthropic', 'gemini', 'mock']),
  vision: new Set(['openai-compatible', 'anthropic', 'gemini', 'mock']),
  stt: new Set(['bailian', 'funasr', 'openai-compatible', 'mock']),
  tts: new Set(['bailian', 'cosyvoice', 'openai-compatible', 'mock']),
}

const DEFAULT_CONTEXT_WINDOW = 128_000
const DEFAULT_MAX_OUTPUT_TOKENS = 4_096

const formalTaskRowSchema = z.object({
  visitId: z.string(),
  patientId: z.string(),
  visitDate: z.string(),
  revision: z.number().int().nonnegative(),
  content: z.string(),
  receipt: z.string().nullable(),
})

const supplementRowSchema = z.object({
  supplementId: z.string(),
  sessionId: z.string(),
  author: z.enum(['patient', 'family']),
  source: z.enum(['patient-text', 'patient-voice']),
  text: z.string(),
  at: z.string(),
})

const storedServiceConfigEntrySchema = z.strictObject({
  mode: z.enum(['inherit', 'custom']),
  provider: previsitServiceProviderSchema.nullable(),
  modelId: z.string().min(1).max(160).nullable(),
  baseUrl: z.string().min(1).max(500).nullable(),
  hasApiKey: z.boolean(),
  apiKeyPreview: z.string().max(32).nullable(),
  updatedAt: z.string().min(1).nullable(),
})

const storedServiceModelsSchema = z.strictObject({
  version: z.number().int().nonnegative(),
  updatedAt: z.string().min(1).nullable(),
  services: z.strictObject({
    intake: storedServiceConfigEntrySchema,
    vision: storedServiceConfigEntrySchema,
    stt: storedServiceConfigEntrySchema,
    tts: storedServiceConfigEntrySchema,
  }),
})

type StoredServiceConfigEntry = z.infer<typeof storedServiceConfigEntrySchema>
type StoredServiceModels = z.infer<typeof storedServiceModelsSchema>

const rawTaskContentSchema = previsitTaskViewSchema.pick({
  opening: true,
  messages: true,
  registration: true,
  turns: true,
}).extend({
  organized: z.boolean().optional(),
  processing: z.array(z.strictObject({ turn: z.number().int().nonnegative(), stats: processingSchema })).optional(),
  fallbacks: z.array(z.strictObject({ turn: z.number().int().nonnegative(), reason: fallbackReasonSchema })).optional(),
  collections: z.array(z.string()).optional(),
  records: z.array(z.unknown()).optional(),
  organization: z.object({
    chiefComplaint: z.string().optional(),
    summary: z.string().optional(),
    degraded: z.boolean().optional(),
  }).loose().optional(),
}).loose()

const rawReceiptSchema = z.object({
  method: z.string(),
  handedAt: z.string(),
  factsVersion: z.number().int().nonnegative().optional(),
}).loose()

const serverDefaultStatusSchema = z.object({
  serverDefaultConfigured: z.boolean().optional(),
  serverDefaultProvider: z.string().nullable().optional(),
  serverDefaultModel: z.string().nullable().optional(),
}).loose()

const testConnectionResultSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative().optional(),
  message: z.string().optional(),
  errorCode: z.string().nullable().optional(),
}).loose()

function computeTaskKey(workspaceId: string, epoch: string, scopeId: string, patientId: string): string {
  return createHash('sha256').update(JSON.stringify([workspaceId, epoch, scopeId, patientId])).digest('hex')
}

function normalizeForTraceMatch(raw: string, maxLen: number): string {
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/giu, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/giu, '')
    .replace(/data:(?:image|application)\/[^;\s]+;base64,[A-Za-z0-9+/=]+/giu, '[media-redacted]')
    .replace(/(?:Bearer\s+[\w.\-+/=]+|sk-[A-Za-z0-9_-]{8,})/gi, '[key-redacted]')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?<!\d)\d{17}[\dXx](?!\d)|(?<!\d)1[3-9]\d{9}(?!\d)/gi, '[pii-redacted]')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned
}

function scoreTraceForTurn(
  msgText: string,
  turnReply: { readonly mode: 'model' | 'raw'; readonly reply: string } | undefined,
  trace: AgentRuntimeTraceEntry,
  traceIndex: number,
): number {
  const mode = turnReply?.mode ?? 'raw'
  const expectedPatient = normalizeForTraceMatch(msgText, 400)
  const tracePatient = trace.patientText ? normalizeForTraceMatch(trace.patientText, 400) : null
  const patientMatch = tracePatient !== null && tracePatient === expectedPatient
  if (tracePatient !== null && !patientMatch) {
    return Number.NEGATIVE_INFINITY
  }

  const expectedReply = turnReply?.reply ? normalizeForTraceMatch(turnReply.reply, 500) : ''
  const traceReply = trace.assistantReply ? normalizeForTraceMatch(trace.assistantReply, 500) : null
  const replyMatch = Boolean(expectedReply && traceReply && traceReply === expectedReply)

  if (trace.status === 'completed' && mode === 'raw' && !replyMatch) {
    return Number.NEGATIVE_INFINITY
  }

  let score = 0
  if (patientMatch && replyMatch) {
    score = 100
  } else if (patientMatch && trace.status === 'completed' && mode === 'model') {
    score = 60
  } else if (patientMatch && trace.status !== 'completed' && mode === 'raw') {
    score = 50
  } else if (patientMatch) {
    score = 30
  } else if (tracePatient === null) {
    const modeMatches = (trace.status === 'completed') === (mode === 'model')
    if (!modeMatches) return Number.NEGATIVE_INFINITY
    score = 10
  }
  return score + traceIndex * 0.001
}

export function alignTracesToTurns(
  messages: ReadonlyArray<{ readonly text: string }>,
  turns: ReadonlyArray<{ readonly mode: 'model' | 'raw'; readonly reply: string } | undefined>,
  traces: readonly AgentRuntimeTraceEntry[],
): Array<AgentRuntimeTraceEntry | undefined> {
  const n = messages.length
  const m = traces.length
  const aligned: Array<AgentRuntimeTraceEntry | undefined> = Array.from({ length: n }, () => undefined)
  if (n === 0 || m === 0) return aligned

  const dp: number[][] = Array.from({ length: n + 1 }, () => Array.from({ length: m + 1 }, () => 0))
  const choice: Array<Array<'skip-turn' | 'skip-trace' | 'match'>> = Array.from(
    { length: n + 1 },
    () => Array.from({ length: m + 1 }, () => 'skip-turn'),
  )

  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      let best = dp[i - 1]![j]!
      let action: 'skip-turn' | 'skip-trace' | 'match' = 'skip-turn'
      if (dp[i]![j - 1]! > best) {
        best = dp[i]![j - 1]!
        action = 'skip-trace'
      }
      const matchScore = scoreTraceForTurn(messages[i - 1]!.text, turns[i - 1], traces[j - 1]!, j - 1)
      if (Number.isFinite(matchScore)) {
        const candidate = dp[i - 1]![j - 1]! + matchScore
        if (candidate > best) {
          best = candidate
          action = 'match'
        }
      }
      dp[i]![j] = best
      choice[i]![j] = action
    }
  }

  let i = n
  let j = m
  while (i > 0 && j > 0) {
    const action = choice[i]![j]!
    if (action === 'match') {
      aligned[i - 1] = traces[j - 1]
      i -= 1
      j -= 1
    } else if (action === 'skip-turn') {
      i -= 1
    } else {
      j -= 1
    }
  }
  return aligned
}

function estimateTokens(text: string): number {
  const trimmed = text.trim()
  if (!trimmed) return 0
  return Math.max(1, Math.ceil(trimmed.length / 4))
}

function sanitizeMonitorText(raw: string, extraSecrets: Iterable<string> = []): string {
  const withoutHidden = raw
    .replace(/<think>[\s\S]*?<\/think>/giu, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/giu, '')
    .replace(/data:(?:image|application)\/[^;\s]+;base64,[A-Za-z0-9+/=]+/giu, '[已脱敏媒体载荷]')
    .replace(/(?:chain[-_\s]?of[-_\s]?thought)\s*[:=][^\n]*/giu, '[已脱敏推理内容]')
    .replace(/\b(?:x-api-key|api[_-]?key)\s*[:=]\s*[^\s"',}]+/giu, '[已脱敏密钥]')
    .replace(/\bBearer\s+[\w.\-+/=]+/giu, 'Bearer [已脱敏]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[已脱敏密钥]')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?<!\d)\d{17}[\dXx](?!\d)|(?<!\d)1[3-9]\d{9}(?!\d)/gi, '[已脱敏隐私信息]')
  return redactLlmSecrets(withoutHidden, extraSecrets).trim()
}

function safeBaseUrlHost(rawUrl: string | null): string | null {
  if (!rawUrl) return null
  try {
    return new URL(rawUrl).host
  } catch {
    return null
  }
}

function fallbackReasonLabel(reason: z.infer<typeof fallbackReasonSchema> | undefined): string | null {
  if (!reason) return null
  if (reason.budget) return reason.budget.reason
  if (reason.httpStatus !== undefined) return `${reason.category} (HTTP ${reason.httpStatus})`
  if (reason.field !== undefined) return `${reason.category}: ${reason.field}`
  return reason.category
}

function extractAuthorizedRecordLabels(records: readonly unknown[] | undefined): string[] {
  if (!Array.isArray(records)) return []
  const labels: string[] = []
  for (const item of records) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const rawName = typeof rec.name === 'string'
      ? rec.name
      : typeof rec.title === 'string'
        ? rec.title
        : typeof rec.type === 'string'
          ? rec.type
          : '记录'
    const clean = sanitizeMonitorText(rawName).slice(0, 120)
    if (clean) labels.push(clean)
  }
  return labels.slice(0, 32)
}

function createSnippet(haystack: string, query: string): string | null {
  const lowerQuery = query.toLowerCase()
  const lower = haystack.toLowerCase()
  const idx = lower.indexOf(lowerQuery)
  if (idx < 0) return null
  const start = Math.max(0, idx - 20)
  const end = Math.min(haystack.length, idx + query.length + 40)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < haystack.length ? '…' : ''
  return `${prefix}${haystack.slice(start, end)}${suffix}`
}

function defaultServiceEntry(): StoredServiceConfigEntry {
  return {
    mode: 'inherit',
    provider: null,
    modelId: null,
    baseUrl: null,
    hasApiKey: false,
    apiKeyPreview: null,
    updatedAt: null,
  }
}

function defaultStoredServiceModels(): StoredServiceModels {
  return {
    version: 0,
    updatedAt: null,
    services: {
      intake: defaultServiceEntry(),
      vision: defaultServiceEntry(),
      stt: defaultServiceConfigEntryClone(defaultServiceEntry()),
      tts: defaultServiceConfigEntryClone(defaultServiceEntry()),
    },
  }
}

function defaultServiceConfigEntryClone(entry: StoredServiceConfigEntry): StoredServiceConfigEntry {
  return { ...entry }
}

function serviceMetadataKey(workspaceId: string): string {
  return `previsit.service-models:${workspaceId}`
}

function serviceCredentialActorId(workspaceId: string, capability: PrevisitServiceCapability): string {
  return `previsit-service:${workspaceId}:${capability}`
}

export interface PrevisitMonitorServiceDeps {
  readonly unit: UnitOfWork
  readonly channel: PatientChannelPort
  readonly ephemeral: EphemeralPrevisitTaskStore
  readonly visitFacts: VisitFactsPort
  readonly evidence?: Pick<ClinicalEvidencePort, 'listVisitAttachments' | 'submittedMaterials'> | undefined
  readonly runtime: () => KernelModelExecutionPort | undefined
  readonly outpatientResolver: () => OutpatientSubjectResolverPort | undefined
  readonly outpatientContext: () => Pick<ClinicalEvidenceOutpatientContext, 'isActiveResponsibleCase'> | undefined
  readonly agentRuntime: () => AgentRuntimeBridgeView | undefined
  readonly voice: () => VoiceBridgeView | undefined
  readonly credentials?: ServerCredentialStorePort | undefined
  readonly deploymentPolicy?: DeploymentPolicyGuard | undefined
  readonly allowPrivateHosts?: readonly string[] | undefined
}

interface StoredTurnObservation {
  readonly sessionId: string
  readonly turnIndex: number
  readonly at: string
  readonly provider: string | null
  readonly model: string | null
  readonly durationMs: number | null
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly totalTokens: number | null
  readonly skills: readonly string[] | null
  readonly toolsUsed: readonly string[] | null
  readonly toolResults: readonly PrevisitMonitorToolResultSummary[] | null
  readonly authorizedContextSummary: string | null
}

interface AggregatedSessionBundle {
  readonly detail: PrevisitMonitorSessionDetail
  readonly callDetails: ReadonlyMap<string, ModelCallDetail>
  readonly capturedContext: boolean
}

export class PrevisitMonitorService implements PrevisitServiceModelResolverPort {
  readonly #observationsByTaskKey = new Map<string, StoredTurnObservation[]>()
  readonly #taskKeyBySessionId = new Map<string, string>()
  readonly #ephemeralSecrets = new Map<string, string>()
  readonly #ssrfGuard: ByokSsrfGuard
  #monitorWriteFailureHook: (() => Error | null) | null = null
  #serviceModelValidator: PrevisitServiceModelValidator | null = null

  constructor(private readonly deps: PrevisitMonitorServiceDeps) {
    this.#ssrfGuard = createByokSsrfGuard({
      allowPrivateHosts: deps.allowPrivateHosts,
      assertDestinationAllowed: url => {
        deps.deploymentPolicy?.assertClientEndpointAllowed(url.toString())
      },
    })
  }

  setMonitorWriteFailureForTest(hook: (() => Error | null) | null): void {
    this.#monitorWriteFailureHook = hook
  }

  setServiceModelValidatorForTest(validator: PrevisitServiceModelValidator | null): void {
    this.#serviceModelValidator = validator
  }

  recordTurnObservation(input: PrevisitTurnObservationInput): void {
    const injected = this.#monitorWriteFailureHook?.()
    if (injected) throw injected
    const taskKey = computeTaskKey(input.workspaceId, input.epoch, input.scopeId, input.patientId)
    const entry: StoredTurnObservation = {
      sessionId: input.sessionId,
      turnIndex: input.turnIndex,
      at: input.at,
      provider: input.provider ?? null,
      model: input.model ?? null,
      durationMs: input.durationMs ?? null,
      inputTokens: input.inputTokens ?? null,
      outputTokens: input.outputTokens ?? null,
      totalTokens: input.totalTokens ?? null,
      skills: input.skills ? [...input.skills] : null,
      toolsUsed: input.toolsUsed ? [...input.toolsUsed] : null,
      toolResults: input.toolResults
        ? input.toolResults.map(item => ({
            toolName: sanitizeMonitorText(item.toolName),
            ok: item.ok,
            summary: sanitizeMonitorText(item.summary),
          }))
        : null,
      authorizedContextSummary: input.authorizedContextSummary
        ? sanitizeMonitorText(input.authorizedContextSummary)
        : null,
    }
    const existing = this.#observationsByTaskKey.get(taskKey) ?? []
    existing.push(entry)
    this.#observationsByTaskKey.set(taskKey, existing)
    this.#taskKeyBySessionId.set(input.sessionId, taskKey)
  }

  recordTurnObservationSafe(input: PrevisitTurnObservationInput): void {
    try {
      this.recordTurnObservation(input)
    } catch {
      // 监控写入异常必须隔离，绝不阻断患者提交或交接。
    }
  }

  evictSession(sessionId: string): void {
    const taskKey = this.#taskKeyBySessionId.get(sessionId)
    if (taskKey !== undefined) {
      this.#taskKeyBySessionId.delete(sessionId)
      this.#observationsByTaskKey.delete(taskKey)
    }
  }

  async close(): Promise<void> {
    this.#observationsByTaskKey.clear()
    this.#taskKeyBySessionId.clear()
    this.#ephemeralSecrets.clear()
    await this.#ssrfGuard.close()
  }

  #knownSecretsForWorkspace(workspaceId: string): string[] {
    const secrets = new Set<string>()
    const stored = this.#readStoredModels(workspaceId)
    for (const capability of CAPABILITIES) {
      const entry = stored.services[capability]
      if (entry.provider) {
        const secret = this.#readStoredSecretValue(workspaceId, capability, entry.provider)
        if (secret) secrets.add(secret)
      } else if (entry.hasApiKey) {
        for (const candidate of CAPABILITY_ALLOWED_PROVIDERS[capability]) {
          const secret = this.#readStoredSecretValue(workspaceId, capability, candidate)
          if (secret) secrets.add(secret)
        }
      }
    }
    const serverDefaultKey = this.deps.agentRuntime()?.agentSessions?.providers?.getServerDefaultConfig?.()?.apiKey?.trim()
    if (serverDefaultKey) secrets.add(serverDefaultKey)
    const sharedVoiceKey = this.#resolveInheritedVoiceOverrides()?.apiKey?.trim()
    if (sharedVoiceKey) secrets.add(sharedVoiceKey)
    return [...secrets]
  }

  #assertMonitorActor(actor: ActorContext): 'administrator' | 'outpatient-doctor' {
    if (resolveActorKind(actor) !== 'human') {
      throw new PrevisitMonitorError('PREVISIT_MONITOR_FORBIDDEN', '仅允许人类职工访问预问诊监控')
    }
    if (actor.roleCode !== 'administrator' && actor.roleCode !== 'outpatient-doctor') {
      throw new PrevisitMonitorError('PREVISIT_MONITOR_FORBIDDEN', '当前岗位无权访问预问诊监控')
    }
    try {
      this.deps.unit.workspaces.assertActive(actor, actor.scenarioRunId)
    } catch (error) {
      if (error instanceof WorkspaceContextError) {
        throw new PrevisitMonitorError('PREVISIT_MONITOR_FORBIDDEN', '工作区或世代已失效，拒绝访问监控')
      }
      throw error
    }
    const state = this.deps.unit.workspaces.getWorkspaceState(actor.workspaceId)
    if (!state || state.activeEpoch !== actor.epoch) {
      throw new PrevisitMonitorError('PREVISIT_MONITOR_FORBIDDEN', '非当前活跃世代，拒绝访问监控')
    }
    return actor.roleCode
  }

  #assertAdminActor(actor: ActorContext): void {
    const role = this.#assertMonitorActor(actor)
    if (role !== 'administrator') {
      throw new PrevisitMonitorError('PREVISIT_MONITOR_FORBIDDEN', '仅管理员可配置预问诊服务模型')
    }
  }

  #resolveCaseIdForFormalTask(
    actor: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    patientId: string,
    visitId: string,
  ): string | null {
    const resolver = this.deps.outpatientResolver()
    if (!resolver) return null
    const encounters = resolver.listPatientOutpatientEncounters(
      { workspaceId: actor.workspaceId, epoch: actor.epoch },
      patientId,
    )
    for (const item of encounters) {
      const resolved = resolver.resolveOutpatientSubject(
        { workspaceId: actor.workspaceId, epoch: actor.epoch },
        item.case_id,
      )
      if (resolved?.registrationId === visitId) return resolved.caseId
    }
    return null
  }

  #listFormalRows(actor: Pick<ActorContext, 'workspaceId' | 'epoch'>) {
    return z.array(formalTaskRowSchema).parse(
      this.deps.unit.database.driver.prepare(`
        SELECT visit_id AS visitId, patient_id AS patientId, visit_date AS visitDate,
               revision, content, receipt
        FROM previsit_task
        WHERE workspace_id = ? AND epoch = ?
        ORDER BY visit_date DESC, visit_id DESC
      `).all(actor.workspaceId, actor.epoch),
    )
  }

  #findFormalRow(actor: Pick<ActorContext, 'workspaceId' | 'epoch'>, visitId: string) {
    return formalTaskRowSchema.optional().parse(
      this.deps.unit.database.driver.prepare(`
        SELECT visit_id AS visitId, patient_id AS patientId, visit_date AS visitDate,
               revision, content, receipt
        FROM previsit_task
        WHERE workspace_id = ? AND epoch = ? AND visit_id = ?
      `).get(actor.workspaceId, actor.epoch, visitId),
    )
  }

  #listSupplements(actor: Pick<ActorContext, 'workspaceId' | 'epoch'>, visitId: string, patientId: string) {
    return z.array(supplementRowSchema).parse(
      this.deps.unit.database.driver.prepare(`
        SELECT supplement_id AS supplementId, session_id AS sessionId, author, source, text, created_at AS at
        FROM previsit_task_supplement
        WHERE workspace_id = ? AND epoch = ? AND visit_id = ? AND patient_id = ?
        ORDER BY created_at ASC, supplement_id ASC
      `).all(actor.workspaceId, actor.epoch, visitId, patientId),
    )
  }

  async #readTracesSafe(taskKey: string): Promise<readonly AgentRuntimeTraceEntry[]> {
    const agentSessions = this.deps.agentRuntime()?.agentSessions
    if (!agentSessions?.readPrevisitMultiStepTrace) return []
    try {
      return await agentSessions.readPrevisitMultiStepTrace(taskKey)
    } catch {
      return []
    }
  }

  #combineUsage(usages: readonly PrevisitMonitorTokenUsage[]): PrevisitMonitorTokenUsage {
    const captured = usages.filter(item => item.captured)
    if (captured.length === 0) {
      return previsitMonitorTokenUsageSchema.parse({
        captured: false,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        source: 'not-captured',
      })
    }
    let inputSum = 0
    let outputSum = 0
    let totalSum = 0
    let hasInput = false
    let hasOutput = false
    let hasTotal = false
    for (const item of captured) {
      if (item.inputTokens !== null) {
        inputSum += item.inputTokens
        hasInput = true
      }
      if (item.outputTokens !== null) {
        outputSum += item.outputTokens
        hasOutput = true
      }
      if (item.totalTokens !== null) {
        totalSum += item.totalTokens
        hasTotal = true
      }
    }
    const source = captured.some(item => item.source === 'provider')
      ? 'provider'
      : captured.some(item => item.source === 'estimated')
        ? 'estimated'
        : 'simulated'
    return previsitMonitorTokenUsageSchema.parse({
      captured: hasInput || hasOutput || hasTotal,
      inputTokens: hasInput ? inputSum : null,
      outputTokens: hasOutput ? outputSum : null,
      totalTokens: hasTotal ? totalSum : null,
      source: hasInput || hasOutput || hasTotal ? source : 'not-captured',
    })
  }

  #buildCallArtifacts(input: {
    readonly turnIndex: number
    readonly callId: string
    readonly at: string
    readonly provider: string
    readonly model: string
    readonly durationMs: number | null
    readonly patientText: string
    readonly assistantReply: string
    readonly skills: readonly string[] | null
    readonly toolsUsed: readonly string[] | null
    readonly toolResults: readonly PrevisitMonitorToolResultSummary[] | null
    readonly authorizedContextSummary: string | null
    readonly usage: PrevisitMonitorTokenUsage
  }): { readonly summary: ModelCallSummary; readonly detail: ModelCallDetail } {
    const safePatient = sanitizeMonitorText(input.patientText)
    const safeReply = sanitizeMonitorText(input.assistantReply)
    const safeContext = input.authorizedContextSummary ? sanitizeMonitorText(input.authorizedContextSummary) : ''
    const included: ContextItem[] = []
    const addIncluded = (
      kind: ContextItem['kind'],
      label: string,
      content: string,
      suffix: string,
      source?: ContextItem['source'],
    ) => {
      if (!content) return
      included.push({
        kind,
        blobId: `${input.callId}:${suffix}`,
        content,
        tokens: estimateTokens(content),
        label,
        ...(source !== undefined ? { source } : {}),
      })
    }

    if (input.skills && input.skills.length > 0) {
      addIncluded('INSTRUCTIONS', 'Loaded Skills', input.skills.join('\n'), 'skills', 'EXTENSION')
    }
    if (safeContext) {
      addIncluded('CLINICAL_CONTEXT', 'Authorized Context', safeContext, 'clinical-context')
    }
    if (input.toolsUsed && input.toolsUsed.length > 0) {
      addIncluded('TOOL_DEFINITION', 'Tools Used', input.toolsUsed.join(', '), 'tools', 'BUILTIN')
    }
    addIncluded('USER_MESSAGE', `Turn #${input.turnIndex} Patient`, safePatient, 'user')
    if (input.toolResults && input.toolResults.length > 0) {
      input.toolResults.forEach((item, idx) => {
        addIncluded(
          'TOOL_RESULT',
          `${item.toolName} (${item.ok ? 'ok' : 'error'})`,
          sanitizeMonitorText(item.summary),
          `tool-result-${idx}`,
        )
      })
    }

    const response: ContextItem[] = safeReply
      ? [{
          kind: 'ASSISTANT_MESSAGE',
          blobId: `${input.callId}:response`,
          content: safeReply,
          tokens: estimateTokens(safeReply),
          label: 'Assistant reply',
        }]
      : []

    const byKind = {
      INSTRUCTIONS: 0,
      CLINICAL_CONTEXT: 0,
      COMPACTED_SUMMARY: 0,
      TOOL_DEFINITION: 0,
      USER_MESSAGE: 0,
      ASSISTANT_MESSAGE: 0,
      REASONING: 0,
      TOOL_CALL: 0,
      TOOL_RESULT: 0,
    }
    let estimatedInput = 0
    for (const item of included) {
      byKind[item.kind] += item.tokens
      estimatedInput += item.tokens
    }
    const estimatedOutput = response.reduce((sum, item) => sum + item.tokens, 0)
    const promptTokens = input.usage.inputTokens ?? estimatedInput
    const outputTokens = input.usage.outputTokens ?? estimatedOutput
    const totalTokens = input.usage.totalTokens ?? (promptTokens + outputTokens)
    const usageSource: ModelCallSummary['usage']['source'] = input.usage.source === 'provider'
      ? 'PROVIDER'
      : input.usage.source === 'simulated'
        ? 'SIMULATED'
        : 'ESTIMATED'
    const startedMs = Date.parse(input.at)
    const safeDuration = Math.max(0, input.durationMs ?? 0)
    const endedAt = Number.isFinite(startedMs)
      ? new Date(startedMs + safeDuration).toISOString()
      : input.at

    const summary: ModelCallSummary = {
      id: input.callId,
      seq: input.turnIndex,
      purpose: 'TURN',
      provider: input.provider,
      model: input.model,
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
      startedAt: input.at,
      endedAt,
      durationMs: safeDuration,
      status: 'COMPLETED',
      usage: {
        promptTokens,
        inputTokens: promptTokens,
        outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens,
        source: usageSource,
      },
      estimate: {
        byKind,
        inputTokens: estimatedInput,
        outputTokens: estimatedOutput,
        excludedTokens: 0,
      },
      includedCount: included.length,
      excludedCount: 0,
      responseToolNames: input.toolsUsed ? [...input.toolsUsed] : [],
      hasDetail: true,
      assistantEntryId: null,
    }

    const detail: ModelCallDetail = {
      ...summary,
      included,
      excluded: [],
      response,
    }
    return { summary, detail }
  }

  async #aggregateFormalSession(
    actor: ActorContext,
    row: z.infer<typeof formalTaskRowSchema>,
    caseId: string | null,
  ): Promise<AggregatedSessionBundle> {
    const knownSecrets = this.#knownSecretsForWorkspace(actor.workspaceId)
    const parsedContent = rawTaskContentSchema.parse(JSON.parse(row.content))
    const parsedReceipt = row.receipt ? rawReceiptSchema.parse(JSON.parse(row.receipt)) : null
    const snapshot = this.deps.visitFacts.read(
      actor,
      { visitId: row.visitId, patientId: row.patientId },
      parsedReceipt?.factsVersion,
    ) ?? { version: 0, facts: [], clues: [] }
    const taskKey = computeTaskKey(actor.workspaceId, actor.epoch, row.visitId, row.patientId)
    const traces = await this.#readTracesSafe(taskKey)
    const observations = this.#observationsByTaskKey.get(taskKey) ?? []
    const supplements = this.#listSupplements(actor, row.visitId, row.patientId)

    const fallbackMap = new Map(
      (parsedContent.fallbacks ?? []).map(item => [item.turn, item.reason] as const),
    )
    const processingMap = new Map(
      (parsedContent.processing ?? []).map(item => [item.turn, item.stats] as const),
    )

    const turns: PrevisitMonitorTurn[] = []
    const calls: ModelCallSummary[] = []
    const callDetails = new Map<string, ModelCallDetail>()

    const alignedTraces = alignTracesToTurns(parsedContent.messages, parsedContent.turns, traces)

    for (let idx = 0; idx < parsedContent.messages.length; idx += 1) {
      const msg = parsedContent.messages[idx]!
      const turnReply = parsedContent.turns[idx]
      const turnNumber = idx + 1
      const trace = alignedTraces[idx]
      const fallback = fallbackMap.get(turnNumber)
      const obs = observations.find(item => item.turnIndex === turnNumber)
      const safePatientText = sanitizeMonitorText(msg.text, knownSecrets)
      const safeReply = sanitizeMonitorText(turnReply?.reply ?? '', knownSecrets)

      const inputTokens = trace?.inputTokens ?? obs?.inputTokens ?? null
      const outputTokens = trace?.outputTokens ?? obs?.outputTokens ?? null
      const totalTokens = trace?.totalTokens ?? obs?.totalTokens ?? null
      const hasTokenUsage = inputTokens !== null || outputTokens !== null || totalTokens !== null
      const usage: PrevisitMonitorTokenUsage = previsitMonitorTokenUsageSchema.parse({
        captured: hasTokenUsage,
        inputTokens,
        outputTokens,
        totalTokens,
        source: hasTokenUsage
          ? (trace?.provider === 'mock' || obs?.provider === 'mock' ? 'simulated' : 'provider')
          : 'not-captured',
      })

      const durationMs = trace?.durationMs ?? obs?.durationMs ?? null
      const provider = trace?.provider ?? obs?.provider ?? null
      const model = trace?.model ?? obs?.model ?? null
      const skills = trace?.skills ? [...trace.skills] : obs?.skills ? [...obs.skills] : null
      const toolsUsed = trace?.toolsUsed ? [...trace.toolsUsed] : obs?.toolsUsed ? [...obs.toolsUsed] : null
      const toolResults = trace?.toolResults
        ? trace.toolResults.map(item => ({
            toolName: sanitizeMonitorText(item.toolName, knownSecrets),
            ok: item.ok,
            summary: sanitizeMonitorText(item.summary, knownSecrets),
          }))
        : obs?.toolResults
          ? obs.toolResults.map(item => ({
              toolName: sanitizeMonitorText(item.toolName, knownSecrets),
              ok: item.ok,
              summary: sanitizeMonitorText(item.summary, knownSecrets),
            }))
          : null
      const obsHasPayload = obs !== undefined && (
        obs.provider !== null
        || obs.model !== null
        || obs.durationMs !== null
        || obs.inputTokens !== null
        || obs.outputTokens !== null
        || obs.totalTokens !== null
        || obs.skills !== null
        || obs.toolsUsed !== null
        || obs.toolResults !== null
      )
      const hasCallSnapshot = Boolean(trace || obsHasPayload)
      const callId = hasCallSnapshot
        ? (trace?.requestId ?? `obs-${row.visitId}-t${turnNumber}`)
        : null

      const factChanges: PrevisitMonitorFactChange[] = (turnReply?.changes ?? []).map(fact => previsitMonitorFactChangeSchema.parse({
        factId: fact.factId,
        concept: fact.concept,
        conceptName: fact.conceptName ?? null,
        subject: fact.subject,
        status: fact.status,
        version: fact.version,
        time: fact.time,
        quote: fact.sources.at(-1)?.quote ? sanitizeMonitorText(fact.sources.at(-1)!.quote, knownSecrets).slice(0, 1000) : null,
      }))

      const rejectionReasons = [...(processingMap.get(turnNumber)?.rejected ?? [])]
      const fallbackReason = fallbackReasonLabel(fallback)
        ?? (trace?.reason ? sanitizeMonitorText(trace.reason, knownSecrets) : null)

      turns.push(previsitMonitorTurnSchema.parse({
        turnIndex: turnNumber,
        callId,
        at: msg.at,
        patientText: safePatientText,
        assistantReply: safeReply,
        mode: turnReply?.mode ?? 'raw',
        guides: (turnReply?.guides ?? []).map(guide => sanitizeMonitorText(guide, knownSecrets)),
        widgetKind: turnReply?.widget?.kind ?? null,
        skills,
        toolsUsed,
        toolResults,
        factChanges,
        provider,
        model,
        durationMs,
        usage,
        fallbackReason,
        rejectionReasons,
        stepsUsed: fallback?.budget?.stepsUsed ?? trace?.stepsUsed ?? null,
        toolCallsUsed: fallback?.budget?.toolCallsUsed ?? trace?.toolCallsUsed ?? null,
      }))

      if (callId !== null) {
        const artifact = this.#buildCallArtifacts({
          turnIndex: turnNumber,
          callId,
          at: trace?.at ?? obs?.at ?? msg.at,
          provider: provider ?? 'not-captured',
          model: model ?? 'not-captured',
          durationMs,
          patientText: safePatientText,
          assistantReply: safeReply,
          skills,
          toolsUsed,
          toolResults,
          authorizedContextSummary: trace?.authorizedContextSummary ?? obs?.authorizedContextSummary ?? null,
          usage,
        })
        calls.push(artifact.summary)
        callDetails.set(callId, artifact.detail)
      }
    }

    const totalUsage = this.#combineUsage(turns.map(item => item.usage))
    const durations = turns.map(item => item.durationMs).filter((value): value is number => value !== null)
    const totalDurationMs = durations.length > 0 ? durations.reduce((sum, value) => sum + value, 0) : null
    const reg = parsedContent.registration
    const submittedMaterialLabels = extractAuthorizedRecordLabels(
      this.deps.evidence?.submittedMaterials?.({
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
        scopeKind: 'previsit',
        scopeId: row.visitId,
        patientId: row.patientId,
      }),
    )
    const recordLabels = Array.from(new Set([
      ...extractAuthorizedRecordLabels(parsedContent.records),
      ...submittedMaterialLabels,
    ]))
    const formalAttachments = (this.deps.evidence?.listVisitAttachments?.(actor, {
      patientId: row.patientId,
      visitId: row.visitId,
    }) ?? []).map(item => previsitMonitorAttachmentSummarySchema.parse({
      documentId: item.documentId,
      mediaType: item.mediaType ?? 'application/octet-stream',
      status: item.status,
      sizeBytes: item.sizeBytes ?? 0,
    }))
    const hasRecordsField = parsedContent.records !== undefined || submittedMaterialLabels.length > 0
    const authorizedContext: PrevisitMonitorAuthorizedContext = previsitMonitorAuthorizedContextSchema.parse({
      captured: Boolean(
        reg
        || hasRecordsField
        || formalAttachments.length > 0
        || traces.some(item => item.authorizedContextSummary),
      ),
      registrationSummary: reg
        ? sanitizeMonitorText([reg.hospital, reg.department, reg.visitDate, reg.slotLabel].filter(Boolean).join(' · '), knownSecrets)
        : null,
      authorizedRecordCount: hasRecordsField ? recordLabels.length : null,
      authorizedRecordLabels: recordLabels,
      attachmentSummaries: formalAttachments,
      note: !hasRecordsField ? '未采集完整授权上下文记录' : null,
    })

    const facts: PrevisitMonitorFactChange[] = snapshot.facts.map(fact => previsitMonitorFactChangeSchema.parse({
      factId: fact.factId,
      concept: fact.concept,
      conceptName: fact.conceptName ?? null,
      subject: fact.subject,
      status: fact.status,
      version: fact.version,
      time: fact.time,
      quote: fact.sources.at(-1)?.quote ? sanitizeMonitorText(fact.sources.at(-1)!.quote, knownSecrets).slice(0, 1000) : null,
    }))

    const chiefComplaint = parsedContent.organization?.chiefComplaint
      ? sanitizeMonitorText(parsedContent.organization.chiefComplaint, knownSecrets).slice(0, 240)
      : null
    const summaryText = parsedContent.organization?.summary
      ? sanitizeMonitorText(parsedContent.organization.summary, knownSecrets).slice(0, 2000)
      : null
    const createdAt = parsedContent.messages[0]?.at ?? `${row.visitDate}T00:00:00.000Z`
    const updatedAt = parsedReceipt?.handedAt
      ?? supplements.at(-1)?.at
      ?? parsedContent.messages.at(-1)?.at
      ?? createdAt
    const departmentName = reg?.department ? sanitizeMonitorText(reg.department, knownSecrets) : null
    const title = chiefComplaint ?? `${departmentName ?? '门诊'}预问诊`
    const sessionSummary: PrevisitMonitorSessionSummary = previsitMonitorSessionSummarySchema.parse({
      sessionId: row.visitId,
      kind: 'formal',
      status: parsedReceipt ? 'handed-off' : 'active',
      title: title.slice(0, 240),
      departmentName,
      patientLabel: `患者 ${row.patientId.slice(0, 8)}`,
      visitDate: row.visitDate,
      visitId: row.visitId,
      caseId,
      slotNumber: null,
      rounds: parsedContent.messages.length,
      factCount: facts.length,
      organized: parsedContent.organized ?? false,
      hasTrace: calls.length > 0,
      createdAt,
      updatedAt,
    })

    const detail: PrevisitMonitorSessionDetail = previsitMonitorSessionDetailSchema.parse({
      session: sessionSummary,
      readOnly: true,
      chiefComplaint,
      summary: summaryText,
      authorizedContext,
      turns,
      supplements: supplements.map(item => previsitMonitorSupplementSchema.parse({
        supplementId: item.supplementId,
        author: item.author,
        source: item.source,
        text: sanitizeMonitorText(item.text, knownSecrets),
        at: item.at,
      })),
      factsVersion: snapshot.version,
      facts,
      totalUsage,
      totalDurationMs,
      calls,
    })
    return { detail, callDetails, capturedContext: calls.length > 0 }
  }

  async #aggregateTrialSession(
    actor: ActorContext,
    snap: PrevisitTrialMonitorSnapshot,
    scopeMeta: { readonly workspaceId: string; readonly epoch: string },
  ): Promise<AggregatedSessionBundle> {
    const knownSecrets = this.#knownSecretsForWorkspace(actor.workspaceId)
    const taskKey = computeTaskKey(scopeMeta.workspaceId, scopeMeta.epoch, snap.scopeId, snap.patientId)
    const traces = await this.#readTracesSafe(taskKey)
    const observations = this.#observationsByTaskKey.get(taskKey) ?? []
    const turns: PrevisitMonitorTurn[] = []
    const calls: ModelCallSummary[] = []
    const callDetails = new Map<string, ModelCallDetail>()

    const fallbackMap = new Map(
      (snap.fallbacks ?? []).map(item => [item.turn, item.reason] as const),
    )
    const processingMap = new Map(
      (snap.processing ?? []).map(item => [item.turn, item.stats] as const),
    )
    const alignedTraces = alignTracesToTurns(snap.view.messages, snap.view.turns, traces)

    for (let idx = 0; idx < snap.view.messages.length; idx += 1) {
      const msg = snap.view.messages[idx]!
      const turnReply = snap.view.turns[idx]
      const turnNumber = idx + 1
      const trace = alignedTraces[idx]
      const fallback = fallbackMap.get(turnNumber)
      const obs = observations.find(item => item.turnIndex === turnNumber)
      const safePatientText = sanitizeMonitorText(msg.text, knownSecrets)
      const safeReply = sanitizeMonitorText(turnReply?.reply ?? '', knownSecrets)

      const inputTokens = trace?.inputTokens ?? obs?.inputTokens ?? null
      const outputTokens = trace?.outputTokens ?? obs?.outputTokens ?? null
      const totalTokens = trace?.totalTokens ?? obs?.totalTokens ?? null
      const hasTokenUsage = inputTokens !== null || outputTokens !== null || totalTokens !== null
      const usage: PrevisitMonitorTokenUsage = previsitMonitorTokenUsageSchema.parse({
        captured: hasTokenUsage,
        inputTokens,
        outputTokens,
        totalTokens,
        source: hasTokenUsage
          ? (trace?.provider === 'mock' || obs?.provider === 'mock' ? 'simulated' : 'provider')
          : 'not-captured',
      })
      const durationMs = trace?.durationMs ?? obs?.durationMs ?? null
      const provider = trace?.provider ?? obs?.provider ?? null
      const model = trace?.model ?? obs?.model ?? null
      const skills = trace?.skills ? [...trace.skills] : obs?.skills ? [...obs.skills] : null
      const toolsUsed = trace?.toolsUsed ? [...trace.toolsUsed] : obs?.toolsUsed ? [...obs.toolsUsed] : null
      const toolResults = trace?.toolResults
        ? trace.toolResults.map(item => ({
            toolName: sanitizeMonitorText(item.toolName, knownSecrets),
            ok: item.ok,
            summary: sanitizeMonitorText(item.summary, knownSecrets),
          }))
        : obs?.toolResults
          ? obs.toolResults.map(item => ({
              toolName: sanitizeMonitorText(item.toolName, knownSecrets),
              ok: item.ok,
              summary: sanitizeMonitorText(item.summary, knownSecrets),
            }))
          : null
      const obsHasPayload = obs !== undefined && (
        obs.provider !== null
        || obs.model !== null
        || obs.durationMs !== null
        || obs.inputTokens !== null
        || obs.outputTokens !== null
        || obs.totalTokens !== null
        || obs.skills !== null
        || obs.toolsUsed !== null
        || obs.toolResults !== null
      )
      const hasCallSnapshot = Boolean(trace || obsHasPayload)
      const callId = hasCallSnapshot
        ? (trace?.requestId ?? `obs-${snap.sessionId}-t${turnNumber}`)
        : null
      const factChanges: PrevisitMonitorFactChange[] = (turnReply?.changes ?? []).map(fact => previsitMonitorFactChangeSchema.parse({
        factId: fact.factId,
        concept: fact.concept,
        conceptName: fact.conceptName ?? null,
        subject: fact.subject,
        status: fact.status,
        version: fact.version,
        time: fact.time,
        quote: fact.sources.at(-1)?.quote ? sanitizeMonitorText(fact.sources.at(-1)!.quote, knownSecrets).slice(0, 1000) : null,
      }))

      turns.push(previsitMonitorTurnSchema.parse({
        turnIndex: turnNumber,
        callId,
        at: msg.at,
        patientText: safePatientText,
        assistantReply: safeReply,
        mode: turnReply?.mode ?? 'raw',
        guides: (turnReply?.guides ?? []).map(guide => sanitizeMonitorText(guide, knownSecrets)),
        widgetKind: turnReply?.widget?.kind ?? null,
        skills,
        toolsUsed,
        toolResults,
        factChanges,
        provider,
        model,
        durationMs,
        usage,
        fallbackReason: fallbackReasonLabel(fallback)
          ?? (trace?.reason ? sanitizeMonitorText(trace.reason, knownSecrets) : null),
        rejectionReasons: [...(processingMap.get(turnNumber)?.rejected ?? [])],
        stepsUsed: fallback?.budget?.stepsUsed ?? trace?.stepsUsed ?? null,
        toolCallsUsed: fallback?.budget?.toolCallsUsed ?? trace?.toolCallsUsed ?? null,
      }))

      if (callId !== null) {
        const artifact = this.#buildCallArtifacts({
          turnIndex: turnNumber,
          callId,
          at: trace?.at ?? obs?.at ?? msg.at,
          provider: provider ?? 'not-captured',
          model: model ?? 'not-captured',
          durationMs,
          patientText: safePatientText,
          assistantReply: safeReply,
          skills,
          toolsUsed,
          toolResults,
          authorizedContextSummary: trace?.authorizedContextSummary ?? obs?.authorizedContextSummary ?? null,
          usage,
        })
        calls.push(artifact.summary)
        callDetails.set(callId, artifact.detail)
      }
    }

    const totalUsage = this.#combineUsage(turns.map(item => item.usage))
    const durations = turns.map(item => item.durationMs).filter((value): value is number => value !== null)
    const totalDurationMs = durations.length > 0 ? durations.reduce((sum, value) => sum + value, 0) : null
    const attachments = this.deps.ephemeral.listAttachments(snap.sessionId).map(item => previsitMonitorAttachmentSummarySchema.parse({
      documentId: item.documentId,
      mediaType: item.mediaType,
      status: item.status,
      sizeBytes: item.sizeBytes,
    }))
    const trialRecordLabels = (snap.recognizedRecordLabels ?? [])
      .map(label => sanitizeMonitorText(label, knownSecrets).slice(0, 240))
      .filter(Boolean)
    const authorizedContext: PrevisitMonitorAuthorizedContext = previsitMonitorAuthorizedContextSchema.parse({
      captured: true,
      registrationSummary: sanitizeMonitorText(`独立试诊槽位 #${snap.slotNumber} · ${snap.departmentNameZh} · ${snap.visitDate}`, knownSecrets),
      authorizedRecordCount: trialRecordLabels.length,
      authorizedRecordLabels: trialRecordLabels,
      attachmentSummaries: attachments,
      note: '试诊模式仅保留内存态摘要与附件元数据，不包含院内档案或原始附件字节',
    })

    const facts: PrevisitMonitorFactChange[] = snap.view.visitFacts.facts.map(fact => previsitMonitorFactChangeSchema.parse({
      factId: fact.factId,
      concept: fact.concept,
      conceptName: fact.conceptName ?? null,
      subject: fact.subject,
      status: fact.status,
      version: fact.version,
      time: fact.time,
      quote: fact.sources.at(-1)?.quote ? sanitizeMonitorText(fact.sources.at(-1)!.quote, knownSecrets).slice(0, 1000) : null,
    }))

    const chiefComplaint = snap.chiefComplaint ? sanitizeMonitorText(snap.chiefComplaint, knownSecrets).slice(0, 240) : null
    const summaryText = snap.summary ? sanitizeMonitorText(snap.summary, knownSecrets).slice(0, 2000) : null
    const sessionSummary: PrevisitMonitorSessionSummary = previsitMonitorSessionSummarySchema.parse({
      sessionId: snap.sessionId,
      kind: 'trial',
      status: snap.status === 'submitted' ? 'trial-submitted' : 'trial-active',
      title: (chiefComplaint ?? `试诊 · ${snap.departmentNameZh} #${snap.slotNumber}`).slice(0, 240),
      departmentName: snap.departmentNameZh,
      patientLabel: `试诊槽位 #${snap.slotNumber}`,
      visitDate: snap.visitDate,
      visitId: null,
      caseId: null,
      slotNumber: snap.slotNumber,
      rounds: snap.rounds,
      factCount: snap.factCount,
      organized: snap.organized,
      hasTrace: calls.length > 0,
      createdAt: snap.createdAt,
      updatedAt: snap.updatedAt,
    })

    const detail: PrevisitMonitorSessionDetail = previsitMonitorSessionDetailSchema.parse({
      session: sessionSummary,
      readOnly: true,
      chiefComplaint,
      summary: summaryText,
      authorizedContext,
      turns,
      supplements: (snap.view.supplements ?? []).map(item => previsitMonitorSupplementSchema.parse({
        supplementId: item.supplementId,
        author: item.author,
        source: item.source,
        text: sanitizeMonitorText(item.text, knownSecrets),
        at: item.at,
      })),
      factsVersion: snap.factsVersion,
      facts,
      totalUsage,
      totalDurationMs,
      calls,
    })
    return { detail, callDetails, capturedContext: calls.length > 0 }
  }

  #matchSearch(detail: PrevisitMonitorSessionDetail, query: string): { matched: boolean; snippet: string | null } {
    const trimmed = query.trim()
    if (!trimmed) return { matched: true, snippet: null }
    const candidates = [
      detail.session.title,
      detail.session.departmentName ?? '',
      detail.session.patientLabel ?? '',
      detail.chiefComplaint ?? '',
      detail.summary ?? '',
      ...detail.turns.flatMap(turn => [turn.patientText, turn.assistantReply]),
    ]
    for (const candidate of candidates) {
      const snippet = createSnippet(candidate, trimmed)
      if (snippet !== null) return { matched: true, snippet }
    }
    return { matched: false, snippet: null }
  }

  async listSessions(actor: ActorContext, query = ''): Promise<PrevisitMonitorSessionListResponse> {
    const role = this.#assertMonitorActor(actor)
    const results: PrevisitMonitorSessionSummary[] = []

    const formalRows = this.#listFormalRows(actor)
    for (const row of formalRows) {
      const caseId = this.#resolveCaseIdForFormalTask(actor, row.patientId, row.visitId)
      if (role === 'outpatient-doctor') {
        if (!caseId) continue
        if (this.deps.outpatientContext()?.isActiveResponsibleCase?.(actor, caseId) !== true) {
          continue
        }
      }
      const bundle = await this.#aggregateFormalSession(actor, row, caseId)
      const hit = this.#matchSearch(bundle.detail, query)
      if (!hit.matched) continue
      results.push({
        ...bundle.detail.session,
        ...(hit.snippet !== null ? { snippet: hit.snippet } : {}),
      })
    }

    if (role === 'administrator') {
      const trialSummaries = this.deps.channel.listTrialSessions()
      for (const trial of trialSummaries) {
        if (trial.workspaceId !== actor.workspaceId || trial.epoch !== actor.epoch) continue
        const snap = this.deps.ephemeral.getMonitorSnapshot(trial.sessionId)
        if (!snap) continue
        const bundle = await this.#aggregateTrialSession(actor, snap, {
          workspaceId: trial.workspaceId,
          epoch: trial.epoch,
        })
        const hit = this.#matchSearch(bundle.detail, query)
        if (!hit.matched) continue
        results.push({
          ...bundle.detail.session,
          ...(hit.snippet !== null ? { snippet: hit.snippet } : {}),
        })
      }
    }

    results.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    return previsitMonitorSessionListResponseSchema.parse({
      sessions: results,
      total: results.length,
    })
  }

  async #resolveAccessibleBundle(actor: ActorContext, sessionId: string): Promise<AggregatedSessionBundle> {
    const role = this.#assertMonitorActor(actor)

    // 先检查临时试诊会话
    const trialList = this.deps.channel.listTrialSessions()
    const trialMeta = trialList.find(item => item.sessionId === sessionId)
    if (trialMeta !== undefined) {
      if (trialMeta.workspaceId !== actor.workspaceId || trialMeta.epoch !== actor.epoch) {
        throw new PrevisitMonitorError('PREVISIT_MONITOR_NOT_FOUND', '预问诊监控会话不存在')
      }
      if (role !== 'administrator') {
        throw new PrevisitMonitorError('PREVISIT_MONITOR_FORBIDDEN', '医生无权访问他人试诊会话')
      }
      const snap = this.deps.ephemeral.getMonitorSnapshot(sessionId)
      if (!snap) {
        throw new PrevisitMonitorError('PREVISIT_MONITOR_NOT_FOUND', '试诊会话已回收或不存在')
      }
      return this.#aggregateTrialSession(actor, snap, {
        workspaceId: trialMeta.workspaceId,
        epoch: trialMeta.epoch,
      })
    }

    // 检查是否仍留在 ephemeral 中但已从 channel 回收
    if (this.deps.ephemeral.getMonitorSnapshot(sessionId) !== undefined && !this.deps.channel.isTrialSession(sessionId)) {
      throw new PrevisitMonitorError('PREVISIT_MONITOR_NOT_FOUND', '试诊会话已回收或不存在')
    }

    // 检查当前活跃 workspace + epoch 的正式任务
    const formalRow = this.#findFormalRow(actor, sessionId)
    if (!formalRow) {
      throw new PrevisitMonitorError('PREVISIT_MONITOR_NOT_FOUND', '预问诊监控会话不存在')
    }
    const caseId = this.#resolveCaseIdForFormalTask(actor, formalRow.patientId, formalRow.visitId)
    if (role === 'outpatient-doctor') {
      if (!caseId || this.deps.outpatientContext()?.isActiveResponsibleCase?.(actor, caseId) !== true) {
        throw new PrevisitMonitorError('PREVISIT_MONITOR_FORBIDDEN', '仅接诊责任医生可查看该预问诊监控')
      }
    }
    return this.#aggregateFormalSession(actor, formalRow, caseId)
  }

  async getSessionDetail(actor: ActorContext, sessionId: string): Promise<PrevisitMonitorSessionDetail> {
    const bundle = await this.#resolveAccessibleBundle(actor, sessionId)
    return bundle.detail
  }

  async getSessionContext(actor: ActorContext, sessionId: string, callId?: string) {
    const bundle = await this.#resolveAccessibleBundle(actor, sessionId)
    const modelCalls = bundle.detail.calls
    const latestCall = modelCalls.at(-1) ?? null
    const selectedCallDetail = callId
      ? bundle.callDetails.get(callId) ?? null
      : latestCall
        ? bundle.callDetails.get(latestCall.id) ?? null
        : null
    return previsitMonitorContextResponseSchema.parse({
      sessionId: bundle.detail.session.sessionId,
      readOnly: true,
      captured: bundle.capturedContext,
      defaultContextWindow: DEFAULT_CONTEXT_WINDOW,
      modelCalls,
      contextEvents: [],
      latestCall,
      selectedCallDetail,
    })
  }

  // ── Four-service model config (intake / vision / stt / tts) ───────────────

  #readStoredModels(workspaceId: string): StoredServiceModels {
    const raw = this.deps.unit.workspaces.readRuntimeMetadata(serviceMetadataKey(workspaceId))
    if (!raw) return defaultStoredServiceModels()
    try {
      return storedServiceModelsSchema.parse(JSON.parse(raw))
    } catch {
      return defaultStoredServiceModels()
    }
  }

  #writeStoredModels(workspaceId: string, next: StoredServiceModels): void {
    this.deps.unit.workspaces.writeRuntimeMetadata(serviceMetadataKey(workspaceId), JSON.stringify(next))
  }

  #assertCanPersistSecret(provider: PrevisitServiceProvider | null): void {
    this.deps.deploymentPolicy?.assertAllowed('byok-model-keys')
    const creds = this.deps.credentials
    if (creds && !creds.hasMasterKey() && provider && provider !== 'mock') {
      throw new PrevisitMonitorError(
        'PREVISIT_SERVICE_MODEL_UNAVAILABLE',
        '服务端未配置凭据加密主密钥，无法持久保存服务密钥',
      )
    }
  }

  #storeSecret(
    workspaceId: string,
    capability: PrevisitServiceCapability,
    provider: PrevisitServiceProvider | null,
    baseUrl: string | null,
    apiKey: string,
  ): string {
    this.#assertCanPersistSecret(provider)
    const actorId = serviceCredentialActorId(workspaceId, capability)
    const preview = maskCredentialPreview(apiKey)
    const creds = this.deps.credentials
    if (creds && provider && provider !== 'mock') {
      if (LLM_PROVIDERS.has(provider)) {
        creds.setLlmCredential(actorId, {
          provider: provider as 'openai-compatible' | 'anthropic' | 'gemini',
          apiKey,
          ...(baseUrl ? { baseUrl } : {}),
        })
      } else {
        creds.setVoiceCredential(actorId, {
          apiKey,
          ...(baseUrl && !/^wss?:\/\//i.test(baseUrl) ? { workspace: baseUrl } : {}),
        })
      }
      this.#ephemeralSecrets.delete(actorId)
      return preview
    }
    this.#ephemeralSecrets.set(actorId, apiKey)
    return preview
  }

  #deleteSecret(workspaceId: string, capability: PrevisitServiceCapability, provider: PrevisitServiceProvider | null): void {
    const actorId = serviceCredentialActorId(workspaceId, capability)
    const creds = this.deps.credentials
    if (creds) {
      if (!creds.hasMasterKey()) {
        if (creds.exists()) {
          throw new PrevisitMonitorError(
            'PREVISIT_SERVICE_MODEL_UNAVAILABLE',
            '服务端未配置凭据加密主密钥，无法安全清理已保存的服务密钥',
          )
        }
        this.#ephemeralSecrets.delete(actorId)
        return
      }
      if (provider && LLM_PROVIDERS.has(provider)) {
        creds.deleteLlmCredential(actorId, provider as 'openai-compatible' | 'anthropic' | 'gemini')
      } else if (provider) {
        creds.deleteVoiceCredential(actorId)
      } else if (capability === 'stt' || capability === 'tts') {
        creds.deleteVoiceCredential(actorId)
      } else {
        for (const candidate of CAPABILITY_ALLOWED_PROVIDERS[capability]) {
          if (LLM_PROVIDERS.has(candidate)) {
            creds.deleteLlmCredential(actorId, candidate as 'openai-compatible' | 'anthropic' | 'gemini')
          }
        }
      }
    }
    this.#ephemeralSecrets.delete(actorId)
  }

  #readStoredSecretValue(
    workspaceId: string,
    capability: PrevisitServiceCapability,
    provider: PrevisitServiceProvider | null,
  ): string | undefined {
    const actorId = serviceCredentialActorId(workspaceId, capability)
    const ephemeral = this.#ephemeralSecrets.get(actorId)
    if (ephemeral) return ephemeral
    const creds = this.deps.credentials
    if (!creds || !creds.hasMasterKey() || !provider || provider === 'mock') return undefined
    try {
      if (LLM_PROVIDERS.has(provider)) {
        return creds.getLlmCredential(actorId, provider as 'openai-compatible' | 'anthropic' | 'gemini')?.apiKey
      }
      return creds.getVoiceCredential(actorId)?.apiKey
    } catch {
      return undefined
    }
  }

  #defaultLlmBaseUrl(provider: PrevisitServiceProvider): string {
    if (provider === 'anthropic') return 'https://api.anthropic.com'
    if (provider === 'gemini') return 'https://generativelanguage.googleapis.com/v1beta'
    return 'https://api.openai.com/v1'
  }

  #assertSafeEndpoint(
    capability: PrevisitServiceCapability,
    baseUrl: string | null,
    provider: PrevisitServiceProvider | null,
  ): void {
    if (provider === 'mock') return
    if (capability === 'stt' || capability === 'tts') {
      if (!baseUrl) return
      const trimmed = baseUrl.trim()
      if (!trimmed) return
      if (provider === 'bailian' && /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(trimmed)) {
        this.deps.deploymentPolicy?.assertClientEndpointAllowed(trimmed)
        return
      }
      if (/^wss?:\/\//i.test(trimmed)) {
        const httpEquivalent = trimmed.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:')
        this.deps.deploymentPolicy?.assertClientEndpointAllowed(trimmed)
        this.#ssrfGuard.assertSafeUrl(httpEquivalent)
        return
      }
      if (/^https?:\/\//i.test(trimmed)) {
        this.deps.deploymentPolicy?.assertClientEndpointAllowed(trimmed)
        this.#ssrfGuard.assertSafeUrl(trimmed)
        return
      }
      throw new ByokSsrfError('语音端点仅支持百炼业务空间 ID 或安全的 wss:// / https:// 地址。')
    }

    const trimmed = baseUrl?.trim() || null
    if (trimmed) {
      this.deps.deploymentPolicy?.assertClientEndpointAllowed(trimmed)
      this.#ssrfGuard.assertSafeUrl(trimmed)
    }
    if (provider && LLM_PROVIDERS.has(provider)) {
      const effectiveUrl = trimmed ?? this.#defaultLlmBaseUrl(provider)
      this.deps.deploymentPolicy?.assertLlmEndpointAllowed({ baseUrl: effectiveUrl })
    }
  }

  #preparePatchEntry(
    workspaceId: string,
    capability: PrevisitServiceCapability,
    current: StoredServiceConfigEntry,
    patch: PrevisitServiceModelPatchEntry,
    nowIso: string,
    forPersistence: boolean,
  ): {
    readonly entry: StoredServiceConfigEntry
    readonly stagedSecretOps: ReadonlyArray<
      | { readonly kind: 'delete'; readonly capability: PrevisitServiceCapability; readonly provider: PrevisitServiceProvider | null }
      | { readonly kind: 'store'; readonly capability: PrevisitServiceCapability; readonly provider: PrevisitServiceProvider | null; readonly baseUrl: string | null; readonly apiKey: string }
    >
    readonly transientApiKey?: string | undefined
  } {
    if (patch.mode === 'inherit') {
      return {
        entry: {
          mode: 'inherit',
          provider: null,
          modelId: null,
          baseUrl: null,
          hasApiKey: patch.clearApiKey ? false : current.hasApiKey,
          apiKeyPreview: patch.clearApiKey ? null : current.apiKeyPreview,
          updatedAt: nowIso,
        },
        stagedSecretOps: forPersistence && patch.clearApiKey
          ? [{ kind: 'delete', capability, provider: current.provider }]
          : [],
      }
    }

    const provider = patch.provider === undefined ? current.provider : patch.provider
    if (!provider || !CAPABILITY_ALLOWED_PROVIDERS[capability].has(provider)) {
      throw new PrevisitMonitorError(
        'PREVISIT_SERVICE_MODEL_INVALID',
        `服务 ${capability} 不支持当前所选服务商`,
      )
    }
    const modelId = patch.modelId === undefined ? current.modelId : patch.modelId
    if (!modelId) {
      throw new PrevisitMonitorError(
        'PREVISIT_SERVICE_MODEL_INVALID',
        `独立配置服务 ${capability} 时必须指定模型 ID`,
      )
    }
    const baseUrl = patch.baseUrl === undefined ? current.baseUrl : patch.baseUrl
    this.#assertSafeEndpoint(capability, baseUrl, provider)

    let hasApiKey = current.hasApiKey
    let apiKeyPreview = current.apiKeyPreview
    let transientApiKey: string | undefined
    const stagedSecretOps: Array<
      | { readonly kind: 'delete'; readonly capability: PrevisitServiceCapability; readonly provider: PrevisitServiceProvider | null }
      | { readonly kind: 'store'; readonly capability: PrevisitServiceCapability; readonly provider: PrevisitServiceProvider | null; readonly baseUrl: string | null; readonly apiKey: string }
    > = []

    if (patch.clearApiKey) {
      if (forPersistence) {
        stagedSecretOps.push({ kind: 'delete', capability, provider: null })
      }
      hasApiKey = false
      apiKeyPreview = null
    } else if (patch.apiKey && patch.apiKey.length > 0) {
      if (forPersistence) {
        this.#assertCanPersistSecret(provider)
        if (current.provider && current.provider !== provider && current.provider !== 'mock') {
          stagedSecretOps.push({ kind: 'delete', capability, provider: current.provider })
        } else if (!current.provider && current.hasApiKey) {
          stagedSecretOps.push({ kind: 'delete', capability, provider: null })
        }
        stagedSecretOps.push({ kind: 'store', capability, provider, baseUrl, apiKey: patch.apiKey })
        apiKeyPreview = maskCredentialPreview(patch.apiKey)
        hasApiKey = true
      } else {
        this.deps.deploymentPolicy?.assertAllowed('byok-model-keys')
        transientApiKey = patch.apiKey
        apiKeyPreview = maskCredentialPreview(patch.apiKey)
        hasApiKey = true
      }
    } else if (current.provider && current.provider !== provider) {
      if (forPersistence && current.provider !== 'mock') {
        stagedSecretOps.push({ kind: 'delete', capability, provider: current.provider })
      }
      hasApiKey = false
      apiKeyPreview = null
    } else if (!current.provider && current.hasApiKey) {
      const existingForProvider = this.#readStoredSecretValue(workspaceId, capability, provider)
      if (!existingForProvider) {
        if (forPersistence) {
          stagedSecretOps.push({ kind: 'delete', capability, provider: null })
        }
        hasApiKey = false
        apiKeyPreview = null
      }
    }

    return {
      entry: {
        mode: 'custom',
        provider,
        modelId,
        baseUrl,
        hasApiKey,
        apiKeyPreview,
        updatedAt: nowIso,
      },
      stagedSecretOps,
      ...(transientApiKey ? { transientApiKey } : {}),
    }
  }

  resolveRuntimeLlm(workspaceId: string, capability: 'intake' | 'vision'): PrevisitRuntimeLlmTarget | undefined {
    const entry = this.#readStoredModels(workspaceId).services[capability]
    const serverDefault = this.deps.agentRuntime()?.agentSessions?.providers?.getServerDefaultConfig?.()
    if (entry.mode === 'custom') {
      if (entry.provider === 'mock') {
        return { mode: 'mock', modelId: entry.modelId ?? 'mock-previsit' }
      }
      if (
        entry.provider
        && LLM_PROVIDERS.has(entry.provider)
        && entry.modelId
        && entry.hasApiKey
      ) {
        try {
          this.#assertSafeEndpoint(capability, entry.baseUrl, entry.provider)
        } catch {
          return undefined
        }
        const apiKey = entry.hasApiKey
        ? this.#readStoredSecretValue(workspaceId, capability, entry.provider)
        : undefined
        if (!apiKey || apiKey.trim().length === 0) return undefined
        return {
          mode: 'live',
          provider: entry.provider as 'openai-compatible' | 'anthropic' | 'gemini',
          modelId: entry.modelId,
          ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
          apiKey,
          timeoutMs: serverDefault?.timeoutMs ?? 60_000,
          maxResponseBytes: serverDefault?.maxResponseBytes ?? 1_048_576,
          isServerDefault: false,
        }
      }
      return undefined
    }

    if (capability === 'vision') {
      // 资料图片像素绝不隐式发往通用对话默认模型，仅在管理员显式配置专用 vision 服务时启用。
      return undefined
    }

    if (serverDefault && serverDefault.apiKey.trim().length > 0) {
      try {
        this.deps.deploymentPolicy?.assertServerLlmEndpointAllowed(serverDefault.baseUrl, serverDefault.baseUrl)
      } catch {
        return undefined
      }
      return {
        mode: 'live',
        provider: serverDefault.provider,
        modelId: serverDefault.consultationModel ?? serverDefault.defaultModel,
        baseUrl: serverDefault.baseUrl,
        apiKey: serverDefault.apiKey,
        timeoutMs: serverDefault.timeoutMs,
        maxResponseBytes: serverDefault.maxResponseBytes ?? 1_048_576,
        isServerDefault: true,
      }
    }
    return undefined
  }

  #resolveInheritedVoiceOverrides(): { readonly apiKey: string; readonly workspace?: string | undefined } | undefined {
    const voice = this.deps.voice()
    const baseConfig = voice?.getConfig()
    if (baseConfig && (baseConfig.sttAvailable || baseConfig.ttsAvailable)) {
      return undefined
    }
    const policy = this.deps.deploymentPolicy
    if (policy && (!policy.isAllowed('cloud-and-browser-voice') || !policy.isAllowed('byok-model-keys'))) {
      return undefined
    }
    const creds = this.deps.credentials
    if (!creds?.hasMasterKey() || !creds.exists()) return undefined
    try {
      const shared = creds.findSharedVoiceCredential?.()
      if (!shared || shared.apiKey.trim().length === 0) return undefined
      return {
        apiKey: shared.apiKey,
        ...(shared.workspace ? { workspace: shared.workspace } : {}),
      }
    } catch {
      return undefined
    }
  }

  resolveRuntimeVoice(workspaceId: string, capability: 'stt' | 'tts'): PrevisitRuntimeVoiceTarget {
    const entry = this.#readStoredModels(workspaceId).services[capability]
    if (entry.mode === 'inherit') {
      const inherited = this.#resolveInheritedVoiceOverrides()
      return inherited ? { mode: 'inherit', ...inherited } : { mode: 'inherit' }
    }
    if (entry.provider === 'mock') {
      return { mode: 'mock', modelId: entry.modelId ?? 'mock-voice' }
    }
    if (
      entry.provider
      && CAPABILITY_ALLOWED_PROVIDERS[capability].has(entry.provider)
      && entry.modelId
    ) {
      this.#assertSafeEndpoint(capability, entry.baseUrl, entry.provider)
      if (!SUPPORTED_RUNTIME_VOICE_PROVIDERS.has(entry.provider)) {
        return {
          mode: 'custom',
          provider: entry.provider as 'bailian' | 'funasr' | 'cosyvoice' | 'openai-compatible',
          modelId: entry.modelId,
        }
      }
      const apiKey = entry.hasApiKey
        ? this.#readStoredSecretValue(workspaceId, capability, entry.provider)
        : undefined
      return {
        mode: 'custom',
        provider: entry.provider as 'bailian' | 'funasr' | 'cosyvoice' | 'openai-compatible',
        modelId: entry.modelId,
        ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
        ...(apiKey ? { apiKey } : {}),
      }
    }
    const inherited = this.#resolveInheritedVoiceOverrides()
    return inherited ? { mode: 'inherit', ...inherited } : { mode: 'inherit' }
  }

  resolveEffectiveServiceModel(
    workspaceId: string,
    capability: PrevisitServiceCapability,
    overrideEntry?: StoredServiceConfigEntry,
  ): PrevisitResolvedServiceModel {
    const entry = overrideEntry ?? this.#readStoredModels(workspaceId).services[capability]
    if (entry.mode === 'custom') {
      const hasSecret = entry.hasApiKey || entry.provider === 'mock'
      const supportedByRuntime = (capability === 'stt' || capability === 'tts')
        ? Boolean(entry.provider && SUPPORTED_RUNTIME_VOICE_PROVIDERS.has(entry.provider))
        : Boolean(entry.provider)
      return previsitResolvedServiceModelSchema.parse({
        capability,
        mode: 'custom',
        effectiveSource: 'custom',
        effectiveProvider: entry.provider,
        effectiveModelId: entry.modelId,
        effectiveBaseUrlHost: safeBaseUrlHost(entry.baseUrl),
        credentialConfigured: hasSecret,
        available: Boolean(supportedByRuntime && entry.modelId && hasSecret),
      })
    }

    if (capability === 'stt' || capability === 'tts') {
      const inherited = this.#resolveInheritedVoiceOverrides()
      const voiceConfig = this.deps.voice()?.getConfig(inherited)
      if (voiceConfig) {
        const available = capability === 'stt' ? voiceConfig.sttAvailable : voiceConfig.ttsAvailable
        const provider = capability === 'stt' ? voiceConfig.sttProvider : voiceConfig.ttsProvider
        return previsitResolvedServiceModelSchema.parse({
          capability,
          mode: 'inherit',
          effectiveSource: available ? 'inherited-voice-default' : 'unconfigured',
          effectiveProvider: provider || null,
          effectiveModelId: capability === 'tts' ? (voiceConfig.defaultVoice || provider || null) : (provider || null),
          effectiveBaseUrlHost: null,
          credentialConfigured: available,
          available,
        })
      }
      return previsitResolvedServiceModelSchema.parse({
        capability,
        mode: 'inherit',
        effectiveSource: 'unconfigured',
        effectiveProvider: null,
        effectiveModelId: null,
        effectiveBaseUrlHost: null,
        credentialConfigured: false,
        available: false,
      })
    }

    if (capability === 'vision') {
      return previsitResolvedServiceModelSchema.parse({
        capability,
        mode: 'inherit',
        effectiveSource: 'unconfigured',
        effectiveProvider: null,
        effectiveModelId: null,
        effectiveBaseUrlHost: null,
        credentialConfigured: false,
        available: false,
      })
    }

    const parsedServerDefault = serverDefaultStatusSchema.safeParse(
      this.deps.agentRuntime()?.agentSessions?.providers?.serverDefaultStatus,
    ).data
    const runtime = this.deps.runtime()
    if (parsedServerDefault?.serverDefaultConfigured) {
      return previsitResolvedServiceModelSchema.parse({
        capability,
        mode: 'inherit',
        effectiveSource: 'inherited-server-default',
        effectiveProvider: parsedServerDefault.serverDefaultProvider ?? 'openai-compatible',
        effectiveModelId: parsedServerDefault.serverDefaultModel ?? runtime?.model ?? null,
        effectiveBaseUrlHost: null,
        credentialConfigured: true,
        available: true,
      })
    }
    if (runtime?.previsitMultiStepProvider && !runtime.previsitMultiStepProvider.isRuntimeAdapter) {
      return previsitResolvedServiceModelSchema.parse({
        capability,
        mode: 'inherit',
        effectiveSource: 'inherited-mock',
        effectiveProvider: 'controlled-provider',
        effectiveModelId: runtime.model ?? 'previsit-multistep',
        effectiveBaseUrlHost: null,
        credentialConfigured: true,
        available: true,
      })
    }
    return previsitResolvedServiceModelSchema.parse({
      capability,
      mode: 'inherit',
      effectiveSource: 'unconfigured',
      effectiveProvider: null,
      effectiveModelId: null,
      effectiveBaseUrlHost: null,
      credentialConfigured: false,
      available: false,
    })
  }

  #buildServiceModelsResponse(workspaceId: string, stored: StoredServiceModels): PrevisitServiceModelsResponse {
    const toEntry = (capability: PrevisitServiceCapability): PrevisitServiceModelEntry => (
      previsitServiceModelEntrySchema.parse({
        capability,
        ...stored.services[capability],
      })
    )
    return previsitServiceModelsResponseSchema.parse({
      workspaceId,
      version: stored.version,
      updatedAt: stored.updatedAt,
      services: {
        intake: toEntry('intake'),
        vision: toEntry('vision'),
        stt: toEntry('stt'),
        tts: toEntry('tts'),
      },
      effective: {
        intake: this.resolveEffectiveServiceModel(workspaceId, 'intake', stored.services.intake),
        vision: this.resolveEffectiveServiceModel(workspaceId, 'vision', stored.services.vision),
        stt: this.resolveEffectiveServiceModel(workspaceId, 'stt', stored.services.stt),
        tts: this.resolveEffectiveServiceModel(workspaceId, 'tts', stored.services.tts),
      },
    })
  }

  getServiceModels(actor: ActorContext): PrevisitServiceModelsResponse {
    this.#assertAdminActor(actor)
    const stored = this.#readStoredModels(actor.workspaceId)
    return this.#buildServiceModelsResponse(actor.workspaceId, stored)
  }

  updateServiceModels(
    actor: ActorContext,
    servicesPatch: Partial<Record<PrevisitServiceCapability, PrevisitServiceModelPatchEntry | undefined>>,
  ): PrevisitServiceModelsResponse {
    this.#assertAdminActor(actor)
    const current = this.#readStoredModels(actor.workspaceId)
    const nowIso = new Date().toISOString()
    const nextServices = { ...current.services }

    const stagedOps: Array<
      | { readonly kind: 'delete'; readonly capability: PrevisitServiceCapability; readonly provider: PrevisitServiceProvider | null }
      | { readonly kind: 'store'; readonly capability: PrevisitServiceCapability; readonly provider: PrevisitServiceProvider | null; readonly baseUrl: string | null; readonly apiKey: string }
    > = []

    for (const capability of CAPABILITIES) {
      const patch = servicesPatch[capability]
      if (!patch) continue
      const prepared = this.#preparePatchEntry(
        actor.workspaceId,
        capability,
        current.services[capability],
        patch,
        nowIso,
        true,
      )
      nextServices[capability] = prepared.entry
      stagedOps.push(...prepared.stagedSecretOps)
    }

    const appliedRollbacks: Array<() => void> = []
    try {
      for (const op of stagedOps) {
        const previousEntry = current.services[op.capability]
        if (op.kind === 'delete') {
          const priorSnapshots: Array<{ provider: PrevisitServiceProvider; secret: string }> = []
          if (op.provider) {
            const secret = this.#readStoredSecretValue(actor.workspaceId, op.capability, op.provider)
            if (secret) priorSnapshots.push({ provider: op.provider, secret })
          } else {
            for (const candidate of CAPABILITY_ALLOWED_PROVIDERS[op.capability]) {
              const secret = this.#readStoredSecretValue(actor.workspaceId, op.capability, candidate)
              if (secret) priorSnapshots.push({ provider: candidate, secret })
            }
          }
          this.#deleteSecret(actor.workspaceId, op.capability, op.provider)
          appliedRollbacks.push(() => {
            for (const snap of priorSnapshots) {
              this.#storeSecret(actor.workspaceId, op.capability, snap.provider, previousEntry.baseUrl, snap.secret)
            }
          })
        } else {
          const previousSecret = this.#readStoredSecretValue(actor.workspaceId, op.capability, op.provider)
          this.#storeSecret(actor.workspaceId, op.capability, op.provider, op.baseUrl, op.apiKey)
          appliedRollbacks.push(() => {
            if (previousSecret) {
              this.#storeSecret(actor.workspaceId, op.capability, op.provider, previousEntry.baseUrl, previousSecret)
            } else {
              this.#deleteSecret(actor.workspaceId, op.capability, op.provider)
            }
          })
        }
      }

      const next: StoredServiceModels = {
        version: current.version + 1,
        updatedAt: nowIso,
        services: nextServices,
      }
      this.#writeStoredModels(actor.workspaceId, next)
      return this.#buildServiceModelsResponse(actor.workspaceId, next)
    } catch (error) {
      for (const rollback of appliedRollbacks.reverse()) {
        try {
          rollback()
        } catch {
          // 最佳努力回滚，保留原始错误抛出。
        }
      }
      throw error
    }
  }

  async validateServiceModel(
    actor: ActorContext,
    input: ValidatePrevisitServiceModelRequest,
    signal?: AbortSignal,
  ): Promise<ValidatePrevisitServiceModelResponse> {
    this.#assertAdminActor(actor)
    const startedAt = Date.now()
    const current = this.#readStoredModels(actor.workspaceId).services[input.capability]
    let entry = current
    let transientApiKey: string | undefined
    if (input.override) {
      const patched = this.#preparePatchEntry(
        actor.workspaceId,
        input.capability,
        current,
        input.override,
        new Date().toISOString(),
        false,
      )
      entry = patched.entry
      transientApiKey = patched.transientApiKey
    } else if (entry.mode === 'custom') {
      this.#assertSafeEndpoint(input.capability, entry.baseUrl, entry.provider)
    }

    const resolved = this.resolveEffectiveServiceModel(actor.workspaceId, input.capability, entry)
    const storedSecret = transientApiKey ?? this.#readStoredSecretValue(actor.workspaceId, input.capability, entry.provider)
    const hasApiKey = Boolean(storedSecret || entry.hasApiKey || entry.provider === 'mock')

    if (this.#serviceModelValidator !== null) {
      const customResult = await this.#serviceModelValidator({
        workspaceId: actor.workspaceId,
        capability: input.capability,
        mode: resolved.mode,
        effectiveSource: resolved.effectiveSource,
        effectiveProvider: resolved.effectiveProvider,
        effectiveModelId: resolved.effectiveModelId,
        baseUrl: entry.baseUrl,
        hasApiKey,
        signal,
      })
      return validatePrevisitServiceModelResponseSchema.parse({
        ok: customResult.ok,
        capability: input.capability,
        mode: resolved.mode,
        effectiveSource: resolved.effectiveSource,
        effectiveProvider: resolved.effectiveProvider,
        effectiveModelId: resolved.effectiveModelId,
        effectiveBaseUrlHost: resolved.effectiveBaseUrlHost,
        latencyMs: customResult.latencyMs ?? Math.max(0, Date.now() - startedAt),
        verifiedBy: customResult.verifiedBy ?? 'controlled-provider',
        message: sanitizeMonitorText(customResult.message, storedSecret ? [storedSecret] : []),
        errorCode: customResult.errorCode ?? null,
      })
    }

    if (resolved.effectiveProvider === 'mock') {
      return validatePrevisitServiceModelResponseSchema.parse({
        ok: true,
        capability: input.capability,
        mode: resolved.mode,
        effectiveSource: resolved.effectiveSource,
        effectiveProvider: resolved.effectiveProvider,
        effectiveModelId: resolved.effectiveModelId,
        effectiveBaseUrlHost: resolved.effectiveBaseUrlHost,
        latencyMs: Math.max(0, Date.now() - startedAt),
        verifiedBy: 'mock-provider',
        message: `已通过受控模拟服务验证 ${input.capability}（${resolved.effectiveModelId ?? 'mock'}）`,
        errorCode: null,
      })
    }

    if (input.capability === 'stt' || input.capability === 'tts') {
      if (resolved.mode === 'inherit') {
        const ok = resolved.available
        return validatePrevisitServiceModelResponseSchema.parse({
          ok,
          capability: input.capability,
          mode: resolved.mode,
          effectiveSource: resolved.effectiveSource,
          effectiveProvider: resolved.effectiveProvider,
          effectiveModelId: resolved.effectiveModelId,
          effectiveBaseUrlHost: resolved.effectiveBaseUrlHost,
          latencyMs: Math.max(0, Date.now() - startedAt),
          verifiedBy: ok ? 'voice-service' : 'unconfigured',
          message: ok
            ? `已继承系统语音服务（${resolved.effectiveProvider ?? 'default'}）`
            : '系统语音服务当前未就绪',
          errorCode: ok ? null : 'PREVISIT_SERVICE_MODEL_UNAVAILABLE',
        })
      }
      if (!entry.provider || !SUPPORTED_RUNTIME_VOICE_PROVIDERS.has(entry.provider)) {
        return validatePrevisitServiceModelResponseSchema.parse({
          ok: false,
          capability: input.capability,
          mode: resolved.mode,
          effectiveSource: resolved.effectiveSource,
          effectiveProvider: resolved.effectiveProvider,
          effectiveModelId: resolved.effectiveModelId,
          effectiveBaseUrlHost: resolved.effectiveBaseUrlHost,
          latencyMs: Math.max(0, Date.now() - startedAt),
          verifiedBy: 'unconfigured',
          message: '当前院内语音网关仅支持阿里云百炼（bailian）与受控模拟（mock），该服务商协议暂未接入',
          errorCode: 'PREVISIT_SERVICE_MODEL_UNAVAILABLE',
        })
      }
      const voiceOverrides = storedSecret
        ? {
            apiKey: storedSecret,
            ...(entry.baseUrl
              ? /^wss?:\/\//i.test(entry.baseUrl)
                ? { wsUrl: entry.baseUrl }
                : { workspace: entry.baseUrl }
              : {}),
          }
        : undefined
      const voiceConfig = this.deps.voice()?.getConfig(voiceOverrides)
      const voiceReady = voiceConfig
        ? (input.capability === 'stt' ? voiceConfig.sttAvailable : voiceConfig.ttsAvailable)
        : false
      const ok = Boolean(resolved.available && storedSecret && voiceReady)
      return validatePrevisitServiceModelResponseSchema.parse({
        ok,
        capability: input.capability,
        mode: resolved.mode,
        effectiveSource: resolved.effectiveSource,
        effectiveProvider: resolved.effectiveProvider,
        effectiveModelId: resolved.effectiveModelId,
        effectiveBaseUrlHost: resolved.effectiveBaseUrlHost,
        latencyMs: Math.max(0, Date.now() - startedAt),
        verifiedBy: ok ? 'voice-service' : 'unconfigured',
        message: ok
          ? `独立百炼语音服务配置已校验（${resolved.effectiveProvider}/${resolved.effectiveModelId}）`
          : '独立百炼语音服务缺少可用 API Key 或当前策略禁止云端语音',
        errorCode: ok ? null : 'PREVISIT_SERVICE_MODEL_UNAVAILABLE',
      })
    }

    if (input.capability === 'vision' && resolved.mode === 'inherit') {
      return validatePrevisitServiceModelResponseSchema.parse({
        ok: false,
        capability: input.capability,
        mode: resolved.mode,
        effectiveSource: resolved.effectiveSource,
        effectiveProvider: null,
        effectiveModelId: null,
        effectiveBaseUrlHost: null,
        latencyMs: Math.max(0, Date.now() - startedAt),
        verifiedBy: 'unconfigured',
        message: '资料视觉识别需由管理员显式独立配置专用视觉模型后才会启用，默认不复用通用对话模型',
        errorCode: 'PREVISIT_SERVICE_MODEL_UNAVAILABLE',
      })
    }

    if (resolved.mode === 'inherit' && this.deps.runtime()?.previsitMultiStepProvider && !this.deps.runtime()?.previsitMultiStepProvider?.isRuntimeAdapter) {
      return validatePrevisitServiceModelResponseSchema.parse({
        ok: true,
        capability: input.capability,
        mode: resolved.mode,
        effectiveSource: resolved.effectiveSource,
        effectiveProvider: resolved.effectiveProvider,
        effectiveModelId: resolved.effectiveModelId,
        effectiveBaseUrlHost: resolved.effectiveBaseUrlHost,
        latencyMs: Math.max(0, Date.now() - startedAt),
        verifiedBy: 'controlled-provider',
        message: `已继承系统受控问诊服务（${resolved.effectiveProvider ?? 'controlled'}/${resolved.effectiveModelId ?? 'default'}）`,
        errorCode: null,
      })
    }

    const providers = this.deps.agentRuntime()?.agentSessions?.providers
    if (providers && resolved.mode === 'inherit') {
      const serverDefault = providers.getServerDefaultConfig?.()
      if (serverDefault && serverDefault.apiKey.trim().length > 0) {
        this.deps.deploymentPolicy?.assertServerLlmEndpointAllowed(serverDefault.baseUrl, serverDefault.baseUrl)
        const modelId = serverDefault.consultationModel ?? serverDefault.defaultModel
        const headers = new Headers({
          'x-clinmesh-llm-api-key': serverDefault.apiKey,
        })
        const rawResult = await providers.testConnection(
          {
            mode: 'live',
            provider: serverDefault.provider,
            baseUrl: serverDefault.baseUrl,
            modelId,
          },
          headers,
          signal ?? AbortSignal.timeout(10_000),
          { usageActor: actor },
        )
        const parsed = testConnectionResultSchema.safeParse(rawResult).data
        const ok = Boolean(parsed?.ok)
        return validatePrevisitServiceModelResponseSchema.parse({
          ok,
          capability: input.capability,
          mode: resolved.mode,
          effectiveSource: resolved.effectiveSource,
          effectiveProvider: resolved.effectiveProvider ?? serverDefault.provider,
          effectiveModelId: resolved.effectiveModelId ?? modelId,
          effectiveBaseUrlHost: resolved.effectiveBaseUrlHost ?? safeBaseUrlHost(serverDefault.baseUrl),
          latencyMs: parsed?.latencyMs ?? Math.max(0, Date.now() - startedAt),
          verifiedBy: 'controlled-provider',
          message: sanitizeMonitorText(
            parsed?.message ?? (ok ? '继承系统默认模型连接验证成功' : '继承系统默认模型连接验证失败'),
            [serverDefault.apiKey],
          ),
          errorCode: ok ? null : (parsed?.errorCode ?? 'PREVISIT_SERVICE_MODEL_UNAVAILABLE'),
        })
      }
    }
    if (
      providers
      && entry.mode === 'custom'
      && entry.provider
      && LLM_PROVIDERS.has(entry.provider)
      && storedSecret
    ) {
      const headers = new Headers({
        'x-clinmesh-llm-api-key': storedSecret,
      })
      const rawResult = await providers.testConnection(
        {
          mode: 'live',
          provider: entry.provider,
          ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
          modelId: entry.modelId ?? 'default',
        },
        headers,
        signal ?? AbortSignal.timeout(10_000),
        { usageActor: actor },
      )
      const parsed = testConnectionResultSchema.safeParse(rawResult).data
      const ok = Boolean(parsed?.ok)
      return validatePrevisitServiceModelResponseSchema.parse({
        ok,
        capability: input.capability,
        mode: resolved.mode,
        effectiveSource: resolved.effectiveSource,
        effectiveProvider: resolved.effectiveProvider,
        effectiveModelId: resolved.effectiveModelId,
        effectiveBaseUrlHost: resolved.effectiveBaseUrlHost,
        latencyMs: parsed?.latencyMs ?? Math.max(0, Date.now() - startedAt),
        verifiedBy: 'controlled-provider',
        message: sanitizeMonitorText(parsed?.message ?? (ok ? '连接验证成功' : '连接验证失败'), [storedSecret]),
        errorCode: ok ? null : (parsed?.errorCode ?? 'PREVISIT_SERVICE_MODEL_UNAVAILABLE'),
      })
    }

    return validatePrevisitServiceModelResponseSchema.parse({
      ok: false,
      capability: input.capability,
      mode: resolved.mode,
      effectiveSource: resolved.effectiveSource,
      effectiveProvider: resolved.effectiveProvider,
      effectiveModelId: resolved.effectiveModelId,
      effectiveBaseUrlHost: resolved.effectiveBaseUrlHost,
      latencyMs: Math.max(0, Date.now() - startedAt),
      verifiedBy: 'unconfigured',
      message: '当前服务尚未配置可用凭证或受控 Provider',
      errorCode: 'PREVISIT_SERVICE_MODEL_UNAVAILABLE',
    })
  }
}

export const PREVISIT_MONITOR_SERVICE_PORT = createPortToken<PrevisitMonitorService>(
  'previsit.monitor-service',
  {
    owner: 'previsit',
    description: 'Read-only previsit monitoring aggregator and workspace four-service model configuration service',
  },
)
