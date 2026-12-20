import { describe, expect, it, vi } from 'vitest'
import type { AssistantMessage, Context } from '@earendil-works/pi-ai'
import { runPrevisitLoop } from '../src/composition/previsit-loop.ts'
import type { PrevisitToolTurn } from '../src/modules/outpatient/ports.ts'

const call = (name: string, id: string, args = {}) => ({ type: 'toolCall', id, name, arguments: args })
const text = (text: string) => ({ type: 'text', text })
function answer(...content: object[]) {
  return { role: 'assistant', stopReason: content.some(c => 'name' in c) ? 'toolUse' : 'stop', content } as AssistantMessage
}

function fixture() {
  return {
    tools: [{ name: 'get_missing_fields', description: '待核对', parameters: {} }, { name: 'ask_onset', description: '时间', parameters: {} }],
    execute: vi.fn((name: string) => ({ result: { ok: true }, terminal: name === 'ask_onset' })),
    signal: new AbortController().signal, systemPrompt: '问诊', userPayload: {}, onPreview: vi.fn(),
  } as unknown as PrevisitToolTurn
}

describe('预问诊原生工具循环', () => {
  it('保留模型调用与回执标识，仅向患者流式发送工具执行后的最终回答', async () => {
    const request = fixture()
    const messages: Context[] = []
    const reply = await runPrevisitLoop(request, async ({ context, onText }) => {
      messages.push(context)
      if (messages.length === 1) return answer(text('计划查询'), call('get_missing_fields', 'c1'))
      if (messages.length === 2) return answer(call('ask_onset', 'c2'))
      onText?.('已记录。')
      onText?.('什么时候开始？')
      return answer(text('已记录。什么时候开始？'))
    })
    expect(messages[1]?.messages.at(-1)).toMatchObject({ role: 'toolResult', toolCallId: 'c1', isError: false })
    expect(messages[2]?.messages.at(-1)).toMatchObject({ role: 'toolResult', toolCallId: 'c2', isError: false })
    expect(messages[2]?.tools).toBeUndefined()
    expect(reply).toBe('已记录。什么时候开始？')
    expect(request.onPreview).toHaveBeenCalledWith('已记录。')
    expect(request.onPreview).toHaveBeenLastCalledWith(reply)
    expect(request.onPreview).not.toHaveBeenCalledWith('计划查询')
  })
  it('拒绝任意工具并限制连续调用', async () => {
    const request = fixture()
    let n = 0
    await expect(runPrevisitLoop(request, async () => answer(call('post_any_url', String(++n))))).rejects.toThrow()
    expect(request.execute).not.toHaveBeenCalled()
    expect(n).toBeLessThanOrEqual(6)
  })
})

it('选项提前出现时退回整批，允许模型先查后问，不丢弃后续操作', async () => {
  const request = fixture()
  let round = 0
  await runPrevisitLoop(request, async ({ context }) => {
    if (++round === 1) return answer(call('ask_onset', '1'), call('get_missing_fields', '2'))
    if (round === 2) {
      expect(context.messages.slice(-2)).toMatchObject([{ isError: true }, { isError: true }])
      expect(context.tools).toHaveLength(2)
      return answer(call('get_missing_fields', '3'), call('ask_onset', '4'))
    }
    return answer(text('何时开始？'))
  })
  expect(request.execute).toHaveBeenCalledTimes(2)
})

it('已显示的文字和模型终帧不一致时中断，禁止换成其他回复', async () => {
  const request = fixture()
  await expect(runPrevisitLoop(request, async ({ onText }) => {
    if (!onText) return answer(call('ask_onset', '1'))
    onText('已记录。')
    return answer(text('另一段话。'))
  })).rejects.toThrow('回复不完整')
  expect(request.onPreview).toHaveBeenCalledOnce()
})
