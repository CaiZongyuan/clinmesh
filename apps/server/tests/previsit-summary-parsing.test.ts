import { expect, it, vi } from 'vitest'
import { previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import type { PrevisitMultiStepStepResult } from '../src/kernel/index.ts'
import { OpenAIChatCompletionsClient } from '../src/infrastructure/ai/openai-chat-completions.ts'
import { summarizePrevisit } from '../src/modules/previsit/quick-summary.ts'

const session = {
  workspaceId: 'demo', epoch: 'one', scopeKind: 'previsit' as const, scopeId: 'visit', patientId: 'synthetic',
  sessionId: '11111111-1111-4111-8111-111111111111', verified: false, expiresAt: '2030-01-01T00:00:00Z',
}
const view = previsitTaskViewSchema.parse({ organized: false, revision: 1, messages: [] })
const text = '走路胸闷，休息后缓解。没有头晕。我父亲46岁那年突发心梗放过支架。'
const chest = { concept: 'symptom.chest-discomfort', status: 'present', quote: '走路胸闷' }
const dizzy = { concept: 'symptom.dizziness', status: 'absent', quote: '没有头晕' }
const tool = (id: string, args: unknown) => ({ id, name: 'submit_previsit_summary', arguments: args })

async function run(result: PrevisitMultiStepStepResult) {
  const runStep = vi.fn(async () => result)
  const suggestion = await summarizePrevisit(
    { previsitMultiStepProvider: { runStep } },
    session, view, text, [], new AbortController().signal,
  )
  expect(runStep).toHaveBeenCalledOnce()
  return suggestion
}

it('单个 Markdown JSON 块按条接收，丢弃额外字段和其他主体，拒绝未引用的事实', async () => {
  const payload = { facts: [
    { ...chest, confidence: 0.9 }, { ...dizzy, subject: 'mother' }, { ...dizzy, quote: '伪造内容' }, dizzy,
  ], metadata: 'ignored' }
  const result = await run({ stopReason: 'stop', text: '```json\n' + JSON.stringify(payload) + '\n```', toolCalls: [] })
  expect(result.processing).toMatchObject({ candidates: 4, accepted: 2, rejected: ['change-schema', 'quote'] })
  expect(result.candidateWrite?.changes.map(x => x.concept)).toEqual([chest.concept, dizzy.concept])
  expect(result.candidateWrite?.changes[0]).not.toHaveProperty('confidence')
})

it('多批次去重，互相矛盾的同一概念不按先后顺序选边，其他事实保留', async () => {
  const result = await run({ stopReason: 'toolUse', text: '', toolCalls: [
    tool('a', { facts: [chest, dizzy] }),
    tool('b', JSON.stringify({ facts: [chest, { ...dizzy, status: 'present' }] })),
    tool('c', { facts: [dizzy] }),
  ] })
  expect(result.candidateWrite?.changes.map(x => x.concept)).toEqual([chest.concept])
  expect(result.processing?.rejected).toContain('conflict')
})

it('破损工具参数只拒绝所在批次，未知工具及伴随文本不作为事实来源', async () => {
  const result = await run({ stopReason: 'stop', text: JSON.stringify({ facts: [dizzy] }), toolCalls: [
    { ...tool('a', { facts: [dizzy] }), argumentsError: 'synthetic' },
    { ...tool('b', { facts: [dizzy] }), name: 'unsupported' }, tool('c', { facts: [chest] }),
  ] })
  expect(result.processing?.rejected).toEqual(['tool-arguments', 'tool-name'])
  expect(result.candidateWrite?.changes.map(x => x.concept)).toEqual([chest.concept])
})

it('无合格事实降级，诊断只存字段路径和错误代码', async () => {
  const result = await run({ stopReason: 'toolUse', text: '', toolCalls: [
    tool('a', { facts: [{ ...chest, concept: 'sensitive-secret' }, { ...dizzy, status: 'sensitive-secret' }] }),
  ] })
  expect(result.output).toBeUndefined()
  expect(result.processing).toMatchObject({ candidates: 2, accepted: 0 })
  expect(result.fallbackReason?.category).toBe('invalid-response')
  expect(JSON.stringify(result)).not.toContain('sensitive-secret')
})

it('首批无效项不占后批合格名额，截断的亲属原话不得当作本人病史', async () => {
  const result = await run({ stopReason: 'toolUse', text: '', toolCalls: [
    tool('a', { facts: Array(32).fill({}) }),
    tool('b', { facts: [{ concept: 'history.myocardial-infarction', status: 'present', quote: '突发心梗' }, chest] }),
  ] })
  expect(result.candidateWrite?.changes.map(x => x.concept)).toEqual([chest.concept])
  expect(result.processing?.rejected).toContain('subject')
})

it('单步适配器合并同名工具，首批损坏也不采纳伴随文本或再次请求', async () => {
  const call = (args: string) => ({ type: 'function', function: { name: 'previsit_intake', arguments: args } })
  const fetch = vi.fn(async () => Response.json({
    choices: [{ finish_reason: 'tool_calls', message: {
      role: 'assistant', content: JSON.stringify({ facts: [dizzy] }),
      tool_calls: [call('{invalid'), call(JSON.stringify({ facts: [chest] }))],
    } }],
  }))
  const rawChatCompletions = new OpenAIChatCompletionsClient({ apiKey: 'synthetic', baseUrl: 'https://example.invalid/v1', fetch })
  const result = await summarizePrevisit({ rawChatCompletions, consultationModel: 'synthetic' }, session, view, text, [], new AbortController().signal)
  expect(fetch).toHaveBeenCalledOnce()
  expect(result.candidateWrite?.changes.map(x => x.concept)).toEqual([chest.concept])
})

it('一次整理不能用缓解方式证明此刻胸闷，也不能用单个部位否认放射痛', async () => {
  const facts = [
    chest,
    { concept: 'symptom.chest-discomfort.now', status: 'present', quote: '休息后缓解' },
    { concept: 'symptom.radiation', status: 'absent', quote: '走路胸闷' },
  ]
  const result = await run({ stopReason: 'toolUse', text: '', toolCalls: [tool('a', { facts })] })
  expect(result.candidateWrite?.changes.map(x => x.concept)).toEqual([chest.concept])
  expect(result.processing?.rejected).toEqual(['evidence', 'evidence'])
  const current = '现在胸口仍然发紧'
  const radiation = '没有向左肩放射'
  const explicit = await summarizePrevisit({ previsitMultiStepProvider: { runStep: async () => ({
    stopReason: 'toolUse', text: '', toolCalls: [tool('b', { facts: [
      { ...facts[1], quote: current }, { ...facts[2], quote: radiation },
    ] })],
  }) } }, session, view, current + '，' + radiation, [], new AbortController().signal)
  expect(explicit.candidateWrite?.changes).toHaveLength(2)
})
