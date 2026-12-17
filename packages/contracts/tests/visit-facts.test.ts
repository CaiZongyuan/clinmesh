import { expect, it } from 'vitest'
import { latestVisitFacts, visitFactsSchema, visitFactWriteSchema, type VisitFact } from '@clinmesh/contracts/visit-facts'

const source = { kind: 'patient', sessionId: '00000000-0000-4000-8000-000000000001', turn: 1, quote: '这几天头晕' } as const
const first: VisitFact = {
  subject: 'father', concept: 'symptom.dizziness', status: 'present', q: {}, time: null, sources: [source],
  factId: '00000000-0000-4000-8000-000000000002', version: 1, revisions: [],
}

it('G3 PV-10 按稳定身份选择最高版本，同概念的独立事实互不覆盖', () => {
  const second: VisitFact = { ...first, subject: 'mother', version: 2 }
  const other: VisitFact = { ...first, factId: '00000000-0000-4000-8000-000000000003' }
  expect(latestVisitFacts([second, first, other])).toEqual([second, other])
  expect(visitFactsSchema.safeParse({ version: 2, facts: [first, second], clues: [] }).success).toBe(false)
  expect(visitFactsSchema.safeParse({ version: 1, facts: [second], clues: [] }).success).toBe(false)
})

it('G2 G4 拒绝空出处、第五态、跨概念限定与倒置时长范围', () => {
  const change = { subject: 'self', concept: 'symptom.dizziness', status: 'present', time: null, q: {}, sources: [source] }
  for (const bad of [
    { sources: [] }, { sources: [{ ...source, quote: '  ' }] }, { status: 'normal' }, { subject: 'unspecified' },
    { concept: 'dizziness' }, { q: { current: true } }, { q: { onset: { min: 3, max: 1, unit: 'week' } } },
  ]) {
    expect(visitFactWriteSchema.safeParse({ expectedVersion: 0, changes: [{ ...change, ...bad }] }).success).toBe(false)
  }
})
