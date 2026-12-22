import { expect, it } from 'vitest'
import {
  previsitAcceptedUtteranceSchema,
  previsitHandoffSchema,
  previsitOrganizationSchema,
  previsitSupplementSchema,
  previsitTaskInputSchema,
  previsitTaskViewSchema,
} from '../src/previsit-task.ts'

it('交接包校验交出方式、风险出处和未问项的事实引用', () => {
  const at = '2026-12-17T09:00:00+08:00'
  const sessionId = '9b353517-38b6-4664-a90c-b23f484c71c0'
  const factId = '8714e095-06ae-4657-a6d7-97c45d68f244'
  const quote = '突然头晕'
  const handoff = {
    version: 1, method: 'reception', organized: true, reviewed: false, handedAt: at, priority: { at, quote },
    messages: [{ at, text: quote, sessionId, turn: 1 }], questions: [], unasked: [],
    visitFacts: {
      version: 2, clues: [], facts: [{
        factId, version: 2, concept: 'symptom.dizziness', subject: 'self', status: 'present', time: null,
        q: {}, revisions: [], sources: [{ kind: 'patient', sessionId, turn: 1, quote }],
      }],
    },
  }
  expect(previsitHandoffSchema.parse(handoff)).toEqual(handoff)
  for (const invalid of [
    { reviewed: true }, { method: 'patient' }, { version: 0 }, { unasked: [factId] },
    { priority: { at, quote: '其他原话' } }, { priority: { at: '2026-12-17T08:59:00+08:00', quote } },
    { visitFacts: { ...handoff.visitFacts, version: 1 } },
    { degraded: true }, { organized: false, degraded: true }, { organized: undefined },
  ]) {
    expect(previsitHandoffSchema.safeParse({ ...handoff, ...invalid }).success).toBe(false)
  }
})

it('交接包支持接诊摘要、代述人与未经智能整理标记，降级时事实必须为空', () => {
  const at = '2026-12-17T09:24:00+08:00'
  const sessionId = '9b353517-38b6-4664-a90c-b23f484c71c0'
  const degraded = {
    version: 1 as const, method: 'patient' as const, reviewed: true, handedAt: at,
    degraded: true as const, organized: false,
    messages: [
      { at, text: '最近两周爬楼胸闷。', sessionId, turn: 1 },
      { at, text: '没有高血压。', sessionId, turn: 2 },
    ],
    questions: [], unasked: [],
    visitFacts: { version: 0, clues: [], facts: [] },
  }
  expect(previsitHandoffSchema.parse(degraded)).toEqual(degraded)

  const organized = {
    questions: ['是否是心脏的问题'],
    summary: '自述近 2 周活动后胸闷，休息可缓解。',
    proxy: '女儿',
  }
  expect(previsitOrganizationSchema.parse(organized)).toEqual(organized)

  const handoffWithMeta = {
    version: 1 as const, method: 'patient' as const, reviewed: true, handedAt: at,
    organized: true, speakingFor: 'mother', chiefComplaint: '活动后胸闷 2 周',
    summary: organized.summary,
    proxy: organized.proxy,
    messages: [{ at, text: '我替我妈问，她爬楼胸闷', sessionId, turn: 1 }],
    questions: organized.questions,
    unasked: [],
    visitFacts: { version: 0, clues: [], facts: [] },
  }
  expect(previsitHandoffSchema.parse(handoffWithMeta)).toEqual(handoffWithMeta)
})

it('支持已受理原话、交接后补充记录、预期事实版本与未整理原话约束', () => {
  const at = '2026-12-22T09:00:00+08:00'
  const sessionId = '9b353517-38b6-4664-a90c-b23f484c71c0'
  const utteranceId = '8714e095-06ae-4657-a6d7-97c45d68f244'
  const supplementId = '1114e095-06ae-4657-a6d7-97c45d68f244'

  const utterance = previsitAcceptedUtteranceSchema.parse({
    utteranceId, sessionId, turn: 1, text: '左耳耳鸣三天', at,
  })
  const supplement = previsitSupplementSchema.parse({
    supplementId, sessionId, author: 'patient', source: 'patient-text', text: '补充一下，昨天开始怕吵', at,
  })

  expect(previsitTaskInputSchema.parse({ action: 'open', revision: 0, expectedFactsVersion: 0 })).toEqual({
    action: 'open', revision: 0, expectedFactsVersion: 0,
  })
  expect(previsitTaskInputSchema.parse({
    action: 'message', revision: 1, expectedFactsVersion: 2, text: '补充',
  })).toMatchObject({ action: 'message', expectedFactsVersion: 2 })
  expect(previsitTaskInputSchema.parse({ action: 'submit', revision: 2, expectedFactsVersion: 2 })).toMatchObject({
    action: 'submit', expectedFactsVersion: 2,
  })
  expect(previsitTaskInputSchema.parse({
    action: 'supplement', author: 'family', source: 'patient-voice', text: '替父亲补充一句',
  })).toEqual({
    action: 'supplement', author: 'family', source: 'patient-voice', text: '替父亲补充一句',
  })

  const view = previsitTaskViewSchema.parse({
    organized: false,
    revision: 1,
    messages: [],
    pendingMessages: [utterance],
    unorganizedMessages: [utterance],
    supplements: [supplement],
  })
  expect(view.pendingMessages).toEqual([utterance])
  expect(view.supplements).toEqual([supplement])

  const handoffBase = {
    version: 1 as const,
    method: 'reception' as const,
    reviewed: false,
    handedAt: at,
    messages: [],
    questions: [],
    unasked: [],
    visitFacts: { version: 0, clues: [], facts: [] },
    unorganizedMessages: [utterance],
  }
  expect(previsitHandoffSchema.parse({ ...handoffBase, organized: false }).unorganizedMessages).toEqual([utterance])
  expect(previsitHandoffSchema.safeParse({ ...handoffBase, organized: true }).success).toBe(false)
})
