import { PrevisitModelBindings, type PrevisitModelStorage } from './previsit-model-bindings.ts'
import type { PrevisitRecognitionResult, PrevisitRecognized } from '@clinmesh/contracts/patient-channel'
import { readVisionReply } from '../ai/previsit-vision-result.ts'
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
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import { fromMarkdown } from 'mdast-util-from-markdown'
import {
  ambientTriggerMetaSchema,
  LLM_RUNTIME_HEADERS,
  llmModeSchema,
  llmProviderKindSchema,
  llmReasoningEffortSchema,
  llmThinkingModeSchema,
  type AmbientClinicalDocumentFieldKey,
  type AmbientSuggestedAction,
  type LlmAgentRole,
  type LlmCatalogApi,
  type LlmMode,
  type LlmProviderCatalogResponse,
  type LlmProviderKind,
  type LlmProviderStatusResponse,
  type LlmReasoningEffort,
  type LlmThinkingMode,
  type SyncActiveLlmProviderResponse,
  type TestLlmProviderRequest,
  type TestLlmProviderResponse,
} from '@clinmesh/contracts/agent-sessions'
import {
  unknownModelTokenUsage,
  type ModelTokenUsage,
  type ModelUsageContext,
  type ModelUsageOutcome,
} from '@clinmesh/contracts/model-usage'
import { readBoundedResponse, type JsonChatCompletionInput, type JsonChatCompletionsProvider } from '../ai/openai-chat-completions.ts'
import { diseasePackPreloadSchema, type ConsultationClueInput } from '@clinmesh/contracts/disease-pack-preload'
import { z } from 'zod'
import {
  LocalCliProviderStore,
  type LocalCliProviderDiscoveryOptions,
  type ResolvedLocalModelRuntime,
} from './local-cli-providers.ts'
import {
  ByokSsrfError,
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
  patientModel?: string | undefined
  timeoutMs: number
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
  role: LlmAgentRole
  /** Optional patient-agent JSON completion invocation when using legacy injected test providers. */
  injectedInvocation?: () => Promise<string>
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

export function hasExplicitLlmHeaders(headers?: Headers | Record<string, string | undefined>): boolean {
  const parsed = parseLlmHeaders(headers)
  return parsed.mode !== undefined
    || parsed.provider !== undefined
    || parsed.localProviderId !== undefined
    || parsed.apiKey !== undefined
    || parsed.modelId !== undefined
    || parsed.baseUrl !== undefined
}

export class LocalCliProviderDisabledError extends Error {
  readonly code = 'AGENT_SESSION_FORBIDDEN' as const

  constructor(message: string) {
    super(message)
    this.name = 'LocalCliProviderDisabledError'
  }
}

export interface PrevisitStructuredUsageRecorder {
  run<T>(workspaceId: string, signal: AbortSignal | undefined, execute: (signal: AbortSignal) => Promise<T>): Promise<T>
  begin(input: {
    context: ModelUsageContext
    feature: 'previsit_intake_assist'
    kind: 'initial' | 'format-repair'
    provider: string
    model: string
    outputLimit: number | null
  }): string
  settle(attemptId: string, outcome: ModelUsageOutcome): void
}

function extractStructuredJson(rawText: string): string | undefined {
  const trimmed = rawText.trim()
  if (trimmed.length === 0) return undefined
  const tryParse = (candidate: string): string | undefined => {
    try {
      JSON.parse(candidate)
      return candidate
    } catch {
      return undefined
    }
  }
  const direct = tryParse(trimmed)
  if (direct !== undefined) return direct
  const document = fromMarkdown(trimmed)
  if (document.children.length === 1) {
    const node = document.children[0]
    if (node?.type === 'code' && (node.lang === null || node.lang === 'json')) {
      const fromBlock = tryParse(node.value.trim())
      if (fromBlock !== undefined) return fromBlock
    }
  }
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  const fromFence = tryParse(unfenced)
  if (fromFence !== undefined) return fromFence
  const startIdx = trimmed.indexOf('{')
  const endIdx = trimmed.lastIndexOf('}')
  if (startIdx >= 0 && endIdx > startIdx) {
    const sliced = trimmed.slice(startIdx, endIdx + 1)
    const fromSlice = tryParse(sliced)
    if (fromSlice !== undefined) return fromSlice
  }
  return undefined
}

function mapAssistantUsageToModelTokenUsage(usage: Usage | undefined): ModelTokenUsage {
  if (usage === undefined) return unknownModelTokenUsage
  const uncachedInput = Number.isSafeInteger(usage.input) && usage.input >= 0 ? usage.input : 0
  const cacheRead = Number.isSafeInteger(usage.cacheRead) && usage.cacheRead >= 0 ? usage.cacheRead : 0
  const cacheWrite = Number.isSafeInteger(usage.cacheWrite) && usage.cacheWrite >= 0 ? usage.cacheWrite : 0
  const outputTokens = Number.isSafeInteger(usage.output) && usage.output >= 0 ? usage.output : 0
  const cachedInputTokens = cacheRead + cacheWrite
  const inputTokens = uncachedInput + cachedInputTokens
  const totalTokens = inputTokens + outputTokens
  if (totalTokens === 0 && (!Number.isSafeInteger(usage.totalTokens) || usage.totalTokens <= 0)) {
    return unknownModelTokenUsage
  }
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    reasoningOutputTokens: null,
    totalTokens: Number.isSafeInteger(totalTokens) ? totalTokens : null,
    mapping: 'dsh-v1',
    raw: {
      format: 'dsh',
      uncachedInputTokens: uncachedInput,
      outputTokens,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      reasoningTokens: null,
      totalTokens: Number.isSafeInteger(usage.totalTokens) && usage.totalTokens >= 0 ? usage.totalTokens : totalTokens,
    },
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

export function classifyLlmError(message: string): { code: string; message: string } {
  const lower = message.toLowerCase()
  if (lower.includes('llm_ssrf_blocked')) {
    return { code: 'LLM_SSRF_BLOCKED', message }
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
  input?: readonly ('text' | 'image')[]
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
    input: [...(overrides.input ?? ['text'])],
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

  if (userText.startsWith('<!--CLINMESH_AMBIENT_EVENT:')) {
    const endIdx = userText.indexOf('-->', '<!--CLINMESH_AMBIENT_EVENT:'.length)
    const metaParsed = endIdx > 0
      ? ambientTriggerMetaSchema.safeParse((() => {
          try {
            return JSON.parse(userText.slice('<!--CLINMESH_AMBIENT_EVENT:'.length, endIdx)) as unknown
          } catch {
            return null
          }
        })())
      : null
    if (metaParsed?.success) {
      const meta = metaParsed.data
      const body = userText.slice(endIdx + 3)
      const isLocked = body.includes('首版病历已签署')
      let latestPatientText = meta.previewText
      let sourceTurnId = `turn-seq-${meta.turnSequenceTo}`
      let sourceTurnSequence = meta.turnSequenceTo
      const patientTurnPattern = /(?:^|\n)\[seq=(\d+)\s+id=([^\]]+)\][ \t]+患者\([^)]*\):[ \t]*([\s\S]*?)(?=\n\[seq=|$)/g
      const parsePatientDialogueTurns = (section: string) => [
        ...section.matchAll(patientTurnPattern),
      ].map(match => ({
        id: match[2] ?? sourceTurnId,
        sequence: Number(match[1]) || meta.turnSequenceTo,
        text: match[3]?.trim() ?? '',
      }))
      const dialogue = body.split('### 本轮新增医患对话\n')[1]?.split('\n### 当前 12 字段病历草稿现状')[0] ?? ''
      const newPatientTurns = parsePatientDialogueTurns(dialogue)
      const latestParsedTurn = newPatientTurns.at(-1)
      if (latestParsedTurn !== undefined) {
        sourceTurnSequence = latestParsedTurn.sequence
        sourceTurnId = latestParsedTurn.id
        latestPatientText = latestParsedTurn.text || latestPatientText
      }

      // Synthetic responder only: exercise the same real clue tool as a model would,
      // restricted to concepts advertised by the installed pack in this turn.
      const specialtySnapshot = body.split('### 候选专病与确定性临床快照（零模型只读）\n')[1] ?? ''
      const allowedConcepts = specialtySnapshot.match(/^- 可用于预加载的线索概念：([^\n]+)/m)?.[1]?.trim().split('、') ?? []
      const clueDialogue = body.split('### 待处理的专病线索轮次\n')[1]?.split('\n### 候选专病与确定性临床快照')[0]
      const cluePatientTurns = clueDialogue === undefined ? newPatientTurns : parsePatientDialogueTurns(clueDialogue)
      const shouldRecordClues = allowedConcepts.length > 0 && meta.clueTurnSequenceTo !== null
      const syntheticClues: ConsultationClueInput[] = cluePatientTurns.flatMap(turn => {
        let subject: ConsultationClueInput['subject'] = 'patient'
        let temporality: ConsultationClueInput['temporality'] = 'current'
        return turn.text.split(/[，,。！？!?；;\n]+/).flatMap(rawClause => {
          const quote = rawClause.trim()
          // A clause inherits its source turn's local subject/time until an explicit
          // switch; mixed subjects or times stay unknown rather than implying a trigger.
          const familyPattern = /(?:我(?:的)?|患者(?:的)?)?(?:父亲|母亲|父母|爸爸|妈妈|家属|家人|兄弟|姐妹|哥哥|姐姐|弟弟|妹妹|丈夫|妻子|儿子|女儿)/g
          const familySubject = familyPattern.test(quote)
          const patientSubject = /我|本人|患者/.test(quote.replace(familyPattern, ''))
          const nextSubject = familySubject && patientSubject ? 'unknown' : familySubject ? 'family' : patientSubject ? 'patient' : subject
          if (nextSubject !== subject) temporality = 'current'
          subject = nextSubject
          const historical = /以前|几年前|去年|既往|过去|曾经|小时候/.test(quote)
          const current = /今天|昨天|昨晚|现在|目前|这次|如今/.test(quote)
          if (historical || current) temporality = historical && current ? 'unknown' : historical ? 'historical' : 'current'
          return allowedConcepts.flatMap<ConsultationClueInput>(conceptCode => {
            const chestPain = conceptCode.endsWith('chest-pain')
            const matches = chestPain
              ? /胸痛|闷痛|胸骨后.*痛/.test(quote)
              : conceptCode.endsWith('chest-tightness') && /胸闷|胸口闷|胸.*发紧/.test(quote)
            if (!matches) return []
            const denied = chestPain
              ? /(?:否认|没有|无|没)(?:明显)?(?:胸痛|闷痛|胸骨后疼痛)/.test(quote)
              : /(?:否认|没有|无|没)(?:明显)?(?:胸闷|胸口闷|胸口发紧)/.test(quote)
            return [{
              conceptCode,
              assertion: denied ? 'absent' : 'present',
              subject,
              temporality,
              speechAct: 'statement',
              sourceRefs: [{ turnId: turn.id, quote }],
            }]
          })
        })
      })
      const patch: Partial<Record<AmbientClinicalDocumentFieldKey, string>> = {}
      if (!isLocked && meta.clueOnly !== true) {
        if (/过敏|皮疹|青霉素|头孢/.test(latestPatientText)) {
          patch.allergyHistory = /没|无|否认/.test(latestPatientText)
            ? `患者自述否认已知药物及食物过敏史（${latestPatientText.slice(0, 60)}）。`
            : `患者自述过敏史线索：${latestPatientText.slice(0, 120)}。`
        }
        if (/父亲|母亲|父母|家族|遗传|支架|早发/.test(latestPatientText)) {
          patch.familyHistory = `患者自述家族史：${latestPatientText.slice(0, 140)}。`
        }
        if (/头晕|头痛|发热|发烧|咳嗽|腹痛|恶心|呕吐|乏力|黑矇|眼前发黑|胸痛|胸闷|闷痛|放射|冷汗|压榨|发紧|胸骨|气短|心悸|昨天|今天|天了|小时|分钟|持续|不舒服|明显|加重/.test(latestPatientText)) {
          patch.historyOfPresentIllness = `问诊补充（第 ${meta.roundNumber} 轮）：${latestPatientText.slice(0, 180)}。`
        }
        if (/阿司匹林|氨氯地平|二甲双胍|他汀|胰岛素|平时.*吃|没.*吃药|用药|高血压|糖尿病/.test(latestPatientText)) {
          patch.priorMedicalHistory = `问诊补充既往用药与病史：${latestPatientText.slice(0, 160)}。`
        }
        if (Object.keys(patch).length === 0) {
          patch.historyOfPresentIllness = `问诊补充（第 ${meta.roundNumber} 轮）：患者自述“${latestPatientText.slice(0, 140)}”。`
        }
        if (body.includes('评估(assessment): 【未填】')) {
          patch.assessment = '结合主诉与最新问诊补充，待完善鉴别诊断与必要客观检查。'
        }
      }

      const suggestions: AmbientSuggestedAction[] = []
      if (body.includes('过敏史(allergyHistory): 【未填】') && !patch.allergyHistory) {
        suggestions.push({
          id: `ask-allergy-r${meta.roundNumber}`,
          kind: 'ask-patient',
          label: '追问药物过敏史',
          question: '您平时对青霉素、头孢、造影剂或其他药物、食物有过敏史吗？',
          reason: '处方与造影检查前需核实过敏史。',
        })
      } else if (body.includes('家族史(familyHistory): 【未填】') && !patch.familyHistory) {
        suggestions.push({
          id: `ask-family-r${meta.roundNumber}`,
          kind: 'ask-patient',
          label: '追问早发心血管家族史',
          question: '您父母或兄弟姐妹有没有早发冠心病、心梗、高血压或高血脂病史？',
          reason: '有助于早发冠心病与血脂异常分层。',
        })
      } else {
        suggestions.push({
          id: `ask-followup-r${meta.roundNumber}`,
          kind: 'ask-patient',
          label: '追问诱因与诊前用药',
          question: '症状在活动后是否加重、休息后能否缓解？今天来院前有没有自行服药？',
          reason: '补充现病史诱因及诊前用药核对。',
        })
      }

      const firstField = Object.keys(patch)[0] as AmbientClinicalDocumentFieldKey | undefined
      suggestions.push(
        {
          id: `act-draft-plan-r${meta.roundNumber}`,
          kind: 'assistant-action',
          label: '起草诊断并列出优先检查',
          prompt: '请结合当前问诊记录、分诊体征与活跃专病包，帮我起草初步门诊诊断草稿并列出下一步优先检查项目（高危提交待我确认）。',
          requiresConfirmationHint: true,
        },
        {
          id: `inspect-record-r${meta.roundNumber}`,
          kind: 'inspect-record',
          label: '查看病历更新',
          target: 'record',
          ...(firstField ? { field: firstField } : {}),
        },
      )

      if (!hasToolResult) {
        const parts = [
          fauxThinking(`正在根据第 ${meta.roundNumber} 轮新增问诊对话增量更新病历草稿并生成下一步临床建议。`),
          ...(shouldRecordClues ? [fauxToolCall('record_consultation_clues', {
            clues: JSON.parse(JSON.stringify(syntheticClues)),
          })] : []),
          ...(Object.keys(patch).length > 0
            ? [fauxToolCall('macro_clinical_document_patch_draft', {
                patch,
                sourceTurnId,
                sourceTurnSequence,
                roundNumber: meta.roundNumber,
              })]
            : []),
          ...(!shouldRecordClues ? [fauxToolCall('emit_clinical_suggestions', {
            suggestions: JSON.parse(JSON.stringify(suggestions)),
          })] : []),
        ]
        return fauxAssistantMessage(parts, { stopReason: 'toolUse' })
      }

      const currentTurnMessages = context.messages.slice(context.messages.findLastIndex(message => message.role === 'user') + 1)
      const clueResultMsg = currentTurnMessages.findLast(message => message.role === 'toolResult' && message.toolName === 'record_consultation_clues')
      let preloads: z.infer<typeof diseasePackPreloadSchema>[] = []
      let clueReadFailed = shouldRecordClues && clueResultMsg === undefined
      if (clueResultMsg?.role === 'toolResult') {
        try {
          const payload: unknown = JSON.parse(clueResultMsg.content.filter(part => part.type === 'text').map(part => part.text).join('\n'))
          const parsed = z.object({ ok: z.literal(true), preloads: z.array(diseasePackPreloadSchema) }).safeParse(payload)
          clueReadFailed = clueResultMsg.isError || !parsed.success
          if (!clueReadFailed && parsed.success) preloads = parsed.data.preloads
        } catch {
          clueReadFailed = true
        }
      }
      const suggestionsEmitted = currentTurnMessages.some(message => message.role === 'toolResult' && message.toolName === 'emit_clinical_suggestions')
      if (!suggestionsEmitted) {
        if (preloads.length > 0) {
          const diagnosticSuggestions: AmbientSuggestedAction[] = []
          const questions = preloads.flatMap(preload => preload.questionnaireItems.map(item => ({ preload, item }))).slice(0, 2)
          for (const [index, { preload, item }] of questions.entries()) {
            diagnosticSuggestions.push({
              id: `ask-preload-r${meta.roundNumber}-${index}`,
              kind: 'ask-patient',
              label: `追问${item.labelZh}`.slice(0, 80),
              question: `请您补充${item.labelZh}的情况？`.slice(0, 600),
              reason: `${preload.titleZh}待排：${preload.reasonZh}`.slice(0, 240),
            })
          }
          const checks = [...new Set(preloads.flatMap(preload => preload.ruleOutChecklist.flatMap(checklist => checklist.checkItems.map(item => item.labelZh))))].slice(0, 4)
          if (checks.length > 0) diagnosticSuggestions.push({
            id: `act-preload-workup-r${meta.roundNumber}`,
            kind: 'assistant-action',
            label: '核对待排检查清单',
            prompt: `请结合患者公开问诊与已有检查，核对${checks.join('、')}的必要性、已有结果和缺项；候选仅为待排，先列出排查建议供医生核实，不确认诊断或直接开单。`.slice(0, 1000),
          })
          if (preloads.some(preload => preload.topicIds.length > 0)) diagnosticSuggestions.push({
            id: `inspect-preload-guidelines-r${meta.roundNumber}`,
            kind: 'inspect-record',
            label: '核对待排指南',
            target: 'guidelines',
          })
          if (diagnosticSuggestions.length > 0) suggestions.splice(0, suggestions.length, ...diagnosticSuggestions)
        }
        return fauxAssistantMessage([
          fauxThinking(clueReadFailed ? '线索工具未成功，保留核实提醒并继续提供常规推荐。' : '已读取本轮线索工具结果，生成下一步推荐。'),
          fauxToolCall('emit_clinical_suggestions', { suggestions: JSON.parse(JSON.stringify(suggestions)) }),
        ], { stopReason: 'toolUse' })
      }

      const patchResultMsg = currentTurnMessages.findLast(
        m => m.role === 'toolResult' && m.toolName === 'macro_clinical_document_patch_draft',
      )
      const patchResultText = patchResultMsg?.role === 'toolResult'
        ? patchResultMsg.content
            .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
            .map(c => c.text)
            .join('\n')
        : ''
      let appliedLabels: string[] = []
      let skippedLabels: string[] = []
      let patchReadFailed = patchResultMsg?.role === 'toolResult' && patchResultMsg.isError
      try {
        const payload: unknown = JSON.parse(patchResultText)
        const parsedRes = z.object({
          ok: z.boolean().optional(),
          appliedLabelsZh: z.array(z.string()).optional(),
          skippedHumanEditedFields: z.array(z.string()).optional(),
        }).safeParse(payload)
        if (parsedRes.success) {
          appliedLabels = parsedRes.data.appliedLabelsZh ?? []
          skippedLabels = parsedRes.data.skippedHumanEditedFields ?? []
          patchReadFailed ||= parsedRes.data.ok === false
        } else patchReadFailed ||= patchResultMsg !== undefined
      } catch {
        patchReadFailed ||= patchResultMsg !== undefined
      }
      const lines: string[] = isLocked
        ? [
            `已同步第 ${meta.roundNumber} 轮问诊（首版病历已签署，保持原正文不变）。`,
            `- **患者最新要点**：${latestPatientText.slice(0, 100)}`,
          ]
        : [
            patchReadFailed
              ? `第 ${meta.roundNumber} 轮病历草稿保存未成功，请核对冲突或错误后重试。`
              : appliedLabels.length > 0
              ? `已自动同步第 ${meta.roundNumber} 轮问诊，增量更新病历 **${appliedLabels.length} 项**（${appliedLabels.join('、')}）。`
              : `已同步第 ${meta.roundNumber} 轮问诊，当前病历字段无需覆写。`,
            ...(skippedLabels.length > 0
              ? [`- **医生手改已保护**：跳过 ${skippedLabels.join('、')}，未覆盖您的手工编辑。`]
              : []),
            '- 可在左侧病历核对、定位原话或一键撤回，也可直接点击下方推荐动作继续诊疗。',
          ]
      if (clueReadFailed) lines.push('- 问诊线索保存未成功，专病预加载尚未更新，请核对后重试。')
      else if (preloads.length > 0) lines.push(`- 已预加载待排辅助：${preloads.map(preload => preload.titleZh).join('、')}；仅供追问、排查及指南核对，不代表确诊。`)
      return fauxAssistantMessage([
        fauxThinking(clueReadFailed || patchReadFailed ? '本轮部分工具未成功，已保留错误说明与可用的辅助结果。' : '已完成增量病历草稿同步与推荐动作生成。'),
        fauxText(lines.join('\n')),
      ])
    }
  }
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
 * Per-turn credentials stay in memory. Only explicit previsit settings and QR bindings
 * use the encrypted local store. No keys are written to SQLite or logs.
 */
export class ClinMeshProviderRegistry {
  readonly #serverDefault: ServerDefaultLlmConfig | undefined
  readonly #injectedChatCompletions: JsonChatCompletionsProvider | undefined
  readonly #localProviders: LocalCliProviderStore
  readonly #ssrfGuard: ByokSsrfGuard
  readonly #ephemeralBindingTtlMs: number
  readonly #ephemeralBySession = new Map<string, EphemeralTurnBinding[]>()
  readonly #selectedTokenBySession = new Map<string, string | null>()
  readonly #localModelMetaById = new Map<string, DynamicModelOverrides>()
  readonly #lastTtftBySession = new Map<string, number>()
  readonly #previsitBindings: PrevisitModelBindings
  readonly #faux: ReturnType<typeof fauxProvider>
  readonly #baseModels: Models
  readonly models: Models
  #customMockResponder: CustomMockResponder | undefined

  constructor(options: {
    previsitStorage?: PrevisitModelStorage
    serverDefault?: ServerDefaultLlmConfig
    injectedChatCompletions?: JsonChatCompletionsProvider
    mockTokensPerSecond?: number
    mockResponder?: CustomMockResponder
    localProviders?: LocalCliProviderDiscoveryOptions
    proxyHosts?: readonly string[]
    allowPrivateHosts?: readonly string[]
    ephemeralBindingTtlMs?: number
  } = {}) {
    this.#previsitBindings = new PrevisitModelBindings(options.previsitStorage)
    this.#serverDefault = options.serverDefault
    this.#injectedChatCompletions = options.injectedChatCompletions
    this.#customMockResponder = options.mockResponder
    this.#localProviders = new LocalCliProviderStore(options.localProviders ?? { enabled: false })
    this.#ssrfGuard = createByokSsrfGuard({
      proxyHosts: options.proxyHosts,
      allowPrivateHosts: options.allowPrivateHosts ?? parseAllowPrivateHostsEnv(process.env.CLINMESH_LLM_ALLOW_PRIVATE_HOSTS),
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
        if (prop === 'streamSimple') {
          return (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => {
            const resolved = resolveEffectiveDispatch(model, options)
            return target.streamSimple(resolved.model, context, resolved.options)
          }
        }
        if (prop === 'stream') {
          return (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => {
            const resolved = resolveEffectiveDispatch(model, options)
            return target.stream(resolved.model, context, resolved.options)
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
    return this.#localProviders.enabled
  }

  getCatalog(options: { force?: boolean; includeLocalProviders?: boolean } = {}): LlmProviderCatalogResponse {
    if (options.includeLocalProviders === false || !this.#localProviders.enabled) {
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

  assertSafeByokConfig(config: ResolvedTurnConfig): void {
    if (config.isMock || config.isInjected || config.localRuntime !== undefined) {
      return
    }
    if (config.baseUrl !== undefined) {
      this.#ssrfGuard.assertSafeUrl(config.baseUrl)
    }
  }

  resolveTurnConfig(
    role: LlmAgentRole,
    headers?: Headers | Record<string, string | undefined>,
    options: {
      injectedInvocation?: () => Promise<string>
      defaultModelOverride?: string
      allowLocalProviders?: boolean
    } = {},
  ): ResolvedTurnConfig | null {
    const parsed = parseLlmHeaders(headers)
    const thinkingLevel: ModelThinkingLevel = parsed.reasoningEffort ?? 'off'
    const thinkingMode: LlmThinkingMode = parsed.thinkingMode ?? 'auto'

    if (parsed.mode === 'mock' || parsed.provider === 'mock') {
      return {
        internalProviderId: INTERNAL_PROVIDER_IDS.mock,
        publicProvider: 'mock',
        modelId: parsed.modelId ?? 'mock-clinmesh-v1',
        thinkingLevel,
        thinkingMode,
        isMock: true,
        isInjected: false,
        role,
      }
    }

    if (parsed.mode === 'local' && parsed.localProviderId !== undefined) {
      if (options.allowLocalProviders === false || !this.#localProviders.enabled) return null
      const runtime = this.#localProviders.resolveModelRuntime(parsed.localProviderId, parsed.modelId)
      if (runtime === null) return null
      const hasAuth = runtime.apiKey !== undefined
        || (runtime.headers !== undefined && Object.keys(runtime.headers).some(k => {
          const lower = k.toLowerCase()
          return lower === 'authorization' || lower === 'x-api-key'
        }))
      if (!hasAuth) return null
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
        role,
      }
    }

    if (parsed.apiKey !== undefined) {
      const publicProvider: Exclude<LlmProviderKind, 'mock'> = parsed.provider ?? 'openai-compatible'
      const modelId = parsed.modelId ?? (
        publicProvider === 'anthropic'
          ? 'claude-sonnet-4-5'
          : publicProvider === 'gemini'
            ? 'gemini-2.5-flash'
            : 'gpt-4.1-mini'
      )
      return {
        internalProviderId: internalProviderIdFor(publicProvider),
        publicProvider,
        modelId,
        thinkingLevel,
        thinkingMode,
        baseUrl: parsed.baseUrl ?? defaultBaseUrlForProvider(publicProvider),
        apiKey: parsed.apiKey,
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
        role,
        injectedInvocation: options.injectedInvocation,
      }
    }

    if (this.#serverDefault !== undefined) {
      const publicProvider = parsed.provider ?? this.#serverDefault.provider
      if (publicProvider === this.#serverDefault.provider) {
        if (parsed.baseUrl !== undefined && !isSameConfiguredBaseUrl(parsed.baseUrl, this.#serverDefault.baseUrl)) {
          return null
        }
        return {
          internalProviderId: internalProviderIdFor(publicProvider),
          publicProvider,
          modelId: parsed.modelId
            ?? (role === 'patient' ? this.#serverDefault.patientModel : undefined)
            ?? options.defaultModelOverride
            ?? this.#serverDefault.defaultModel,
          thinkingLevel,
          thinkingMode,
          baseUrl: this.#serverDefault.baseUrl,
          apiKey: this.#serverDefault.apiKey,
          isMock: false,
          isInjected: false,
          role,
        }
      }
    }

    return null
  }

  bindTurn(providerSessionId: string, config: ResolvedTurnConfig): string {
    const now = Date.now()
    this.pruneExpiredBindings(now)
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
    this.#lastTtftBySession.delete(providerSessionId)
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
    this.#lastTtftBySession.clear()
    this.#previsitBindings.close()
    await this.#ssrfGuard.close()
  }

  syncWorkspaceActiveConfig(workspaceId: string, headers: Headers): SyncActiveLlmProviderResponse {
    const restore = headers.get('x-clinmesh-restore-workspace')
    // A waking tab may only fill an empty workspace after a restart. Never undo a deliberate switch or clear.
    if (restore !== null && (restore !== workspaceId || !hasExplicitLlmHeaders(headers)
      || this.#previsitBindings.hasWorkspace(workspaceId))) {
      return { synced: false, mode: 'unconfigured', provider: null, modelId: null }
    }
    if (!hasExplicitLlmHeaders(headers)) {
      this.clearWorkspaceActiveConfig(workspaceId)
      return {
        synced: true,
        mode: this.#serverDefault ? 'server-default' : 'unconfigured',
        provider: this.#serverDefault?.provider ?? null,
        modelId: this.#serverDefault?.defaultModel ?? null,
      }
    }
    const parsed = parseLlmHeaders(headers)
    if (parsed.mode === 'local' && !this.#localProviders.enabled) {
      throw new LocalCliProviderDisabledError(
        '当前服务实例未开启宿主机本地 CLI 服务商发现（需设置 CLINMESH_LOCAL_CLI_PROVIDERS=true）。',
      )
    }
    const config = this.resolveTurnConfig('assistant', headers, { allowLocalProviders: true })
    if (config === null) {
      this.clearWorkspaceActiveConfig(workspaceId)
      return {
        synced: false,
        mode: 'unconfigured',
        provider: null,
        modelId: null,
      }
    }
    this.assertSafeByokConfig(config)
    this.#previsitBindings.setWorkspace(workspaceId, parsed, restore !== null)
    return {
      synced: true,
      mode: config.isMock ? 'mock' : config.localRuntime !== undefined ? 'local' : 'live',
      provider: config.publicProvider,
      modelId: config.modelId,
    }
  }

  clearWorkspaceActiveConfig(workspaceId: string): void {
    this.#previsitBindings.setWorkspace(workspaceId, null)
  }

  bindPrevisitSessionFromHeaders(
    workspaceId: string,
    sessionId: string,
    expiresAtIso: string,
    headers: Headers,
    virtualNow: string,
  ): boolean {
    if (!hasExplicitLlmHeaders(headers)) return false
    const config = this.resolveTurnConfig('assistant', headers, { allowLocalProviders: true })
    if (config === null) return false
    try {
      this.assertSafeByokConfig(config)
    } catch {
      return false
    }
    // Clinical dates may differ from host time. Never extend the remaining lifetime on restart.
    const remaining = Date.parse(expiresAtIso) - Date.parse(virtualNow)
    if (!Number.isFinite(remaining) || remaining <= 0) return false
    const expiresAtMs = Date.now() + Math.min(remaining, 86_400_000)
    this.#previsitBindings.setSession(workspaceId, sessionId, expiresAtMs, parseLlmHeaders(headers))
    return true
  }

  clearPrevisitSession(sessionId: string): void {
    this.#previsitBindings.clearSession(sessionId)
  }

  resolvePrevisitTurnConfig(workspaceId: string, sessionId?: string): ResolvedTurnConfig | null {
    const headers = this.#previsitBindings.resolve(workspaceId, sessionId)
    if (!headers) return null
    const config = this.resolveTurnConfig('assistant', headers, { allowLocalProviders: true })
    if (!config) throw new Error('预问诊模型暂不可用')
    this.assertSafeByokConfig(config)
    return config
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
    const collectConfigSecrets = (config: ResolvedTurnConfig) => {
      if (config.apiKey !== undefined && config.apiKey.length >= 4) {
        secrets.add(config.apiKey)
      }
      if (config.localRuntime !== undefined) {
        for (const secret of config.localRuntime.secrets) {
          if (secret.length >= 4) secrets.add(secret)
        }
      }
    }
    for (const queue of this.#ephemeralBySession.values()) {
      for (const entry of queue) {
        collectConfigSecrets(entry.config)
      }
    }
    this.#previsitBindings.collectSecrets(secrets)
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
    options: { allowLocalProviders?: boolean } = {},
  ): Promise<TestLlmProviderResponse> {
    const startedAt = Date.now()
    const parsedHeaders = parseLlmHeaders(headers)
    const thinkingMode: LlmThinkingMode = request.thinkingMode ?? parsedHeaders.thinkingMode ?? 'auto'
    const effectiveMode: LlmMode = request.mode === 'mock' || request.provider === 'mock'
      ? 'mock'
      : request.mode === 'local'
        ? 'local'
        : 'live'

    if (effectiveMode === 'mock') {
      const model = buildDynamicModel(INTERNAL_PROVIDER_IDS.mock, request.modelId || 'mock-clinmesh-v1')
      const message = await this.#baseModels.completeSimple(model, {
        systemPrompt: 'Connection check',
        messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }],
      }, signal === undefined ? undefined : { signal })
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
    }

    if (effectiveMode === 'local') {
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
      const probeSessionId = `probe-local:${Date.now()}:${Math.random().toString(36).slice(2)}`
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
        role: 'assistant',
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
      }
    }

    const liveProvider: Exclude<LlmProviderKind, 'mock'> = request.provider === 'anthropic' || request.provider === 'gemini'
      ? request.provider
      : 'openai-compatible'
    const callerApiKey = parsedHeaders.apiKey?.trim()
    const hasCallerApiKey = callerApiKey !== undefined && callerApiKey.length > 0
    const requestedBaseUrl = request.baseUrl?.trim() || parsedHeaders.baseUrl?.trim() || undefined

    let apiKey: string | undefined
    let baseUrl: string
    if (hasCallerApiKey) {
      apiKey = callerApiKey
      baseUrl = requestedBaseUrl ?? defaultBaseUrlForProvider(liveProvider)
    } else if (liveProvider === this.#serverDefault?.provider && this.#serverDefault.apiKey.trim().length > 0) {
      if (requestedBaseUrl !== undefined && !isSameConfiguredBaseUrl(requestedBaseUrl, this.#serverDefault.baseUrl)) {
        return {
          ok: false,
          provider: liveProvider,
          modelId: request.modelId,
          latencyMs: 0,
          errorCode: 'LLM_PROVIDER_UNCONFIGURED',
          message: '使用自定义 Base URL 时必须同时提供对应的 API Key，不能复用服务端默认密钥。',
        }
      }
      apiKey = this.#serverDefault.apiKey
      baseUrl = this.#serverDefault.baseUrl
    } else {
      apiKey = undefined
      baseUrl = defaultBaseUrlForProvider(liveProvider)
    }

    if (apiKey === undefined || apiKey.trim().length === 0) {
      return {
        ok: false,
        provider: liveProvider,
        modelId: request.modelId,
        latencyMs: 0,
        errorCode: 'LLM_PROVIDER_UNCONFIGURED',
        message: '未配置 API Key，请填写密钥、选择本地 CLI 服务商或显式开启演示 / Mock 模式。',
      }
    }
    try {
      this.#ssrfGuard.assertSafeUrl(baseUrl)
    } catch (error) {
      return {
        ok: false,
        provider: liveProvider,
        modelId: request.modelId,
        latencyMs: Math.max(0, Date.now() - startedAt),
        errorCode: 'LLM_SSRF_BLOCKED',
        message: error instanceof Error ? error.message : String(error),
      }
    }
    const probeSessionId = `probe:${Date.now()}:${Math.random().toString(36).slice(2)}`
    const config: ResolvedTurnConfig = {
      internalProviderId: internalProviderIdFor(liveProvider),
      publicProvider: liveProvider,
      modelId: request.modelId,
      thinkingLevel: request.reasoningEffort ?? 'off',
      thinkingMode,
      baseUrl,
      apiKey,
      isMock: false,
      isInjected: false,
      role: 'assistant',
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
      const rawMessage = error instanceof Error ? error.message : String(error)
      throw new Error(this.redact(rawMessage))
    } finally {
      this.releaseTurn(ephemeralSessionId, token)
    }
  }

  async completeStructuredJson(
    config: ResolvedTurnConfig,
    input: {
      readonly jsonSchema: Record<string, unknown>
      readonly onAttempt?: (attempt: {
        systemPrompt: string
        messages: TranscriptContext['messages']
        model: string
        contextWindow: number
        maxTokens: number
        started: number
        reply?: AssistantMessage | undefined
        usage?: AssistantMessage['usage'] | undefined
      }) => void
      readonly schemaName: 'previsit_intake_assist'
      readonly onTextDelta?: (delta: string | null) => void
      readonly systemPrompt: string
      readonly userPayload: unknown
      readonly signal?: AbortSignal | undefined
      readonly validationFeedback?: (() => string) | undefined
      readonly validate?: ((value: unknown) => boolean) | undefined
      readonly usageContext: ModelUsageContext
      readonly maxAttempts?: 1 | 2 | undefined
    },
    usageRecorder?: PrevisitStructuredUsageRecorder,
  ): Promise<{ readonly content: string; readonly model: string } | undefined> {
    if (config.isMock) return undefined
    this.assertSafeByokConfig(config)
    const effectiveConfig: ResolvedTurnConfig = {
      ...config,
      thinkingLevel: 'off',
    }
    const maxAttempts = input.maxAttempts ?? 2
    const structuredSystemPrompt = [
      input.systemPrompt,
      '',
      '请严格输出一个合法 JSON 对象，完全符合以下 JSON Schema，禁止输出 Markdown 代码块、解释或多余文字：',
      JSON.stringify(input.jsonSchema),
    ].join('\n')
    const serializedUserPayload = typeof input.userPayload === 'string'
      ? input.userPayload
      : JSON.stringify(input.userPayload)

    const overrides: DynamicModelOverrides = effectiveConfig.localRuntime !== undefined
      ? {
          api: effectiveConfig.localRuntime.api,
          baseUrl: effectiveConfig.localRuntime.baseUrl,
          contextWindow: effectiveConfig.localRuntime.model.contextWindow,
          maxTokens: effectiveConfig.localRuntime.model.maxTokens,
          reasoning: effectiveConfig.localRuntime.model.reasoning,
          thinkingMode: effectiveConfig.thinkingMode,
          supportsAdaptiveThinking: effectiveConfig.localRuntime.model.supportsAdaptiveThinking,
          ...(effectiveConfig.localRuntime.compat === undefined ? {} : { compat: effectiveConfig.localRuntime.compat }),
          ...(effectiveConfig.localRuntime.thinkingLevelMap === undefined
            ? {}
            : { thinkingLevelMap: effectiveConfig.localRuntime.thinkingLevelMap }),
        }
      : {
          ...(effectiveConfig.baseUrl === undefined ? {} : { baseUrl: effectiveConfig.baseUrl }),
          thinkingMode: effectiveConfig.thinkingMode,
          supportsAdaptiveThinking: effectiveConfig.publicProvider === 'anthropic',
        }
    const model = buildDynamicModel(effectiveConfig.internalProviderId, effectiveConfig.modelId, overrides)

    const executeAttempts = async (controlledSignal: AbortSignal | undefined) => {
      const now = Date.now()
      const messages: TranscriptContext['messages'] = [
        { role: 'user', content: serializedUserPayload, timestamp: now },
      ]
      let lastError: Error | undefined
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (controlledSignal?.aborted) {
          throw new Error('Structured completion aborted')
        }
        const kind = attempt === 1 ? 'initial' : 'format-repair'
        const ephemeralSessionId = `previsit:${Date.now()}:${Math.random().toString(36).slice(2)}`
        const token = this.bindTurn(ephemeralSessionId, effectiveConfig)
        let attemptId: string | undefined
        let outcome: ModelUsageOutcome = {
          status: 'unknown',
          dispatch: 'unknown',
          usage: unknownModelTokenUsage,
        }
        const started = Date.now()
        const requestMessages = messages.slice()
        let finalMessage: AssistantMessage | undefined
        let assistantReplyText = ''
        try {
          attemptId = usageRecorder?.begin({
            context: input.usageContext,
            feature: input.schemaName,
            kind,
            provider: effectiveConfig.publicProvider,
            model: effectiveConfig.modelId,
            outputLimit: null,
          })
          if (attempt > 1) input.onTextDelta?.(null)
          const stream = this.#baseModels.streamSimple(model, {
            systemPrompt: structuredSystemPrompt,
            messages,
          }, {
            sessionId: ephemeralSessionId,
            ...(controlledSignal === undefined ? {} : { signal: controlledSignal }),
          })
          let textIndex: number | undefined
          for await (const event of stream) {
            if (event.type === 'text_delta' && input.onTextDelta) {
              textIndex ??= event.contentIndex
              if (event.contentIndex === textIndex) input.onTextDelta(event.delta)
            }
            if (event.type === 'done') finalMessage = event.message
            if (event.type === 'error') finalMessage = event.error
          }
          if (finalMessage === undefined || finalMessage.stopReason !== 'stop') {
            const aborted = Boolean(controlledSignal?.aborted || finalMessage?.stopReason === 'aborted')
            outcome = {
              status: aborted ? 'cancelled' : 'failed',
              dispatch: finalMessage === undefined ? 'unknown' : 'dispatched',
              usage: mapAssistantUsageToModelTokenUsage(finalMessage?.usage),
              ...(finalMessage?.model ? { actualModel: finalMessage.model } : {}),
            }
            const errMsg = this.redact(finalMessage?.errorMessage ?? 'Structured completion failed')
            lastError = new Error(errMsg)
            if (aborted) throw lastError
            continue
          }
          assistantReplyText = finalMessage.content
            .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
            .map(part => part.text)
            .join('\n')
            .trim()
          const extracted = extractStructuredJson(assistantReplyText)
          const parsedValid = extracted !== undefined
            && (input.validate === undefined || input.validate(JSON.parse(extracted)))
          const usage = mapAssistantUsageToModelTokenUsage(finalMessage.usage)
          if (parsedValid && extracted !== undefined) {
            outcome = {
              status: 'succeeded',
              dispatch: 'dispatched',
              usage,
              ...(finalMessage.model ? { actualModel: finalMessage.model } : {}),
            }
            return {
              content: extracted,
              model: finalMessage.model || effectiveConfig.modelId,
            }
          }
          outcome = {
            status: 'failed',
            dispatch: 'dispatched',
            usage,
            ...(finalMessage.model ? { actualModel: finalMessage.model } : {}),
          }
          lastError = new Error('The structured output did not match its schema')
          if (attempt < maxAttempts) {
            messages.push(
              {
                role: 'assistant',
                content: [{ type: 'text', text: assistantReplyText || '{}' }],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: finalMessage.usage ?? ZERO_USAGE,
                stopReason: 'stop',
                timestamp: Date.now(),
              },
              {
                role: 'user',
                content: (input.validationFeedback?.() || '你的上一条输出未能通过 JSON Schema 校验。') + '请仅输出严格符合上述 JSON Schema 的单个 JSON 对象，不要包含 Markdown 代码块、解释或多余文字。',
                timestamp: Date.now() + 1,
              },
            )
          }
        } catch (error) {
          if (outcome.status === 'unknown') {
            outcome = {
              status: controlledSignal?.aborted ? 'cancelled' : 'failed',
              dispatch: 'unknown',
              usage: unknownModelTokenUsage,
            }
          }
          const safeMsg = this.redact(error instanceof Error ? error.message : String(error))
          lastError = new Error(safeMsg)
          if (controlledSignal?.aborted) throw lastError
        } finally {
          try {
            if (attemptId !== undefined) usageRecorder?.settle(attemptId, outcome)
          } finally {
            this.releaseTurn(ephemeralSessionId, token)
          }
          try {
            input.onAttempt?.({
              systemPrompt: structuredSystemPrompt, messages: requestMessages,
              model: finalMessage?.model || model.id, contextWindow: model.contextWindow,
              maxTokens: model.maxTokens, started, usage: finalMessage?.usage,
              reply: outcome.status === 'succeeded' ? finalMessage : undefined,
            })
          } catch {
            console.warn('[previsit-chat] skipped unavailable model snapshot')
          }
        }
      }
      throw lastError ?? new Error('Structured completion failed')
    }

    if (usageRecorder !== undefined) {
      return await usageRecorder.run(input.usageContext.workspaceId, input.signal, controlledSignal => (
        executeAttempts(controlledSignal)
      ))
    }
    return await executeAttempts(input.signal)
  }

  /**
   * Executes a bounded, non-durable, single-shot multimodal vision request (zero automatic retries,
   * zero transcript persistence) for approved previsit attachments using ClinMesh's active model config.
   */
  async completeOneShotVision(
    config: ResolvedTurnConfig,
    input: {
      readonly systemPrompt: string
      readonly userText: string
      readonly image: { readonly type: 'image'; readonly data: string; readonly mimeType: string }
      readonly maxTokens: number
      readonly assertCurrent: () => void
      readonly signal: AbortSignal
      readonly usageContext: ModelUsageContext
      readonly parse: (raw: string) => PrevisitRecognized | undefined
    },
    usageRecorder?: PrevisitStructuredUsageRecorder,
  ): Promise<PrevisitRecognitionResult> {
    if (config.isMock) return { status: 'unavailable', reason: 'no-model' }
    this.assertSafeByokConfig(config)
    const effectiveConfig: ResolvedTurnConfig = {
      ...config,
      thinkingLevel: 'off',
    }
    const overrides: DynamicModelOverrides = effectiveConfig.localRuntime !== undefined
      ? {
          api: effectiveConfig.localRuntime.api,
          baseUrl: effectiveConfig.localRuntime.baseUrl,
          contextWindow: effectiveConfig.localRuntime.model.contextWindow,
          maxTokens: Math.min(input.maxTokens, effectiveConfig.localRuntime.model.maxTokens),
          reasoning: false,
          input: ['text', 'image'],
          thinkingMode: effectiveConfig.thinkingMode,
          supportsAdaptiveThinking: effectiveConfig.localRuntime.model.supportsAdaptiveThinking,
          ...(effectiveConfig.localRuntime.compat === undefined ? {} : { compat: effectiveConfig.localRuntime.compat }),
          ...(effectiveConfig.localRuntime.thinkingLevelMap === undefined
            ? {}
            : { thinkingLevelMap: effectiveConfig.localRuntime.thinkingLevelMap }),
        }
      : {
          ...(effectiveConfig.baseUrl === undefined ? {} : { baseUrl: effectiveConfig.baseUrl }),
          maxTokens: input.maxTokens,
          reasoning: false,
          input: ['text', 'image'],
          thinkingMode: effectiveConfig.thinkingMode,
          supportsAdaptiveThinking: effectiveConfig.publicProvider === 'anthropic',
        }
    const model = buildDynamicModel(effectiveConfig.internalProviderId, effectiveConfig.modelId, overrides)
    const transcript = normalizeContext({
      systemPrompt: input.systemPrompt,
      messages: [
        {
          role: 'user',
          timestamp: Date.now(),
          content: [{ type: 'text', text: input.userText }, input.image],
        },
      ],
    })

    const executeOneShot = async (controlledSignal: AbortSignal): Promise<PrevisitRecognitionResult> => {
      const ephemeralSessionId = `previsit-vision:${Date.now()}:${Math.random().toString(36).slice(2)}`
      const token = this.bindTurn(ephemeralSessionId, effectiveConfig)
      let missingModel = false
      let attemptId: string | undefined
      const outcome: ModelUsageOutcome = {
        status: 'unknown',
        dispatch: 'dispatched',
        usage: unknownModelTokenUsage,
      }
      try {
        const stream = this.#baseModels.streamSimple(model, transcript, {
          sessionId: ephemeralSessionId,
          signal: controlledSignal,
          maxRetries: 0,
          temperature: 0,
          maxTokens: model.maxTokens,
          cacheRetention: 'none',
          fetch: async (url, init) => {
            controlledSignal.throwIfAborted()
            input.assertCurrent()
            attemptId = usageRecorder?.begin({
              context: input.usageContext,
              feature: 'previsit_intake_assist',
              kind: 'initial',
              provider: effectiveConfig.publicProvider,
              model: effectiveConfig.modelId,
              outputLimit: input.maxTokens,
            })
            const transport = effectiveConfig.localRuntime !== undefined ? globalThis.fetch : this.#ssrfGuard.fetch
            const response = await transport(url, { ...init, redirect: 'error' })
            outcome.httpStatus = response.status
            if (response.status === 400 || response.status === 404) {
              // Only propagate a stable category. Provider bodies can contain sensitive request data.
              const raw = await readBoundedResponse(response, 16_384)
              try {
                const code = z.object({ error: z.object({
                  code: z.union([z.literal('1211'), z.literal(1211), z.literal('model_not_found')]),
                }) }).safeParse(JSON.parse(raw))
                missingModel = code.success
              } catch {
                // Non-JSON errors keep the generic service failure.
              }
              return Response.json({ error: { message: 'Model request rejected' } }, { status: response.status })
            }
            return response
          },
        })
        let finalMessage: AssistantMessage | undefined
        for await (const event of stream) {
          if (event.type === 'done') finalMessage = event.message
          if (event.type === 'error') finalMessage = event.error
        }
        if (missingModel) {
          outcome.status = 'failed'
          return { status: 'unavailable', reason: 'model-not-found' }
        }
        if (finalMessage !== undefined) {
          outcome.usage = mapAssistantUsageToModelTokenUsage(finalMessage.usage)
          if (finalMessage.model) {
            outcome.actualModel = finalMessage.model
          }
          const result = readVisionReply(finalMessage, input.parse)
          const aborted = Boolean(controlledSignal.aborted || finalMessage.stopReason === 'aborted')
          outcome.status = aborted ? 'cancelled' : result.status === 'recognized' ? 'succeeded' : 'failed'
          return result
        }
        outcome.status = controlledSignal.aborted ? 'cancelled' : 'failed'
        return { status: 'unavailable', reason: 'provider' }
      } catch {
        outcome.status = controlledSignal.aborted ? 'cancelled' : 'failed'
        return { status: 'unavailable', reason: missingModel ? 'model-not-found' : 'provider' }
      } finally {
        if (attemptId !== undefined) usageRecorder?.settle(attemptId, outcome)
        this.releaseTurn(ephemeralSessionId, token)
      }
    }

    if (usageRecorder !== undefined) {
      return await usageRecorder.run(input.usageContext.workspaceId, input.signal, executeOneShot)
    }
    return await executeOneShot(input.signal)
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
    this.#faux.setResponses([
      async (ctx, opts, _state, fauxModel) => {
        if (this.#customMockResponder !== undefined) {
          return this.#customMockResponder(ctx, opts, fauxModel)
        }
        return defaultMockAssistantMessage(ctx, opts, fauxModel)
      },
    ])
    return this.#wrapRedactedStream(
      this.#faux.provider.streamSimple(model, context, options),
      [],
      options?.sessionId,
    )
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
        this.#ssrfGuard.assertSafeUrl(resolvedBaseUrl)
      } catch (error) {
        const message = error instanceof ByokSsrfError
          ? error.message
          : `LLM_SSRF_BLOCKED: ${error instanceof Error ? error.message : String(error)}`
        return this.#immediateErrorStream(model, message)
      }

      const concreteModel = buildDynamicModel(providerId, model.id, {
        baseUrl: resolvedBaseUrl,
        input: model.input,
        maxTokens: model.maxTokens,
        ...(binding?.config.thinkingMode === undefined ? {} : { thinkingMode: binding.config.thinkingMode }),
        supportsAdaptiveThinking: publicKind === 'anthropic',
      })
      const upstream = apiModule.streamSimple(concreteModel, context, {
        ...options,
        apiKey: resolvedApiKey,
        fetch: options?.fetch ?? this.#ssrfGuard.fetch,
        timeoutMs: options?.timeoutMs ?? this.#serverDefault?.timeoutMs ?? 60_000,
      })
      return this.#wrapRedactedStream(upstream, [resolvedApiKey], options?.sessionId)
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

      const concreteModel = buildDynamicModel(INTERNAL_PROVIDER_IDS.local, model.id, {
        api: runtime.api,
        baseUrl: runtime.baseUrl,
        contextWindow: runtime.model.contextWindow,
        maxTokens: Math.min(model.maxTokens, runtime.model.maxTokens),
        reasoning: runtime.model.reasoning,
        input: model.input,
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
      const streamOptions: SimpleStreamOptions = {
        ...options,
        ...(effectiveApiKey === undefined ? {} : { apiKey: effectiveApiKey }),
        ...(Object.keys(requestHeaders).length > 0 ? { headers: requestHeaders } : {}),
        timeoutMs: options?.timeoutMs ?? this.#serverDefault?.timeoutMs ?? 60_000,
      }
      // Remove apiKey explicitly when using Bearer-only Anthropic gateway auth.
      if (effectiveApiKey === undefined && 'apiKey' in streamOptions) {
        delete streamOptions.apiKey
      }

      const upstream = apiModule.streamSimple(concreteModel, context, streamOptions)
      return this.#wrapRedactedStream(upstream, runtime.secrets, options?.sessionId)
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
          const messageText = error instanceof Error ? error.message : String(error)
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

  #wrapRedactedStream(
    upstream: AssistantMessageEventStream,
    secrets: readonly string[],
    sessionId?: string,
  ): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream()
    const startedAt = Date.now()
    let recordedTtft = false
    void (async () => {
      try {
        for await (const event of upstream) {
          if (
            !recordedTtft
            && sessionId !== undefined
            && (event.type === 'text_delta' || event.type === 'thinking_delta' || event.type === 'toolcall_delta')
          ) {
            recordedTtft = true
            this.#lastTtftBySession.set(sessionId, Math.max(0, Date.now() - startedAt))
          }
          if (event.type === 'error') {
            const sanitized: AssistantMessage = {
              ...event.error,
              ...(event.error.errorMessage === undefined
                ? {}
                : { errorMessage: redactLlmSecrets(event.error.errorMessage, secrets) }),
            }
            stream.push({ type: 'error', reason: event.reason, error: sanitized })
            stream.end(sanitized)
            return
          }
          if (event.type === 'done') {
            stream.push(event)
            stream.end(event.message)
            return
          }
          stream.push(event)
        }
      } catch (error) {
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
