import { randomUUID } from 'node:crypto'
import type { AssistantMessage, Message } from '@earendil-works/pi-ai'
import type { PrevisitToolTurn } from '../modules/outpatient/ports.ts'
import type { PrevisitModelStep } from '../infrastructure/ai/previsit-model.ts'
import { capturePrevisitCall } from './previsit-snapshot.ts'

const maxSteps = 6
const maxCalls = 12

/** An ephemeral transcript, scoped to a single patient POST. Planning text never goes to the UI. */
export async function runPrevisitLoop(
  turn: PrevisitToolTurn,
  step: (request: PrevisitModelStep) => Promise<AssistantMessage>,
): Promise<string> {
  const { signal, usageContext, systemPrompt } = turn
  const sessionId = `previsit:${randomUUID()}`
  const cacheRetention = turn.cacheRetention ?? 'short'
  const messages: Message[] = [{ role: 'user', timestamp: Date.now(), content: JSON.stringify(turn.userPayload) }]
  const allowed = new Set(turn.tools.map(tool => tool.name))
  const ids = new Set<string>()
  let terminal = false
  let retrySelection = false
  let streamed = ''
  let preview = ''
  const onText = (delta: string) => {
    signal.throwIfAborted()
    streamed += delta
    if (streamed.length > 500) throw new Error('预问诊回复超长')
    const next = streamed.trim()
    if (!next || /^[`[{]/u.test(next) || next === preview) return
    preview = next
    turn.onPreview?.(preview)
  }

  for (let round = 0; round < maxSteps; round++) {
    signal.throwIfAborted()
    const started = Date.now()
    if (!terminal && round === maxSteps - 1) throw new Error('未在限定轮次内选择作答工具')
    const selectionOnly = retrySelection || round === maxSteps - 2
    const offered = selectionOnly
      ? turn.tools.filter(tool => !tool.name.startsWith('get_') && tool.name !== 'record_facts')
      : turn.tools
    const context = { systemPrompt, messages: [...messages], ...(terminal ? {} : { tools: [...offered] }) }
    const response = await step({ context, signal, usageContext, sessionId, cacheRetention, ...(terminal ? { onText } : {}) })
    signal.throwIfAborted()
    const calls = response.content.filter(block => block.type === 'toolCall')
    const text = response.content.filter(block => block.type === 'text').map(block => block.text).join('').trim()
    if (!calls.length && (response.stopReason !== 'stop' || !text || text.length > 500 || /^[`[{]/u.test(text)
      || (preview && !text.startsWith(preview)))) throw new Error('预问诊回复不完整')
    if (turn.onCall) {
      const names = calls.map(call => allowed.has(call.name) ? call.name : 'unknown_tool')
      capturePrevisitCall({ onCall: turn.onCall }, {
        started, model: response.model, provider: response.provider,
        providerUsage: response.usage, tools: names,
        included: [
          { kind: 'INSTRUCTIONS', content: systemPrompt },
          { kind: 'USER_MESSAGE', content: JSON.stringify(turn.userPayload) },
          ...messages.flatMap(message => message.role === 'toolResult' ? [{
            kind: 'TOOL_RESULT' as const,
            label: allowed.has(message.toolName) ? message.toolName : 'unknown_tool',
            content: message.isError ? '未通过工具校验' : '工具执行成功',
          }] : []),
        ],
        reply: calls.length ? names.join(' · ') : terminal ? text : undefined,
      })
    }
    if (!calls.length) {
      if (terminal) return text
      if (retrySelection) throw new Error('模型未选择作答工具')
      retrySelection = true
      messages.push(response, {
        role: 'user', timestamp: Date.now(),
        content: '上一条文字尚未发布。请为它选择一个作答工具。可点选的问题调用相应提问工具，开放题用 ask_free_text，答疑用 keep_question，收尾用 finish_intake。',
      })
      continue
    }
    if (terminal || calls.length + ids.size > maxCalls) throw new Error('预问诊工具调用超限')
    messages.push(response)
    // An invalid batch must not close the tool phase before its fact updates have run.
    const badOrder = calls.slice(0, -1).some(call => !call.name.startsWith('get_') && call.name !== 'record_facts')
    let failed = false
    for (const call of calls) {
      if (!call.id || ids.has(call.id)) throw new Error('预问诊工具调用编号无效')
      ids.add(call.id)
      const result: ReturnType<PrevisitToolTurn['execute']> = badOrder
        ? { result: { error: '请先记录事实或查询，再在最后选择一个回复工具。' }, error: true }
        : failed || !offered.some(tool => tool.name === call.name) || call.argumentsError
          ? { result: { error: '工具不可用或参数无效，请检查工具名和参数后再调用。' }, error: true }
          : turn.execute(call.name, call.arguments)
      terminal ||= Boolean(result.terminal)
      failed ||= Boolean(result.error)
      messages.push({
        role: 'toolResult', toolCallId: call.id, toolName: call.name, isError: Boolean(result.error),
        timestamp: Date.now(), content: [{ type: 'text', text: JSON.stringify(result.result) }],
      })
    }
  }
  throw new Error('预问诊工具轮次超限')
}
