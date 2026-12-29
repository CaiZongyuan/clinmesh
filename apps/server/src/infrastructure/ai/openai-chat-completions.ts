import { createHash } from 'node:crypto'
import { z } from 'zod'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { modelUsageOutcomeSchema, unknownModelTokenUsage, type ModelTokenUsage, type ModelUsageContext, type ModelUsageOutcome, type ModelUsageUrgency } from '@clinmesh/contracts/model-usage'
import { OutboundProxyError } from '../../kernel/index.ts'
import type { ModelUsageRecorder } from '../../modules/agent-runtime/ports.ts'

const providerMessageSchema = z.object({
  content: z.string().nullable().optional(),
  role: z.string().optional(),
  tool_calls: z.array(z.object({
    function: z.object({
      arguments: z.string(),
      name: z.string().min(1),
    }).passthrough(),
    type: z.literal('function'),
  }).passthrough()).min(1).optional(),
}).passthrough()

const providerResponseSchema = z.object({
  choices: z.array(z.object({
    message: providerMessageSchema,
    finish_reason: z.string().nullable().optional(),
  }).passthrough()).min(1),
  model: z.string().min(1).optional(),
  usage: z.unknown().optional(),
}).passthrough()

export type ChatCompletionsErrorCode =
  | 'AI_AUTH_FAILED'
  | 'AI_REQUEST_FAILED'
  | 'AI_REQUEST_TOO_LARGE'
  | 'AI_RESPONSE_INVALID'
  | 'AI_RESPONSE_TOO_LARGE'
  | 'AI_TIMEOUT'

export type JsonCompletionAbortReason = 'timeout' | 'cancelled' | 'superseded' | 'paused' | 'service-stop'

export type JsonCompletionValidationResult =
  | boolean
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly reason: string
      readonly issues?: ReadonlyArray<{ readonly code: string; readonly path: string; readonly message?: string }>
    }

export interface JsonCompletionValidationContext {
  readonly attempt: number
  readonly maxAttempts: number
}

export interface JsonChatCompletionTelemetry {
  readonly elapsedMs: number
  readonly attempts: number
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly reasoningTokens: number | null
  readonly finishReason: string | null
  readonly stopKind: 'succeeded' | 'timeout' | 'cancelled' | 'superseded' | 'invalid-output' | 'service-stopped' | 'failed'
}

const ABORT_REASON_SYMBOL = Symbol('clinmesh.abortReason')

export function createAbortReason(kind: JsonCompletionAbortReason, message?: string): Error {
  const err = new Error(message ?? `abort:${kind}`)
  err.name = kind === 'timeout' ? 'TimeoutError' : 'AbortError'
  ;(err as unknown as Record<symbol, JsonCompletionAbortReason>)[ABORT_REASON_SYMBOL] = kind
  return err
}

export function classifyAbortReason(reason: unknown): JsonCompletionAbortReason | undefined {
  if (reason && typeof reason === 'object') {
    const tagged = (reason as Record<symbol, unknown>)[ABORT_REASON_SYMBOL]
    if (
      tagged === 'timeout'
      || tagged === 'cancelled'
      || tagged === 'superseded'
      || tagged === 'paused'
      || tagged === 'service-stop'
    ) {
      return tagged
    }
    if ('name' in reason && reason.name === 'TimeoutError') return 'timeout'
  }
  if (typeof reason === 'string') {
    if (reason === 'timeout') return 'timeout'
    if (reason === 'superseded') return 'superseded'
    if (reason === 'paused') return 'paused'
    if (reason === 'service-stop') return 'service-stop'
  }
  return undefined
}

export function resolveSuppressedReasoningEffort(model: string): 'none' | 'minimal' | 'low' | undefined {
  if (/^(?:openai\/)?gpt-5(?:[-._:]|$)/i.test(model)) return 'minimal'
  if (/^(?:openai\/)?(?:o1|o3|o4)(?:[-._:]|$)/i.test(model)) return 'low'
  if (/^(?:google\/)?gemini-2\.5-/i.test(model)) return 'none'
  return undefined
}

function usesMaxCompletionTokens(model: string): boolean {
  return /^(?:openai\/)?(?:o1|o3|o4|gpt-5)(?:[-._:]|$)/i.test(model)
}

export class ChatCompletionsError extends Error {
  readonly code: ChatCompletionsErrorCode
  readonly cancelled: boolean
  readonly abortReason: JsonCompletionAbortReason | undefined
  readonly httpStatus: number | undefined
  readonly validationIssues: Array<{ code: string; path: string }> | undefined

  constructor(
    code: ChatCompletionsErrorCode,
    message: string,
    options?: ErrorOptions & {
      cancelled?: boolean
      abortReason?: JsonCompletionAbortReason
      httpStatus?: number
      validationIssues?: Array<{ code: string; path: string }>
    },
  ) {
    super(message, options)
    this.name = 'ChatCompletionsError'
    this.code = code
    this.cancelled = options?.cancelled === true
    this.abortReason = options?.abortReason
    this.httpStatus = options?.httpStatus
    this.validationIssues = options?.validationIssues
  }
}

export class StructuredOutputValidationError extends Error {
  constructor(readonly code: 'quality_source' | 'quality_coverage' | 'quality_scope' | 'investigation_output', readonly path: string) {
    super('The structured output failed a domain validation check')
    this.name = 'StructuredOutputValidationError'
  }
}

/** Control failures must never become provider retry or format-repair failures. */
export class ChatCompletionRequestControlError extends Error {
  constructor(cause: unknown, readonly requestKind?: 'initial' | 'format-repair' | 'rate-limit-retry') {
    super('The model request was stopped by its execution control', { cause })
    this.name = 'ChatCompletionRequestControlError'
  }
}

export function invokeChatCompletionRequestControl(hook: (() => void) | undefined): void {
  try { hook?.() } catch (cause) { throw new ChatCompletionRequestControlError(cause) }
}

/** The ledger and the existing task gate share the recorder's reservation transaction. */
export function beginChatCompletionUsage(input: Pick<JsonChatCompletionInput, 'usageContext' | 'usageRecorder' | 'usageUrgency' | 'onBeforeRequest' | 'onBeforeUsageRequest' | 'schemaName' | 'hasManualRetryAuthorization'>,
  metadata: Omit<Parameters<ModelUsageRecorder['begin']>[0], 'context' | 'feature' | 'hasManualRetryAuthorization' | 'urgency'>): string | undefined {
  try {
    const reserve = () => { input.onBeforeUsageRequest?.({ kind: metadata.kind }); input.onBeforeRequest?.() }
    if (input.usageRecorder === undefined) { reserve(); return undefined }
    if (input.usageContext === undefined) throw new Error('Trusted model usage context is required')
    return input.usageRecorder.begin({
      ...metadata,
      context: input.usageContext,
      feature: input.schemaName,
      ...(input.usageUrgency === undefined ? {} : { urgency: input.usageUrgency }),
      ...(input.hasManualRetryAuthorization === undefined ? {} : { hasManualRetryAuthorization: input.hasManualRetryAuthorization }),
    }, reserve)
  } catch (cause) { throw new ChatCompletionRequestControlError(cause, metadata.kind) }
}

export function settleChatCompletionUsage(input: Pick<JsonChatCompletionInput, 'usageRecorder'>, attemptId: string | undefined,
  outcome: ModelUsageOutcome): void {
  if (attemptId === undefined) return
  invokeChatCompletionRequestControl(() => input.usageRecorder!.settle(attemptId, outcome))
}

const usageCount = z.number().int().nonnegative().safe()
const openAIUsageSchema = z.object({
  prompt_tokens: usageCount.optional(), completion_tokens: usageCount.optional(), total_tokens: usageCount.optional(),
  prompt_tokens_details: z.object({ cached_tokens: usageCount.optional() }).optional(),
  completion_tokens_details: z.object({ reasoning_tokens: usageCount.optional() }).optional(),
  prompt_cache_hit_tokens: usageCount.optional(),
})
function openAIOutcome(response: Response, value: unknown): ModelUsageOutcome {
  const metadata = z.object({ model: z.unknown().optional(), id: z.unknown().optional(), usage: z.unknown().optional() }).safeParse(value)
  const usage = openAIUsageSchema.safeParse(metadata.success ? metadata.data.usage : undefined)
  const actualModel = modelUsageOutcomeSchema.shape.actualModel.safeParse(metadata.success ? metadata.data.model : undefined)
  const providerRequestId = modelUsageOutcomeSchema.shape.providerRequestId.safeParse(
    response.headers.get('x-request-id') ?? response.headers.get('request-id') ?? (metadata.success ? metadata.data.id : undefined))
  const counts = usage.success ? usage.data : undefined
  const inputTokens = counts?.prompt_tokens ?? null
  const outputTokens = counts?.completion_tokens ?? null
  const cached = counts?.prompt_tokens_details?.cached_tokens ?? counts?.prompt_cache_hit_tokens ?? null
  const reasoning = counts?.completion_tokens_details?.reasoning_tokens ?? null
  const derivedTotal = inputTokens !== null && outputTokens !== null && Number.isSafeInteger(inputTokens + outputTokens) ? inputTokens + outputTokens : null
  // A gateway timeout cannot prove that the upstream generation has stopped.
  const status = response.status === 408 || response.status === 504 ? 'unknown' : response.ok ? 'succeeded' : 'failed'
  return { status, dispatch: 'dispatched', httpStatus: response.status,
    ...(actualModel.success && actualModel.data !== undefined ? { actualModel: actualModel.data } : {}),
    ...(providerRequestId.success && providerRequestId.data !== undefined ? { providerRequestId: providerRequestId.data } : {}),
    usage: counts === undefined ? unknownModelTokenUsage : { inputTokens, outputTokens,
      totalTokens: counts.total_tokens === undefined ? derivedTotal : derivedTotal === null || counts.total_tokens === derivedTotal ? counts.total_tokens : null,
      cachedInputTokens: cached !== null && (inputTokens === null || cached <= inputTokens) ? cached : null,
      reasoningOutputTokens: reasoning !== null && (outputTokens === null || reasoning <= outputTokens) ? reasoning : null,
      mapping: 'openai-v1', raw: { format: 'openai', promptTokens: inputTokens, completionTokens: outputTokens,
        cachedPromptTokens: cached, reasoningCompletionTokens: reasoning, totalTokens: counts.total_tokens ?? null } },
  }
}

export interface JsonChatCompletionInput {
  usageContext?: ModelUsageContext
  usageRecorder?: ModelUsageRecorder
  usageKind?: Parameters<ModelUsageRecorder['begin']>[0]['kind']
  usageUrgency?: ModelUsageUrgency
  /** Server-owned one-use authorization; never supplied by a model or HTTP body. */
  hasManualRetryAuthorization?: () => boolean
  /** Synchronous, atomic reservation immediately before each actual completion fetch. */
  onBeforeRequest?: () => void
  /** Owning task recovery keeps its original attempt envelope in the same admission transaction. */
  onBeforeUsageRequest?: (metadata: { kind: 'initial' | 'format-repair' | 'rate-limit-retry' }) => void
  /** 严格格式在推理前被拒，且该请求已结算。 */
  onSchemaRejected?: () => void
  /** A complete transport outcome arrived and its usage settlement committed, when accounting is enabled. */
  onRequestComplete?: () => void
  maxAttempts?: 1 | 2
  /** Serialized request limit, including schema and every format-repair prompt. */
  maxInputBytes?: number
  /** Optional bounded output token cap (`max_completion_tokens` for o1/o3/o4/gpt-5, `max_tokens` otherwise). */
  maxOutputTokens?: number
  /** Optional overall call timeout override in milliseconds. */
  timeoutMs?: number
  /** Optional per-attempt timeout override in milliseconds. */
  perAttemptTimeoutMs?: number
  onResponse?: () => void
  /** Provider-observed first text, excluding transport; absent when unavailable. */
  onFirstText?: (elapsedMs: number) => void
  /** Optional sanitized telemetry callback emitted on success and failure. */
  onTelemetry?: (telemetry: JsonChatCompletionTelemetry) => void
  jsonSchema: Record<string, unknown>
  model: string
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high'
  schemaName: string
  signal?: AbortSignal
  systemPrompt: string
  userPayload: unknown
  validate?: (value: unknown, context?: JsonCompletionValidationContext) => JsonCompletionValidationResult
}

export interface JsonChatCompletionResult {
  content: string
  model: string
}

export interface JsonChatCompletionsProvider {
  readonly supportsUsageAccounting?: boolean
  /** True only when every real completion fetch invokes the request lifecycle hooks. */
  readonly supportsRequestControl?: boolean
  resolveModel?(model: string, signal?: AbortSignal): Promise<string>
  completeJson(input: JsonChatCompletionInput): Promise<JsonChatCompletionResult>
}

async function readBoundedResponse(response: Response, maximumBytes: number): Promise<string> {
  const declaredLength = response.headers.get('content-length')
  if (declaredLength !== null && Number(declaredLength) > maximumBytes) {
    throw new ChatCompletionsError(
      'AI_RESPONSE_TOO_LARGE',
      'The AI provider response exceeds the configured size limit',
    )
  }
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const next = await reader.read()
    if (next.done) break
    size += next.value.byteLength
    if (size > maximumBytes) {
      await reader.cancel()
      throw new ChatCompletionsError(
        'AI_RESPONSE_TOO_LARGE',
        'The AI provider response exceeds the configured size limit',
      )
    }
    chunks.push(next.value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

function singleJsonCodeBlock(value: string): string | undefined {
  const document = fromMarkdown(value)
  if (document.children.length !== 1) return undefined
  const node = document.children[0]
  if (node?.type !== 'code' || (node.lang !== null && node.lang !== 'json')) return undefined
  return node.value
}

type CompletionFetch = (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>

export class OpenAIChatCompletionsClient implements JsonChatCompletionsProvider {
  readonly supportsRequestControl = true
  readonly supportsUsageAccounting = true
  readonly #apiKey: string
  readonly #assertEndpointAllowed: ((targetUrl?: URL) => void) | undefined
  readonly #endpoint: URL
  readonly #fetch: CompletionFetch
  readonly #rejectedSchemas = new Set<string>()
  readonly #rejectedReasoningModels = new Set<string>()
  readonly #rejectedMaxCompletionTokensModels = new Set<string>()
  readonly #maxRequestBytes: number
  readonly #maxResponseBytes: number
  readonly #timeoutMs: number

  constructor(options: {
    apiKey: string
    assertEndpointAllowed?: (targetUrl?: URL) => void
    baseUrl: string
    fetch?: CompletionFetch
    maxRequestBytes?: number
    maxResponseBytes?: number
    timeoutMs?: number
  }) {
    const endpoint = new URL(options.baseUrl)
    if (!['http:', 'https:'].includes(endpoint.protocol)) {
      throw new Error('The AI provider URL must use HTTP or HTTPS')
    }
    endpoint.pathname = `${endpoint.pathname.replace(/\/$/, '')}/chat/completions`
    endpoint.search = ''
    endpoint.hash = ''
    this.#apiKey = z.string().min(1).parse(options.apiKey)
    this.#assertEndpointAllowed = options.assertEndpointAllowed
    this.#endpoint = endpoint
    this.#fetch = options.fetch ?? globalThis.fetch
    this.#maxRequestBytes = options.maxRequestBytes ?? 256 * 1024
    this.#maxResponseBytes = options.maxResponseBytes ?? 1024 * 1024
    this.#timeoutMs = options.timeoutMs ?? 60_000
  }

  async completeJson(input: JsonChatCompletionInput): Promise<JsonChatCompletionResult> {
    const startedAtMs = Date.now()
    const maxAttempts = input.maxAttempts ?? 3
    let lastUsage: ModelTokenUsage = unknownModelTokenUsage
    let lastFinishReason: string | null = null
    let lastValidationFeedback: string | undefined
    let lastValidationIssues: Array<{ code: string; path: string }> | undefined
    let attempts = 0

    const emitTelemetry = (stopKind: JsonChatCompletionTelemetry['stopKind']) => {
      try {
        input.onTelemetry?.({
          elapsedMs: Math.max(0, Date.now() - startedAtMs),
          attempts: Math.max(1, attempts),
          inputTokens: lastUsage.inputTokens,
          outputTokens: lastUsage.outputTokens,
          reasoningTokens: lastUsage.reasoningOutputTokens,
          finishReason: lastFinishReason,
          stopKind,
        })
      } catch {
        // Telemetry observers must never break completion delivery.
      }
    }

    const rememberBounded = (set: Set<string>, value: string) => {
      set.add(value)
      if (set.size > 256) set.delete(set.values().next().value!)
    }

    const buildCommonBody = () => {
      const requestedEffort = input.reasoningEffort
      const isSuppressionRequest = requestedEffort === 'none' || requestedEffort === 'minimal' || requestedEffort === 'low'
      const modelAllowsReasoning = isSuppressionRequest
        ? resolveSuppressedReasoningEffort(input.model) !== undefined && !this.#rejectedReasoningModels.has(input.model)
        : requestedEffort !== undefined && !this.#rejectedReasoningModels.has(input.model)
      const effectiveReasoningEffort = modelAllowsReasoning ? requestedEffort : undefined
      const preferMaxCompletionTokens = usesMaxCompletionTokens(input.model)
        && !this.#rejectedMaxCompletionTokensModels.has(input.model)
      const tokenLimitField = input.maxOutputTokens === undefined
        ? {}
        : preferMaxCompletionTokens
          ? { max_completion_tokens: input.maxOutputTokens }
          : { max_tokens: input.maxOutputTokens }
      const systemContent = lastValidationFeedback
        ? `${input.systemPrompt}\n\n上次输出未通过结构化校验，请仅根据原话与规则修正以下问题后重新输出完整 JSON：${lastValidationFeedback}`
        : input.systemPrompt
      return {
        body: {
          messages: [{ role: 'system', content: systemContent }, {
            role: 'user',
            content: JSON.stringify(input.userPayload),
          }],
          model: input.model,
          ...tokenLimitField,
          ...(effectiveReasoningEffort ? { reasoning_effort: effectiveReasoningEffort } : { temperature: 0 }),
        },
        effectiveReasoningEffort,
        sentMaxCompletionTokens: input.maxOutputTokens !== undefined && preferMaxCompletionTokens,
        sentSuppressionReasoning: isSuppressionRequest && effectiveReasoningEffort !== undefined,
      }
    }

    const outerTimeoutMs = input.timeoutMs ?? this.#timeoutMs
    const timeoutSignal = AbortSignal.timeout(outerTimeoutMs)
    const outerSignal = input.signal === undefined
      ? timeoutSignal
      : AbortSignal.any([input.signal, timeoutSignal])

    const resolveAbortDetails = (): { cancelled: boolean; abortReason: JsonCompletionAbortReason; stopKind: JsonChatCompletionTelemetry['stopKind'] } => {
      if (input.signal?.aborted) {
        const classified = classifyAbortReason(input.signal.reason) ?? 'cancelled'
        if (classified === 'timeout') {
          return { cancelled: false, abortReason: 'timeout', stopKind: 'timeout' }
        }
        return {
          cancelled: true,
          abortReason: classified,
          stopKind: classified === 'superseded' ? 'superseded' : classified === 'service-stop' ? 'service-stopped' : 'cancelled',
        }
      }
      return { cancelled: false, abortReason: 'timeout', stopKind: 'timeout' }
    }

    const responseContents = new WeakMap<Response, string>()
    const request = async (
      payload: unknown,
      meta: { effectiveReasoningEffort?: string | undefined },
    ): Promise<Response> => {
      invokeChatCompletionRequestControl(
        this.#assertEndpointAllowed === undefined
          ? undefined
          : () => this.#assertEndpointAllowed!(this.#endpoint),
      )
      if (attempts >= maxAttempts) {
        throw new ChatCompletionsError('AI_RESPONSE_INVALID', 'The structured response attempt budget was exhausted', {
          validationIssues: lastValidationIssues ?? [{ code: validationError instanceof SyntaxError ? 'invalid_json'
            : validationError ? 'invalid_schema' : 'empty_result', path: '' }],
        })
      }
      attempts += 1
      const body = JSON.stringify(payload)
      if (Buffer.byteLength(body) > Math.min(this.#maxRequestBytes, input.maxInputBytes ?? Infinity)) {
        throw new ChatCompletionsError(
          'AI_REQUEST_TOO_LARGE',
          'The AI request exceeds the configured size limit',
        )
      }
      const attemptSignal = input.perAttemptTimeoutMs === undefined
        ? outerSignal
        : AbortSignal.any([outerSignal, AbortSignal.timeout(input.perAttemptTimeoutMs)])
      if (attemptSignal.aborted) {
        const abortDetails = resolveAbortDetails()
        throw new ChatCompletionsError(
          'AI_TIMEOUT',
          abortDetails.cancelled ? 'The AI provider request was cancelled' : 'The AI provider request timed out',
          { cancelled: abortDetails.cancelled, abortReason: abortDetails.abortReason },
        )
      }
      const attemptId = beginChatCompletionUsage(input, { provider: this.#endpoint.hostname, model: input.model,
        outputLimit: input.maxOutputTokens ?? null,
        ...(meta.effectiveReasoningEffort === undefined ? {} : { reasoningEffort: meta.effectiveReasoningEffort }),
        kind: attempts === 1 ? input.usageKind ?? 'initial' : 'format-repair',
        reservationBoundary: { adapter: 'openai-chat', version: 'openai-chat-v1', inputTokens: null,
          outputTokens: input.maxOutputTokens ?? null, reason: input.maxOutputTokens === undefined ? 'output-limit-unbounded' : null } })
      let settled = false
      try {
        const response = await this.#fetch(this.#endpoint, {
          body,
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${this.#apiKey}`,
            'content-type': 'application/json',
          },
          method: 'POST',
          redirect: 'manual',
          signal: attemptSignal,
        })
        input.onResponse?.()
        if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
          await response.body?.cancel().catch(() => undefined)
          const outcome = openAIOutcome(response, undefined)
          lastUsage = outcome.usage
          settled = true
          settleChatCompletionUsage(input, attemptId, outcome)
          if (outcome.status !== 'unknown') invokeChatCompletionRequestControl(input.onRequestComplete)
          const location = response.headers.get('location')
          if (location !== null && this.#assertEndpointAllowed !== undefined) {
            let redirectUrl: URL | undefined
            try {
              redirectUrl = new URL(location, this.#endpoint)
            } catch {
              redirectUrl = undefined
            }
            if (redirectUrl !== undefined) {
              invokeChatCompletionRequestControl(() => this.#assertEndpointAllowed!(redirectUrl))
            }
          }
          throw new ChatCompletionsError(
            'AI_REQUEST_FAILED',
            `The AI provider returned HTTP redirect ${response.status}; redirects are disabled for structured completions`,
            { httpStatus: response.status },
          )
        }
        const content = await readBoundedResponse(response, this.#maxResponseBytes)
        responseContents.set(response, content)
        let value: unknown
        try { value = JSON.parse(content) } catch { /* Only validated metadata reaches the ledger. */ }
        const outcome = openAIOutcome(response, value)
        lastUsage = outcome.usage
        settled = true
        settleChatCompletionUsage(input, attemptId, outcome)
        if (outcome.status !== 'unknown') invokeChatCompletionRequestControl(input.onRequestComplete)
        return response
      } catch (error) {
        if (!settled) {
          const abortDetails = resolveAbortDetails()
          settleChatCompletionUsage(input, attemptId, {
            status: attemptSignal.aborted && abortDetails.cancelled ? 'cancelled' : 'unknown',
            dispatch: 'unknown',
            usage: unknownModelTokenUsage,
          })
        }
        if (error instanceof ChatCompletionRequestControlError) throw error
        if (error instanceof ChatCompletionsError) throw error
        if (attemptSignal.aborted) {
          const abortDetails = resolveAbortDetails()
          throw new ChatCompletionsError(
            'AI_TIMEOUT',
            abortDetails.cancelled ? 'The AI provider request was cancelled' : 'The AI provider request timed out',
            { cause: error, cancelled: abortDetails.cancelled, abortReason: abortDetails.abortReason },
          )
        }
        throw new ChatCompletionsError(
          'AI_REQUEST_FAILED',
          error instanceof OutboundProxyError ? error.message : 'The AI provider request failed',
          { cause: error },
        )
      }
    }
    let response: Response | undefined
    let validationError: unknown
    try {
      const parseResponse = async (value: Response) => {
        if (!value.ok) {
          throw new ChatCompletionsError(
            'AI_REQUEST_FAILED',
            `The AI provider returned HTTP ${value.status}`,
            { httpStatus: value.status },
          )
        }
        const content = responseContents.get(value)!
        const parsedResponse = providerResponseSchema.parse(JSON.parse(content))
        lastFinishReason = parsedResponse.choices[0]?.finish_reason ?? null
        return parsedResponse
      }
      const structuredJsonContent = (path: string, parsed: z.infer<typeof providerResponseSchema>) => {
        const message = parsed.choices[0]!.message
        const candidates = [
          message.tool_calls?.find(
            call => call.function.name === input.schemaName,
          )?.function.arguments,
          typeof message.content === 'string' && message.content.length > 0
            ? message.content
            : undefined,
        ]
        for (const candidate of candidates) {
          if (candidate === undefined) continue
          const normalized = singleJsonCodeBlock(candidate) ?? candidate
          try {
            const value: unknown = JSON.parse(normalized)
            const verdict = input.validate?.(value, { attempt: attempts, maxAttempts })
            if (verdict === false) {
              lastValidationFeedback = undefined
              lastValidationIssues = [{ code: 'invalid_schema', path: '' }]
              validationError = new Error('The structured output did not match its schema')
              console.warn(`[ai-chat-completions] ${path} content failed schema validation (model ${input.model})`)
              continue
            }
            if (typeof verdict === 'object' && verdict !== null && !verdict.ok) {
              lastValidationFeedback = verdict.reason.trim().slice(0, 400) || undefined
              lastValidationIssues = verdict.issues?.map(issue => ({ code: issue.code, path: issue.path }))
                ?? [{ code: 'invalid_schema', path: '' }]
              validationError = new Error(lastValidationFeedback ?? 'The structured output did not match its schema')
              console.warn(`[ai-chat-completions] ${path} content failed domain validation (model ${input.model})`)
              continue
            }
            return normalized
          } catch (error) {
            validationError = error
            const category = error instanceof SyntaxError ? 'JSON syntax' : error instanceof StructuredOutputValidationError ? error.code : 'schema validation'
            console.warn(`[ai-chat-completions] ${path} content failed ${category} (model ${input.model})`)
            continue
          }
        }
        return undefined
      }
      let parsed: z.infer<typeof providerResponseSchema> | undefined
      let content: string | undefined
      let contentPath: string | undefined
      const initialMeta = buildCommonBody()
      const responseFormat = {
        type: 'json_schema' as const,
        json_schema: {
          name: input.schemaName,
          schema: input.jsonSchema,
          strict: true,
        },
      }
      // 同名结构升级后重新尝试严格输出。缓存不持有请求正文或完整 schema。
      const schemaKey = createHash('sha256').update(JSON.stringify([input.model, responseFormat])).digest('hex')
      if (!this.#rejectedSchemas.has(schemaKey)) {
        let meta = initialMeta
        response = await request({ ...meta.body, response_format: responseFormat }, meta)
        if (response.status === 400 && (meta.sentSuppressionReasoning || meta.sentMaxCompletionTokens)) {
          if (meta.sentSuppressionReasoning) rememberBounded(this.#rejectedReasoningModels, input.model)
          if (meta.sentMaxCompletionTokens) rememberBounded(this.#rejectedMaxCompletionTokensModels, input.model)
          invokeChatCompletionRequestControl(input.onSchemaRejected)
          attempts -= 1
          console.warn(`[ai-chat-completions] model ${input.model} rejected optional budget params with HTTP 400; retrying with compatible params`)
          meta = buildCommonBody()
          response = await request({ ...meta.body, response_format: responseFormat }, meta)
        }
        if (response.status === 400) {
          rememberBounded(this.#rejectedSchemas, schemaKey)
          // Capability rejection (HTTP 400 before inference) does not consume a structured-output attempt.
          invokeChatCompletionRequestControl(input.onSchemaRejected)
          attempts -= 1
          console.warn(`[ai-chat-completions] model ${input.model} rejected the JSON-schema request with HTTP 400 (schema ${input.schemaName}); skipping only this schema`)
        } else {
          parsed = await parseResponse(response)
          contentPath = 'JSON-schema request'
          content = structuredJsonContent(contentPath, parsed)
        }
      }
      if (content === undefined) {
        const meta = buildCommonBody()
        response = await request({
          ...meta.body,
          tool_choice: { type: 'function', function: { name: input.schemaName } },
          tools: [{
            type: 'function',
            function: {
              name: input.schemaName,
              description: 'Return the validated structured result.',
              parameters: input.jsonSchema,
            },
          }],
        }, meta)
        if (response.status === 400) {
          console.warn(`[ai-chat-completions] model ${input.model} rejected the required tool request with HTTP 400; falling back to prompt JSON`)
        } else {
          parsed = await parseResponse(response)
          contentPath = 'required tool request'
          content = structuredJsonContent(contentPath, parsed)
        }
      }
      if (content === undefined) {
        const meta = buildCommonBody()
        const messages = meta.body.messages
        response = await request({
          ...meta.body,
          messages: [{
            role: 'system',
            content: [
              messages[0]!.content,
              'Return exactly one JSON object matching this JSON Schema:',
              JSON.stringify(input.jsonSchema),
            ].join('\n'),
          }, messages[1]!],
        }, meta)
        parsed = await parseResponse(response)
        contentPath = 'prompt request'
        content = structuredJsonContent(contentPath, parsed)
      }
      if (content === undefined || parsed === undefined || contentPath === undefined) {
        throw validationError ?? new Error('The expected structured result was not returned')
      }
      console.info(`[ai-chat-completions] structured result via ${contentPath} (model ${parsed.model ?? input.model})`)
      emitTelemetry('succeeded')
      return {
        content,
        model: parsed.model ?? input.model,
      }
    } catch (error) {
      if (error instanceof ChatCompletionRequestControlError) {
        emitTelemetry('cancelled')
        throw error
      }
      if (error instanceof ChatCompletionsError) {
        if (error.code === 'AI_TIMEOUT') {
          emitTelemetry(
            error.abortReason === 'superseded'
              ? 'superseded'
              : error.abortReason === 'service-stop'
                ? 'service-stopped'
                : error.cancelled
                  ? 'cancelled'
                  : 'timeout',
          )
        } else if (error.code === 'AI_RESPONSE_INVALID') {
          emitTelemetry('invalid-output')
        } else {
          emitTelemetry('failed')
        }
        throw error
      }
      emitTelemetry('invalid-output')
      throw new ChatCompletionsError(
        'AI_RESPONSE_INVALID',
        'The AI provider returned an invalid response',
        {
          cause: error,
          ...(error instanceof z.ZodError
            ? {
                validationIssues: error.issues.map(issue => ({
                  code: issue.code,
                  path: issue.path.join('.'),
                })),
              }
            : error instanceof StructuredOutputValidationError ? { validationIssues: [{ code: error.code, path: error.path }] }
              : error instanceof SyntaxError ? { validationIssues: [{ code: 'invalid_json', path: '' }] }
              : lastValidationIssues ? { validationIssues: lastValidationIssues } : {}),
        },
      )
    }
  }
}
