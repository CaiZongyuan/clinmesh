import { expect, it } from 'vitest'
import { previsitHandoffSchema } from '../src/previsit-task.ts'

it('交接包校验交出方式、风险出处和未问项的事实引用', () => {
  const at = '2026-12-17T09:00:00+08:00'
  const sessionId = '9b353517-38b6-4664-a90c-b23f484c71c0'
  const factId = '8714e095-06ae-4657-a6d7-97c45d68f244'
  const quote = '突然头晕'
  const handoff = {
    version: 1, method: 'reception', reviewed: false, handedAt: at, priority: { at, quote },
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
  ]) {
    expect(previsitHandoffSchema.safeParse({ ...handoff, ...invalid }).success).toBe(false)
  }
})
