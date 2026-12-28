import { createHash } from 'node:crypto'
import { z } from 'zod'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { modelUsageOutcomeSchema, unknownModelTokenUsage, type ModelUsageContext, type ModelUsageOutcome, type ModelUsageUrgency } from '@clinmesh/contracts/model-usage'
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
  choices: z.array(z.object({ message: providerMessageSchema }).passthrough()).min(1),
  model: z.string().min(1).optional(),
}).passthrough()

export type ChatCompletionsErrorCode =
  | 'AI_AUTH_FAILED'
  | 'AI_REQUEST_FAILED'
  | 'AI_REQUEST_TOO_LARGE'
  | 'AI_RESPONSE_INVALID'
  | 'AI_RESPONSE_TOO_LARGE'
  | 'AI_TIMEOUT'

export class ChatCompletionsError extends Error {
  readonly code: ChatCompletionsErrorCode
  readonly cancelled: boolean
  readonly httpStatus: number | undefined
  readonly validationIssues: Array<{ code: string; path: string }> | undefined

  constructor(
    code: ChatCompletionsErrorCode,
    message: string,
    options?: ErrorOptions & {
      cancelled?: boolean
      httpStatus?: number
      validationIssues?: Array<{ code: string; path: string }>
    },
  ) {
    super(message, options)
    this.name = 'ChatCompletionsError'
    this.code = code
    this.cancelled = options?.cancelled === true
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
  onResponse?: () => void
  /** Provider-observed first text, excluding transport; absent when unavailable. */
  onFirstText?: (elapsedMs: number) => void
  jsonSchema: Record<string, unknown>
  model: string
  reasoningEffort?: 'medium'
  schemaName: string
  signal?: AbortSignal
  systemPrompt: string
  userPayload: unknown
  validate?: (value: unknown) => boolean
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
    const commonBody = {
      messages: [{ role: 'system', content: input.systemPrompt }, {
        role: 'user',
        content: JSON.stringify(input.userPayload),
      }],
      model: input.model,
      ...(input.reasoningEffort ? { reasoning_effort: input.reasoningEffort } : { temperature: 0 }),
    }
    const jsonSchemaBody = {
      ...commonBody,
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: input.schemaName,
          schema: input.jsonSchema,
          strict: true,
        },
      },
    }
    const timeoutSignal = AbortSignal.timeout(this.#timeoutMs)
    const signal = input.signal === undefined
      ? timeoutSignal
      : AbortSignal.any([input.signal, timeoutSignal])
    let attempts = 0
    const responseContents = new WeakMap<Response, string>()
    const request = async (payload: unknown): Promise<Response> => {
      invokeChatCompletionRequestControl(
        this.#assertEndpointAllowed === undefined
          ? undefined
          : () => this.#assertEndpointAllowed!(this.#endpoint),
      )
      if (attempts >= (input.maxAttempts ?? 3)) {
        throw new ChatCompletionsError('AI_RESPONSE_INVALID', 'The structured response attempt budget was exhausted', {
          validationIssues: [{ code: validationError instanceof SyntaxError ? 'invalid_json'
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
      if (signal.aborted) throw new ChatCompletionsError('AI_TIMEOUT', 'The AI provider request was cancelled or timed out', { cancelled: !!input.signal?.aborted })
      const attemptId = beginChatCompletionUsage(input, { provider: this.#endpoint.hostname, model: input.model,
        outputLimit: null, kind: attempts === 1 ? input.usageKind ?? 'initial' : 'format-repair',
        // The response byte guard cannot bound provider output or hidden reasoning tokens.
        reservationBoundary: { adapter: 'openai-chat', version: 'openai-chat-v1', inputTokens: null,
          outputTokens: null, reason: 'output-limit-unbounded' } })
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
          signal,
        })
        input.onResponse?.()
        if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
          await response.body?.cancel().catch(() => undefined)
          const outcome = openAIOutcome(response, undefined)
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
        settled = true
        settleChatCompletionUsage(input, attemptId, outcome)
        if (outcome.status !== 'unknown') invokeChatCompletionRequestControl(input.onRequestComplete)
        return response
      } catch (error) {
        if (!settled) settleChatCompletionUsage(input, attemptId, {
          status: input.signal?.aborted ? 'cancelled' : 'unknown', dispatch: 'unknown', usage: unknownModelTokenUsage,
        })
        if (error instanceof ChatCompletionRequestControlError) throw error
        if (error instanceof ChatCompletionsError) throw error
        if (signal.aborted) {
          throw new ChatCompletionsError('AI_TIMEOUT', 'The AI provider request timed out', {
            cause: error, cancelled: !!input.signal?.aborted,
          })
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
        return providerResponseSchema.parse(JSON.parse(content))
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
            if (input.validate?.(value) === false) {
              validationError = new Error('The structured output did not match its schema')
              console.warn(`[ai-chat-completions] ${path} content failed schema validation (model ${input.model})`)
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
      // 同名结构升级后重新尝试严格输出。缓存不持有请求正文或完整 schema。
      const schemaKey = createHash('sha256').update(JSON.stringify([input.model, jsonSchemaBody.response_format])).digest('hex')
      if (!this.#rejectedSchemas.has(schemaKey)) {
        response = await request(jsonSchemaBody)
        if (response.status === 400) {
          this.#rejectedSchemas.add(schemaKey)
          if (this.#rejectedSchemas.size > 256) this.#rejectedSchemas.delete(this.#rejectedSchemas.values().next().value!)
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
        response = await request({
          ...commonBody,
          tool_choice: { type: 'function', function: { name: input.schemaName } },
          tools: [{
            type: 'function',
            function: {
              name: input.schemaName,
              description: 'Return the validated structured result.',
              parameters: input.jsonSchema,
            },
          }],
        })
        if (response.status === 400) {
          console.warn(`[ai-chat-completions] model ${input.model} rejected the required tool request with HTTP 400; falling back to prompt JSON`)
        } else {
          parsed = await parseResponse(response)
          contentPath = 'required tool request'
          content = structuredJsonContent(contentPath, parsed)
        }
      }
      if (content === undefined) {
        response = await request({
          ...commonBody,
          messages: [{
            role: 'system',
            content: [
              input.systemPrompt,
              'Return exactly one JSON object matching this JSON Schema:',
              JSON.stringify(input.jsonSchema),
            ].join('\n'),
          }, {
            role: 'user',
            content: JSON.stringify(input.userPayload),
          }],
        })
        parsed = await parseResponse(response)
        contentPath = 'prompt request'
        content = structuredJsonContent(contentPath, parsed)
      }
      if (content === undefined || parsed === undefined || contentPath === undefined) {
        throw validationError ?? new Error('The expected structured result was not returned')
      }
      console.info(`[ai-chat-completions] structured result via ${contentPath} (model ${parsed.model ?? input.model})`)
      return {
        content,
        model: parsed.model ?? input.model,
      }
    } catch (error) {
      if (error instanceof ChatCompletionRequestControlError) throw error
      if (error instanceof ChatCompletionsError) throw error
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
              : error instanceof SyntaxError ? { validationIssues: [{ code: 'invalid_json', path: '' }] } : {}),
        },
      )
    }
  }
}
