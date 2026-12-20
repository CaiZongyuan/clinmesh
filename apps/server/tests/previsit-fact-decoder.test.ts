import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { visitFactWriteSchema, visitFactConceptNames, type VisitFact } from '@clinmesh/contracts/visit-facts'
import { decodeChanges, jsonSchema } from '../src/modules/previsit/turn.ts'
import { emptyProcessing } from '../src/modules/previsit/diagnostics.ts'

const sessionId = '00000000-0000-4000-8000-000000000001'
const text = '合成引文'
const source = { kind: 'patient', sessionId, turn: 1, quote: text }
function decode(input: unknown) {
  const stats = emptyProcessing()
  const changes = decodeChanges([input], { sessionId, turn: 1, subject: 'self', text, quotes: [text], facts: [] }, stats, vi.fn())
  for (const { quote, ...fact } of changes) {
    expect(quote).toBe(text)
    visitFactWriteSchema.parse({ expectedVersion: 0, changes: [{ subject: 'self', ...fact, sources: [source] }] })
  }
  return { changes, stats }
}

type Slot = { anyOf: [{ properties: {
  status: { enum: string[] }, basis?: { enum: string[] }, q: { required: string[] }
} }, z.core.JSONSchema.JSONSchema] }
type Variant = z.core.JSONSchema.JSONSchema & {
  properties: { concept: { enum?: string[] }, history: Slot, now: Slot }
}
const variants = (jsonSchema.properties!.changes as { items: { anyOf: Variant[] } }).items.anyOf
// Zod 反向转换会丢失汉字范围的 Unicode 标志，名称直接用生成请求的原合同。
function eventSchema(variant: Variant) {
  const { conceptName, ...properties } = variant.properties
  return z.object({
    ...Object.fromEntries(Object.entries(properties).map(([key, field]) => [key, z.fromJSONSchema(field)])),
    conceptName: typeof conceptName === 'object' && conceptName.type === 'null' ? z.null() : visitFactWriteSchema.shape.changes.element.shape.conceptName.unwrap(),
  })
}
const range = { min: 1, max: 2, approx: null, unit: 'year' }
const values: Record<string, unknown> = {
  trigger: '情绪变化', additionalTriggers: ['日常活动或体力负荷'], relief: 'rest',
  character: '疼痛', additionalCharacters: [{ other: '针刺感' }], context: 'sitting',
  timing: 'morning', location: 'left-shoulder', example: 'stairs', source: 'checkup',
  medicationName: '氨氯地平', dose: '5 mg', amount: '每天一包',
  adherence: 'regular', severity: 0, years: 0, current: false, quitAgo: range, stoppedAgo: range,
  onset: range, episodeDuration: { numeric: false }, frequency: { min: 1, max: 2, per: 'day', approx: false },
}

it('枚举严格请求全部事件和时段，空限定与完整限定解码后都可直接写入', () => {
  for (const variant of variants) {
    const wire = eventSchema(variant)
    const key = variant.properties.concept.enum?.[0]
    for (const slot of ['history', 'now'] as const) {
      const { status, basis, q } = variant.properties[slot].anyOf[0].properties
      for (const state of status.enum) for (const full of [false, true]) {
        const input = {
          concept: key ?? 'symptom.custom', conceptName: key ? null : '自建', subject: null,
          history: null, now: null,
          [slot]: {
            status: state, quote: 0, factId: null, time: null, clearQ: [],
            ...(basis && { basis: basis.enum[0] }),
            q: Object.fromEntries(q.required.map(field => [field, full ? values[field] : null])),
          },
        }
        const { changes, stats } = decode(wire.parse(input))
        expect(stats.rejected).toEqual([])
        expect(changes).toHaveLength(1)
        expect(Object.keys(changes[0]!.q)).toEqual(full ? expect.arrayContaining(q.required) : [])
      }
    }
  }
})

const custom = variants.at(-1)!
const wire = eventSchema(custom)
function event(concept: string, fields: Record<string, unknown>, conceptName: string) {
  const keys = custom.properties.history.anyOf[0].properties.q.required
  return wire.parse({
    concept, conceptName, subject: 'self', now: null,
    history: { status: 'present', time: null, factId: null, quote: 0, clearQ: [],
      q: { ...Object.fromEntries(keys.map(key => [key, null])), ...fields } },
  })
}

it('自建分支重叠时去除冗余标准名称，保留否定布尔值和戒除时长', () => {
  for (const [concept, name] of Object.entries(visitFactConceptNames)) {
    if (concept.endsWith('.now')) continue
    const smoking = concept === 'behavior.smoking'
    const { changes } = decode(event(concept, smoking ? { current: false, quitAgo: range } : {}, name))
    expect(changes).toHaveLength(1)
    expect(changes[0]).not.toHaveProperty('conceptName')
    if (smoking) expect(changes[0]!.q).toEqual({ current: false, quitAgo: { min: 1, max: 2, unit: 'year' } })
  }
})

it('严格请求可表达的跨字段冲突在解码时逐项拒绝并定位', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    for (const [concept, name, q, path] of [
      ['history.hypertension', '高血压', { current: false }, ['q', 'current']],
      ['behavior.smoking', '其他名称', {}, ['conceptName']],
      ['behavior.smoking', '吸烟', { quitAgo: { ...range, max: 0 } }, ['q', 'quitAgo']],
      ['symptom.custom', '自建', { additionalTriggers: ['情绪变化'] }, ['q', 'additionalTriggers']],
      ['symptom.custom', '自建', { character: '疼痛', additionalCharacters: [{ other: 'pain' }] }, ['q', 'additionalCharacters']],
      ['symptom.custom', '自建', { trigger: '情绪变化', additionalTriggers: ['日常活动或体力负荷', '日常活动或体力负荷'] }, ['q', 'additionalTriggers']],
      ['symptom.custom.now', '自建', {}, ['concept']],
    ] as const) {
      const { changes, stats } = decode(event(concept, q, name))
      expect(changes).toHaveLength(0)
      expect(stats.schemaFailures).toMatchObject([{ concept, issues: expect.arrayContaining([{ path, code: expect.any(String) }]) }])
    }
  } finally {
    warn.mockRestore()
  }
})

it('旧工具空列表视同缺省，保留其他限定，新增时不得撤回字段', () => {
  const fact = { concept: 'symptom.chest-discomfort', subject: 'self', quote: text, time: null, status: 'present' }
  const q = { trigger: '情绪变化', additionalTriggers: [], additionalCharacters: [] }
  expect(decode({ ...fact, q }).changes[0]!.q).toEqual({ trigger: 'emotion' })
  expect(decode({ ...fact, q, clearQ: ['character'] }).stats.schemaFailures)
    .toMatchObject([{ issues: [{ path: ['clearQ'], code: 'custom' }] }])
})

it('自建分支命中词表时按事件基础键消除标准名称，再映射两个时段', () => {
  const input = event('symptom.chest-discomfort', {}, '胸部不适')
  const now = { ...z.object({ history: z.record(z.string(), z.unknown()) }).parse(input).history, basis: '患者明确描述说话时刻的状态' }
  const { changes } = decode(wire.parse({ ...input, now }))
  expect(changes.map(item => item.concept)).toEqual(['symptom.chest-discomfort', 'symptom.chest-discomfort.now'])
})

it('保留具体药名、用量和没有数字的估计病程', () => {
  for (const [concept, q] of [
    ['history.hypertension', { years: { estimate: '数年' } }],
    ['med.antihypertensive', { medicationName: '氨氯地平', dose: '5 mg', amount: '每天一次' }],
    ['behavior.smoking', { amount: '每天一包', years: 30 }],
  ]) {
    const { changes } = decode({ concept, q, status: 'present', quote: 0, time: null })
    expect(changes).toMatchObject([{ concept, q }])
  }
})

it('下级概念否认拒绝复用编号，诊断可回查且不影响同轮其他更正', () => {
  const stats = emptyProcessing()
  const reject = vi.fn()
  const concept = 'symptom.dizziness'
  const original: VisitFact = {
    concept, status: 'present', subject: 'self', q: {}, time: null, factId: sessionId,
    version: 1, revisions: [], sources: [{ ...source, kind: 'patient' }],
  }
  const changes = decodeChanges([
    { concept: concept + '.standing', conceptName: '站立时头晕', status: 'absent', time: null, q: {}, factId: 0, quote: 0 },
    { concept, status: 'present', time: '昨天', q: {}, factId: 0, quote: 0 },
  ], { sessionId, turn: 2, subject: 'self', text, quotes: [text], facts: [original] }, stats, reject)
  expect(stats.rejected).toEqual(['scoped-denial-revision'])
  expect(reject).toHaveBeenCalledWith('change')
  expect(changes[0]).not.toHaveProperty('factId')
  expect(changes).toMatchObject([
    { concept: concept + '.standing', status: 'absent', quote: text },
    { factId: sessionId, concept, time: '昨天' },
  ])
})
