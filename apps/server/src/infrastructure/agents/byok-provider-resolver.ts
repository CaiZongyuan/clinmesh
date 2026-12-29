import { AsyncLocalStorage } from 'node:async_hooks'
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  getSystemMessageText,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type Models,
  type ModelThinkingLevel,
  type SimpleStreamOptions,
  type TranscriptContext,
  type Usage,
} from '@earendil-works/pi-ai'
import * as anthropicMessagesApi from '@earendil-works/pi-ai/api/anthropic-messages'
import * as googleGenerativeAiApi from '@earendil-works/pi-ai/api/google-generative-ai'
import * as openaiCodexResponsesApi from '@earendil-works/pi-ai/api/openai-codex-responses'
import * as openaiCompletionsApi from '@earendil-works/pi-ai/api/openai-completions'
import * as openaiResponsesApi from '@earendil-works/pi-ai/api/openai-responses'
import {
  LLM_RUNTIME_HEADERS,
  llmModeSchema,
  llmProviderKindSchema,
  llmReasoningEffortSchema,
  llmThinkingModeSchema,
  type LlmAgentRole,
  type LlmCatalogApi,
  type LlmMode,
  type LlmProviderCatalogResponse,
  type LlmProviderKind,
  type LlmProviderStatusResponse,
  type LlmReasoningEffort,
  type LlmThinkingMode,
  type TestLlmProviderRequest,
  type TestLlmProviderResponse,
} from '@clinmesh/contracts/agent-sessions'
import {
  modelUsageOutcomeSchema,
  unknownModelTokenUsage,
  type ModelTokenUsage,
  type ModelUsageAttempt,
  type ModelUsageContext,
  type ModelUsageOutcome,
  type ModelUsageReservationBoundary,
  type ModelUsageUrgency,
} from '@clinmesh/contracts/model-usage'
import {
  DeploymentPolicyError,
  type ActorContext,
  type ClinMeshTelemetry,
  type DeploymentPolicyGuard,
  type ServerCredentialStorePort,
} from '../../kernel/index.ts'
import {
  ModelUsageControlError,
  type ModelUsageMeterPort,
} from '../../modules/agent-runtime/ports.ts'
import type { JsonChatCompletionInput, JsonChatCompletionsProvider } from '../ai/openai-chat-completions.ts'
import {
  LocalCliProviderStore,
  type LocalCliProviderDiscoveryOptions,
  type ResolvedLocalModelRuntime,
} from './local-cli-providers.ts'
import {
  ByokSsrfError,
  assertSafeClientLlmUrl,
  createByokSsrfGuard,
  parseAllowPrivateHostsEnv,
  type ByokSsrfGuard,
} from './byok-ssrf-guard.ts'

export const INTERNAL_PROVIDER_IDS = {
  mock: 'clinmesh-mock',
  openaiCompatible: 'clinmesh-openai-compatible',
  anthropic: 'clinmesh-anthropic',
  gemini: 'clinmesh-gemini',
  local: 'clinmesh-local-cli',
  injected: 'clinmesh-injected',
} as const

export type InternalProviderId = typeof INTERNAL_PROVIDER_IDS[keyof typeof INTERNAL_PROVIDER_IDS]

export interface ServerDefaultLlmConfig {
  provider: 'openai-compatible'
  baseUrl: string
  apiKey: string
  defaultModel: string
  consultationModel?: string | undefined
  patientModel?: string | undefined
  timeoutMs: number
  maxResponseBytes?: number | undefined
}

export interface ParsedLlmHeaders {
  mode?: LlmMode
  provider?: LlmProviderKind
  localProviderId?: string
  baseUrl?: string
  modelId?: string
  apiKey?: string
  reasoningEffort?: LlmReasoningEffort
  thinkingMode?: LlmThinkingMode
}

export interface ModelUsageTurnBinding {
  readonly context: ModelUsageContext
  readonly feature: ModelUsageAttempt['feature']
  readonly kind?: 'initial' | 'format-repair' | 'rate-limit-retry' | undefined
  readonly urgency?: ModelUsageUrgency | undefined
}

export const PI_AGENT_RESERVATION_BOUNDARY: ModelUsageReservationBoundary = {
  adapter: 'pi-agent',
  version: 'pi-agent-v1',
  inputTokens: null,
  outputTokens: null,
  reason: 'output-limit-unbounded',
}

type ResolvedInferenceEndpoint = {
  baseUrl: string
  apiKey: string
  isByok: boolean
  hasClientEndpoint: boolean
} | 'missing-key' | 'custom-endpoint'

export interface ResolvedTurnConfig {
  internalProviderId: InternalProviderId
  publicProvider: string
  modelId: string
  thinkingLevel: ModelThinkingLevel
  thinkingMode: LlmThinkingMode
  baseUrl?: string
  apiKey?: string
  localRuntime?: ResolvedLocalModelRuntime
  isMock: boolean
  isInjected: boolean
  isByok?: boolean
  hasClientEndpoint?: boolean
  role: LlmAgentRole
  /** Trusted server-side usage attribution for ModelUsageService metering and quota enforcement. */
  usage?: ModelUsageTurnBinding
  /** Optional patient-agent JSON completion invocation when using legacy injected test providers. */
  injectedInvocation?: () => Promise<string>
  injectedTool?: { name: string; id: string }
}

export interface EphemeralTurnBinding {
  token: string
  config: ResolvedTurnConfig
  createdAt: number
  submissionId?: number
}

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

export function defaultBaseUrlForProvider(provider: LlmProviderKind): string {
  switch (provider) {
    case 'openai-compatible':
      return 'https://api.openai.com/v1'
    case 'anthropic':
      return 'https://api.anthropic.com'
    case 'gemini':
      return 'https://generativelanguage.googleapis.com/v1beta'
    case 'mock':
      return 'mock://clinmesh.local'
  }
}

function isSameConfiguredBaseUrl(candidate: string, configured: string): boolean {
  try {
    const candidateUrl = new URL(candidate)
    const configuredUrl = new URL(configured)
    if (candidateUrl.origin !== configuredUrl.origin) return false
    const normalizePath = (pathname: string) => pathname.replace(/\/+$/, '')
    return normalizePath(candidateUrl.pathname) === normalizePath(configuredUrl.pathname)
      && candidateUrl.search === configuredUrl.search
  } catch {
    return false
  }
}

export function internalProviderIdFor(provider: LlmProviderKind): InternalProviderId {
  switch (provider) {
    case 'openai-compatible':
      return INTERNAL_PROVIDER_IDS.openaiCompatible
    case 'anthropic':
      return INTERNAL_PROVIDER_IDS.anthropic
    case 'gemini':
      return INTERNAL_PROVIDER_IDS.gemini
    case 'mock':
      return INTERNAL_PROVIDER_IDS.mock
  }
}

export function parseLlmHeaders(headers?: Headers | Record<string, string | undefined>): ParsedLlmHeaders {
  if (headers === undefined) return {}
  const read = (name: string): string | undefined => {
    if (headers instanceof Headers) {
      const value = headers.get(name)?.trim()
      return value !== undefined && value.length > 0 ? value : undefined
    }
    const direct = headers[name] ?? headers[name.toLowerCase()]
    const value = direct?.trim()
    return value !== undefined && value.length > 0 ? value : undefined
  }

  const rawMode = read(LLM_RUNTIME_HEADERS.mode)
  const rawProvider = read(LLM_RUNTIME_HEADERS.provider)
  const rawReasoning = read(LLM_RUNTIME_HEADERS.reasoningEffort)
  const rawThinkingMode = read(LLM_RUNTIME_HEADERS.thinkingMode)
  const mode = rawMode === undefined ? undefined : llmModeSchema.safeParse(rawMode).data
  const provider = rawProvider === undefined ? undefined : llmProviderKindSchema.safeParse(rawProvider).data
  const localProviderId = read(LLM_RUNTIME_HEADERS.localProvider)
  const reasoningEffort = rawReasoning === undefined ? undefined : llmReasoningEffortSchema.safeParse(rawReasoning).data
  const thinkingMode = rawThinkingMode === undefined ? undefined : llmThinkingModeSchema.safeParse(rawThinkingMode).data
  const baseUrl = read(LLM_RUNTIME_HEADERS.baseUrl)
  const modelId = read(LLM_RUNTIME_HEADERS.modelId)
  const apiKey = read(LLM_RUNTIME_HEADERS.apiKey)

  return {
    ...(mode === undefined ? {} : { mode }),
    ...(provider === undefined ? {} : { provider }),
    ...(localProviderId === undefined ? {} : { localProviderId }),
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(modelId === undefined ? {} : { modelId }),
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(thinkingMode === undefined ? {} : { thinkingMode }),
  }
}

/**
 * Scrubs any known transient API keys and common bearer/key patterns from text before
 * it can ever be persisted into SQLite, emitted over SSE, or written to logs.
 */
export function redactLlmSecrets(text: string, knownSecrets: Iterable<string> = []): string {
  let redacted = text
  for (const secret of knownSecrets) {
    if (secret.length >= 4 && redacted.includes(secret)) {
      redacted = redacted.split(secret).join('[REDACTED]')
    }
  }
  redacted = redacted.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
  redacted = redacted.replace(/\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,})\b/g, '[REDACTED]')
  return redacted
}

function safeNonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/** Validates upstream-reported `actualModel` against `modelUsageOutcomeSchema` so illegal strings never fail settlement. */
export function parseSafeActualModel(rawModel: unknown): string | undefined {
  if (typeof rawModel !== 'string' || rawModel.trim().length === 0) return undefined
  const parsed = modelUsageOutcomeSchema.shape.actualModel.safeParse(rawModel)
  return parsed.success ? parsed.data : undefined
}

/** Maps pi-ai disjoint Usage counters onto ClinMesh ModelTokenUsage (`dsh-v1`). Zero-only or total-only snapshots stay unknown. */
export function piAiUsageToModelTokenUsage(usage: Usage | undefined): ModelTokenUsage {
  if (usage === undefined) return unknownModelTokenUsage
  const uncached = safeNonNegInt(usage.input)
  const output = safeNonNegInt(usage.output)
  const cacheRead = safeNonNegInt(usage.cacheRead)
  const cacheWrite = safeNonNegInt(usage.cacheWrite)
  const reportedTotal = safeNonNegInt(usage.totalTokens)
  const rawReasoning = 'reasoning' in usage
    ? safeNonNegInt((usage as Usage & { reasoning?: unknown }).reasoning)
    : null

  const hasAnyComponent = (uncached ?? 0) > 0
    || (output ?? 0) > 0
    || (cacheRead ?? 0) > 0
    || (cacheWrite ?? 0) > 0
  if (!hasAnyComponent) {
    return unknownModelTokenUsage
  }

  const cached = cacheRead !== null && cacheWrite !== null
    ? (Number.isSafeInteger(cacheRead + cacheWrite) ? cacheRead + cacheWrite : null)
    : null
  const input = uncached === null
    ? null
    : cached !== null
      ? (Number.isSafeInteger(uncached + cached) ? uncached + cached : null)
      : (cacheRead === null && cacheWrite === null && usage.cacheRead === undefined && usage.cacheWrite === undefined)
        ? uncached
        : null
  const reasoning = rawReasoning !== null && (output === null || rawReasoning <= output) ? rawReasoning : null
  const derivedTotal = input !== null && output !== null && Number.isSafeInteger(input + output)
    ? input + output
    : null
  if (derivedTotal === 0 && reportedTotal !== null && reportedTotal > 0) {
    return unknownModelTokenUsage
  }
  const totalTokens = reportedTotal === null || reportedTotal === 0
    ? derivedTotal
    : derivedTotal === null || reportedTotal === derivedTotal
      ? reportedTotal
      : null

  return {
    inputTokens: input,
    outputTokens: output,
    cachedInputTokens: cached,
    reasoningOutputTokens: reasoning,
    totalTokens,
    mapping: 'dsh-v1',
    raw: {
      format: 'dsh',
      uncachedInputTokens: uncached,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      reasoningTokens: reasoning,
      totalTokens: reportedTotal,
    },
  }
}

export function classifyLlmError(message: string): { code: string; message: string } {
  const lower = message.toLowerCase()
  for (const controlCode of [
    'MODEL_DISABLED',
    'MODEL_REQUEST_LIMIT',
    'MODEL_TOKEN_LIMIT',
    'MODEL_CNY_LIMIT',
    'MODEL_METERING_UNAVAILABLE',
    'MODEL_RETRY_DISABLED',
    'MODEL_LEDGER_UNAVAILABLE',
    'MODEL_CONCURRENCY_LIMIT',
    'MODEL_BACKGROUND_SHARE_LIMIT',
  ] as const) {
    if (lower.includes(controlCode.toLowerCase())) {
      return { code: controlCode, message }
    }
  }
  if (lower.includes('deployment_policy_disabled')) {
    return { code: 'DEPLOYMENT_POLICY_DISABLED', message }
  }
  if (lower.includes('llm_ssrf_blocked')) {
    return { code: 'LLM_SSRF_BLOCKED', message }
  }
  if (lower.includes('outbound_proxy_invalid')) {
    return { code: 'OUTBOUND_PROXY_INVALID', message }
  }
  if (lower.includes('outbound_proxy_failed')) {
    return { code: 'OUTBOUND_PROXY_FAILED', message }
  }
  if (lower.includes('agent_auth_context_expired')) {
    return { code: 'AGENT_AUTH_CONTEXT_EXPIRED', message }
  }
  if (lower.includes('llm_provider_unconfigured') || lower.includes('unconfigured') || lower.includes('api key')) {
    if (lower.includes('401') || lower.includes('403') || lower.includes('invalid') || lower.includes('unauthorized') || lower.includes('incorrect')) {
      return { code: 'LLM_AUTH_FAILED', message }
    }
    return { code: 'LLM_PROVIDER_UNCONFIGURED', message }
  }
  if (lower.includes('401') || lower.includes('403') || lower.includes('unauthorized') || lower.includes('authentication')) {
    return { code: 'LLM_AUTH_FAILED', message }
  }
  if (lower.includes('429') || lower.includes('rate limit') || lower.includes('too many requests') || lower.includes('quota')) {
    return { code: 'LLM_RATE_LIMITED', message }
  }
  if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('aborted')) {
    return { code: 'LLM_TIMEOUT', message }
  }
  return { code: 'LLM_REQUEST_FAILED', message }
}

interface DynamicModelOverrides {
  api?: Api
  baseUrl?: string
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
  thinkingMode?: LlmThinkingMode
  supportsAdaptiveThinking?: boolean
  compat?: Record<string, unknown>
  thinkingLevelMap?: Record<string, string | null>
  headers?: Record<string, string>
}

function resolveAnthropicCompat(
  baseCompat: Record<string, unknown> | undefined,
  thinkingMode: LlmThinkingMode | undefined,
  supportsAdaptiveThinking: boolean | undefined,
): Record<string, unknown> | undefined {
  const next = baseCompat ? { ...baseCompat } : {}
  if (thinkingMode === 'adaptive') {
    next.forceAdaptiveThinking = true
  } else if (thinkingMode === 'budget') {
    next.forceAdaptiveThinking = false
  } else if (next.forceAdaptiveThinking === undefined && supportsAdaptiveThinking === true) {
    next.forceAdaptiveThinking = true
  }
  return Object.keys(next).length > 0 ? next : undefined
}

function buildDynamicModel(
  provider: InternalProviderId,
  modelId: string,
  overrides: DynamicModelOverrides = {},
): Model<Api> {
  const api: Api = overrides.api
    ?? (provider === INTERNAL_PROVIDER_IDS.anthropic
      ? 'anthropic-messages'
      : provider === INTERNAL_PROVIDER_IDS.gemini
        ? 'google-generative-ai'
        : provider === INTERNAL_PROVIDER_IDS.openaiCompatible
          ? 'openai-completions'
          : provider)
  const resolvedBaseUrl = overrides.baseUrl
    ?? (api === 'anthropic-messages'
      ? 'https://api.anthropic.com'
      : api === 'google-generative-ai'
        ? 'https://generativelanguage.googleapis.com/v1beta'
        : api === 'openai-codex-responses'
          ? 'https://chatgpt.com/backend-api'
          : api === 'openai-completions' || api === 'openai-responses'
            ? 'https://api.openai.com/v1'
            : 'mock://clinmesh.local')
  const compat = api === 'anthropic-messages'
    ? resolveAnthropicCompat(overrides.compat, overrides.thinkingMode, overrides.supportsAdaptiveThinking)
    : overrides.compat
  return {
    id: modelId,
    name: modelId,
    api,
    provider,
    baseUrl: resolvedBaseUrl,
    reasoning: overrides.reasoning ?? true,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: overrides.contextWindow ?? 128_000,
    maxTokens: overrides.maxTokens ?? 8_192,
    ...(compat === undefined ? {} : { compat: compat as NonNullable<Model<Api>['compat']> }),
    ...(overrides.thinkingLevelMap === undefined
      ? {}
      : { thinkingLevelMap: overrides.thinkingLevelMap as NonNullable<Model<Api>['thinkingLevelMap']> }),
    ...(overrides.headers === undefined ? {} : { headers: overrides.headers }),
  }
}

function streamApiForLocal(api: Exclude<LlmCatalogApi, 'mock'>): {
  streamSimple: (model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream
} {
  switch (api) {
    case 'anthropic-messages':
      return anthropicMessagesApi
    case 'google-generative-ai':
      return googleGenerativeAiApi
    case 'openai-responses':
      return openaiResponsesApi
    case 'openai-codex-responses':
      return openaiCodexResponsesApi
    case 'openai-completions':
      return openaiCompletionsApi
  }
}

function extractLastUserText(context: TranscriptContext): string {
  for (let i = context.messages.length - 1; i >= 0; i -= 1) {
    const message = context.messages[i]
    if (message?.role !== 'user') continue
    if (typeof message.content === 'string') return message.content
    return message.content
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map(part => part.text)
      .join('\n')
  }
  return ''
}

function hasToolResultInLatestTurn(context: TranscriptContext): boolean {
  for (let i = context.messages.length - 1; i >= 0; i -= 1) {
    const message = context.messages[i]
    if (message?.role === 'toolResult') return true
    if (message?.role === 'user') return false
  }
  return false
}

function systemPromptContains(context: TranscriptContext, needle: string): boolean {
  return context.messages.some(message => (
    message.role === 'system' && getSystemMessageText(message).includes(needle)
  ))
}

function extractLatestDoctorQuestion(userPayloadText: string): string {
  try {
    const parsed = JSON.parse(userPayloadText) as { dialogue?: Array<{ speaker?: string; text?: string }> }
    if (Array.isArray(parsed.dialogue)) {
      const lastDoctor = parsed.dialogue.findLast(turn => turn.speaker === 'doctor')
      if (typeof lastDoctor?.text === 'string' && lastDoctor.text.trim().length > 0) {
        return lastDoctor.text.trim()
      }
    }
  } catch {
    // Fall back to raw user text if payload is not JSON.
  }
  return userPayloadText
}

function defaultMockAssistantMessage(
  context: TranscriptContext,
  options: SimpleStreamOptions | undefined,
  model: Model<string>,
): AssistantMessage {
  const userText = extractLastUserText(context).trim()
  const isPatientAgent = systemPromptContains(context, '扮演患者本人')
  if (isPatientAgent) {
    const doctorQuestion = extractLatestDoctorQuestion(userText)
    const reply = doctorQuestion.includes('多久') || doctorQuestion.includes('什么时候')
      ? '大概从昨天晚上开始的，一直不太舒服，今天觉得更明显了。'
      : doctorQuestion.includes('药') || doctorQuestion.includes('过敏')
        ? '平时没怎么乱吃药，也没发现对什么药过敏，医生您帮我看看吧。'
        : doctorQuestion.includes('诊断') || doctorQuestion.includes('什么病')
          ? '我不懂这些医学名词，医生您说我这是怎么回事呀？'
          : '就是觉得不太舒服，说话也有点没力气，具体什么原因我也说不清楚。'
    return fauxAssistantMessage([fauxText(JSON.stringify({ reply }))])
  }

  const isCompactionRequest = systemPromptContains(context, 'summariz')
    || systemPromptContains(context, 'compaction')
    || /summariz|compact|压缩|摘要汇总/i.test(userText) && systemPromptContains(context, 'summary')
  if (isCompactionRequest) {
    return fauxAssistantMessage([
      fauxText([
        '## 临床对话压缩摘要（Mock 模式）',
        '- 已保留核心主诉、医生可见生命体征与已讨论的临床鉴别要点。',
        '- 后续轮次可继续围绕当前病例问诊、检验检查与用药安全核查展开。',
      ].join('\n')),
    ])
  }

  const isSideChat = systemPromptContains(context, '侧边追问')
  if (isSideChat) {
    return fauxAssistantMessage([
      fauxThinking('在独立侧边追问上下文中快速回应医生针对选中片段的疑问，不污染主会话。'),
      fauxText([
        '### 侧边追问解答（Mock 模式）',
        '',
        `针对你的追问「${userText.slice(0, 100)}」：`,
        '- 建议结合患者基线血压、肾功能与过敏史核对适应证与剂量调整边界。',
        '- 如需把结论带回主诊讨论，可点击下方「插入主对话」。',
      ].join('\n')),
    ])
  }

  const hasToolResult = hasToolResultInLatestTurn(context)
  const systemTools = context.messages
    .flatMap(m => (m.role === 'system' && m.toolsAdded ? m.toolsAdded : []))
    .map(t => t.name)
  const canCallSummaryTool = systemTools.includes('read_visible_case_summary')
  const canCallLabTool = systemTools.includes('read_lab_results')
  const canCallImagingTool = systemTools.includes('read_imaging_reports')
  const canCallMedTool = systemTools.includes('read_medication_orders')
  const canCallVitalTool = systemTools.includes('read_vital_trends')

  if (!hasToolResult && canCallLabTool && /(检验|化验|血常规|生化|lab result)/i.test(userText)) {
    return fauxAssistantMessage([
      fauxThinking('先读取医生可见的检验申请与报告结果，核对异常指标。'),
      fauxToolCall('read_lab_results', {}),
    ], { stopReason: 'toolUse' })
  }
  if (!hasToolResult && canCallImagingTool && /(影像|放射|CT|超声|心电图|病理|imaging|ecg)/i.test(userText)) {
    return fauxAssistantMessage([
      fauxThinking('先读取医生可见的影像、功能检查与病理文本报告。'),
      fauxToolCall('read_imaging_reports', {}),
    ], { stopReason: 'toolUse' })
  }
  if (!hasToolResult && canCallMedTool && /(处方|用药|药物|过敏|medication|prescription)/i.test(userText)) {
    return fauxAssistantMessage([
      fauxThinking('先核对当前可见处方医嘱、诊断与过敏史。'),
      fauxToolCall('read_medication_orders', {}),
    ], { stopReason: 'toolUse' })
  }
  if (!hasToolResult && canCallVitalTool && /(生命体征|体征趋势|问诊记录|vital)/i.test(userText)) {
    return fauxAssistantMessage([
      fauxThinking('先读取分诊生命体征与门诊问诊对话记录。'),
      fauxToolCall('read_vital_trends', {}),
    ], { stopReason: 'toolUse' })
  }
  if (!hasToolResult && canCallSummaryTool && /(病例摘要|总结|摘要|summary|check case|tool)/i.test(userText)) {
    return fauxAssistantMessage([
      fauxThinking('先读取当前接诊的医生可见病例摘要（不含任何隐藏真值），再整理结构化临床建议。'),
      fauxToolCall('read_visible_case_summary', {}),
    ], { stopReason: 'toolUse' })
  }

  const thinkingNote = options?.reasoning
    ? `分析当前临床助手问题（推理强度：${options.reasoning}，模型：${model.id}），仅基于医生可见工作区上下文组织结构化回复。`
    : `梳理当前临床问题与可见接诊上下文（模型：${model.id}），准备分点回答。`

  if (hasToolResult) {
    const toolResult = context.messages.findLast(m => m.role === 'toolResult')
    const toolText = toolResult?.role === 'toolResult'
      ? toolResult.content.filter((c): c is { type: 'text'; text: string } => c.type === 'text').map(c => c.text).join('\n')
      : ''
    return fauxAssistantMessage([
      fauxThinking('已获取当前病例的医生可见摘要，正在汇总主诉、关键检查与下一步问诊建议。'),
      fauxText([
        '### 当前病例摘要（Mock 模式）',
        '',
        toolText.length > 0 ? toolText : '- 当前未绑定具体门诊病例，以下为通用临床思路。',
        '',
        '#### 建议关注点',
        '- 核对主诉、起病时间与伴随症状',
        '- 结合既往史与过敏史评估用药及检查风险',
        '- 必要时通过门诊问诊继续向患者核实细节',
      ].join('\n')),
    ])
  }

  return fauxAssistantMessage([
    fauxThinking(thinkingNote),
    fauxText([
      '### 临床助手回复（Mock 模式）',
      '',
      `已收到你的问题：**${userText.slice(0, 120) || '请提供临床协助'}**`,
      '',
      '- **问诊要点**：可继续核实症状持续时间、诱因、缓解因素与既往用药史。',
      '- **排查思路**：结合当前可见体征与检验/检查结果综合评估，避免过早锚定单一诊断。',
      '- **安全提醒**：处方与处置前请确认过敏史及基础生命体征。',
    ].join('\n')),
  ])
}

export interface CustomMockResponder {
  (context: TranscriptContext, options: SimpleStreamOptions | undefined, model: Model<string>): AssistantMessage | Promise<AssistantMessage>
}

const DEFAULT_EPHEMERAL_BINDING_TTL_MS = 30 * 60 * 1_000

/**
 * Owns dynamic BYOK header resolution, ephemeral in-memory secret binding, explicit Mock Mode
 * (via pi-ai fauxProvider), legacy injected test provider adaptation, and pi-ai Models dispatch.
 *
 * Security invariant: browser-supplied API keys are kept ONLY in `#ephemeralBySession`
 * for the duration of an active turn (bounded by TTL and cleared on delete/close) and are
 * NEVER persisted into SQLite or emitted to logs.
 */
export class ClinMeshProviderRegistry {
  readonly #serverDefault: ServerDefaultLlmConfig | undefined
  readonly #injectedChatCompletions: JsonChatCompletionsProvider | undefined
  readonly #localProviders: LocalCliProviderStore
  readonly #clientSsrfGuard: ByokSsrfGuard
  readonly #serverSsrfGuard: ByokSsrfGuard
  readonly #modelUsage: ModelUsageMeterPort | undefined
  readonly #deploymentPolicy: DeploymentPolicyGuard | undefined
  readonly #credentials: ServerCredentialStorePort | undefined
  readonly #telemetry: ClinMeshTelemetry | undefined
  readonly #ephemeralBindingTtlMs: number
  readonly #ephemeralBySession = new Map<string, EphemeralTurnBinding[]>()
  readonly #selectedTokenBySession = new Map<string, string | null>()
  readonly #sessionUsageFallback = new Map<string, ModelUsageTurnBinding>()
  readonly #nextRequestKindBySession = new Map<string, ModelUsageAttempt['kind']>()
  readonly #pendingCompactionBySession = new Map<string, { binding: ModelUsageTurnBinding; attemptsDispatched: number }>()
  readonly #requestKindStorage = new AsyncLocalStorage<ModelUsageAttempt['kind'] | undefined>()
  readonly #compactionUsageStorage = new AsyncLocalStorage<ModelUsageTurnBinding | undefined>()
  readonly #lastControlErrorBySession = new Map<string, ModelUsageControlError>()
  readonly #localModelMetaById = new Map<string, DynamicModelOverrides>()
  readonly #lastTtftBySession = new Map<string, number>()
  readonly #faux: ReturnType<typeof fauxProvider>
  readonly #baseModels: Models
  readonly models: Models
  #customMockResponder: CustomMockResponder | undefined

  constructor(options: {
    serverDefault?: ServerDefaultLlmConfig
    injectedChatCompletions?: JsonChatCompletionsProvider
    modelUsage?: ModelUsageMeterPort
    deploymentPolicy?: DeploymentPolicyGuard
    credentials?: ServerCredentialStorePort
    telemetry?: ClinMeshTelemetry
    mockTokensPerSecond?: number
    mockResponder?: CustomMockResponder
    localProviders?: LocalCliProviderDiscoveryOptions
    allowPrivateHosts?: readonly string[]
    ephemeralBindingTtlMs?: number
  } = {}) {
    this.#serverDefault = options.serverDefault
    this.#injectedChatCompletions = options.injectedChatCompletions
    this.#modelUsage = options.modelUsage
    this.#deploymentPolicy = options.deploymentPolicy
    this.#credentials = options.credentials
    this.#telemetry = options.telemetry
    this.#customMockResponder = options.mockResponder
    this.#localProviders = new LocalCliProviderStore(options.localProviders ?? { enabled: false })
    const assertDestinationAllowed = (url: URL) => {
      this.#deploymentPolicy?.assertLlmEndpointAllowed({ baseUrl: url.href })
    }
    this.#clientSsrfGuard = createByokSsrfGuard({ assertDestinationAllowed })
    this.#serverSsrfGuard = createByokSsrfGuard({
      allowPrivateHosts: options.allowPrivateHosts ?? parseAllowPrivateHostsEnv(process.env.CLINMESH_LLM_ALLOW_PRIVATE_HOSTS),
      isRegisteredDestination: url => this.#deploymentPolicy?.isRegisteredEndpoint('llm', url.href) === true,
      assertDestinationAllowed: url => {
        if (this.#deploymentPolicy?.worldMode === 'live') {
          this.#deploymentPolicy.assertServerLlmEndpointAllowed(url.href, this.#serverDefault?.baseUrl)
        } else {
          assertDestinationAllowed(url)
        }
      },
    })
    this.#ephemeralBindingTtlMs = options.ephemeralBindingTtlMs ?? DEFAULT_EPHEMERAL_BINDING_TTL_MS

    this.#faux = fauxProvider({
      provider: INTERNAL_PROVIDER_IDS.mock,
      api: INTERNAL_PROVIDER_IDS.mock,
      tokensPerSecond: options.mockTokensPerSecond ?? 800,
      models: [{ id: 'mock-clinmesh-v1', name: 'ClinMesh Mock', reasoning: true }],
    })

    const mutable = createModels()
    mutable.setProvider(this.#createMockProvider())
    mutable.setProvider(this.#createLiveProvider(INTERNAL_PROVIDER_IDS.openaiCompatible, 'openai-compatible', openaiCompletionsApi))
    mutable.setProvider(this.#createLiveProvider(INTERNAL_PROVIDER_IDS.anthropic, 'anthropic', anthropicMessagesApi))
    mutable.setProvider(this.#createLiveProvider(INTERNAL_PROVIDER_IDS.gemini, 'gemini', googleGenerativeAiApi))
    mutable.setProvider(this.#createLocalCliProvider())
    mutable.setProvider(this.#createInjectedProvider())
    this.#baseModels = mutable

    const localMetaMap = this.#localModelMetaById
    const nextRequestKindBySession = this.#nextRequestKindBySession
    const pendingCompactionBySession = this.#pendingCompactionBySession
    const requestKindStorage = this.#requestKindStorage
    const compactionUsageStorage = this.#compactionUsageStorage
    const getActiveBinding = (providerSessionId: string | undefined) => this.#activeBinding(providerSessionId)
    const resolveEffectiveDispatch = <TOptions extends SimpleStreamOptions | undefined>(
      model: Model<Api>,
      options: TOptions,
    ): { model: Model<Api>; options: TOptions } => {
      const binding = getActiveBinding(options?.sessionId)
      if (binding === undefined) {
        return { model, options }
      }
      const targetProvider = binding.config.internalProviderId
      const targetModelId = binding.config.modelId
      const overrides = targetProvider === INTERNAL_PROVIDER_IDS.local
        ? localMetaMap.get(targetModelId)
        : {
            ...(binding.config.baseUrl === undefined ? {} : { baseUrl: binding.config.baseUrl }),
            thinkingMode: binding.config.thinkingMode,
            supportsAdaptiveThinking: binding.config.publicProvider === 'anthropic',
          }
      const effectiveModel = buildDynamicModel(targetProvider, targetModelId, overrides)
      const nextOptions = options === undefined ? ({} as Record<string, unknown>) : { ...options } as Record<string, unknown>
      if (binding.config.thinkingLevel === 'off') {
        delete nextOptions.reasoning
      } else {
        nextOptions.reasoning = binding.config.thinkingLevel
      }
      return {
        model: effectiveModel,
        options: nextOptions as TOptions,
      }
    }

    // Proxy Models so getModel() accepts arbitrary user-entered or local CLI model IDs on our dynamic providers,
    // and stream/streamSimple honor the active FIFO turn binding's provider, modelId, and thinkingLevel even for queued followUp turns.
    this.models = new Proxy(mutable, {
      get(target, prop, receiver) {
        if (prop === 'getModel') {
          return (provider: string, id: string): Model<Api> | undefined => {
            if ((Object.values(INTERNAL_PROVIDER_IDS) as string[]).includes(provider) && id.trim().length > 0) {
              const overrides = provider === INTERNAL_PROVIDER_IDS.local ? localMetaMap.get(id) : undefined
              return buildDynamicModel(provider as InternalProviderId, id, overrides)
            }
            return target.getModel(provider, id)
          }
        }
        if (prop === 'streamSimple' || prop === 'stream') {
          return (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => {
            const resolved = resolveEffectiveDispatch(model, options)
            const sessionId = resolved.options?.sessionId
            const nextKind = sessionId === undefined ? undefined : nextRequestKindBySession.get(sessionId)
            if (sessionId !== undefined && nextKind !== undefined) {
              nextRequestKindBySession.delete(sessionId)
            }
            return requestKindStorage.run(nextKind, () => (
              prop === 'streamSimple'
                ? target.streamSimple(resolved.model, context, resolved.options)
                : target.stream(resolved.model, context, resolved.options)
            ))
          }
        }
        if (prop === 'completeSimple' || prop === 'complete') {
          return (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => {
            const resolved = resolveEffectiveDispatch(model, options)
            const sessionId = resolved.options?.sessionId
            const compactionState = sessionId === undefined ? undefined : pendingCompactionBySession.get(sessionId)
            if (compactionState !== undefined && sessionId !== undefined) {
              const kind: ModelUsageAttempt['kind'] = compactionState.attemptsDispatched > 0
                ? 'rate-limit-retry'
                : 'initial'
              compactionState.attemptsDispatched += 1
              const compactionBinding: ModelUsageTurnBinding = {
                ...compactionState.binding,
                kind,
              }
              const callPromise = compactionUsageStorage.run(compactionBinding, () => (
                prop === 'completeSimple'
                  ? target.completeSimple(resolved.model, context, resolved.options)
                  : target.complete(resolved.model, context, resolved.options)
              ))
              return callPromise.then((message) => {
                if (message.stopReason !== 'error' && pendingCompactionBySession.get(sessionId) === compactionState) {
                  pendingCompactionBySession.delete(sessionId)
                }
                return message
              })
            }
            return prop === 'completeSimple'
              ? target.completeSimple(resolved.model, context, resolved.options)
              : target.complete(resolved.model, context, resolved.options)
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  setMockResponder(responder: CustomMockResponder | undefined): void {
    this.#customMockResponder = responder
  }

  getServerDefaultConfig(): ServerDefaultLlmConfig | undefined {
    return this.#serverDefault
  }

  get serverDefaultStatus(): LlmProviderStatusResponse {
    if (this.#serverDefault === undefined) {
      return {
        serverDefaultConfigured: false,
        serverDefaultProvider: null,
        serverDefaultModel: null,
      }
    }
    return {
      serverDefaultConfigured: true,
      serverDefaultProvider: this.#serverDefault.provider,
      serverDefaultModel: this.#serverDefault.defaultModel,
    }
  }

  get localProvidersEnabled(): boolean {
    if (this.#deploymentPolicy !== undefined && !this.#deploymentPolicy.isAllowed('local-cli-credentials')) {
      return false
    }
    return this.#localProviders.enabled
  }

  getCatalog(options: { force?: boolean; includeLocalProviders?: boolean } = {}): LlmProviderCatalogResponse {
    if (
      options.includeLocalProviders === false
      || !this.#localProviders.enabled
      || (this.#deploymentPolicy !== undefined && !this.#deploymentPolicy.isAllowed('local-cli-credentials'))
    ) {
      return {
        discoveryEnabled: false,
        scannedAt: new Date().toISOString(),
        serverDefault: this.serverDefaultStatus,
        localProviders: [],
      }
    }
    const scan = this.#localProviders.scan(options.force === undefined ? {} : { force: options.force })
    return {
      discoveryEnabled: this.#localProviders.enabled,
      scannedAt: scan.scannedAt,
      serverDefault: this.serverDefaultStatus,
      localProviders: scan.providers,
    }
  }

  get hasInjectedChatCompletions(): boolean {
    return this.#injectedChatCompletions !== undefined
  }

  #inferenceSsrfGuard(hasClientEndpoint: boolean): ByokSsrfGuard {
    return hasClientEndpoint ? this.#clientSsrfGuard : this.#serverSsrfGuard
  }

  getInferenceFetch(isServerDefault: boolean): ByokSsrfGuard['fetch'] {
    return this.#inferenceSsrfGuard(!isServerDefault).fetch
  }

  #assertClientLlmEndpointAllowed(baseUrl: string | undefined): void {
    this.#deploymentPolicy?.assertClientEndpointAllowed(baseUrl)
    if (baseUrl !== undefined) assertSafeClientLlmUrl(baseUrl)
  }

  #clientInferenceSettings(
    provider: Exclude<LlmProviderKind, 'mock'>,
    callerApiKey: string | undefined,
    callerBaseUrl: string | undefined,
    actorId: string | undefined,
  ) {
    const stored = callerApiKey === undefined && actorId !== undefined
      ? this.#credentials?.getLlmCredential(actorId, provider)
      : undefined
    this.#assertClientLlmEndpointAllowed(stored?.baseUrl)
    this.#assertClientLlmEndpointAllowed(callerBaseUrl)
    return {
      apiKey: callerApiKey ?? stored?.apiKey,
      requestedBaseUrl: callerBaseUrl ?? stored?.baseUrl,
    }
  }

  assertClientLlmEndpointOverrides(parsed: ParsedLlmHeaders, actorId: string): void {
    if (parsed.mode === 'mock' || parsed.provider === 'mock'
      || (parsed.mode === 'local' && parsed.localProviderId !== undefined)) {
      this.#assertClientLlmEndpointAllowed(parsed.baseUrl)
      return
    }
    this.#clientInferenceSettings(parsed.provider ?? 'openai-compatible', parsed.apiKey, parsed.baseUrl, actorId)
  }

  #resolveInferenceEndpoint(
    provider: Exclude<LlmProviderKind, 'mock'>,
    client: { apiKey: string | undefined; requestedBaseUrl: string | undefined },
    useServerDefault = true,
  ): ResolvedInferenceEndpoint {
    const serverDefault = useServerDefault && provider === this.#serverDefault?.provider
      ? this.#serverDefault
      : undefined
    if (client.apiKey !== undefined) {
      this.#deploymentPolicy?.assertAllowed('byok-model-keys')
      const useLiveDefault = this.#deploymentPolicy?.worldMode === 'live'
      if (useLiveDefault && serverDefault === undefined) {
        throw new DeploymentPolicyError({
          policyKey: 'byok-model-keys',
          worldMode: 'live',
          message: '此模型服务商缺少服务端配置的默认端点。',
        })
      }
      const baseUrl = useLiveDefault ? serverDefault!.baseUrl : client.requestedBaseUrl ?? defaultBaseUrlForProvider(provider)
      this.#deploymentPolicy?.assertLlmEndpointAllowed({ baseUrl })
      return { baseUrl, apiKey: client.apiKey, isByok: true, hasClientEndpoint: !useLiveDefault }
    }
    if (serverDefault === undefined || serverDefault.apiKey.trim().length === 0) return 'missing-key'
    if (client.requestedBaseUrl !== undefined && !isSameConfiguredBaseUrl(client.requestedBaseUrl, serverDefault.baseUrl)) {
      return 'custom-endpoint'
    }
    this.#deploymentPolicy?.assertLlmEndpointAllowed({ baseUrl: serverDefault.baseUrl })
    return {
      baseUrl: serverDefault.baseUrl,
      apiKey: serverDefault.apiKey,
      isByok: false,
      hasClientEndpoint: client.requestedBaseUrl !== undefined,
    }
  }

  assertSafeByokConfig(config: ResolvedTurnConfig): void {
    if (config.isMock || config.isInjected || config.localRuntime !== undefined) {
      return
    }
    if (config.baseUrl !== undefined) {
      this.#inferenceSsrfGuard(config.hasClientEndpoint === true).assertSafeUrl(config.baseUrl)
    }
  }

  resolveTurnConfig(
    role: LlmAgentRole,
    headers?: Headers | Record<string, string | undefined>,
    options: {
      actorId?: string
      injectedInvocation?: () => Promise<string>
      defaultModelOverride?: string
      allowLocalProviders?: boolean
    } = {},
  ): ResolvedTurnConfig | null {
    const parsed = parseLlmHeaders(headers)
    const thinkingLevel: ModelThinkingLevel = parsed.reasoningEffort ?? 'off'
    const thinkingMode: LlmThinkingMode = parsed.thinkingMode ?? 'auto'

    if (parsed.mode === 'mock' || parsed.provider === 'mock') {
      this.#assertClientLlmEndpointAllowed(parsed.baseUrl)
      return {
        internalProviderId: INTERNAL_PROVIDER_IDS.mock,
        publicProvider: 'mock',
        modelId: parsed.modelId ?? 'mock-clinmesh-v1',
        thinkingLevel,
        thinkingMode,
        isMock: true,
        isInjected: false,
        isByok: false,
        role,
      }
    }

    if (parsed.mode === 'local' && parsed.localProviderId !== undefined) {
      this.#assertClientLlmEndpointAllowed(parsed.baseUrl)
      this.#deploymentPolicy?.assertAllowed('local-cli-credentials')
      if (options.allowLocalProviders === false || !this.#localProviders.enabled) return null
      const runtime = this.#localProviders.resolveModelRuntime(parsed.localProviderId, parsed.modelId)
      if (runtime === null) return null
      const hasAuth = runtime.apiKey !== undefined
        || (runtime.headers !== undefined && Object.keys(runtime.headers).some(k => {
          const lower = k.toLowerCase()
          return lower === 'authorization' || lower === 'x-api-key'
        }))
      if (!hasAuth) return null
      this.#deploymentPolicy?.assertLlmEndpointAllowed({ baseUrl: runtime.baseUrl })
      return {
        internalProviderId: INTERNAL_PROVIDER_IDS.local,
        publicProvider: runtime.providerId,
        modelId: runtime.model.id,
        thinkingLevel,
        thinkingMode,
        baseUrl: runtime.baseUrl,
        ...(runtime.apiKey === undefined ? {} : { apiKey: runtime.apiKey }),
        localRuntime: runtime,
        isMock: false,
        isInjected: false,
        isByok: false,
        role,
      }
    }

    const candidateByokProvider = parsed.provider ?? 'openai-compatible'
    const client = this.#clientInferenceSettings(candidateByokProvider, parsed.apiKey, parsed.baseUrl, options.actorId)
    const publicProvider = client.apiKey !== undefined
      ? candidateByokProvider
      : parsed.provider ?? this.#serverDefault?.provider ?? 'openai-compatible'
    const endpoint = this.#resolveInferenceEndpoint(
      publicProvider, client, client.apiKey !== undefined || options.injectedInvocation === undefined,
    )
    if (typeof endpoint !== 'string') {
      const modelId = endpoint.isByok
        ? publicProvider === 'anthropic'
          ? 'claude-sonnet-4-5'
          : publicProvider === 'gemini'
            ? 'gemini-2.5-flash'
            : 'gpt-4.1-mini'
        : (role === 'patient' ? this.#serverDefault?.patientModel : undefined)
          ?? options.defaultModelOverride
          ?? this.#serverDefault!.defaultModel
      return {
        internalProviderId: internalProviderIdFor(publicProvider),
        publicProvider,
        modelId: parsed.modelId ?? modelId,
        thinkingLevel,
        thinkingMode,
        ...endpoint,
        isMock: false,
        isInjected: false,
        role,
      }
    }

    if (options.injectedInvocation !== undefined) {
      return {
        internalProviderId: INTERNAL_PROVIDER_IDS.injected,
        publicProvider: 'openai-compatible',
        modelId: parsed.modelId ?? options.defaultModelOverride ?? 'injected-consultation-model',
        thinkingLevel,
        thinkingMode,
        isMock: false,
        isInjected: true,
        isByok: false,
        role,
        injectedInvocation: options.injectedInvocation,
      }
    }

    return null
  }

  bindTurn(providerSessionId: string, config: ResolvedTurnConfig): string {
    const now = Date.now()
    this.pruneExpiredBindings(now)
    this.#lastControlErrorBySession.delete(providerSessionId)
    const token = `${providerSessionId}:${now}:${Math.random().toString(36).slice(2)}`
    if (config.localRuntime !== undefined) {
      this.#localModelMetaById.set(config.modelId, {
        api: config.localRuntime.api,
        baseUrl: config.localRuntime.baseUrl,
        contextWindow: config.localRuntime.model.contextWindow,
        maxTokens: config.localRuntime.model.maxTokens,
        reasoning: config.localRuntime.model.reasoning,
        thinkingMode: config.thinkingMode,
        supportsAdaptiveThinking: config.localRuntime.model.supportsAdaptiveThinking,
        ...(config.localRuntime.compat === undefined ? {} : { compat: config.localRuntime.compat }),
        ...(config.localRuntime.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: config.localRuntime.thinkingLevelMap }),
      })
    }
    const entry: EphemeralTurnBinding = {
      token,
      config,
      createdAt: now,
    }
    const queue = this.#ephemeralBySession.get(providerSessionId)
    if (queue === undefined) {
      this.#ephemeralBySession.set(providerSessionId, [entry])
    } else {
      queue.push(entry)
    }
    if (this.#selectedTokenBySession.get(providerSessionId) === null) {
      this.#selectedTokenBySession.delete(providerSessionId)
    }
    return token
  }

  associateSubmission(providerSessionId: string, token: string, submissionId: number): void {
    const queue = this.#ephemeralBySession.get(providerSessionId)
    if (queue === undefined) return
    const entry = queue.find(item => item.token === token)
    if (entry !== undefined) {
      entry.submissionId = submissionId
    }
  }

  selectBindingForSubmissions(
    providerSessionId: string,
    submissionIds: readonly number[],
  ): ResolvedTurnConfig | undefined {
    const queue = this.#ephemeralBySession.get(providerSessionId)
    if (queue === undefined) {
      this.#selectedTokenBySession.delete(providerSessionId)
      return undefined
    }
    const now = Date.now()
    const valid = queue.filter(entry => now - entry.createdAt <= this.#ephemeralBindingTtlMs)
    if (valid.length !== queue.length) {
      if (valid.length === 0) {
        this.#ephemeralBySession.delete(providerSessionId)
        this.#selectedTokenBySession.delete(providerSessionId)
        return undefined
      }
      this.#ephemeralBySession.set(providerSessionId, valid)
    }

    // Match active/steering submission IDs from newest to oldest so steering takes precedence over queued inputs.
    for (let i = submissionIds.length - 1; i >= 0; i -= 1) {
      const targetSubId = submissionIds[i]
      if (targetSubId === undefined) continue
      const matched = valid.find(entry => entry.submissionId === targetSubId)
      if (matched !== undefined) {
        this.#selectedTokenBySession.set(providerSessionId, matched.token)
        return matched.config
      }
    }

    // Fallback ONLY to an unassociated binding (e.g., compaction, wake-signal, or submit before association);
    // never bind a request to a credential explicitly associated with a different submission.
    const unassociated = valid.find(entry => entry.submissionId === undefined)
    if (unassociated !== undefined) {
      this.#selectedTokenBySession.set(providerSessionId, unassociated.token)
      return unassociated.config
    }

    // Record an explicit strict miss (`null`) so `#activeBinding` cannot fall back to another submission's BYOK key.
    this.#selectedTokenBySession.set(providerSessionId, null)
    return undefined
  }

  releaseTurn(providerSessionId: string, token: string): void {
    if (this.#selectedTokenBySession.get(providerSessionId) === token) {
      this.#selectedTokenBySession.delete(providerSessionId)
    }
    const queue = this.#ephemeralBySession.get(providerSessionId)
    if (queue === undefined) return
    const next = queue.filter(entry => entry.token !== token)
    if (next.length === 0) {
      this.#ephemeralBySession.delete(providerSessionId)
      this.#selectedTokenBySession.delete(providerSessionId)
    } else {
      this.#ephemeralBySession.set(providerSessionId, next)
    }
  }

  clearSession(providerSessionId: string): void {
    this.#ephemeralBySession.delete(providerSessionId)
    this.#selectedTokenBySession.delete(providerSessionId)
    this.#sessionUsageFallback.delete(providerSessionId)
    this.#nextRequestKindBySession.delete(providerSessionId)
    this.#pendingCompactionBySession.delete(providerSessionId)
    this.#lastControlErrorBySession.delete(providerSessionId)
    this.#lastTtftBySession.delete(providerSessionId)
  }

  setSessionUsageFallback(providerSessionId: string, usage: ModelUsageTurnBinding): void {
    this.#sessionUsageFallback.set(providerSessionId, usage)
  }

  setNextRequestUsageKind(
    providerSessionId: string,
    kind: ModelUsageAttempt['kind'] | undefined,
  ): void {
    if (kind === undefined) {
      this.#nextRequestKindBySession.delete(providerSessionId)
      return
    }
    this.#nextRequestKindBySession.set(providerSessionId, kind)
  }

  setPendingCompactionUsage(providerSessionId: string, usage: ModelUsageTurnBinding): void {
    this.#pendingCompactionBySession.set(providerSessionId, {
      binding: usage,
      attemptsDispatched: 0,
    })
  }

  clearPendingCompactionUsage(providerSessionId: string): void {
    this.#pendingCompactionBySession.delete(providerSessionId)
  }

  consumeLastControlError(providerSessionId: string): ModelUsageControlError | undefined {
    const error = this.#lastControlErrorBySession.get(providerSessionId)
    if (error !== undefined) {
      this.#lastControlErrorBySession.delete(providerSessionId)
    }
    return error
  }

  pruneExpiredBindings(now = Date.now()): number {
    let removed = 0
    for (const [sessionId, queue] of this.#ephemeralBySession) {
      const remaining = queue.filter(entry => now - entry.createdAt <= this.#ephemeralBindingTtlMs)
      const dropped = queue.length - remaining.length
      if (dropped > 0) {
        removed += dropped
        if (remaining.length === 0) {
          this.#ephemeralBySession.delete(sessionId)
          this.#selectedTokenBySession.delete(sessionId)
        } else {
          this.#ephemeralBySession.set(sessionId, remaining)
          const selected = this.#selectedTokenBySession.get(sessionId)
          if (typeof selected === 'string' && !remaining.some(e => e.token === selected)) {
            this.#selectedTokenBySession.delete(sessionId)
          }
        }
      }
    }
    return removed
  }

  get activeEphemeralBindingCount(): number {
    this.pruneExpiredBindings()
    let total = 0
    for (const queue of this.#ephemeralBySession.values()) {
      total += queue.length
    }
    return total
  }

  hasEphemeralBinding(providerSessionId: string): boolean {
    return this.#validBindings(providerSessionId).length > 0
  }

  async close(): Promise<void> {
    this.#ephemeralBySession.clear()
    this.#selectedTokenBySession.clear()
    this.#sessionUsageFallback.clear()
    this.#nextRequestKindBySession.clear()
    this.#pendingCompactionBySession.clear()
    this.#lastControlErrorBySession.clear()
    this.#lastTtftBySession.clear()
    await Promise.all([this.#clientSsrfGuard.close(), this.#serverSsrfGuard.close()])
  }

  peekActiveTurnConfig(providerSessionId: string | undefined): ResolvedTurnConfig | undefined {
    return this.#activeBinding(providerSessionId)?.config
  }

  /**
   * Peeks the next queued turn's non-secret model/thinking config after releasing a finished turn so
   * `conversation.configure` can align model metadata ahead of the next turn's `beforeRequest`.
   */
  peekNextQueuedTurnConfig(providerSessionId: string | undefined): ResolvedTurnConfig | undefined {
    if (providerSessionId === undefined) return undefined
    return this.#validBindings(providerSessionId)[0]?.config
  }

  #validBindings(providerSessionId: string): EphemeralTurnBinding[] {
    const queue = this.#ephemeralBySession.get(providerSessionId)
    if (queue === undefined) return []
    const now = Date.now()
    const valid = queue.filter(entry => now - entry.createdAt <= this.#ephemeralBindingTtlMs)
    if (valid.length !== queue.length) {
      if (valid.length === 0) {
        this.#ephemeralBySession.delete(providerSessionId)
        this.#selectedTokenBySession.delete(providerSessionId)
        return []
      }
      this.#ephemeralBySession.set(providerSessionId, valid)
    }
    return valid
  }

  #activeBinding(providerSessionId: string | undefined): EphemeralTurnBinding | undefined {
    if (providerSessionId === undefined) return undefined
    const valid = this.#validBindings(providerSessionId)
    if (valid.length === 0) return undefined
    const selectedToken = this.#selectedTokenBySession.get(providerSessionId)
    if (selectedToken === null) {
      // Explicit strict miss from `selectBindingForSubmissions`: never borrow another submission's BYOK key.
      return undefined
    }
    if (selectedToken !== undefined) {
      const matched = valid.find(entry => entry.token === selectedToken)
      if (matched !== undefined) return matched
      this.#selectedTokenBySession.delete(providerSessionId)
    }
    // Never select an entry tagged with a specific `submissionId` unless it matched `#selectedTokenBySession`.
    return valid.find(entry => entry.submissionId === undefined)
  }

  #collectActiveSecrets(): Set<string> {
    const secrets = new Set<string>()
    for (const queue of this.#ephemeralBySession.values()) {
      for (const entry of queue) {
        if (entry.config.apiKey !== undefined && entry.config.apiKey.length >= 4) {
          secrets.add(entry.config.apiKey)
        }
        if (entry.config.localRuntime !== undefined) {
          for (const secret of entry.config.localRuntime.secrets) {
            if (secret.length >= 4) secrets.add(secret)
          }
        }
      }
    }
    if (this.#serverDefault?.apiKey !== undefined && this.#serverDefault.apiKey.length >= 4) {
      secrets.add(this.#serverDefault.apiKey)
    }
    return secrets
  }

  redact(text: string): string {
    return redactLlmSecrets(text, this.#collectActiveSecrets())
  }

  async testConnection(
    request: TestLlmProviderRequest,
    headers: Headers,
    signal?: AbortSignal,
    options: {
      allowLocalProviders?: boolean
      usageActor?: Pick<ActorContext, 'workspaceId' | 'epoch' | 'actorId' | 'practitionerRoleId'>
    } = {},
  ): Promise<TestLlmProviderResponse> {
    const startedAt = Date.now()
    const parsedHeaders = parseLlmHeaders(headers)
    this.#deploymentPolicy?.assertClientEndpointAllowed(request.baseUrl)
    this.#deploymentPolicy?.assertClientEndpointAllowed(parsedHeaders.baseUrl)
    const thinkingMode: LlmThinkingMode = request.thinkingMode ?? parsedHeaders.thinkingMode ?? 'auto'
    const effectiveMode: LlmMode = request.mode === 'mock' || request.provider === 'mock'
      ? 'mock'
      : request.mode === 'local'
        ? 'local'
        : 'live'

    const buildProbeUsage = (probeSessionId: string, isByok: boolean): ModelUsageTurnBinding | undefined => (
      options.usageActor === undefined
        ? undefined
        : {
            feature: 'provider_connection_test',
            kind: 'initial',
            context: {
              workspaceId: options.usageActor.workspaceId,
              epoch: options.usageActor.epoch,
              taskId: probeSessionId,
              actorId: options.usageActor.actorId,
              ...(options.usageActor.practitionerRoleId === undefined
                ? {}
                : { practitionerRoleId: options.usageActor.practitionerRoleId }),
              stage: isByok ? 'byok:connection-test' : 'connection-test',
              trigger: 'manual',
              sources: [],
            },
          }
    )

    if (effectiveMode === 'mock') {
      const probeSessionId = `probe-mock:${Date.now()}:${Math.random().toString(36).slice(2)}`
      const usage = buildProbeUsage(probeSessionId, false)
      const config: ResolvedTurnConfig = {
        internalProviderId: INTERNAL_PROVIDER_IDS.mock,
        publicProvider: 'mock',
        modelId: request.modelId || 'mock-clinmesh-v1',
        thinkingLevel: request.reasoningEffort ?? 'off',
        thinkingMode,
        isMock: true,
        isInjected: false,
        isByok: false,
        role: 'assistant',
        ...(usage === undefined ? {} : { usage }),
      }
      const token = this.bindTurn(probeSessionId, config)
      try {
        const model = buildDynamicModel(INTERNAL_PROVIDER_IDS.mock, config.modelId)
        const message = await this.#baseModels.completeSimple(model, {
          systemPrompt: 'Connection check',
          messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }],
        }, {
          sessionId: probeSessionId,
          ...(signal === undefined ? {} : { signal }),
        })
        const controlError = this.consumeLastControlError(probeSessionId)
        if (controlError !== undefined) throw controlError
        const preview = message.content
          .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
          .map(part => part.text)
          .join(' ')
          .slice(0, 80)
        return {
          ok: true,
          provider: 'mock',
          modelId: model.id,
          latencyMs: Math.max(0, Date.now() - startedAt),
          replyPreview: preview || 'OK (Mock Mode)',
          message: 'Mock 模式连接正常（确定性模拟响应已就绪）。',
        }
      } finally {
        this.releaseTurn(probeSessionId, token)
        this.#lastControlErrorBySession.delete(probeSessionId)
      }
    }

    if (effectiveMode === 'local') {
      this.#deploymentPolicy?.assertAllowed('local-cli-credentials')
      if (options.allowLocalProviders === false || !this.#localProviders.enabled) {
        return {
          ok: false,
          provider: 'local',
          modelId: request.modelId,
          latencyMs: 0,
          errorCode: 'LLM_PROVIDER_UNCONFIGURED',
          message: '当前服务实例未开启宿主机本地 CLI 服务商发现（需设置 CLINMESH_LOCAL_CLI_PROVIDERS=true）。',
        }
      }
      const localProviderId = request.localProviderId ?? parsedHeaders.localProviderId
      if (!localProviderId) {
        return {
          ok: false,
          provider: 'local',
          modelId: request.modelId,
          latencyMs: 0,
          errorCode: 'LLM_PROVIDER_UNCONFIGURED',
          message: '未指定本地 CLI 服务商（pi / claude / codex）。',
        }
      }
      const runtime = this.#localProviders.resolveModelRuntime(localProviderId, request.modelId)
      if (runtime === null || (runtime.apiKey === undefined && !runtime.headers)) {
        return {
          ok: false,
          provider: localProviderId,
          modelId: request.modelId,
          latencyMs: 0,
          errorCode: 'LLM_PROVIDER_UNCONFIGURED',
          message: `未找到可用的本地 CLI 凭证（${localProviderId}），请检查本机 ~/.pi、~/.claude 或 ~/.codex 配置。`,
        }
      }
      this.#deploymentPolicy?.assertLlmEndpointAllowed({ baseUrl: runtime.baseUrl })
      const probeSessionId = `probe-local:${Date.now()}:${Math.random().toString(36).slice(2)}`
      const usage = buildProbeUsage(probeSessionId, false)
      const config: ResolvedTurnConfig = {
        internalProviderId: INTERNAL_PROVIDER_IDS.local,
        publicProvider: runtime.providerId,
        modelId: runtime.model.id,
        thinkingLevel: request.reasoningEffort ?? 'off',
        thinkingMode,
        baseUrl: runtime.baseUrl,
        ...(runtime.apiKey === undefined ? {} : { apiKey: runtime.apiKey }),
        localRuntime: runtime,
        isMock: false,
        isInjected: false,
        isByok: false,
        role: 'assistant',
        ...(usage === undefined ? {} : { usage }),
      }
      const token = this.bindTurn(probeSessionId, config)
      const timeoutSignal = signal === undefined
        ? AbortSignal.timeout(15_000)
        : AbortSignal.any([signal, AbortSignal.timeout(15_000)])
      try {
        const model = buildDynamicModel(INTERNAL_PROVIDER_IDS.local, config.modelId, {
          api: runtime.api,
          baseUrl: runtime.baseUrl,
          contextWindow: runtime.model.contextWindow,
          maxTokens: runtime.model.maxTokens,
          reasoning: runtime.model.reasoning,
          thinkingMode,
          supportsAdaptiveThinking: runtime.model.supportsAdaptiveThinking,
          ...(runtime.compat === undefined ? {} : { compat: runtime.compat }),
          ...(runtime.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: runtime.thinkingLevelMap }),
        })
        const message = await this.#baseModels.completeSimple(model, {
          systemPrompt: 'You are a connectivity test endpoint. Reply briefly with OK.',
          messages: [{ role: 'user', content: 'Reply with OK.', timestamp: Date.now() }],
        }, {
          maxTokens: 16,
          sessionId: probeSessionId,
          signal: timeoutSignal,
          ...(config.thinkingLevel === 'off' ? {} : { reasoning: config.thinkingLevel }),
        })
        const controlError = this.consumeLastControlError(probeSessionId)
        if (controlError !== undefined) throw controlError
        const latencyMs = Math.max(0, Date.now() - startedAt)
        if (message.stopReason === 'error' || message.stopReason === 'aborted') {
          const safeError = redactLlmSecrets(message.errorMessage ?? '连接测试失败', runtime.secrets)
          const classified = classifyLlmError(safeError)
          return {
            ok: false,
            provider: runtime.providerId,
            modelId: config.modelId,
            latencyMs,
            errorCode: classified.code,
            message: classified.message,
          }
        }
        const preview = message.content
          .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
          .map(part => part.text)
          .join(' ')
          .trim()
          .slice(0, 80)
        return {
          ok: true,
          provider: runtime.providerId,
          modelId: config.modelId,
          latencyMs,
          replyPreview: preview || 'OK',
          message: `本地 ${runtime.providerDisplayName} 连接测试成功。`,
        }
      } catch (error) {
        if (error instanceof ModelUsageControlError) throw error
        const controlError = this.consumeLastControlError(probeSessionId)
        if (controlError !== undefined) throw controlError
        const rawMessage = error instanceof Error ? error.message : String(error)
        const safeError = redactLlmSecrets(rawMessage, runtime.secrets)
        const classified = classifyLlmError(safeError)
        return {
          ok: false,
          provider: runtime.providerId,
          modelId: config.modelId,
          latencyMs: Math.max(0, Date.now() - startedAt),
          errorCode: classified.code,
          message: classified.message,
        }
      } finally {
        this.releaseTurn(probeSessionId, token)
        this.#lastControlErrorBySession.delete(probeSessionId)
      }
    }

    const liveProvider: Exclude<LlmProviderKind, 'mock'> = request.provider === 'anthropic' || request.provider === 'gemini'
      ? request.provider
      : 'openai-compatible'
    const callerBaseUrl = request.baseUrl?.trim() || parsedHeaders.baseUrl
    let endpoint: ResolvedInferenceEndpoint
    try {
      const client = this.#clientInferenceSettings(
        liveProvider, parsedHeaders.apiKey, callerBaseUrl, options.usageActor?.actorId,
      )
      endpoint = this.#resolveInferenceEndpoint(liveProvider, client)
      if (typeof endpoint !== 'string') this.#inferenceSsrfGuard(endpoint.hasClientEndpoint).assertSafeUrl(endpoint.baseUrl)
    } catch (error) {
      if (!(error instanceof ByokSsrfError)) throw error
      return {
        ok: false,
        provider: liveProvider,
        modelId: request.modelId,
        latencyMs: Math.max(0, Date.now() - startedAt),
        errorCode: error.code,
        message: error.message,
      }
    }
    if (typeof endpoint === 'string') {
      if (endpoint === 'missing-key') {
        this.#deploymentPolicy?.assertLlmEndpointAllowed({
          baseUrl: callerBaseUrl ?? defaultBaseUrlForProvider(liveProvider),
        })
      }
      return {
        ok: false,
        provider: liveProvider,
        modelId: request.modelId,
        latencyMs: 0,
        errorCode: 'LLM_PROVIDER_UNCONFIGURED',
        message: endpoint === 'custom-endpoint'
          ? '使用自定义 Base URL 时必须同时提供对应的 API Key，不能复用服务端默认密钥。'
          : '未配置 API Key，请填写密钥、选择本地 CLI 服务商或显式开启演示 / Mock 模式。',
      }
    }
    const { apiKey, baseUrl, isByok } = endpoint
    const probeSessionId = `probe:${Date.now()}:${Math.random().toString(36).slice(2)}`
    const usage = buildProbeUsage(probeSessionId, isByok)
    const config: ResolvedTurnConfig = {
      internalProviderId: internalProviderIdFor(liveProvider),
      publicProvider: liveProvider,
      modelId: request.modelId,
      thinkingLevel: request.reasoningEffort ?? 'off',
      thinkingMode,
      ...endpoint,
      isMock: false,
      isInjected: false,
      role: 'assistant',
      ...(usage === undefined ? {} : { usage }),
    }
    const token = this.bindTurn(probeSessionId, config)
    const timeoutSignal = signal === undefined
      ? AbortSignal.timeout(15_000)
      : AbortSignal.any([signal, AbortSignal.timeout(15_000)])

    try {
      const model = buildDynamicModel(config.internalProviderId, config.modelId, {
        baseUrl,
        thinkingMode,
        supportsAdaptiveThinking: liveProvider === 'anthropic',
      })
      const message = await this.#baseModels.completeSimple(model, {
        systemPrompt: 'You are a connectivity test endpoint. Reply briefly with OK.',
        messages: [{ role: 'user', content: 'Reply with OK.', timestamp: Date.now() }],
      }, {
        maxTokens: 16,
        sessionId: probeSessionId,
        signal: timeoutSignal,
        ...(config.thinkingLevel === 'off' ? {} : { reasoning: config.thinkingLevel }),
      })
      const controlError = this.consumeLastControlError(probeSessionId)
      if (controlError !== undefined) throw controlError
      const latencyMs = Math.max(0, Date.now() - startedAt)
      if (message.stopReason === 'error' || message.stopReason === 'aborted') {
        const safeError = redactLlmSecrets(message.errorMessage ?? '连接测试失败', [apiKey])
        const classified = classifyLlmError(safeError)
        return {
          ok: false,
          provider: liveProvider,
          modelId: request.modelId,
          latencyMs,
          errorCode: classified.code,
          message: classified.message,
        }
      }
      const preview = message.content
        .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
        .map(part => part.text)
        .join(' ')
        .trim()
        .slice(0, 80)
      return {
        ok: true,
        provider: liveProvider,
        modelId: request.modelId,
        latencyMs,
        replyPreview: preview || 'OK',
        message: '模型接口连接测试成功。',
      }
    } catch (error) {
      if (error instanceof ModelUsageControlError) throw error
      const controlError = this.consumeLastControlError(probeSessionId)
      if (controlError !== undefined) throw controlError
      const rawMessage = error instanceof Error ? error.message : String(error)
      const safeError = redactLlmSecrets(rawMessage, [apiKey])
      const classified = classifyLlmError(safeError)
      return {
        ok: false,
        provider: liveProvider,
        modelId: request.modelId,
        latencyMs: Math.max(0, Date.now() - startedAt),
        errorCode: classified.code,
        message: classified.message,
      }
    } finally {
      this.releaseTurn(probeSessionId, token)
      this.#lastControlErrorBySession.delete(probeSessionId)
    }
  }

  consumeLastTtftMs(providerSessionId: string): number | null {
    const value = this.#lastTtftBySession.get(providerSessionId)
    if (value === undefined) return null
    this.#lastTtftBySession.delete(providerSessionId)
    return value
  }

  async runEphemeralCompletion(
    config: ResolvedTurnConfig,
    input: {
      systemPrompt: string
      messages: Array<{ role: 'user' | 'assistant'; text: string }>
    },
    signal?: AbortSignal,
  ): Promise<{
    answer: string
    thinking?: string
    model: string
    provider: string
    durationMs: number
    ttftMs?: number
  }> {
    const startedAt = Date.now()
    const ephemeralSessionId = `side:${Date.now()}:${Math.random().toString(36).slice(2)}`
    const token = this.bindTurn(ephemeralSessionId, config)
    const timeoutSignal = signal === undefined
      ? AbortSignal.timeout(45_000)
      : AbortSignal.any([signal, AbortSignal.timeout(45_000)])
    try {
      const overrides: DynamicModelOverrides = config.localRuntime !== undefined
        ? {
            api: config.localRuntime.api,
            baseUrl: config.localRuntime.baseUrl,
            contextWindow: config.localRuntime.model.contextWindow,
            maxTokens: config.localRuntime.model.maxTokens,
            reasoning: config.localRuntime.model.reasoning,
            thinkingMode: config.thinkingMode,
            supportsAdaptiveThinking: config.localRuntime.model.supportsAdaptiveThinking,
            ...(config.localRuntime.compat === undefined ? {} : { compat: config.localRuntime.compat }),
            ...(config.localRuntime.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: config.localRuntime.thinkingLevelMap }),
          }
        : {
            ...(config.baseUrl === undefined ? {} : { baseUrl: config.baseUrl }),
            thinkingMode: config.thinkingMode,
            supportsAdaptiveThinking: config.publicProvider === 'anthropic',
          }
      const model = buildDynamicModel(config.internalProviderId, config.modelId, overrides)
      const now = Date.now()
      const stream = this.#baseModels.streamSimple(model, {
        systemPrompt: input.systemPrompt,
        messages: input.messages.map((turn, idx) => (
          turn.role === 'user'
            ? { role: 'user' as const, content: turn.text, timestamp: now + idx }
            : {
                role: 'assistant' as const,
                content: [{ type: 'text' as const, text: turn.text }],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: ZERO_USAGE,
                stopReason: 'stop' as const,
                timestamp: now + idx,
              }
        )),
      }, {
        sessionId: ephemeralSessionId,
        signal: timeoutSignal,
        ...(config.thinkingLevel === 'off' ? {} : { reasoning: config.thinkingLevel }),
      })

      let firstDeltaMs: number | undefined
      let finalMessage: AssistantMessage | undefined
      for await (const event of stream) {
        if (firstDeltaMs === undefined && (event.type === 'text_delta' || event.type === 'thinking_delta')) {
          firstDeltaMs = Math.max(0, Date.now() - startedAt)
        }
        if (event.type === 'done') finalMessage = event.message
        if (event.type === 'error') finalMessage = event.error
      }
      const durationMs = Math.max(0, Date.now() - startedAt)
      const controlError = this.consumeLastControlError(ephemeralSessionId)
      if (controlError !== undefined) {
        throw controlError
      }
      if (finalMessage === undefined || finalMessage.stopReason === 'error' || finalMessage.stopReason === 'aborted') {
        const safeErr = this.redact(finalMessage?.errorMessage ?? '侧边追问请求失败')
        throw new Error(safeErr)
      }
      const answer = finalMessage.content
        .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
        .map(part => part.text)
        .join('\n')
        .trim()
      const thinking = finalMessage.content
        .filter((part): part is { type: 'thinking'; thinking: string } => part.type === 'thinking')
        .map(part => part.thinking)
        .join('\n')
        .trim()
      return {
        answer,
        ...(thinking.length > 0 ? { thinking } : {}),
        model: finalMessage.model || config.modelId,
        provider: config.publicProvider,
        durationMs,
        ...(firstDeltaMs === undefined ? {} : { ttftMs: firstDeltaMs }),
      }
    } catch (error) {
      if (error instanceof ModelUsageControlError) throw error
      const controlError = this.consumeLastControlError(ephemeralSessionId)
      if (controlError !== undefined) throw controlError
      const rawMessage = error instanceof Error ? error.message : String(error)
      throw new Error(this.redact(rawMessage))
    } finally {
      this.releaseTurn(ephemeralSessionId, token)
      this.#lastControlErrorBySession.delete(ephemeralSessionId)
    }
  }

  #createMockProvider() {
    return createProvider({
      id: INTERNAL_PROVIDER_IDS.mock,
      name: 'ClinMesh Mock',
      auth: {
        apiKey: {
          name: 'Mock Mode',
          resolve: async () => ({ auth: { apiKey: 'mock' }, source: 'clinmesh-mock' }),
        },
      },
      models: [buildDynamicModel(INTERNAL_PROVIDER_IDS.mock, 'mock-clinmesh-v1')],
      api: {
        stream: (model, context, options) => this.#streamMock(model, context, options as SimpleStreamOptions),
        streamSimple: (model, context, options) => this.#streamMock(model, context, options),
      },
    })
  }

  #streamMock(
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream {
    const binding = this.#activeBinding(options?.sessionId)
    return this.#dispatchMeteredStream({
      model,
      providerLabel: 'mock',
      secrets: [],
      options,
      binding,
      openUpstream: (activeSignal) => {
        this.#faux.setResponses([
          async (ctx, opts, _state, fauxModel) => {
            if (this.#customMockResponder !== undefined) {
              return this.#customMockResponder(ctx, opts, fauxModel)
            }
            return defaultMockAssistantMessage(ctx, opts, fauxModel)
          },
        ])
        return this.#faux.provider.streamSimple(
          model,
          context,
          activeSignal === undefined ? options : { ...options, signal: activeSignal },
        )
      },
    })
  }

  #createLiveProvider(
    providerId: InternalProviderId,
    publicKind: Exclude<LlmProviderKind, 'mock'>,
    apiModule: {
      streamSimple: (model: Model<any>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream
    },
  ) {
    const dispatch = (
      model: Model<Api>,
      context: TranscriptContext,
      options?: SimpleStreamOptions,
    ): AssistantMessageEventStream => {
      const binding = this.#activeBinding(options?.sessionId)
      const bindingApiKey = binding?.config.apiKey?.trim()
      let resolvedApiKey: string | undefined
      let resolvedBaseUrl: string
      if (bindingApiKey !== undefined && bindingApiKey.length > 0) {
        resolvedApiKey = bindingApiKey
        resolvedBaseUrl = binding?.config.baseUrl ?? defaultBaseUrlForProvider(publicKind)
      } else if (this.#serverDefault?.provider === publicKind) {
        const requestedBaseUrl = binding?.config.baseUrl
        if (requestedBaseUrl !== undefined && !isSameConfiguredBaseUrl(requestedBaseUrl, this.#serverDefault.baseUrl)) {
          return this.#immediateErrorStream(
            model,
            'LLM_PROVIDER_UNCONFIGURED: 使用自定义 Base URL 时必须同时提供对应的 API Key，不能复用服务端默认密钥。',
          )
        }
        resolvedApiKey = this.#serverDefault.apiKey
        resolvedBaseUrl = this.#serverDefault.baseUrl
      } else {
        resolvedApiKey = undefined
        resolvedBaseUrl = defaultBaseUrlForProvider(publicKind)
      }

      if (resolvedApiKey === undefined || resolvedApiKey.trim().length === 0) {
        if (options?.sessionId !== undefined && binding === undefined) {
          return this.#immediateErrorStream(
            model,
            'AGENT_AUTH_CONTEXT_EXPIRED: 会话模型凭据绑定已过期或因服务重启失效，请重新发送消息或点击“重试”恢复。',
          )
        }
        return this.#immediateErrorStream(
          model,
          'LLM_PROVIDER_UNCONFIGURED: 未配置模型 API Key，请前往“设置 -> 模型与服务商”配置密钥或开启 Mock 模式。',
        )
      }

      try {
        if (binding?.config.isByok === true) {
          this.#deploymentPolicy?.assertAllowed('byok-model-keys')
        }
        this.#deploymentPolicy?.assertLlmEndpointAllowed({ baseUrl: resolvedBaseUrl })
      } catch (error) {
        const message = error instanceof DeploymentPolicyError
          ? `${error.code}: ${error.message}`
          : `DEPLOYMENT_POLICY_DISABLED: ${error instanceof Error ? error.message : String(error)}`
        return this.#immediateErrorStream(model, message)
      }

      const ssrfGuard = this.#inferenceSsrfGuard(binding?.config.hasClientEndpoint === true)
      try {
        ssrfGuard.assertSafeUrl(resolvedBaseUrl)
      } catch (error) {
        const message = error instanceof ByokSsrfError
          ? error.message
          : `LLM_SSRF_BLOCKED: ${error instanceof Error ? error.message : String(error)}`
        return this.#immediateErrorStream(model, message)
      }

      const concreteModel = buildDynamicModel(providerId, model.id, {
        baseUrl: resolvedBaseUrl,
        ...(binding?.config.thinkingMode === undefined ? {} : { thinkingMode: binding.config.thinkingMode }),
        supportsAdaptiveThinking: publicKind === 'anthropic',
      })
      return this.#dispatchMeteredStream({
        model: concreteModel,
        providerLabel: publicKind,
        secrets: [resolvedApiKey],
        options,
        binding,
        openUpstream: (activeSignal) => apiModule.streamSimple(concreteModel, context, {
          ...options,
          ...(activeSignal === undefined ? {} : { signal: activeSignal }),
          apiKey: resolvedApiKey,
          fetch: options?.fetch ?? ssrfGuard.fetch,
          timeoutMs: options?.timeoutMs ?? this.#serverDefault?.timeoutMs ?? 60_000,
        }),
      })
    }

    return createProvider({
      id: providerId,
      name: `ClinMesh ${publicKind}`,
      auth: {
        apiKey: {
          name: `ClinMesh ${publicKind} BYOK`,
          resolve: async () => ({ auth: { apiKey: 'ephemeral-byok' }, source: 'clinmesh-byok' }),
        },
      },
      models: [buildDynamicModel(providerId, 'default')],
      api: {
        stream: (model, context, options) => dispatch(model, context, options as SimpleStreamOptions),
        streamSimple: dispatch,
      },
    })
  }

  #createLocalCliProvider() {
    const dispatch = (
      model: Model<Api>,
      context: TranscriptContext,
      options?: SimpleStreamOptions,
    ): AssistantMessageEventStream => {
      const binding = this.#activeBinding(options?.sessionId)
      const runtime = binding?.config.localRuntime
      if (runtime === undefined) {
        return this.#immediateErrorStream(
          model,
          options?.sessionId !== undefined && binding === undefined
            ? 'AGENT_AUTH_CONTEXT_EXPIRED: 本地 CLI 模型运行态绑定已过期或因服务重启失效，请重新发送消息或点击“重试”恢复。'
            : 'LLM_PROVIDER_UNCONFIGURED: 本地 CLI 服务商未绑定当前请求，请在模型选择器中重新选择模型。',
        )
      }

      try {
        this.#deploymentPolicy?.assertAllowed('local-cli-credentials')
        this.#deploymentPolicy?.assertLlmEndpointAllowed({ baseUrl: runtime.baseUrl })
      } catch (error) {
        const message = error instanceof DeploymentPolicyError
          ? `${error.code}: ${error.message}`
          : `DEPLOYMENT_POLICY_DISABLED: ${error instanceof Error ? error.message : String(error)}`
        return this.#immediateErrorStream(model, message)
      }

      const concreteModel = buildDynamicModel(INTERNAL_PROVIDER_IDS.local, model.id, {
        api: runtime.api,
        baseUrl: runtime.baseUrl,
        contextWindow: runtime.model.contextWindow,
        maxTokens: runtime.model.maxTokens,
        reasoning: runtime.model.reasoning,
        thinkingMode: binding?.config.thinkingMode ?? 'auto',
        supportsAdaptiveThinking: runtime.model.supportsAdaptiveThinking,
        ...(runtime.compat === undefined ? {} : { compat: runtime.compat }),
        ...(runtime.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: runtime.thinkingLevelMap }),
        ...(runtime.headers === undefined ? {} : { headers: runtime.headers }),
      })

      const requestHeaders: Record<string, string | null> = {
        ...runtime.headers,
        ...options?.headers,
      }
      let effectiveApiKey: string | undefined = runtime.apiKey
      if (runtime.useBearerHeader && runtime.apiKey !== undefined) {
        requestHeaders.Authorization = `Bearer ${runtime.apiKey}`
        if (runtime.api === 'anthropic-messages') {
          // Anthropic SDK sends x-api-key when apiKey is set; omit apiKey so Bearer gateway auth is clean.
          effectiveApiKey = undefined
        }
      }

      const apiModule = streamApiForLocal(runtime.api)
      const localFetch: typeof fetch | undefined = options?.fetch ?? (
        this.#deploymentPolicy === undefined
          ? undefined
          : this.#createPolicyRedirectGuardedFetch()
      )
      const streamOptions: SimpleStreamOptions = {
        ...options,
        ...(localFetch === undefined ? {} : { fetch: localFetch }),
        ...(effectiveApiKey === undefined ? {} : { apiKey: effectiveApiKey }),
        ...(Object.keys(requestHeaders).length > 0 ? { headers: requestHeaders } : {}),
        timeoutMs: options?.timeoutMs ?? this.#serverDefault?.timeoutMs ?? 60_000,
      }
      // Remove apiKey explicitly when using Bearer-only Anthropic gateway auth.
      if (effectiveApiKey === undefined && 'apiKey' in streamOptions) {
        delete streamOptions.apiKey
      }

      return this.#dispatchMeteredStream({
        model: concreteModel,
        providerLabel: runtime.providerId,
        secrets: runtime.secrets,
        options,
        binding,
        openUpstream: (activeSignal) => apiModule.streamSimple(concreteModel, context, {
          ...streamOptions,
          ...(activeSignal === undefined ? {} : { signal: activeSignal }),
        }),
      })
    }

    return createProvider({
      id: INTERNAL_PROVIDER_IDS.local,
      name: 'ClinMesh Local CLI Providers',
      auth: {
        apiKey: {
          name: 'Local CLI Provider',
          resolve: async () => ({ auth: { apiKey: 'ephemeral-local-cli' }, source: 'clinmesh-local-cli' }),
        },
      },
      models: [buildDynamicModel(INTERNAL_PROVIDER_IDS.local, 'default')],
      api: {
        stream: (model, context, options) => dispatch(model, context, options as SimpleStreamOptions),
        streamSimple: dispatch,
      },
    })
  }

  #createPolicyRedirectGuardedFetch(): typeof fetch {
    const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
    const SENSITIVE_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'x-goog-api-key']
    const MAX_REDIRECT_HOPS = 5

    return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      let currentUrl = new URL(input instanceof Request ? input.url : input.toString())
      let method = init?.method ?? (input instanceof Request ? input.method : undefined)
      let headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
      let body = init?.body ?? (input instanceof Request && input.body !== null ? input.body : undefined)
      const signal = init?.signal

      this.#deploymentPolicy?.assertAllowed('local-cli-credentials')
      this.#deploymentPolicy?.assertLlmEndpointAllowed({ baseUrl: currentUrl.toString() })

      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
        const response = await globalThis.fetch(currentUrl, {
          ...(method === undefined ? {} : { method }),
          headers,
          ...(body === undefined || body === null ? {} : { body }),
          ...(signal === undefined || signal === null ? {} : { signal }),
          redirect: 'manual',
        })
        if (!REDIRECT_STATUSES.has(response.status)) {
          return response
        }
        const location = response.headers.get('location')
        if (!location) {
          return response
        }
        if (hop >= MAX_REDIRECT_HOPS) {
          await response.body?.cancel().catch(() => undefined)
          throw new DeploymentPolicyError({
            policyKey: 'external-llm',
            worldMode: this.#deploymentPolicy?.worldMode ?? 'live',
            message: '模型请求重定向次数超过上限，已拦截。',
          })
        }
        let nextUrl: URL
        try {
          nextUrl = new URL(location, currentUrl)
          this.#deploymentPolicy?.assertAllowed('local-cli-credentials')
          this.#deploymentPolicy?.assertLlmEndpointAllowed({ baseUrl: nextUrl.toString() })
        } finally {
          await response.body?.cancel().catch(() => undefined)
        }
        if (nextUrl.origin !== currentUrl.origin) {
          for (const headerName of SENSITIVE_HEADERS) {
            headers.delete(headerName)
          }
        }
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
          method = 'GET'
          body = undefined
        }
        currentUrl = nextUrl
      }
      throw new DeploymentPolicyError({
        policyKey: 'external-llm',
        worldMode: this.#deploymentPolicy?.worldMode ?? 'live',
        message: '模型请求重定向次数超过上限，已拦截。',
      })
    }) as typeof fetch
  }

  #createInjectedProvider() {
    const dispatch = (
      model: Model<Api>,
      _context: TranscriptContext,
      options?: SimpleStreamOptions,
    ): AssistantMessageEventStream => {
      const binding = this.#activeBinding(options?.sessionId)
      const invocation = binding?.config.injectedInvocation
      if (invocation === undefined) {
        return this.#immediateErrorStream(
          model,
          options?.sessionId !== undefined && binding === undefined
            ? 'AGENT_AUTH_CONTEXT_EXPIRED: 会话模型运行态绑定已过期或因服务重启失效，请重新触发操作恢复。'
            : 'LLM_PROVIDER_UNCONFIGURED: Injected patient dialogue provider is not bound for this session.',
        )
      }
      const stream = createAssistantMessageEventStream()
      void (async () => {
        const abortSignal = options?.signal
        const emitAborted = () => {
          const errorMessage: AssistantMessage = {
            role: 'assistant',
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: ZERO_USAGE,
            stopReason: 'aborted',
            errorMessage: 'Request aborted',
            timestamp: Date.now(),
          }
          stream.push({ type: 'error', reason: 'aborted', error: errorMessage })
          stream.end(errorMessage)
        }
        if (abortSignal?.aborted) {
          emitAborted()
          return
        }
        let settled = false
        const onAbort = () => {
          if (settled) return
          settled = true
          emitAborted()
        }
        abortSignal?.addEventListener('abort', onAbort, { once: true })
        try {
          const text = await invocation()
          if (settled) return
          settled = true
          const tool = binding?.config.injectedTool
          if (tool) {
            const call = { type: 'toolCall' as const, name: tool.name, id: tool.id, arguments: { result: text } }
            const message: AssistantMessage = {
              role: 'assistant', content: [call], api: model.api, provider: model.provider, model: model.id,
              usage: ZERO_USAGE, stopReason: 'toolUse', timestamp: Date.now(),
            }
            stream.push({ type: 'start', partial: { ...message, content: [] } })
            stream.push({ type: 'toolcall_start', contentIndex: 0, partial: message })
            stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: call, partial: message })
            stream.push({ type: 'done', reason: 'toolUse', message })
            stream.end(message)
            return
          }
          const partial: AssistantMessage = {
            role: 'assistant',
            content: [{ type: 'text', text }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: ZERO_USAGE,
            stopReason: 'stop',
            timestamp: Date.now(),
          }
          stream.push({ type: 'start', partial: { ...partial, content: [] } })
          stream.push({ type: 'text_start', contentIndex: 0, partial })
          stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial })
          stream.push({ type: 'text_end', contentIndex: 0, content: text, partial })
          stream.push({ type: 'done', reason: 'stop', message: partial })
          stream.end(partial)
        } catch (error) {
          if (settled) return
          settled = true
          const rawMessage = error instanceof Error ? error.message : String(error)
          const errorCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && error.code.trim().length > 0
            ? error.code.trim()
            : undefined
          const messageText = errorCode && !rawMessage.includes(errorCode) ? `${errorCode}: ${rawMessage}` : rawMessage
          const errorMessage: AssistantMessage = {
            role: 'assistant',
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: ZERO_USAGE,
            stopReason: abortSignal?.aborted ? 'aborted' : 'error',
            errorMessage: this.redact(messageText),
            timestamp: Date.now(),
          }
          stream.push({
            type: 'error',
            reason: abortSignal?.aborted ? 'aborted' : 'error',
            error: errorMessage,
          })
          stream.end(errorMessage)
        } finally {
          abortSignal?.removeEventListener('abort', onAbort)
        }
      })()
      return stream
    }

    return createProvider({
      id: INTERNAL_PROVIDER_IDS.injected,
      name: 'ClinMesh Injected Provider',
      auth: {
        apiKey: {
          name: 'Injected Provider',
          resolve: async () => ({ auth: { apiKey: 'injected' }, source: 'clinmesh-injected' }),
        },
      },
      models: [buildDynamicModel(INTERNAL_PROVIDER_IDS.injected, 'injected-consultation-model')],
      api: {
        stream: (model, context, options) => dispatch(model, context, options as SimpleStreamOptions),
        streamSimple: dispatch,
      },
    })
  }

  #immediateErrorStream(model: Model<Api>, errorMessage: string): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream()
    const errorMsg: AssistantMessage = {
      role: 'assistant',
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: ZERO_USAGE,
      stopReason: 'error',
      errorMessage: this.redact(errorMessage),
      timestamp: Date.now(),
    }
    queueMicrotask(() => {
      stream.push({ type: 'error', reason: 'error', error: errorMsg })
      stream.end(errorMsg)
    })
    return stream
  }

  #dispatchMeteredStream(input: {
    model: Model<Api>
    providerLabel: string
    secrets: readonly string[]
    options?: SimpleStreamOptions | undefined
    binding?: EphemeralTurnBinding | undefined
    openUpstream: (activeSignal?: AbortSignal) => AssistantMessageEventStream
  }): AssistantMessageEventStream {
    const sessionId = input.options?.sessionId
    if (this.#modelUsage === undefined) {
      return this.#wrapRedactedStream(
        input.openUpstream(input.options?.signal),
        input.secrets,
        sessionId,
        {
          provider: input.providerLabel,
          requestModel: input.model.id,
        },
      )
    }

    if (sessionId !== undefined) {
      this.#lastControlErrorBySession.delete(sessionId)
    }

    const compactionOverride = this.#compactionUsageStorage.getStore()
    const requestKindOverride = this.#requestKindStorage.getStore()
    const usageBinding: ModelUsageTurnBinding | undefined = compactionOverride
      ?? input.binding?.config.usage
      ?? (sessionId !== undefined ? this.#sessionUsageFallback.get(sessionId) : undefined)
    if (usageBinding === undefined) {
      const controlErr = new ModelUsageControlError('MODEL_LEDGER_UNAVAILABLE', 'workspace')
      if (sessionId !== undefined) this.#lastControlErrorBySession.set(sessionId, controlErr)
      return this.#immediateErrorStream(input.model, `${controlErr.code}: ${controlErr.message}`)
    }
    const effectiveKind: ModelUsageAttempt['kind'] = compactionOverride !== undefined
      ? (compactionOverride.kind ?? 'initial')
      : (requestKindOverride ?? usageBinding.kind ?? 'initial')

    const reasoningEffort = input.binding?.config.thinkingLevel !== undefined && input.binding.config.thinkingLevel !== 'off'
      ? input.binding.config.thinkingLevel
      : undefined
    const outputLimit = Number.isSafeInteger(input.model.maxTokens) && input.model.maxTokens > 0
      ? input.model.maxTokens
      : null

    let attemptId: string
    try {
      attemptId = this.#modelUsage.begin({
        context: usageBinding.context,
        feature: usageBinding.feature,
        provider: input.providerLabel,
        model: input.model.id,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        outputLimit,
        kind: effectiveKind,
        ...(usageBinding.urgency === undefined ? {} : { urgency: usageBinding.urgency }),
        reservationBoundary: PI_AGENT_RESERVATION_BOUNDARY,
      })
    } catch (error) {
      const controlErr = error instanceof ModelUsageControlError
        ? error
        : new ModelUsageControlError('MODEL_LEDGER_UNAVAILABLE', 'workspace')
      if (sessionId !== undefined) this.#lastControlErrorBySession.set(sessionId, controlErr)
      return this.#immediateErrorStream(input.model, `${controlErr.code}: ${controlErr.message}`)
    }

    const modelUsage = this.#modelUsage
    const inferenceSpan = this.#telemetry?.startAgentInferenceSpan({
      provider: input.providerLabel,
      requestModel: input.model.id,
      ...(usageBinding.context.taskId === undefined ? {} : { sessionId: usageBinding.context.taskId }),
      modelUsageAttemptId: attemptId,
      workspaceId: usageBinding.context.workspaceId,
      epoch: usageBinding.context.epoch,
    })
    const stream = createAssistantMessageEventStream()
    const startedAt = Date.now()
    let recordedTtft = false
    let recordedTtftMs: number | undefined
    let settled = false
    const settleOnce = (
      outcome: ModelUsageOutcome,
      spanMeta: { readonly finishReason?: string | undefined; readonly error?: unknown } = {},
    ): void => {
      if (settled) return
      settled = true
      const inputTokens = outcome.usage.inputTokens ?? undefined
      const outputTokens = outcome.usage.outputTokens ?? undefined
      inferenceSpan?.finish({
        outcome: outcome.status,
        ...(outcome.actualModel === undefined ? {} : { responseModel: outcome.actualModel }),
        ...(spanMeta.finishReason === undefined ? {} : { finishReason: spanMeta.finishReason }),
        ...(inputTokens === undefined ? {} : { inputTokens }),
        ...(outputTokens === undefined ? {} : { outputTokens }),
        ...(recordedTtftMs === undefined ? {} : { ttftMs: recordedTtftMs }),
        ...(spanMeta.error === undefined ? {} : { error: spanMeta.error }),
      })
      try {
        modelUsage.settle(attemptId, outcome)
      } catch {
        // Fallback minimal settlement stripping optional upstream metadata so malformed upstream fields never leak reserved quota.
        try {
          modelUsage.settle(attemptId, {
            status: outcome.status,
            dispatch: outcome.dispatch ?? 'unknown',
            usage: outcome.usage,
          })
        } catch {
          try {
            modelUsage.settle(attemptId, {
              status: outcome.status,
              dispatch: outcome.dispatch ?? 'unknown',
              usage: unknownModelTokenUsage,
            })
          } catch {
            // Best-effort settlement on teardown; startup recovery resolves any remaining in-flight rows.
          }
        }
      }
    }

    void modelUsage.run(usageBinding.context.workspaceId, input.options?.signal, async (activeSignal) => {
      try {
        const upstream = input.openUpstream(activeSignal)
        for await (const event of upstream) {
          if (
            !recordedTtft
            && sessionId !== undefined
            && (event.type === 'text_delta' || event.type === 'thinking_delta' || event.type === 'toolcall_delta')
          ) {
            recordedTtft = true
            recordedTtftMs = Math.max(0, Date.now() - startedAt)
            this.#lastTtftBySession.set(sessionId, recordedTtftMs)
          }
          if (event.type === 'error') {
            const safeErrorMessage = event.error.errorMessage === undefined
              ? undefined
              : redactLlmSecrets(event.error.errorMessage, input.secrets)
            const sanitized: AssistantMessage = {
              ...event.error,
              ...(safeErrorMessage === undefined ? {} : { errorMessage: safeErrorMessage }),
            }
            const status: ModelUsageOutcome['status'] =
              event.reason === 'aborted' || sanitized.stopReason === 'aborted' || activeSignal.aborted
                ? 'cancelled'
                : /timeout|timed out/i.test(safeErrorMessage ?? '')
                  ? 'unknown'
                  : 'failed'
            const actualModel = parseSafeActualModel(sanitized.model)
            settleOnce({
              status,
              dispatch: 'dispatched',
              usage: piAiUsageToModelTokenUsage(sanitized.usage),
              ...(actualModel === undefined ? {} : { actualModel }),
            }, {
              finishReason: sanitized.stopReason,
            })
            stream.push({ type: 'error', reason: event.reason, error: sanitized })
            stream.end(sanitized)
            return
          }
          if (event.type === 'done') {
            const actualModel = parseSafeActualModel(event.message.model)
            settleOnce({
              status: 'succeeded',
              dispatch: 'dispatched',
              usage: piAiUsageToModelTokenUsage(event.message.usage),
              ...(actualModel === undefined ? {} : { actualModel }),
            }, {
              finishReason: event.message.stopReason,
            })
            stream.push(event)
            stream.end(event.message)
            return
          }
          stream.push(event)
        }
        settleOnce({
          status: activeSignal.aborted ? 'cancelled' : 'unknown',
          dispatch: 'unknown',
          usage: unknownModelTokenUsage,
        })
        const fallback: AssistantMessage = {
          role: 'assistant',
          content: [],
          api: input.model.api,
          provider: input.model.provider,
          model: input.model.id,
          usage: ZERO_USAGE,
          stopReason: activeSignal.aborted ? 'aborted' : 'error',
          errorMessage: activeSignal.aborted
            ? 'Request aborted'
            : 'Upstream model stream ended without a terminal event',
          timestamp: Date.now(),
        }
        stream.push({ type: 'error', reason: activeSignal.aborted ? 'aborted' : 'error', error: fallback })
        stream.end(fallback)
      } catch (error) {
        const safeText = redactLlmSecrets(error instanceof Error ? error.message : String(error), input.secrets)
        settleOnce({
          status: activeSignal.aborted ? 'cancelled' : 'unknown',
          dispatch: 'unknown',
          usage: unknownModelTokenUsage,
        }, { error })
        const fallback: AssistantMessage = {
          role: 'assistant',
          content: [],
          api: input.model.api,
          provider: input.model.provider,
          model: input.model.id,
          usage: ZERO_USAGE,
          stopReason: activeSignal.aborted ? 'aborted' : 'error',
          errorMessage: safeText,
          timestamp: Date.now(),
        }
        stream.push({ type: 'error', reason: activeSignal.aborted ? 'aborted' : 'error', error: fallback })
        stream.end(fallback)
      } finally {
        settleOnce({
          status: activeSignal.aborted ? 'cancelled' : 'unknown',
          dispatch: 'unknown',
          usage: unknownModelTokenUsage,
        })
      }
    })
    return stream
  }

  #wrapRedactedStream(
    upstream: AssistantMessageEventStream,
    secrets: readonly string[],
    sessionId?: string,
    telemetryMeta?: { readonly provider: string; readonly requestModel: string },
  ): AssistantMessageEventStream {
    const inferenceSpan = telemetryMeta === undefined
      ? undefined
      : this.#telemetry?.startAgentInferenceSpan({
          provider: telemetryMeta.provider,
          requestModel: telemetryMeta.requestModel,
          ...(sessionId === undefined ? {} : { sessionId }),
        })
    const stream = createAssistantMessageEventStream()
    const startedAt = Date.now()
    let recordedTtft = false
    let recordedTtftMs: number | undefined
    void (async () => {
      try {
        for await (const event of upstream) {
          if (
            !recordedTtft
            && sessionId !== undefined
            && (event.type === 'text_delta' || event.type === 'thinking_delta' || event.type === 'toolcall_delta')
          ) {
            recordedTtft = true
            recordedTtftMs = Math.max(0, Date.now() - startedAt)
            this.#lastTtftBySession.set(sessionId, recordedTtftMs)
          }
          if (event.type === 'error') {
            const sanitized: AssistantMessage = {
              ...event.error,
              ...(event.error.errorMessage === undefined
                ? {}
                : { errorMessage: redactLlmSecrets(event.error.errorMessage, secrets) }),
            }
            const usage = piAiUsageToModelTokenUsage(sanitized.usage)
            inferenceSpan?.finish({
              outcome: event.reason === 'aborted' || sanitized.stopReason === 'aborted' ? 'cancelled' : 'failed',
              responseModel: parseSafeActualModel(sanitized.model),
              finishReason: sanitized.stopReason,
              ...(usage.inputTokens === null ? {} : { inputTokens: usage.inputTokens }),
              ...(usage.outputTokens === null ? {} : { outputTokens: usage.outputTokens }),
              ...(recordedTtftMs === undefined ? {} : { ttftMs: recordedTtftMs }),
            })
            stream.push({ type: 'error', reason: event.reason, error: sanitized })
            stream.end(sanitized)
            return
          }
          if (event.type === 'done') {
            const usage = piAiUsageToModelTokenUsage(event.message.usage)
            inferenceSpan?.finish({
              outcome: 'succeeded',
              responseModel: parseSafeActualModel(event.message.model),
              finishReason: event.message.stopReason,
              ...(usage.inputTokens === null ? {} : { inputTokens: usage.inputTokens }),
              ...(usage.outputTokens === null ? {} : { outputTokens: usage.outputTokens }),
              ...(recordedTtftMs === undefined ? {} : { ttftMs: recordedTtftMs }),
            })
            stream.push(event)
            stream.end(event.message)
            return
          }
          stream.push(event)
        }
        inferenceSpan?.finish({ outcome: 'unknown' })
      } catch (error) {
        inferenceSpan?.finish({ outcome: 'failed', error })
        const safeText = redactLlmSecrets(error instanceof Error ? error.message : String(error), secrets)
        const fallback: AssistantMessage = {
          role: 'assistant',
          content: [],
          api: 'openai-completions',
          provider: INTERNAL_PROVIDER_IDS.openaiCompatible,
          model: 'unknown',
          usage: ZERO_USAGE,
          stopReason: 'error',
          errorMessage: safeText,
          timestamp: Date.now(),
        }
        stream.push({ type: 'error', reason: 'error', error: fallback })
        stream.end(fallback)
      }
    })()
    return stream
  }
}

export type { JsonChatCompletionInput, JsonChatCompletionsProvider }
