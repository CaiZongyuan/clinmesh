import { expect, it } from 'vitest'
import type { EvaluatedPackForPromptBuild } from '@clinmesh/core/clinical-prompt-cards'
import type { GuidelineCorpus } from '../src/infrastructure/sqlite/guideline-corpus.ts'
import { buildAdviceCandidates } from '../src/modules/cds/application/outpatient-advice-candidates.ts'
import { adviceInvestigationRow } from '@clinmesh/contracts/clinical-prompt-cards'
import {
  adviceOutputContract,
  bindAdviceCandidates,
  collectLocalPackGuidelineRefs,
  sanitizeClinicalOverview,
} from '../src/modules/cds/application/outpatient-advice-generator.ts'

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

it('检验选项包含默认 clinical-evaluation 时，模型选定 optionId 但未细分指征默认回退 clinical-evaluation', () => {
  const allowedIndicationCodes = [
    'clinical-evaluation',
    'acute-rule-out',
    'follow-up-recheck',
    'medication-safety-monitoring',
    'infection-screening',
  ]
  const scopes = ['outpatient']
  const options = [{ kind: 'laboratory', referenceCode: '2100404B' }]
  const catalog = buildAdviceCandidates(pack({ orderSets: [{ id: 'chest-pain', scopes, items: [
    { key: 'hs-ctni', titleZh: '高敏心肌肌钙蛋白 I', scopes, options },
  ] }] }), [], ([code]) => ({ catalogItemKind: 'laboratory', catalogItemId: `lab:${code!}`, allowedIndicationCodes }))

  const id = 'orderSets/chest-pain/hs-ctni'
  // 1. 选了 optionId 但 indicationCode 为 null -> 默认回退 clinical-evaluation，可直接生成一键加入草稿行
  const defaulted = bindAdviceCandidates(
    catalog.candidates,
    { candidateIds: [id], bindings: [{ id, optionId: 'O1', indicationCode: null, quote: null }] },
    new Set(),
  )![0]!
  expect(defaulted.indicationCode).toBe('clinical-evaluation')
  expect(adviceInvestigationRow(defaulted)?.value).toMatchObject({
    catalogItemId: 'lab:2100404B',
    indicationCode: 'clinical-evaluation',
  })

  // 2. 明确选中急症排查 -> 保持 acute-rule-out
  const explicit = bindAdviceCandidates(
    catalog.candidates,
    { candidateIds: [id], bindings: [{ id, optionId: 'O1', indicationCode: 'acute-rule-out', quote: null }] },
    new Set(),
  )![0]!
  expect(explicit.indicationCode).toBe('acute-rule-out')
  expect(adviceInvestigationRow(explicit)?.value).toMatchObject({
    catalogItemId: 'lab:2100404B',
    indicationCode: 'acute-rule-out',
  })

  // 3. 未选 optionId -> 不编造 indicationCode
  const noOption = bindAdviceCandidates(
    catalog.candidates,
    { candidateIds: [id], bindings: [{ id, optionId: null, indicationCode: null, quote: null }] },
    new Set(),
  )![0]!
  expect(noOption.indicationCode).toBeUndefined()
  expect(adviceInvestigationRow(noOption)).toBeUndefined()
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

it('clinicalOverview 安全守卫：专病态保留四卡、普通号硬剥离诊断/检查/治疗、违禁词拦截、超限局部降级不阻断核心建议', () => {
  const fullOverview = {
    keyInfo: {
      summary: '58岁男性，劳力性胸闷3周，休息数分钟缓解。',
      infoGaps: ['尚未记录心肺听诊', '缺少发作频率变化'],
    },
    diagnosis: {
      intro: '优先评估劳力性心肌缺血，同时排查非心源性胸痛。',
      items: [
        {
          candidateId: 'dx-cand-1',
          code: 'I20.800',
          label: '劳力性心绞痛',
          rationale: '典型劳力诱发胸闷、休息缓解。',
          missingEvidence: '尚缺心电图与肌钙蛋白。',
        },
      ],
    },
    workup: {
      goal: '排除急性心肌损伤并评估心肌缺血。',
      strategy: '优先 12 导联心电图及高敏肌钙蛋白。',
    },
    treatment: {
      goal: '确诊后控制缺血症状并启动二级预防。',
      strategy: '核实阿司匹林耐受性与出血风险。',
      medicationNotes: ['开具他汀前核对基线肝酶'],
      dispositionAlert: '如静息胸痛持续超过 15 分钟请评估急诊转运或住院收治。',
    },
  }

  // 1. 专病态完整保留
  const activeSanitized = sanitizeClinicalOverview(fullOverview, { hasActivePack: true })
  expect(activeSanitized).toEqual(fullOverview)

  // 2. 普通号硬剥离 diagnosis/workup/treatment，仅保留 keyInfo
  const generalSanitized = sanitizeClinicalOverview(fullOverview, { hasActivePack: false })
  expect(generalSanitized).toEqual({ keyInfo: fullOverview.keyInfo })
  expect(generalSanitized?.diagnosis).toBeUndefined()
  expect(generalSanitized?.workup).toBeUndefined()
  expect(generalSanitized?.treatment).toBeUndefined()

  // 3. 违禁模式（Case Truth / nice.org.uk / 中医西医标签）被过滤
  const forbiddenSanitized = sanitizeClinicalOverview({
    keyInfo: {
      summary: '建议结合中医辨证和西医治疗',
      infoGaps: ['合法缺口', 'caseTruth 泄露内容', '参考 nice.org.uk 指南'],
    },
    diagnosis: { intro: 'hiddenDiagnosis 提示' },
  }, { hasActivePack: true })
  expect(forbiddenSanitized).toEqual({
    keyInfo: { infoGaps: ['合法缺口'] },
  })

  // 4. candidateId 白名单剥离与 diagnosis.items 去重
  const whitelistSanitized = sanitizeClinicalOverview({
    diagnosis: {
      items: [
        { candidateId: 'dx-valid', code: 'I20.800', label: '劳力性心绞痛', rationale: '第一条保留' },
        { candidateId: 'dx-valid', code: 'I20.800', label: '劳力性心绞痛（重复）', rationale: '重复应被去重' },
        { candidateId: 'dx-hallucinated', code: 'I26.9', label: '急性肺栓塞', rationale: '无效 candidateId 被剥离但保留诊断' },
        { code: 'i26.9', label: '肺栓塞重复码', rationale: '同 code 忽略大小写去重' },
      ],
    },
  }, { hasActivePack: true, allowedCandidateIds: new Set(['dx-valid']) })
  expect(whitelistSanitized?.diagnosis?.items).toEqual([
    { candidateId: 'dx-valid', code: 'I20.800', label: '劳力性心绞痛', rationale: '第一条保留' },
    { code: 'I26.9', label: '急性肺栓塞', rationale: '无效 candidateId 被剥离但保留诊断' },
  ])

  // 5. adviceOutputContract 容错降级：clinicalOverview 超限或结构非法时剥离降级，不放大整轮校验失败
  const contract = adviceOutputContract([], false, { packs: [], guidelines: [], evidence: [], hasActivePack: true })
  const parsedWithOversizedOverview = contract.parse({
    judgment: '活动后胸闷 3 周。',
    questions: ['静息时是否发作？'],
    missing: ['心肺听诊'],
    candidateIds: [],
    citedGuidelineIds: [],
    keyEvidenceIds: [],
    clinicalOverview: {
      keyInfo: { summary: '超'.repeat(400), infoGaps: ['有效缺口'] },
      diagnosis: { intro: '有效引导', items: [{ label: '冠心病', unknownProp: 1 }] },
      workup: { goal: '有效检查目标', extraField: 'reject-card' },
      treatment: { goal: '有效治疗目标', medicationNotes: ['1', '2', '3', '4', '5'] },
    },
  })
  expect(parsedWithOversizedOverview).toBeDefined()
  expect(parsedWithOversizedOverview?.judgment).toBe('活动后胸闷 3 周。')
  expect(parsedWithOversizedOverview?.clinicalOverview).toEqual({
    keyInfo: { infoGaps: ['有效缺口'] },
    diagnosis: { intro: '有效引导' },
    treatment: { goal: '有效治疗目标' },
  })
})
