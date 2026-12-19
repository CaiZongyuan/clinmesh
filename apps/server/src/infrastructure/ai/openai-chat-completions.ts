import { z } from 'zod'
import { createParser } from 'eventsource-parser'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { modelUsageOutcomeSchema, unknownModelTokenUsage, type ModelUsageContext, type ModelUsageOutcome } from '@clinmesh/contracts/model-usage'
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
  readonly httpStatus: number | undefined
  readonly validationIssues: Array<{ code: string; path: string }> | undefined

  constructor(
    code: ChatCompletionsErrorCode,
    message: string,
    options?: ErrorOptions & {
      httpStatus?: number
      validationIssues?: Array<{ code: string; path: string }>
    },
  ) {
    super(message, options)
    this.name = 'ChatCompletionsError'
    this.code = code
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
export function beginChatCompletionUsage(input: Pick<JsonChatCompletionInput, 'usageContext' | 'usageRecorder' | 'onBeforeRequest' | 'onBeforeUsageRequest' | 'schemaName' | 'hasManualRetryAuthorization'>,
  metadata: Omit<Parameters<ModelUsageRecorder['begin']>[0], 'context' | 'feature' | 'hasManualRetryAuthorization'>): string | undefined {
  try {
    const reserve = () => { input.onBeforeUsageRequest?.({ kind: metadata.kind }); input.onBeforeRequest?.() }
    if (input.usageRecorder === undefined) { reserve(); return undefined }
    if (input.usageContext === undefined) throw new Error('Trusted model usage context is required')
    return input.usageRecorder.begin({ ...metadata, context: input.usageContext, feature: input.schemaName,
      ...(input.hasManualRetryAuthorization === undefined ? {} : { hasManualRetryAuthorization: input.hasManualRetryAuthorization }) }, reserve)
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
export function openAIOutcome(response: Response, value: unknown): ModelUsageOutcome {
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
  /** Server-owned one-use authorization; never supplied by a model or HTTP body. */
  hasManualRetryAuthorization?: () => boolean
  /** Synchronous, atomic reservation immediately before each actual completion fetch. */
  onBeforeRequest?: () => void
  /** Owning task recovery keeps its original attempt envelope in the same admission transaction. */
  onBeforeUsageRequest?: (metadata: { kind: 'initial' | 'format-repair' | 'rate-limit-retry' }) => void
  /** A complete transport outcome arrived and its usage settlement committed, when accounting is enabled. */
  onRequestComplete?: () => void
  onAttempt?: (attempt: { started: number; ended: number; usage: ModelUsageOutcome['usage'] }) => void
  maxAttempts?: 1 | 2
  /** Serialized request limit, including schema and every format-repair prompt. */
  maxInputBytes?: number
  onResponse?: () => void
  /** Provider-observed first text, excluding transport; absent when unavailable. */
  onFirstText?: (elapsedMs: number) => void
  /** JSON text only. A null delta invalidates the previous attempt. */
  onTextDelta?: (delta: string | null) => void
  jsonSchema: Record<string, unknown>
  model: string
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

async function* boundedChunks(response: Response, maximumBytes: number) {
  const tooLarge = () => new ChatCompletionsError(
    'AI_RESPONSE_TOO_LARGE',
    'The AI provider response exceeds the configured size limit',
  )
  if (Number(response.headers.get('content-length')) > maximumBytes) {
    await response.body?.cancel()
    throw tooLarge()
  }
  if (!response.body) return
  const reader = response.body.getReader()
  let size = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) return
      size += next.value.byteLength
      if (size > maximumBytes) throw tooLarge()
      yield next.value
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

export async function readBoundedResponse(response: Response, maximumBytes: number): Promise<string> {
  const decoder = new TextDecoder()
  let text = ''
  for await (const bytes of boundedChunks(response, maximumBytes)) text += decoder.decode(bytes, { stream: true })
  return text + decoder.decode()
}

const completionChunkSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  usage: z.unknown().optional(),
  choices: z.array(z.object({
    index: z.int().nonnegative().default(0),
    delta: z.object({ content: z.string().nullish() }),
    finish_reason: z.string().nullish(),
  })),
})

async function readStructuredStream(response: Response, limit: number, onText: (text: string) => void) {
  const invalid = () => new ChatCompletionsError('AI_RESPONSE_INVALID', 'Invalid or incomplete AI response stream')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let content = ''
  let id: string | undefined
  let model: string | undefined
  let usage: unknown
  let finish: string | undefined
  let done = false
  const parser = createParser({
    onEvent({ data }) {
      if (done) throw invalid()
      if (data === '[DONE]') {
        done = true
        return
      }
      const chunk = completionChunkSchema.parse(JSON.parse(data))
      id ??= chunk.id
      model ??= chunk.model
      usage = chunk.usage ?? usage
      for (const choice of chunk.choices) {
        if (choice.index !== 0) continue
        if (finish) throw invalid()
        if (choice.delta.content) {
          content += choice.delta.content
          onText(choice.delta.content)
        }
        if (choice.finish_reason) finish = choice.finish_reason
      }
    },
  })
  for await (const bytes of boundedChunks(response, limit)) {
    parser.feed(decoder.decode(bytes, { stream: true }))
    if (done) break
  }
  if (!finish || !done) throw invalid()
  return { finish, content: JSON.stringify({ id, model, usage, choices: [{ message: { content } }] }) }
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
  readonly #endpoint: URL
  readonly #fetch: CompletionFetch
  readonly #jsonSchemaRejectedModels = new Set<string>()
  readonly #maxRequestBytes: number
  readonly #maxResponseBytes: number
  readonly #timeoutMs: number

  constructor(options: {
    apiKey: string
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
      temperature: 0,
      ...(input.schemaName === 'previsit_intake_assist'
        && input.usageContext?.stage === 'previsit'
        && input.model === 'zhipu/glm-5.3-flash'
        ? { thinking: { type: 'disabled' } }
        : {}),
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
    const request = async (payload: unknown, onDelta?: (delta: string | null) => void): Promise<Response> => {
      if (attempts >= (input.maxAttempts ?? 3)) {
        throw new ChatCompletionsError('AI_RESPONSE_INVALID', 'The structured response attempt budget was exhausted')
      }
      attempts += 1
      if (attempts > 1) input.onTextDelta?.(null)
      const body = JSON.stringify(payload)
      if (Buffer.byteLength(body) > Math.min(this.#maxRequestBytes, input.maxInputBytes ?? Infinity)) {
        throw new ChatCompletionsError(
          'AI_REQUEST_TOO_LARGE',
          'The AI request exceeds the configured size limit',
        )
      }
      if (signal.aborted) throw new ChatCompletionsError('AI_TIMEOUT', 'The AI provider request was cancelled or timed out')
      const attemptId = beginChatCompletionUsage(input, { provider: this.#endpoint.hostname, model: input.model,
        outputLimit: null, kind: attempts === 1 ? input.usageKind ?? 'initial' : 'format-repair',
        // The response byte guard cannot bound provider output or hidden reasoning tokens.
        reservationBoundary: { adapter: 'openai-chat', version: 'openai-chat-v1', inputTokens: null,
          outputTokens: null, reason: 'output-limit-unbounded' } })
      const started = Date.now()
      let usage = unknownModelTokenUsage
      let settled = false
      try {
        const response = await this.#fetch(this.#endpoint, {
          body,
          headers: {
            accept: onDelta ? 'text/event-stream, application/json' : 'application/json',
            authorization: `Bearer ${this.#apiKey}`,
            'content-type': 'application/json',
          },
          method: 'POST',
          signal,
        })
        input.onResponse?.()
        const streamed = onDelta && response.ok && response.headers.get('content-type')?.startsWith('text/event-stream')
          ? await readStructuredStream(response, this.#maxResponseBytes, onDelta)
          : undefined
        const content = streamed?.content ?? await readBoundedResponse(response, this.#maxResponseBytes)
        responseContents.set(response, content)
        let value: unknown
        try { value = JSON.parse(content) } catch { /* Only validated metadata reaches the ledger. */ }
        const outcome = openAIOutcome(response, value)
        usage = outcome.usage
        const incomplete = streamed && streamed.finish !== 'stop'
        settled = true
        settleChatCompletionUsage(input, attemptId, incomplete ? { ...outcome, status: 'failed' } : outcome)
        if (outcome.status !== 'unknown') invokeChatCompletionRequestControl(input.onRequestComplete)
        if (incomplete) throw new ChatCompletionsError('AI_RESPONSE_INVALID', 'Incomplete AI response')
        return response
      } catch (error) {
        if (!settled) settleChatCompletionUsage(input, attemptId, {
          status: input.signal?.aborted ? 'cancelled' : 'unknown', dispatch: 'unknown', usage: unknownModelTokenUsage,
        })
        if (error instanceof ChatCompletionRequestControlError) throw error
        if (error instanceof ChatCompletionsError) throw error
        if (signal.aborted) {
          throw new ChatCompletionsError('AI_TIMEOUT', 'The AI provider request timed out', {
            cause: error,
          })
        }
        throw new ChatCompletionsError('AI_REQUEST_FAILED', 'The AI provider request failed', {
          cause: error,
        })
      } finally {
        input.onAttempt?.({ started, ended: Date.now(), usage })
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
      if (this.#jsonSchemaRejectedModels.has(input.model)) {
        // 该模型此前对 JSON-schema 请求返回 400，确定性失败不再重付学费。
      } else {
        response = input.onTextDelta
          ? await request({ ...jsonSchemaBody, stream: true, stream_options: { include_usage: true } }, input.onTextDelta)
          : await request(jsonSchemaBody)
        // Some gateways support strict schema but reject stream_options. Use the existing retry budget.
        if (input.onTextDelta && (response.status === 400 || response.status === 422)
          && /\bstream(?:ing|_options)?\b/iu.test(responseContents.get(response) ?? '')) {
          response = await request(jsonSchemaBody)
        }
        if (response.status === 400) {
          if (!input.onTextDelta) {
            this.#jsonSchemaRejectedModels.add(input.model)
            console.warn(`[ai-chat-completions] model ${input.model} rejected the JSON-schema request with HTTP 400; skipping it for future calls`)
          }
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
        parsed = await parseResponse(response)
        contentPath = 'required tool request'
        content = structuredJsonContent(contentPath, parsed)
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
