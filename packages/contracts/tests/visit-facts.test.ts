import { expect, it } from 'vitest'
import {
  latestVisitFacts, visitFactConceptNames, visitFactDisplayName, visitFactsSchema, visitFactVocabulary,
  visitFactWriteSchema, type VisitFact,
} from '@clinmesh/contracts/visit-facts'
import { formatFactStatus, formatPatientFact } from '@clinmesh/contracts/visit-fact-display'

const source = { kind: 'patient', sessionId: '00000000-0000-4000-8000-000000000001', turn: 1, quote: '这几天头晕' } as const
const first: VisitFact = {
  subject: 'father', concept: 'symptom.dizziness', status: 'present', q: {}, time: null, sources: [source],
  factId: '00000000-0000-4000-8000-000000000002', version: 1, revisions: [],
}

it('G3 按稳定身份选择最高版本，同概念的独立事实互不覆盖', () => {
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

it('词表名称覆盖全部键，词表内外的事实都能取得中文显示名', () => {
  expect(Object.keys(visitFactConceptNames).sort()).toEqual(Object.keys(visitFactVocabulary.shape).sort())
  expect(visitFactDisplayName(first)).toBe('头晕')
  expect(visitFactConceptNames['med.antacid']).toBe('胃药 / 抑酸药')
  const facts = [
    { ...first, concept: 'symptom.tinnitus.left-ear', conceptName: '左耳耳鸣', q: { timing: '夜间' } },
    { ...first, factId: '00000000-0000-4000-8000-000000000003', concept: 'procedure.appendectomy', conceptName: '阑尾切除术' },
    { ...first, factId: '00000000-0000-4000-8000-000000000004', concept: 'history.asthma', conceptName: '哮喘' },
  ]
  const snapshot = visitFactsSchema.parse({ version: 1, facts, clues: [] })
  expect(snapshot.facts.map(visitFactDisplayName)).toEqual(['左耳耳鸣', '阑尾切除术', '哮喘'])
})

it('写入和快照都拒绝非法概念键、缺失或无效的中文名、越界限定和额外字段', () => {
  const change = { subject: 'self', concept: 'symptom.palpitations', conceptName: '心悸', status: 'present', time: null, q: {}, sources: [source] }
  const invalidKeys = [
    'palpitations', 'other.palpitations', 'symptom.', 'symptom..pain', 'symptom.Pain', 'symptom.耳鸣',
    'symptom.ear_pain', 'symptom.-pain', 'symptom.ear--pain', 'symptom.pain-', 'symptom.ear.pain ', 'symptom.ear.',
  ]
  for (const bad of [
    ...invalidKeys.map(concept => ({ concept })),
    ...[undefined, '', '  ', 'palpitations', '心\n悸', '心'.repeat(41)].map(conceptName => ({ conceptName })),
    { extra: true }, { q: { extra: true } }, { q: { current: '是' } }, { q: { frequency: { min: 3, max: 2, per: 'day' } } },
    { concept: 'symptom.dizziness' },
    { concept: 'symptom.syncope', conceptName: undefined, q: { trigger: '活动' } },
  ]) {
    const item = { ...change, ...bad }
    expect(visitFactWriteSchema.safeParse({ expectedVersion: 0, changes: [item] }).success, JSON.stringify(bad)).toBe(false)
    expect(visitFactsSchema.safeParse({ version: 1, facts: [{ ...first, ...item }], clues: [] }).success, JSON.stringify(bad)).toBe(false)
  }
})

it('多诱因与多性质在最终事实中须有主项、无重复且符合概念范围', () => {
  const accepts = (q: unknown) => visitFactsSchema.safeParse({ version: 1, facts: [{ ...first, q }], clues: [] }).success
  expect(accepts({ trigger: 'exercise', additionalTriggers: ['emotion', '受凉'] })).toBe(true)
  expect(accepts({ additionalTriggers: ['emotion'] })).toBe(false)
  expect(accepts({ trigger: 'exercise', additionalTriggers: ['exercise'] })).toBe(false)
  expect(accepts({ trigger: 'exercise', additionalTriggers: ['emotion', 'emotion'] })).toBe(false)
  expect(accepts({ character: 'pain', additionalCharacters: ['pressure'] })).toBe(false)
})

it('拒答与不详仅在 unknown 状态下允许，且展示文案不会退化为否认', () => {
  const base = {
    subject: 'self' as const,
    concept: 'history.hypertension',
    q: {},
    time: null,
    sources: [source],
  }
  const declined = visitFactWriteSchema.parse({
    expectedVersion: 0,
    changes: [{ ...base, status: 'unknown', unknownReason: 'declined' }],
  })
  const unsure = visitFactWriteSchema.parse({
    expectedVersion: 0,
    changes: [{ ...base, status: 'unknown', unknownReason: 'unsure' }],
  })
  expect(declined.changes[0]).toMatchObject({ status: 'unknown', unknownReason: 'declined' })
  expect(unsure.changes[0]).toMatchObject({ status: 'unknown', unknownReason: 'unsure' })

  for (const status of ['present', 'absent', 'not-asked'] as const) {
    expect(visitFactWriteSchema.safeParse({
      expectedVersion: 0,
      changes: [{ ...base, status, unknownReason: 'declined' }],
    }).success).toBe(false)
    expect(visitFactsSchema.safeParse({
      version: 1,
      facts: [{ ...first, concept: base.concept, status, unknownReason: 'unsure' }],
      clues: [],
    }).success).toBe(false)
  }

  expect(formatFactStatus('unknown', true, 'declined')).toBe('拒答')
  expect(formatFactStatus('unknown', false, 'declined')).toBe('Declined')
  expect(formatFactStatus('unknown', true, 'unsure')).toBe('不详')
  expect(formatFactStatus('unknown', true)).toBe('不详')
  expect(formatFactStatus('absent', true)).toBe('否认')
  expect(formatFactStatus('not-asked', true)).toBe('未问及')
  expect(formatPatientFact({ concept: base.concept, q: {}, time: null, status: 'unknown', unknownReason: 'declined' })).toBe('暂不回答有没有高血压')
  expect(formatPatientFact({ concept: base.concept, q: {}, time: null, status: 'unknown', unknownReason: 'unsure' })).toBe('说不清有没有高血压')
  expect(formatPatientFact({ concept: base.concept, q: {}, time: null, status: 'unknown' })).toBe('说不清有没有高血压')
  expect(formatPatientFact({ concept: base.concept, q: {}, time: null, status: 'not-asked' })).toBe('有没有高血压')
  expect(formatPatientFact({ concept: base.concept, q: {}, time: null, status: 'absent' })).toBe('没有高血压')
})

it('A01 自建耳鸣概念支持左耳定位与三天改口五天校验', () => {
  const day3 = {
    subject: 'self' as const,
    concept: 'symptom.tinnitus',
    conceptName: '耳鸣',
    status: 'present' as const,
    q: { location: '左耳', onset: { min: 3, max: 3, unit: 'day' as const } },
    time: '三天',
    sources: [{ ...source, quote: '左耳耳鸣三天了' }],
  }
  const day5 = {
    ...day3,
    factId: first.factId,
    q: { location: '左耳', onset: { min: 5, max: 5, unit: 'day' as const } },
    time: '五天',
    sources: [...day3.sources, { ...source, turn: 2, quote: '不对，是五天了' }],
  }
  expect(visitFactWriteSchema.parse({ expectedVersion: 0, changes: [day3] }).changes[0]).toMatchObject(day3)
  expect(visitFactWriteSchema.parse({ expectedVersion: 1, changes: [day5] }).changes[0]).toMatchObject(day5)
  expect(visitFactDisplayName(day3)).toBe('耳鸣')
})
