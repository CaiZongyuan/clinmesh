import { defineDoc, defineExtension, defineTool, ProviderDoc, type Conversation, type ConversationId, type Harness } from '@earendil-works/pi-durable'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { z } from 'zod'
import type {
  KernelModelExecutionPort,
  PrevisitMultiStepMessage,
  PrevisitMultiStepProvider,
  PrevisitMultiStepToolExecutionResult,
  PrevisitMultiStepTurnInput,
  PrevisitMultiStepTurnOutcome,
  PrevisitMultiStepUsage,
} from '../../../kernel/index.ts'
import { LLM_RUNTIME_HEADERS } from '@clinmesh/contracts/llm-runtime'
import { ChatCompletionsError, classifyAbortReason } from '../../../infrastructure/ai/openai-chat-completions.ts'
import type { ClinMeshProviderRegistry } from '../../../infrastructure/agents/byok-provider-resolver.ts'

const index = defineDoc<{ tasks: Record<string, ConversationId> }>({
  kind: 'clinmesh.previsit_index', version: 1, scope: 'session', initial: () => ({ tasks: {} }), checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
})

export type PrevisitMultiStepTraceToolResult = {
  toolName: string
  ok: boolean
  summary: string
}

export type PrevisitMultiStepTraceEntry = {
  requestId: string
  status: PrevisitMultiStepTurnOutcome['status']
  stepsUsed: number
  toolCallsUsed: number
  skills: string[]
  toolsUsed: string[]
  model: string | null
  provider: string | null
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  reason: string | null
  at: string
  durationMs?: number | null
  toolResults?: PrevisitMultiStepTraceToolResult[]
  authorizedContextSummary?: string | null
  patientText?: string | null
  assistantReply?: string | null
}

let previsitTraceWriteFailureHook: (() => Error | null) | null = null

export function setPrevisitTraceWriteFailureForTest(hook: (() => Error | null) | null): void {
  previsitTraceWriteFailureHook = hook
}

function stripReasoningTags(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/giu, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/giu, '')
    .trim()
}

function sanitizeTraceSummary(raw: string, maxLen = 240): string {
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

const tracePayloadMetaSchema = z.object({
  text: z.string().optional(),
  registration: z.object({
    department: z.string().optional(),
    visitDate: z.string().optional(),
  }).optional(),
  records: z.array(z.unknown()).optional(),
  materialExcerpts: z.array(z.unknown()).optional(),
})

function extractTracePayloadMeta(rawPayload: string): {
  patientText: string | null
  authorizedContextSummary: string | null
} {
  try {
    const parsedResult = tracePayloadMetaSchema.safeParse(JSON.parse(rawPayload))
    if (!parsedResult.success) return { patientText: null, authorizedContextSummary: null }
    const parsed = parsedResult.data
    const patientText = parsed.text && parsed.text.trim().length > 0
      ? sanitizeTraceSummary(parsed.text, 400)
      : null
    const parts: string[] = []
    if (parsed.registration) {
      const { department: dep, visitDate } = parsed.registration
      if (dep || visitDate) parts.push([dep, visitDate].filter(Boolean).join(' · '))
    }
    if (parsed.records) {
      parts.push(`records:${parsed.records.length}`)
    }
    if (parsed.materialExcerpts && parsed.materialExcerpts.length > 0) {
      parts.push(`materials:${parsed.materialExcerpts.length}`)
    }
    return {
      patientText,
      authorizedContextSummary: parts.length > 0 ? sanitizeTraceSummary(parts.join(' | '), 240) : null,
    }
  } catch {
    return { patientText: null, authorizedContextSummary: null }
  }
}

function summarizeToolResult(result: unknown): string {
  try {
    const text = typeof result === 'string' ? result : JSON.stringify(result)
    return sanitizeTraceSummary(text ?? '', 200)
  } catch {
    return 'unavailable'
  }
}

export async function readPrevisitMultiStepTrace(
  harness: Harness,
  taskKey: string,
): Promise<readonly PrevisitMultiStepTraceEntry[]> {
  const ctx = BACKGROUND_CONTEXT
  const conversationId = (await harness.snapshot(index, ctx))?.tasks[taskKey]
  if (conversationId === undefined) return []
  const doc = await harness.snapshot(previsitMultiStepTraceDoc, conversationId, ctx)
  return doc?.turns ? structuredClone(doc.turns) : []
}

const previsitMultiStepTraceDoc = defineDoc<{ turns: PrevisitMultiStepTraceEntry[] }>({
  kind: 'clinmesh.previsit_multistep_trace',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'current',
  initial: () => ({ turns: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
})

// 单次工具调用把本轮事实与回复作为一个候选批次交还给患者命令。工具自身没有数据库写权限。
const resultTool = (name: string, description: string) => defineTool({
  name, description,
  callers: ['model'],
  parameters: { type: 'object', properties: { result: { type: 'string' } }, required: ['result'], additionalProperties: false } as const,
  execute: async args => ({
    output: [{ type: 'text', text: z.strictObject({ result: z.string() }).parse(args).result }],
    control: { terminate: true },
  }),
})
const draft = resultTool('submit_ambient_draft', '提交带逐字段出处的门诊病历待确认建议')
const consultationFacts = resultTool('submit_consultation_facts', '提交逐项引用患者原话的诊中事实与更正')
export const ambientExtension = defineExtension({ name: 'clinmesh-ambient', tools: [draft, consultationFacts] })
const submit = resultTool('submit_previsit_turn', '提交当前任务的患者原话事实、更正和本轮回复')
const answer = resultTool('answer_as_patient', '只返回本人的口语回答与是否说完，不修改就诊事实')
export const patientPrevisitExtension = defineExtension({ name: 'clinmesh-previsit-patient', tools: [answer] })
export const previsitExtension = defineExtension({ name: 'clinmesh-previsit', tools: [submit] })

type Execute = NonNullable<KernelModelExecutionPort['executePrevisitTurn']>

export type AmbientTurn = Omit<Parameters<Execute>[0], 'agent' | 'taskKey'> & { agent: 'ambient'; model: string; collectFacts?: boolean }

export async function runStructuredTurn(harness: Harness, providers: ClinMeshProviderRegistry,
  providerId: (conversation: Conversation) => Promise<string>, input: Parameters<Execute>[0] | AmbientTurn) {
  const { requestId, signal } = input
  const patient = input.agent === 'patient'
  const ambient = input.agent === 'ambient'
  const taskKey = ambient ? undefined : patient ? 'patient:' + input.taskKey : input.taskKey
  const tool = ambient ? input.collectFacts ? consultationFacts : draft : patient ? answer : submit
  const agent = { extensions: [ambient ? ambientExtension : patient ? patientPrevisitExtension : previsitExtension], tools: [tool] }
  const ctx = BACKGROUND_CONTEXT
  const current = taskKey && (await harness.snapshot(index, ctx))?.tasks[taskKey]
  const conversation = current ? await harness.conversation(current, ctx) : await harness.createConversation({
    ownership: { kind: 'ownerless' },
    agent,
    init: async (tx, id) => {
      if (taskKey) {
        const doc = await tx.doc(index)
        if (doc.tasks[taskKey]) throw new Error('该预问诊任务已有会话')
        doc.tasks[taskKey] = id
      }
      await tx.doc(ProviderDoc, id)
    },
  }, ctx)
  if (!conversation) throw new Error('结构化任务会话不可恢复')
  const providerSessionId = await providerId(conversation)
  let pending: Promise<string> | undefined
  let invocationError: unknown
  let hasInvocationError = false
  const config = providers.resolveTurnConfig(ambient ? 'assistant' : 'patient', ambient ? { [LLM_RUNTIME_HEADERS.modelId]: input.model } : {
    [LLM_RUNTIME_HEADERS.modelId]: input.model,
    [LLM_RUNTIME_HEADERS.reasoningEffort]: 'medium',
  }, {
    injectedInvocation: () => pending ??= input.invoke().catch(error => {
      invocationError = error
      hasInvocationError = true
      throw error
    }),
  })
  if (!config?.isInjected) throw new Error('结构化任务模型未绑定')
  const token = providers.bindTurn(providerSessionId, { ...config, injectedTool: { name: tool.name, id: requestId } })
  const abort = () => { void conversation.abort(ctx).catch(() => undefined) }
  try {
    await conversation.configure({
      model: { provider: config.internalProviderId, modelId: config.modelId },
      thinkingLevel: config.thinkingLevel, instructions: input.instructions,
      ...agent,
    }, ctx)
    signal.throwIfAborted()
    const submission = await conversation.submit({ type: 'input', content: input.payload, requestId, whenBusy: 'reject' }, ctx)
    providers.associateSubmission(providerSessionId, token, submission.id)
    providers.selectBindingForSubmissions(providerSessionId, [submission.id])
    signal.addEventListener('abort', abort, { once: true })
    const rethrowInvocationOrAbort = (): void => {
      if (hasInvocationError) throw invocationError
      if (signal.aborted) {
        const abortReason = classifyAbortReason(signal.reason) ?? 'cancelled'
        throw new ChatCompletionsError(
          'AI_TIMEOUT',
          abortReason === 'timeout' ? 'The AI provider request timed out' : 'The AI provider request was cancelled',
          { cancelled: abortReason !== 'timeout', abortReason, cause: signal.reason },
        )
      }
    }
    let settled
    try {
      settled = await submission.wait(withAbortSignal(signal, ctx))
    } catch (waitError) {
      rethrowInvocationOrAbort()
      throw waitError
    }
    if (settled.status !== 'done') {
      rethrowInvocationOrAbort()
      const interrupted = new Error('结构化任务工具执行中断')
      ;(interrupted as Error & { code: string }).code = 'STRUCTURED_TURN_INTERRUPTED'
      throw interrupted
    }
    const page = await conversation.entries({ order: 'descending' }, 4, undefined, ctx)
    for (const entry of page.items) {
      const message = entry.model?.[0]
      if (message?.role === 'toolResult' && message.toolCallId === requestId && !message.isError) {
        const part = message.content.find(item => item.type === 'text')
        if (part) return part.text
      }
    }
    throw new Error('缺少本轮结构化结果')
  } finally {
    signal.removeEventListener('abort', abort)
    providers.releaseTurn(providerSessionId, token)
  }
}

const MAX_PREVISIT_STEPS = 12
const MAX_PREVISIT_TOOL_CALLS = 24

export async function runMultiStepPrevisitTurn(
  harness: Harness,
  provider: PrevisitMultiStepProvider,
  input: PrevisitMultiStepTurnInput,
): Promise<PrevisitMultiStepTurnOutcome> {
  const ctx = BACKGROUND_CONTEXT
  const maxSteps = Math.max(1, Math.min(input.maxSteps ?? MAX_PREVISIT_STEPS, MAX_PREVISIT_STEPS))
  const maxToolCalls = Math.max(1, Math.min(input.maxToolCalls ?? MAX_PREVISIT_TOOL_CALLS, MAX_PREVISIT_TOOL_CALLS))
  const current = (await harness.snapshot(index, ctx))?.tasks[input.taskKey]
  const conversation = current
    ? await harness.conversation(current, ctx)
    : await harness.createConversation({
        ownership: { kind: 'ownerless' },
        agent: { extensions: [previsitExtension], tools: [submit] },
        init: async (tx, id) => {
          const doc = await tx.doc(index)
          if (doc.tasks[input.taskKey]) throw new Error('该预问诊任务已有会话')
          doc.tasks[input.taskKey] = id
          await tx.doc(ProviderDoc, id)
        },
      }, ctx)
  if (!conversation) {
    return { status: 'unavailable', stepsUsed: 0, toolCallsUsed: 0, previewEmitted: false, reason: 'conversation_unavailable' }
  }

  const messages: PrevisitMultiStepMessage[] = [{ role: 'user', content: input.userPayload }]
  const toolByName = new Map(input.tools.map(tool => [tool.name, tool]))
  const hasTerminalTools = input.tools.some(tool => tool.terminal === true)
  const seenCallIds = new Set<string>()
  const toolsUsed: string[] = []
  const toolResults: PrevisitMultiStepTraceToolResult[] = []
  const startedAtMs = Date.now()
  const payloadMeta = extractTracePayloadMeta(input.userPayload)
  let terminal = false
  let retrySelection = false
  let retriedFinalReply = false
  let lastPreview = ''
  let previewEmitted = false
  let stepsUsed = 0
  let toolCallsUsed = 0
  let lastModel: string | undefined
  let lastProvider: string | undefined
  let lastUsage: PrevisitMultiStepUsage | undefined

  const persistTrace = async (outcome: PrevisitMultiStepTurnOutcome) => {
    try {
      const injectedFailure = previsitTraceWriteFailureHook?.()
      if (injectedFailure) throw injectedFailure
      await conversation.commit(async tx => {
        const doc = await tx.doc(previsitMultiStepTraceDoc, conversation.id)
        doc.turns.push({
          requestId: input.requestId,
          status: outcome.status,
          stepsUsed: outcome.stepsUsed,
          toolCallsUsed: outcome.toolCallsUsed,
          skills: [...(input.skills ?? [])],
          toolsUsed: [...toolsUsed],
          model: lastModel ?? null,
          provider: lastProvider ?? null,
          inputTokens: lastUsage?.inputTokens ?? null,
          outputTokens: lastUsage?.outputTokens ?? null,
          totalTokens: lastUsage?.totalTokens ?? null,
          reason: outcome.status !== 'completed' ? outcome.reason : null,
          at: new Date().toISOString(),
          durationMs: Math.max(0, Date.now() - startedAtMs),
          toolResults: [...toolResults],
          authorizedContextSummary: payloadMeta.authorizedContextSummary,
          patientText: payloadMeta.patientText,
          assistantReply: outcome.status === 'completed' ? sanitizeTraceSummary(outcome.reply, 500) : null,
        })
      }, ctx)
    } catch {
      // 监控与诊断写入异常不得阻断患者提交。
    }
  }

  const finalize = async (outcome: PrevisitMultiStepTurnOutcome) => {
    await persistTrace(outcome)
    return outcome
  }

  for (let stepIndex = 0; stepIndex < maxSteps; stepIndex += 1) {
    if (input.signal.aborted) {
      return finalize({ status: 'aborted', stepsUsed, toolCallsUsed, previewEmitted, reason: 'aborted' })
    }
    if (!terminal && stepIndex === maxSteps - 1) {
      return finalize({ status: 'budget_exhausted', stepsUsed, toolCallsUsed, previewEmitted, reason: 'step_budget_before_terminal' })
    }
    const stepsLeft = maxSteps - stepIndex
    const callsLeft = maxToolCalls - toolCallsUsed
    if (!terminal && callsLeft === 0) {
      return finalize({ status: 'budget_exhausted', stepsUsed, toolCallsUsed, previewEmitted, reason: 'tool_call_budget_exceeded' })
    }
    // 留一次终结工具调用和一步最终回复。剩余预算紧张时先处理已取得的事实。
    const selectionOnly = !terminal && hasTerminalTools && (retrySelection || stepsLeft === 2 || callsLeft === 1)
    const nearLimit = !terminal && (stepsLeft <= 3 || callsLeft <= 3)
    const instructions = nearLimit
      ? input.instructions + (selectionOnly
          ? '\n本步只调用一个已开放的终结工具。信息足够时提交收尾摘要，否则只选一个重要的下一问。'
          : `\n本轮剩 ${stepsLeft} 步、${callsLeft} 次工具调用。优先暂存本轮明确事实，停止额外检索，留一次终结工具调用及一步最终回复。不要猜测未核实内容。`)
      : input.instructions
    const offeredTools = terminal
      ? []
      : selectionOnly
        ? input.tools.filter(tool => tool.terminal === true)
        : input.tools

    input.onProgress?.({ phase: terminal ? 'composing' : 'thinking', step: stepIndex + 1 })

    let streamed = ''
    let overflowed = false
    const onTextDelta = terminal && !retriedFinalReply
      ? (delta: string) => {
          if (input.signal.aborted || overflowed) return
          streamed += delta
          if (streamed.length > 500) {
            overflowed = true
            return
          }
          if (streamed.trimStart().startsWith('<') && !/<\/(?:think|thinking)>/iu.test(streamed)) return
          if (/<(?:think|thinking)>[\s\S]*$/iu.test(streamed.replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/giu, ''))) return
          const next = stripReasoningTags(streamed)
          if (!next || /^[`[{]/u.test(next) || next === lastPreview) return
          if (input.validatePreview && !input.validatePreview(next)) return
          lastPreview = next
          previewEmitted = true
          input.onPreview?.(next)
        }
      : undefined

    let stepResult
    stepsUsed = stepIndex + 1
    try {
      stepResult = await provider.runStep({
        stepIndex: stepIndex + 1,
        instructions,
        messages: [...messages],
        tools: offeredTools,
        signal: input.signal,
        ...(onTextDelta !== undefined ? { onTextDelta } : {}),
        ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
        ...(input.epoch !== undefined ? { epoch: input.epoch } : {}),
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        requestId: input.requestId,
      })
    } catch {
      if (input.signal.aborted) {
        return finalize({ status: 'aborted', stepsUsed, toolCallsUsed, previewEmitted, reason: 'aborted' })
      }
      return finalize({ status: 'unavailable', stepsUsed, toolCallsUsed, previewEmitted, reason: 'provider_error' })
    }

    if (stepResult.model !== undefined) lastModel = stepResult.model
    if (stepResult.provider !== undefined) lastProvider = stepResult.provider
    if (stepResult.usage !== undefined) {
      lastUsage = {
        inputTokens: (lastUsage?.inputTokens ?? 0) + (stepResult.usage.inputTokens ?? 0),
        outputTokens: (lastUsage?.outputTokens ?? 0) + (stepResult.usage.outputTokens ?? 0),
        totalTokens: (lastUsage?.totalTokens ?? 0) + (stepResult.usage.totalTokens ?? 0),
      }
    }

    if (input.signal.aborted || stepResult.stopReason === 'aborted') {
      return finalize({ status: 'aborted', stepsUsed, toolCallsUsed, previewEmitted, reason: 'aborted' })
    }
    if (stepResult.stopReason === 'error') {
      return finalize({ status: 'unavailable', stepsUsed, toolCallsUsed, previewEmitted, reason: 'step_error' })
    }
    if (stepResult.stopReason === 'length' || overflowed) {
      return finalize({ status: 'invalid_format', stepsUsed, toolCallsUsed, previewEmitted, reason: 'reply_length_exceeded' })
    }

    const calls = stepResult.toolCalls
    if (calls.length === 0) {
      if (!terminal) {
        if (retrySelection || stepIndex >= maxSteps - 2) {
          return finalize({ status: 'invalid_format', stepsUsed, toolCallsUsed, previewEmitted, reason: 'missing_terminal_tool' })
        }
        retrySelection = true
        messages.push(
          { role: 'assistant', text: stepResult.text, toolCalls: [] },
          { role: 'user', content: '上一条文字尚未发布，请先选择一个作答工具（提问控件、保留原问题或收尾）。' },
        )
        continue
      }
      const finalText = stripReasoningTags(stepResult.text)
      if (!finalText || finalText.length > 500 || /^[`[{]/u.test(finalText)) {
        return finalize({
          status: previewEmitted ? 'preview_mismatch' : 'invalid_format',
          stepsUsed,
          toolCallsUsed,
          previewEmitted,
          reason: 'invalid_final_reply',
        })
      }
      if (!retriedFinalReply && lastPreview && !finalText.startsWith(lastPreview)) {
        return finalize({ status: 'preview_mismatch', stepsUsed, toolCallsUsed, previewEmitted: true, reason: 'preview_final_mismatch' })
      }
      if (input.validateFinalReply && !input.validateFinalReply(finalText)) {
        if (!retriedFinalReply && stepIndex < maxSteps - 1) {
          retriedFinalReply = true
          messages.push(
            { role: 'assistant', text: stepResult.text, toolCalls: [] },
            {
              role: 'user',
              content: '上一条回复草稿触发了安全守卫（禁止下诊断、给用药指令、提专病名称或未核验既往病史）。请保持本轮已选提问方向与控件，用 2～3 句通俗、中性的口语直接重写最终回复；询问慢性病史时改用“血压偏高、血糖偏高、血脂偏高”等日常说法。',
            },
          )
          continue
        }
        return finalize({
          status: 'invalid_format',
          stepsUsed,
          toolCallsUsed,
          previewEmitted,
          reason: 'final_reply_guard',
        })
      }
      return finalize({
        status: 'completed',
        reply: finalText,
        stepsUsed,
        toolCallsUsed,
        previewEmitted,
        ...(lastModel !== undefined ? { model: lastModel } : {}),
        ...(lastProvider !== undefined ? { provider: lastProvider } : {}),
        ...(lastUsage !== undefined ? { usage: lastUsage } : {}),
      })
    }

    if (terminal) {
      return finalize({ status: 'invalid_format', stepsUsed, toolCallsUsed, previewEmitted, reason: 'unexpected_tool_after_terminal' })
    }
    if (toolCallsUsed + calls.length > maxToolCalls) {
      return finalize({ status: 'budget_exhausted', stepsUsed, toolCallsUsed, previewEmitted, reason: 'tool_call_budget_exceeded' })
    }

    messages.push({ role: 'assistant', text: stepResult.text, toolCalls: calls })
    const badOrder = calls.slice(0, -1).some(call => toolByName.get(call.name)?.terminal === true)
    let batchFailed = false
    for (const call of calls) {
      if (!call.id || seenCallIds.has(call.id)) {
        return finalize({ status: 'invalid_format', stepsUsed, toolCallsUsed, previewEmitted, reason: 'invalid_tool_call_id' })
      }
      seenCallIds.add(call.id)
      const isTerminalCall = toolByName.get(call.name)?.terminal === true
      // 同批次的多次查询也可能占满预算。未执行的请求仍须返回配对回执。
      if (hasTerminalTools && !isTerminalCall && toolCallsUsed === maxToolCalls - 1) {
        messages.push({
          role: 'toolResult', toolCallId: call.id, toolName: call.name, isError: true,
          content: JSON.stringify({ error: '本次工具未执行，最后一个名额仅供终结工具使用。请勿把未提交内容视为已确认事实。' }),
        })
        continue
      }
      toolCallsUsed += 1
      toolsUsed.push(call.name)
      const offered = offeredTools.some(tool => tool.name === call.name)
      const execResult: PrevisitMultiStepToolExecutionResult = badOrder
        ? { result: { error: '请先执行查询或暂存工具，再在最后选择一个作答工具。' }, error: true }
        : !offered
          ? { result: { error: `当前轮次不可调用工具 ${call.name}，请改用已开放的工具。` }, error: true }
          : call.argumentsError
            ? { result: { error: '工具参数 JSON 解析失败，请核对参数格式后重试。' }, error: true }
            : batchFailed && isTerminalCall
              ? { result: { error: '同批次前置暂存工具存在报错，已暂停提交该提问工具；请先按上方报错修正暂存参数后再调用提问工具。' }, error: true }
              : input.executeTool(call.name, call.arguments)
      toolResults.push({
        toolName: call.name,
        ok: !execResult.error,
        summary: summarizeToolResult(execResult.result),
      })
      input.onProgress?.({ phase: 'tool', step: stepIndex + 1, tool: call.name })
      terminal ||= Boolean(execResult.terminal)
      batchFailed ||= Boolean(execResult.error)
      messages.push({
        role: 'toolResult',
        toolCallId: call.id,
        toolName: call.name,
        isError: Boolean(execResult.error),
        content: JSON.stringify(execResult.result),
      })
    }
  }

  return finalize({ status: 'budget_exhausted', stepsUsed, toolCallsUsed, previewEmitted, reason: 'step_budget_exceeded' })
}
