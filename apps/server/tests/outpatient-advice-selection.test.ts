import { expect, it } from 'vitest'
import type { EvaluatedPackForPromptBuild } from '@clinmesh/core/clinical-prompt-cards'
import type { GuidelineCorpus } from '../src/infrastructure/sqlite/guideline-corpus.ts'
import { buildAdviceCandidates } from '../src/modules/cds/application/outpatient-advice-candidates.ts'
import { adviceInvestigationRow } from '@clinmesh/contracts/clinical-prompt-cards'
import { bindAdviceCandidates, collectLocalPackGuidelineRefs } from '../src/modules/cds/application/outpatient-advice-generator.ts'

function pack(fields: object) {
  return { effective: { pack: { manifest: { id: 'test', version: '1' }, ...fields } } } as EvaluatedPackForPromptBuild
}

it('同来源第 12 页先于第 2 页，版本不同的同页也不混引', () => {
  const references = [12, 2].map(page => ({ page, sourceId: 'guide', version: 'v1', fragments: ['备用'] }))
  const corpus = { readReferences: () => ({ guidelines: [
    { id: 'guide', version: 'v1', locator: 'PDF 物理第 12 页', text: '十二' },
    { id: 'guide', version: 'v2', locator: 'PDF 物理第 2 页', text: '其他版本' },
    { id: 'guide', version: 'v1', locator: 'PDF 物理第 02 页 · 片段 1', text: '二' },
  ] }) } as unknown as GuidelineCorpus
  const refs = collectLocalPackGuidelineRefs(pack({ guidelineTopics: [{ references }] }), corpus)
  expect(refs.map(ref => ref.quote)).toEqual(['十二', '二'])
})

it.each(['B', 'A'])('多个选项及指征，%s 在前时不预填提案', first => {
  const allowedIndicationCodes = first === 'B' ? ['B', 'A'] : ['A', 'B']
  const scopes = ['outpatient']
  const options = ['one', 'two'].map(referenceCode => ({ kind: 'laboratory', referenceCode }))
  const catalog = buildAdviceCandidates(pack({ orderSets: [{ id: 'tests', scopes, items: [
    { key: 'lab', titleZh: '检验', scopes, options },
  ] }] }), [], ([code]) => ({ catalogItemKind: 'laboratory', catalogItemId: code!, allowedIndicationCodes }))
  expect(catalog.proposals.has('orderSets/tests/lab')).toBe(false)
  expect(catalog.candidates[0]?.options).toMatchObject([
    { optionId: 'O1', catalogItemId: 'one', allowedIndicationCodes },
    { optionId: 'O2', catalogItemId: 'two', allowedIndicationCodes },
  ])
  const id = 'orderSets/tests/lab'
  const binding = { id, optionId: 'O2', indicationCode: 'A', quote: null }
  const select = (patch: Partial<Record<'quote' | 'optionId' | 'indicationCode', string | null>>) => bindAdviceCandidates(
    catalog.candidates, { candidateIds: [id], quote: '坐公交', bindings: [{ ...binding, ...patch }] }, new Set(['今天坐公交']),
  )
  const selected = select({})![0]!
  expect(selected.quote).toBeUndefined()
  expect(adviceInvestigationRow(selected)?.value).toMatchObject({ catalogItemId: 'two', indicationCode: 'A' })
  expect(adviceInvestigationRow(select({ indicationCode: null })![0]!)).toBeUndefined()
  expect(select({ indicationCode: 'C' })).toBeUndefined()
  expect(select({ optionId: 'O3' })).toBeUndefined()
  expect(select({ quote: '伪造原话' })).toBeUndefined()
})

it('按条目定位绑定问题，不把模型给出的原话或选项写入诊断', () => {
  const id = 'orderSets/test/lab'
  const candidate = { id, kind: 'investigation' as const, label: '检验', source: 'test' }
  const binding = { id, quote: null, optionId: null, indicationCode: null }
  expect(bindAdviceCandidates([candidate, candidate], { candidateIds: [id] }, new Set())).toBeUndefined()
  const problems: unknown[] = []
  for (const patch of [{ quote: '模型虚构' }, { optionId: '越界' }, { indicationCode: '自由文本' }]) {
    expect(bindAdviceCandidates([candidate], {
      candidateIds: [id], bindings: [{ ...binding, ...patch }],
    }, new Set(), (...problem) => {
      problems.push(problem)
      return undefined
    })).toBeUndefined()
  }
  expect(problems).toEqual([
    ['出处', 'bindings.0.quote', 'quote_not_found', id],
    ['选项', 'bindings.0.optionId', 'unknown_option', id],
    ['指征', 'bindings.0.indicationCode', 'invalid_indication', id],
  ])
})
