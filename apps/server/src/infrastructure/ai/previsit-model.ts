import type { AssistantMessage, AssistantMessageEventStream, Context, Model, Usage } from '@earendil-works/pi-ai'
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import {
  unknownModelTokenUsage, type ModelTokenUsage, type ModelUsageContext, type ModelUsageOutcome,
} from '@clinmesh/contracts/model-usage'

export type PrevisitModelStep = {
  readonly context: Context
  readonly signal: AbortSignal
  readonly usageContext: ModelUsageContext
  readonly sessionId?: string | undefined
  readonly cacheRetention?: 'none' | 'short' | undefined
  readonly onText?: ((delta: string) => void) | undefined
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

export function mapAssistantUsageToModelTokenUsage(usage: Usage | undefined): ModelTokenUsage {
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

// A model step ends on either a complete tool request or a complete assistant response.
// Tool argument validation and execution belong to the caller's scoped registry.
export function runMeteredPrevisitStep(
  step: PrevisitModelStep,
  usage: PrevisitStructuredUsageRecorder,
  provider: string,
  model: string,
  start: (signal: AbortSignal, outcome: ModelUsageOutcome) => AssistantMessageEventStream,
): Promise<AssistantMessage> {
  return usage.run(step.usageContext.workspaceId, step.signal, async signal => {
    signal.throwIfAborted()
    const id = usage.begin({
      context: step.usageContext, feature: 'previsit_intake_assist', kind: 'initial', provider, model, outputLimit: null,
    })
    const outcome: ModelUsageOutcome = { status: 'failed', dispatch: 'dispatched', usage: unknownModelTokenUsage }
    try {
      for await (const event of start(signal, outcome)) {
        signal.throwIfAborted()
        if (event.type === 'text_delta') step.onText?.(event.delta)
        if (event.type !== 'done' && event.type !== 'error') continue
        const reply = event.type === 'done' ? event.message : event.error
        outcome.usage = mapAssistantUsageToModelTokenUsage(reply.usage)
        if (reply.model) outcome.actualModel = reply.model
        if (reply.stopReason === 'aborted') outcome.status = 'cancelled'
        if (reply.stopReason !== 'stop' && reply.stopReason !== 'toolUse') break
        outcome.status = 'succeeded'
        return reply
      }
    } catch {
      // The provider error may echo patient text, arguments or credentials.
      signal.throwIfAborted()
    } finally {
      if (signal.aborted) outcome.status = 'cancelled'
      usage.settle(id, outcome)
    }
    throw new Error('Previsit model step failed or incomplete')
  })
}

type ServerModelConfig = {
  readonly apiKey: string
  readonly baseUrl: string
  readonly timeoutMs: number
  readonly maxResponseBytes: number
}

export function inferPrevisitOpenAiCompat(
  baseUrl: string,
  modelId: string,
): Model<'openai-completions'>['compat'] | undefined {
  const lowerUrl = baseUrl.toLowerCase()
  if (
    lowerUrl.includes('openrouter.ai')
    || lowerUrl.includes('api.together.ai')
    || lowerUrl.includes('api.together.xyz')
    || lowerUrl.includes('api.z.ai')
    || lowerUrl.includes('open.bigmodel.cn')
    || lowerUrl.includes('deepseek.com')
  ) {
    return undefined
  }
  if (/(?:^|\/)(?:zhipu\/)?glm-(?:4\.[5-9]|5)/iu.test(modelId)) {
    return { thinkingFormat: 'zai' }
  }
  if (
    /(?:^|\/)(?:qwen\/)?(?:qwen3|qwen-flash|qwq)/iu.test(modelId)
    || ((lowerUrl.includes('dashscope.aliyuncs.com') || lowerUrl.includes('dashscope-intl.aliyuncs.com'))
      && /(?:^|\/)(?:qwen\/)?qwen-(?:plus|turbo)/iu.test(modelId))
  ) {
    return { thinkingFormat: 'qwen' }
  }
  if (/(?:^|\/)(?:deepseek\/)?deepseek-(?:r1|reasoner|v3\.[12])/iu.test(modelId)) {
    return { thinkingFormat: 'deepseek' }
  }
  return undefined
}

export function runServerPrevisitStep(
  ai: ServerModelConfig,
  modelId: string,
  step: PrevisitModelStep,
  usage: PrevisitStructuredUsageRecorder,
): Promise<AssistantMessage> {
  const compat = inferPrevisitOpenAiCompat(ai.baseUrl, modelId)
  const model: Model<'openai-completions'> = {
    api: 'openai-completions', provider: 'openai-compatible', baseUrl: ai.baseUrl,
    id: modelId, name: modelId, input: ['text'], reasoning: true,
    contextWindow: 128_000, maxTokens: 8192,
    cost: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
    ...(compat === undefined ? {} : { compat }),
  }
  return runMeteredPrevisitStep(step, usage, model.provider, modelId, (signal, outcome) =>
    streamSimple(model, normalizeContext(step.context), {
      apiKey: ai.apiKey, signal, timeoutMs: ai.timeoutMs, maxRetries: 0,
      cacheRetention: step.cacheRetention ?? 'short',
      ...(step.sessionId === undefined ? {} : { sessionId: step.sessionId }),
      fetch: async (url, init) => {
        signal.throwIfAborted()
        const response = await globalThis.fetch(url, { ...init, redirect: 'error' })
        outcome.httpStatus = response.status
        if (!response.body) return response
        let bytes = 0
        const bounded = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            bytes += chunk.byteLength
            if (bytes > ai.maxResponseBytes) throw new Error('Previsit model response too large')
            controller.enqueue(chunk)
          },
        }))
        return new Response(bounded, { status: response.status, headers: response.headers })
      },
    }))
}
