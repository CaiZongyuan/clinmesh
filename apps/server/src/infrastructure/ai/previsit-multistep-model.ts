import type { JsonValue } from '@earendil-works/chord/json'
import type {
  AssistantMessage,
  AssistantMessageEventStream,
  Context,
  FetchFunction,
  Message,
  Model,
  SimpleStreamOptions,
  TranscriptContext,
  Usage,
} from '@earendil-works/pi-ai'
import { streamSimple as streamAnthropicSimple } from '@earendil-works/pi-ai/api/anthropic-messages'
import { streamSimple as streamGoogleSimple } from '@earendil-works/pi-ai/api/google-generative-ai'
import { streamSimple as streamOpenAiSimple } from '@earendil-works/pi-ai/api/openai-completions'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import {
  unknownModelTokenUsage,
  type ModelTokenUsage,
  type ModelUsageContext,
  type ModelUsageOutcome,
} from '@clinmesh/contracts/model-usage'
import type {
  PrevisitPatientBinding,
  PrevisitMultiStepMessage,
  PrevisitMultiStepProvider,
  PrevisitMultiStepStepInput,
  PrevisitMultiStepStepResult,
  PrevisitMultiStepToolCall,
  PrevisitMultiStepUsage,
  PrevisitRuntimeLlmTarget,
} from '../../kernel/index.ts'
import { GLM_THINKING_MODEL_PATTERN } from './openai-chat-completions.ts'

export interface PrevisitUsageRecorder {
  run<T>(workspaceId: string, signal: AbortSignal | undefined, execute: (signal: AbortSignal) => Promise<T>): Promise<T>
  begin(input: {
    context: ModelUsageContext
    feature: 'previsit_intake' | 'previsit_patient'
    kind: 'initial'
    provider: string
    model: string
    outputLimit: number | null
  }): string
  settle(attemptId: string, outcome: ModelUsageOutcome): void
}

export interface CreatePrevisitMultiStepRuntimeProviderDeps {
  readonly resolveTarget: (workspaceId: string) => PrevisitRuntimeLlmTarget | undefined
  readonly usage: PrevisitUsageRecorder
  readonly fetchImpl?: FetchFunction | undefined
  readonly resolveFetch?: ((target: Extract<PrevisitRuntimeLlmTarget, { mode: 'live' }>) => FetchFunction) | undefined
}

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

const MOCK_FOLLOWUP_REPLY = '您刚才提到的情况我已经记下来。为了方便医生判断病程，想先确认一下——这种不舒服大概持续多长时间了？您可以直接点下面最接近的一项，记不清也没关系。'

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
  if (GLM_THINKING_MODEL_PATTERN.test(modelId)) {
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

export function mapPiUsageToModelTokenUsage(usage: Usage | undefined): ModelTokenUsage {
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

function mapPiUsageToStepUsage(usage: Usage | undefined): PrevisitMultiStepUsage | undefined {
  if (usage === undefined) return undefined
  const inputTokens = (Number.isSafeInteger(usage.input) && usage.input >= 0 ? usage.input : 0)
    + (Number.isSafeInteger(usage.cacheRead) && usage.cacheRead >= 0 ? usage.cacheRead : 0)
    + (Number.isSafeInteger(usage.cacheWrite) && usage.cacheWrite >= 0 ? usage.cacheWrite : 0)
  const outputTokens = Number.isSafeInteger(usage.output) && usage.output >= 0 ? usage.output : 0
  const totalTokens = Number.isSafeInteger(usage.totalTokens) && usage.totalTokens > 0
    ? usage.totalTokens
    : inputTokens + outputTokens
  if (totalTokens === 0) return undefined
  return { inputTokens, outputTokens, totalTokens }
}

function normalizeToolArguments(raw: unknown): Record<string, JsonValue> {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    try {
      const roundTripped: unknown = JSON.parse(JSON.stringify(raw))
      if (roundTripped !== null && typeof roundTripped === 'object' && !Array.isArray(roundTripped)) {
        return roundTripped as Record<string, JsonValue>
      }
    } catch {
      return {}
    }
  }
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, JsonValue>
      }
    } catch {
      return {}
    }
  }
  return {}
}

function toPiMessages(
  messages: readonly PrevisitMultiStepMessage[],
  api: Model<any>['api'],
  provider: string,
  modelId: string,
): Message[] {
  const baseTime = Date.now()
  return messages.map((msg, idx): Message => {
    if (msg.role === 'user') {
      return { role: 'user', timestamp: baseTime + idx, content: msg.content }
    }
    if (msg.role === 'toolResult') {
      return {
        role: 'toolResult',
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        isError: msg.isError,
        timestamp: baseTime + idx,
        content: [{ type: 'text', text: msg.content }],
      }
    }
    const content: AssistantMessage['content'] = []
    if (msg.text) {
      content.push({ type: 'text', text: msg.text })
    }
    for (const call of msg.toolCalls) {
      content.push({
        type: 'toolCall',
        id: call.id,
        name: call.name,
        arguments: normalizeToolArguments(call.arguments),
      })
    }
    return {
      role: 'assistant',
      api,
      provider,
      model: modelId,
      usage: ZERO_USAGE,
      stopReason: msg.toolCalls.length > 0 ? 'toolUse' : 'stop',
      timestamp: baseTime + idx,
      content,
    }
  })
}

export function buildPrevisitRuntimeModel(
  target: Extract<PrevisitRuntimeLlmTarget, { mode: 'live' }>,
  inputModes: readonly ('text' | 'image')[],
  maxTokens: number,
  contextWindow: number,
): {
  readonly model: Model<any>
  readonly stream: (model: Model<any>, context: TranscriptContext, options: SimpleStreamOptions) => AssistantMessageEventStream
} {
  if (target.provider === 'anthropic') {
    const model: Model<'anthropic-messages'> = {
      api: 'anthropic-messages',
      provider: 'anthropic',
      baseUrl: target.baseUrl ?? 'https://api.anthropic.com',
      id: target.modelId,
      name: target.modelId,
      input: [...inputModes],
      reasoning: false,
      contextWindow,
      maxTokens,
      cost: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
    }
    return {
      model,
      stream: (m, ctx, opts) => streamAnthropicSimple(m as Model<'anthropic-messages'>, ctx, opts),
    }
  }
  if (target.provider === 'gemini') {
    const model: Model<'google-generative-ai'> = {
      api: 'google-generative-ai',
      provider: 'google',
      baseUrl: target.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta',
      id: target.modelId,
      name: target.modelId,
      input: [...inputModes],
      reasoning: false,
      contextWindow,
      maxTokens,
      cost: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
    }
    return {
      model,
      stream: (m, ctx, opts) => streamGoogleSimple(m as Model<'google-generative-ai'>, ctx, opts),
    }
  }
  const baseUrl = target.baseUrl ?? 'https://api.openai.com/v1'
  const compat = inferPrevisitOpenAiCompat(baseUrl, target.modelId)
  const model: Model<'openai-completions'> = {
    api: 'openai-completions',
    provider: 'openai-compatible',
    baseUrl,
    id: target.modelId,
    name: target.modelId,
    input: [...inputModes],
    reasoning: false,
    contextWindow,
    maxTokens,
    cost: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
    ...(compat === undefined ? {} : { compat }),
  }
  return {
    model,
    stream: (m, ctx, opts) => streamOpenAiSimple(m as Model<'openai-completions'>, ctx, opts),
  }
}

function mapStopReason(reason: AssistantMessage['stopReason']): PrevisitMultiStepStepResult['stopReason'] {
  switch (reason) {
    case 'stop':
      return 'stop'
    case 'toolUse':
      return 'toolUse'
    case 'length':
      return 'length'
    case 'aborted':
      return 'aborted'
    default:
      return 'error'
  }
}

function runMockStep(
  input: PrevisitMultiStepStepInput,
  modelId: string,
): PrevisitMultiStepStepResult {
  if (input.signal.aborted) {
    return { model: modelId, provider: 'mock', text: '', toolCalls: [], stopReason: 'aborted' }
  }
  if (input.tools.length > 0) {
    const preferred = input.tools.find(tool => tool.name === 'ask_single_choice')
      ?? input.tools.find(tool => tool.name === 'ask_free_text')
      ?? input.tools.find(tool => tool.terminal === true)
      ?? input.tools[0]!
    if (preferred.name === 'submit_previsit_summary') {
      // 受控模拟只复用演练中明确提供的主诉片段，未知场景保留原文。
      const source = input.messages.find(message => message.role === 'user')?.content ?? ''
      const quote = ['胸口发紧', '胸口发闷'].find(item => source.includes(item))
      const facts = quote ? [{ concept: 'symptom.chest-discomfort', status: 'present', quote }] : []
      return {
        model: modelId, provider: 'mock', text: '', stopReason: 'toolUse',
        toolCalls: [{ id: 'mock-summary', name: preferred.name, arguments: { facts } }],
      }
    }
    return {
      model: modelId,
      provider: 'mock',
      text: '',
      toolCalls: [
        {
          id: `mock-call-${input.stepIndex}`,
          name: preferred.name,
          arguments: preferred.name === 'ask_single_choice'
            ? {
                topic: 'mock.symptom.duration',
                title: '持续时间',
                options: [
                  { label: '不到1天' },
                  { label: '2～3天' },
                  { label: '一周以上' },
                  { label: '说不清', role: 'unknown' },
                ],
              }
            : preferred.name === 'ask_free_text'
              ? { topic: 'mock.followup' }
              : {},
        },
      ],
      stopReason: 'toolUse',
      usage: { inputTokens: 12, outputTokens: 18, totalTokens: 30 },
    }
  }
  input.onTextDelta?.(MOCK_FOLLOWUP_REPLY)
  return {
    model: modelId,
    provider: 'mock',
    text: MOCK_FOLLOWUP_REPLY,
    toolCalls: [],
    stopReason: 'stop',
    usage: { inputTokens: 16, outputTokens: 24, totalTokens: 40 },
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function createPrevisitMultiStepRuntimeProvider(
  deps: CreatePrevisitMultiStepRuntimeProviderDeps,
  patient?: Pick<Parameters<PrevisitPatientBinding['execute']>[0], 'usageContext' | 'validate'>,
): PrevisitMultiStepProvider {
  const fetchBase = deps.fetchImpl ?? globalThis.fetch
  return {
    isRuntimeAdapter: true,
    supportsUsageAccounting: true,
    isAvailable: workspaceId => deps.resolveTarget(workspaceId) !== undefined,
    async runStep(input: PrevisitMultiStepStepInput): Promise<PrevisitMultiStepStepResult> {
      const workspaceId = input.workspaceId ?? 'workspace-demo'
      const target = deps.resolveTarget(workspaceId)
      if (!target) {
        return { text: '', toolCalls: [], stopReason: 'error' }
      }
      if (target.mode === 'mock') {
        return runMockStep(input, target.modelId)
      }

      const epoch = input.epoch ?? 'epoch-1'
      const taskId = input.requestId ?? `previsit:${input.sessionId ?? 'unknown'}:${input.stepIndex}`
      const usageContext: ModelUsageContext = patient?.usageContext ?? {
        workspaceId,
        epoch,
        actorId: 'actor-previsit-intake-system',
        taskId,
        stage: 'previsit',
        trigger: 'automatic',
        sources: [{ kind: 'turn', id: taskId, relationship: 'trigger' }],
      }
      const { model, stream } = buildPrevisitRuntimeModel(target, ['text'], 2_048, 128_000)
      const piTools = input.tools.length > 0
        ? input.tools.map(tool => ({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters as Context['tools'] extends readonly (infer T)[] ? T extends { parameters: infer P } ? P : never : never,
          }))
        : undefined
      const piContext: Context = {
        systemPrompt: input.instructions,
        messages: toPiMessages(input.messages, model.api, target.provider, target.modelId),
        ...(piTools ? { tools: piTools } : {}),
      }

      return deps.usage.run(workspaceId, input.signal, async controlledSignal => {
        controlledSignal.throwIfAborted()
        const attemptId = deps.usage.begin({
          context: usageContext,
          feature: patient ? 'previsit_patient' : 'previsit_intake',
          kind: 'initial',
          provider: target.provider,
          model: target.modelId,
          outputLimit: 2_048,
        })
        const outcome: ModelUsageOutcome = {
          status: 'failed',
          dispatch: 'dispatched',
          usage: unknownModelTokenUsage,
        }
        try {
          const eventStream = stream(model, normalizeContext(piContext), {
            apiKey: target.apiKey,
            signal: controlledSignal,
            timeoutMs: target.timeoutMs,
            maxRetries: 0,
            cacheRetention: 'short',
            ...(input.sessionId ? { sessionId: `previsit:${input.sessionId}` } : {}),
            ...(target.provider === 'openai-compatible' && GLM_THINKING_MODEL_PATTERN.test(target.modelId)
              ? {
                  onPayload: (payload: unknown) => (
                    isObjectRecord(payload)
                      ? { ...payload, thinking: { type: 'disabled' } }
                      : payload
                  ),
                }
              : {}),
            fetch: async (url, init) => {
              controlledSignal.throwIfAborted()
              const activeFetch = deps.resolveFetch?.(target) ?? fetchBase
              const response = await activeFetch(url, { ...init, redirect: 'error' })
              outcome.httpStatus = response.status
              return response
            },
          })

          let terminalMessage: AssistantMessage | undefined
          for await (const event of eventStream) {
            controlledSignal.throwIfAborted()
            if (event.type === 'text_delta') {
              input.onTextDelta?.(event.delta)
            } else if (event.type === 'done') {
              terminalMessage = event.message
            } else if (event.type === 'error') {
              terminalMessage = event.error
            }
          }
          if (!terminalMessage) {
            return { model: target.modelId, provider: target.provider, text: '', toolCalls: [], stopReason: 'error' }
          }
          outcome.usage = mapPiUsageToModelTokenUsage(terminalMessage.usage)
          if (terminalMessage.model) outcome.actualModel = terminalMessage.model
          const stopReason = mapStopReason(terminalMessage.stopReason)
          if (stopReason === 'aborted') {
            outcome.status = 'cancelled'
          } else if (stopReason === 'stop' || stopReason === 'toolUse') {
            outcome.status = 'succeeded'
          } else {
            outcome.status = 'failed'
          }

          const text = terminalMessage.content
            .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
            .map(block => block.text)
            .join('')
          const toolCalls: PrevisitMultiStepToolCall[] = terminalMessage.content
            .filter((block): block is Extract<AssistantMessage['content'][number], { type: 'toolCall' }> => block.type === 'toolCall')
            .map(block => ({
              id: block.id,
              name: block.name,
              arguments: block.arguments,
              ...(typeof block.argumentsError === 'string' ? { argumentsError: block.argumentsError } : {}),
            }))
          if (patient) {
            const [call] = toolCalls
            const isResult = stopReason === 'toolUse' && toolCalls.length === 1 && call?.name === 'submit_result' && !call.argumentsError
            const value: unknown = isResult ? call.arguments : stopReason === 'stop' && !call ? JSON.parse(text) : undefined
            if (value === undefined) throw new Error('无有效患者输出')
            const verdict = patient.validate(value)
            if (verdict === false || (typeof verdict === 'object' && !verdict.ok)) throw new Error('患者输出未通过校验')
            return { model: target.modelId, provider: target.provider, text: JSON.stringify(value), toolCalls: [], stopReason: 'stop' }
          }
          const stepUsage = mapPiUsageToStepUsage(terminalMessage.usage)

          return {
            model: terminalMessage.model || target.modelId,
            provider: target.provider,
            text,
            toolCalls,
            stopReason,
            ...(stepUsage ? { usage: stepUsage } : {}),
          }
        } catch {
          if (controlledSignal.aborted) {
            outcome.status = 'cancelled'
            return { model: target.modelId, provider: target.provider, text: '', toolCalls: [], stopReason: 'aborted' }
          }
          outcome.status = 'failed'
          return { model: target.modelId, provider: target.provider, text: '', toolCalls: [], stopReason: 'error' }
        } finally {
          if (controlledSignal.aborted) outcome.status = 'cancelled'
          deps.usage.settle(attemptId, outcome)
        }
      })
    },
  }
}

export function bindCustomPrevisitPatient(
  target: PrevisitRuntimeLlmTarget,
  deps: Omit<CreatePrevisitMultiStepRuntimeProviderDeps, 'resolveTarget'>,
): PrevisitPatientBinding {
  return {
    model: target.modelId,
    async execute(input) {
      input.signal.throwIfAborted()
      if (target.mode === 'mock') {
        return JSON.stringify(input.phase === 'review'
          ? { verdict: 'supported' } : { reply: '这个我没注意到。', done: true })
      }
      const provider = createPrevisitMultiStepRuntimeProvider({
        ...deps, resolveTarget: () => target,
      }, input)
      const result = await provider.runStep({
        workspaceId: input.usageContext.workspaceId, stepIndex: 1, signal: input.signal,
        instructions: input.systemPrompt + '\n请用 submit_result 工具提交结果。',
        messages: [{ role: 'user', content: JSON.stringify(input.userPayload) }],
        tools: [{ name: 'submit_result', description: '提交结构化结果', parameters: input.jsonSchema }],
      })
      input.signal.throwIfAborted()
      if (result.stopReason === 'stop') return result.text
      throw new Error('预问诊患者模型未返回有效结果')
    },
  }
}
