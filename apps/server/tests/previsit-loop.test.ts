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

it('漏选时只让模型补选作答工具，再根据回执自然追问，不发布草稿', async () => {
  const request = fixture()
  const reply = '您说两只耳朵都有这种感觉。还记得大约是从什么时候开始的吗？'
  let n = 0
  const response = await runPrevisitLoop(request, async ({ context, onText }) => {
    if (++n === 1) return answer(text('未经选题的内容。'))
    if (n === 2) {
      expect(context.tools?.map(t => t.name)).toEqual(['ask_onset'])
      expect(context.messages.at(-1)?.role).toBe('user')
      return answer(call('ask_onset', 'onset'))
    }
    expect(context.messages.at(-1)).toMatchObject({ role: 'toolResult', toolCallId: 'onset' })
    onText?.(reply)
    return answer(text(reply))
  })
  expect(n).toBe(3)
  expect(response).toBe(reply)
  expect(request.onPreview).toHaveBeenCalledOnce()
  expect(request.onPreview).toHaveBeenCalledWith(reply)
})

it('连续遗漏作答工具时不把规划文字作为患者回复', async () => {
  const request = fixture()
  const step = vi.fn(async () => answer(text('没有选定作答方式。')))
  await expect(runPrevisitLoop(request, step)).rejects.toThrow()
  expect(step).toHaveBeenCalledTimes(2)
  expect(request.onPreview).not.toHaveBeenCalled()
})

it('最终回复按片段即时流式预览，同次循环复用会话键并拦截 JSON/代码块前缀', async () => {
  const request = fixture()
  const sessionIds: Array<string | undefined> = []
  const retentions: Array<string | undefined> = []
  let round = 0
  const reply = await runPrevisitLoop(request, async ({ sessionId, cacheRetention, onText }) => {
    sessionIds.push(sessionId)
    retentions.push(cacheRetention)
    if (++round === 1) return answer(call('ask_onset', 'c1'))
    onText?.('  ')
    onText?.('您说左耳')
    onText?.('最近嗡嗡响')
    onText?.('，大概什么时候开始的？')
    return answer(text('您说左耳最近嗡嗡响，大概什么时候开始的？'))
  })
  expect(reply).toBe('您说左耳最近嗡嗡响，大概什么时候开始的？')
  expect(sessionIds).toHaveLength(2)
  expect(sessionIds[0]).toMatch(/^previsit:/u)
  expect(sessionIds[0]).toBe(sessionIds[1])
  expect(retentions).toEqual(['short', 'short'])
  expect(request.onPreview).toHaveBeenNthCalledWith(1, '您说左耳')
  expect(request.onPreview).toHaveBeenNthCalledWith(2, '您说左耳最近嗡嗡响')
  expect(request.onPreview).toHaveBeenNthCalledWith(3, reply)

  const blocked = fixture()
  await expect(runPrevisitLoop(blocked, async ({ onText }) => {
    if (!onText) return answer(call('ask_onset', 'c1'))
    onText('```json\n{"action":"ask"}')
    return answer(text('```json\n{"action":"ask"}'))
  })).rejects.toThrow('回复不完整')
  expect(blocked.onPreview).not.toHaveBeenCalled()
})
