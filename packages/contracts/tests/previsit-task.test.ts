import { expect, it } from 'vitest'
import {
  previsitAcceptedUtteranceSchema,
  previsitHandoffSchema,
  previsitOrganizationSchema,
  previsitSupplementSchema,
  previsitSuspectedRiskSchema,
  previsitTaskInputSchema,
  previsitTaskViewSchema,
} from '../src/previsit-task.ts'
import { previsitWidgetSchema } from '../src/previsit-turn.ts'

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

it('支持全部 11 类预问诊控件校验及疑似风险原话溯源校验', () => {
  const factId = '8714e095-06ae-4657-a6d7-97c45d68f244'
  const widgets = [
    { kind: 'free_text', id: 'w1', title: '补充描述', placeholder: '请输入' },
    { kind: 'single_choice', id: 'w2', title: '起病方式', options: [{ id: 'a', label: '突然出现' }, { id: 'b', label: '说不清', role: 'unknown' }] },
    { kind: 'multi_choice', id: 'w3', title: '伴随症状', options: [{ id: 'a', label: '耳闷' }, { id: 'none', label: '都没有', exclusive: true, role: 'deny' }] },
    { kind: 'timeline', id: 'w4', title: '起病时间', options: [{ id: 'd1', label: '今天' }, { id: 'd2', label: '几天前' }], allowExactDate: true },
    { kind: 'number', id: 'w5', title: '体温', unit: '℃', min: 35, max: 42, step: 0.1 },
    { kind: 'scale', id: 'w6', title: '不适程度', scaleType: 'symptom', min: 0, max: 10, step: 1, unit: '分' },
    { kind: 'body_atlas', id: 'w7', title: '不适部位', region: 'ear' },
    { kind: 'medication', id: 'w8', title: '用药核对', prompt: '请确认当前用药' },
    { kind: 'document', id: 'w9', title: '上传资料', accept: ['image', 'pdf'] },
    { kind: 'conflict', id: 'w10', title: '核对差异', factId, previousValue: '三天', currentQuote: '五天了', options: [{ id: 'new', label: '以五天为准' }, { id: 'old', label: '保持三天' }] },
    { kind: 'final_review', id: 'w11', title: '核对清单' },
  ]
  for (const widget of widgets) {
    expect(previsitWidgetSchema.parse(widget)).toEqual(widget)
  }
  expect(previsitWidgetSchema.safeParse({
    kind: 'single_choice', id: 'bad', title: '重复选项', options: [{ id: 'a', label: '是' }, { id: 'b', label: '是' }],
  }).success).toBe(false)
  expect(previsitWidgetSchema.safeParse({
    kind: 'number', id: 'bad', title: '倒置范围', unit: 'mg', min: 10, max: 1,
  }).success).toBe(false)

  const at = '2026-12-22T09:00:00+08:00'
  const sessionId = '9b353517-38b6-4664-a90c-b23f484c71c0'
  const risk = previsitSuspectedRiskSchema.parse({
    sessionId, turn: 1, quote: '突然听不见', at, label: '突发听力下降线索',
  })
  const baseHandoff = {
    version: 1 as const, method: 'patient' as const, reviewed: true, organized: true, handedAt: at,
    messages: [{ sessionId, turn: 1, text: '早上左耳突然听不见', at }],
    questions: [], unasked: [], visitFacts: { version: 0, clues: [], facts: [] },
  }
  expect(previsitHandoffSchema.parse({ ...baseHandoff, suspectedRisks: [risk] }).suspectedRisks).toEqual([risk])
  expect(previsitHandoffSchema.safeParse({
    ...baseHandoff, suspectedRisks: [{ ...risk, quote: '并未说过' }],
  }).success).toBe(false)
})
