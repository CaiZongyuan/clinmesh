import { clinicalPromptBundleSchema } from '@clinmesh/contracts/clinical-prompt-cards'
import { describe, expect, it } from 'vitest'
import { externalUnverifiedFacts, packDismissLabel, packSuggestionRows } from './pack-suggestion-model.ts'

const at = '2026-11-30T10:00:00+08:00'
const card = (extra: object) => ({
  basedOnFactVersions: [], blockingTier: 'none', cardId: 'c1', category: 'rule-out-checklist', deliveryMode: 'display', detail: '详情',
  indicator: 'warning', knowledgeSnapshotVersion: '1', knowledgeStatus: 'published', packId: 'p-1', packVersion: '1',
  source: { label: '来源' }, summary: '摘要', timing: 'encounter-open', ...extra,
})
const parse = (cards: object[]) => clinicalPromptBundleSchema.parse({ blockedAuditCount: 0, cards, evaluatedAt: at, historicalReplay: null, llmInvocationCount: 0, sideBySideGroups: [], subjectId: 'c', subjectKind: 'outpatient' }).cards
const reviewed = (id: string) => ({ id, outpatientBilling: null, version: 2 })
const ruleOut = (id: string, status: string, extra: object = {}) => ({ id, itemCodes: ['11-1'], labelZh: `项目${id}`, purposeZh: '排查心梗', status, ...extra })

describe('packSuggestionRows', () => {
  it('排雷项按目录类别分流到检验页与功能检查页，并按状态分为可勾选、不可勾选与已开/结果', () => {
    const cards = parse([card({ ruleOutItems: [
      ruleOut('a', 'not-ordered', { allowedIndicationCodes: ['routine-screening', 'clinical-evaluation'], catalogItemId: 'lab-a', catalogItemKind: 'laboratory', reviewedService: reviewed('lab-a') }),
      ruleOut('b', 'not-ordered', { catalogItemId: 'exam-b', catalogItemKind: 'examination', reviewedService: reviewed('exam-b') }),
      ruleOut('c', 'not-ordered', { catalogUnavailableReasonZh: '目录中没有对应项目' }),
      ruleOut('d', 'ordered', { catalogItemId: 'lab-d', catalogItemKind: 'laboratory' }),
      ruleOut('e', 'resulted', { resultText: '窦性心律', catalogItemKind: 'examination' }),
    ] })])
    const labRows = packSuggestionRows('laboratory', cards)
    expect(labRows.map(row => [row.label, row.state])).toEqual([['项目a', 'pending'], ['项目c', 'pending'], ['项目d', 'ordered']])
    expect(labRows[0]).toMatchObject({ purposeZh: '排查心梗', tipOnly: false, value: { kind: 'laboratory', catalogItemId: 'lab-a', indicationCode: 'clinical-evaluation', reviewedService: reviewed('lab-a'), source: 'manual' } })
    expect(labRows[0]!.dismiss).toEqual({ cardId: 'c1', packId: 'p-1', ruleOutItemId: 'a' })
    expect(labRows[1]).toMatchObject({ blockedReasonZh: '目录中没有对应项目' })
    expect(labRows[1]!.value).toBeUndefined()
    expect(labRows[2]!.dismiss).toBeUndefined()
    expect(labRows[2]!.settledText).toBe('已开')

    const examRows = packSuggestionRows('examination', cards)
    expect(examRows.map(row => [row.label, row.state])).toEqual([['项目b', 'pending'], ['项目e', 'resulted']])
    expect(examRows[0]).toMatchObject({
      dismiss: { cardId: 'c1', packId: 'p-1', ruleOutItemId: 'b' },
      examinationOrder: { indication: '排查心梗', reviewedService: reviewed('exam-b'), serviceId: 'exam-b' },
      kind: 'examination',
      purposeZh: '排查心梗',
      tipOnly: false,
    })
    expect(examRows[0]!.blockedReasonZh).toBeUndefined()
    expect(examRows[1]!.settledText).toBe('窦性心律')
  })

  it('排雷项没有可开立引用时不可勾选；允许的适应症不含默认值时取第一个', () => {
    const cards = parse([card({ ruleOutItems: [
      ruleOut('a', 'not-ordered', { catalogItemId: 'lab-a', catalogItemKind: 'laboratory' }),
      ruleOut('b', 'not-ordered', { allowedIndicationCodes: ['routine-screening'], catalogItemId: 'lab-b', catalogItemKind: 'laboratory', reviewedService: reviewed('lab-b') }),
      ruleOut('c', 'not-ordered', { catalogItemId: 'exam-c', catalogItemKind: 'examination' }),
    ] })])
    const rows = packSuggestionRows('laboratory', cards)
    expect(rows[0]).toMatchObject({ blockedReasonZh: '医院目录中没有可开立的对应项目' })
    expect(rows[0]!.value).toBeUndefined()
    expect(rows[1]!.value).toMatchObject({ indicationCode: 'routine-screening' })

    const examRows = packSuggestionRows('examination', cards)
    expect(examRows[0]).toMatchObject({ blockedReasonZh: '医院目录中没有可开立的对应项目' })
    expect(examRows[0]!.examinationOrder).toBeUndefined()
  })

  it('已逐项不采纳的排雷项不再出待开行，留痕为已不采纳及理由', () => {
    const dismissal = { auditId: 'a', dismissedAt: at, dismissedByActorId: 'u', note: '已排除心梗', reasonCode: 'clinical-judgement' }
    const rows = packSuggestionRows('laboratory', parse([card({ ruleOutItems: [ruleOut('a', 'not-ordered', { dismissal }), ruleOut('b', 'not-ordered')] })]))
    expect(rows.map(row => [row.label, row.state])).toEqual([['项目a', 'dismissed'], ['项目b', 'pending']])
    expect(rows[0]).toMatchObject({ dismissedNoteZh: '已排除心梗' })
    expect(rows[0]!.dismiss).toBeUndefined()
  })

  it('排雷行副标题取后端最近结果摘要与说明，空字段不显示', () => {
    const latestResult = { abnormal: false, count: 1, factId: 'f1', observedAt: at, requiredCount: 2, summaryZh: '第 1 次 7 ng/L 正常', valueText: '7 ng/L' }
    const rows = packSuggestionRows('laboratory', parse([card({ ruleOutItems: [
      ruleOut('a', 'not-ordered', { latestResult, noteZh: '需 2 次正常；未核对采血间隔' }),
      ruleOut('b', 'not-ordered', { noteZh: '孕期 D-二聚体生理性升高' }),
      ruleOut('c', 'not-ordered', { latestResult }),
      ruleOut('d', 'not-ordered'),
    ] })]))
    expect(rows.map(row => row.subtitle)).toEqual(['第 1 次 7 ng/L 正常 · 需 2 次正常；未核对采血间隔', '孕期 D-二聚体生理性升高', '第 1 次 7 ng/L 正常', undefined])
  })

  it('只在待开具检验出现排雷行，诊断页没有', () => {
    expect(packSuggestionRows('diagnosis', parse([card({ ruleOutItems: [ruleOut('a', 'not-ordered', { catalogItemId: 'lab-a', catalogItemKind: 'laboratory' })] })]))).toEqual([])
  })

  it('识别卡在诊断页出一行“××（待排）”：只提示、无勾选值、可忽略，线索取事实摘要', () => {
    const rows = packSuggestionRows('diagnosis', parse([card({ cardId: 'rec-1', category: 'recognition', summary: '疑似某病识别提示', diseaseNameZh: '家族性高胆固醇血症（FH）', factSummaryZh: 'LDL-C 5.5 mmol/L（2023）' })]))
    expect(rows).toEqual([expect.objectContaining({
      dismiss: { cardId: 'rec-1', packId: 'p-1' }, label: '家族性高胆固醇血症（FH）（待排）', state: 'pending', subtitle: 'LDL-C 5.5 mmol/L（2023）', tipOnly: true,
    })])
    expect(rows[0]!.value).toBeUndefined()
    expect(packDismissLabel(rows[0]!, true)).toBe('忽略')
    expect(packDismissLabel({ kind: 'laboratory', tipOnly: false }, true)).toBeUndefined()
  })

  it('识别卡的建议检查进待开具检验，只提示且可勾选；已不采纳的卡不出行', () => {
    const cards = parse([
      card({ cardId: 'rec-1', category: 'recognition', suggestions: [{ actionKind: 'draft-order', catalogItemId: 'lab-tsh', catalogItemKind: 'laboratory', id: 's1', labelZh: '甲状腺功能（TSH）', reviewedService: reviewed('lab-tsh') }] }),
      card({ cardId: 'rec-2', category: 'recognition', dismissal: { auditId: 'a', dismissedAt: at, dismissedByActorId: 'u', note: '已排除', reasonCode: 'clinical-judgement' }, suggestions: [{ actionKind: 'draft-order', catalogItemId: 'lab-x', catalogItemKind: 'laboratory', id: 's2', labelZh: '其他' }] }),
    ])
    const rows = packSuggestionRows('laboratory', cards)
    expect(rows).toEqual([expect.objectContaining({ dismiss: { cardId: 'rec-1', packId: 'p-1' }, label: '甲状腺功能（TSH）', tipOnly: true, value: expect.objectContaining({ catalogItemId: 'lab-tsh', reviewedService: reviewed('lab-tsh') }) })])
  })
})

describe('externalUnverifiedFacts', () => {
  const external = (factId: string, extra: object = {}) => card({
    cardId: `ext-${factId}`, category: 'missing-fact', summary: '外院血清肌酐待形式核实', timing: 'report-arrived',
    basedOnFactVersions: [{ factId, itemCode: '2160-0', recordId: 'r', recordType: 'Observation', recordVersion: '3' }],
    suggestions: [{ actionKind: 'verify-external-fact', id: 'v', itemCodes: ['2160-0'], labelZh: '形式核实外院血清肌酐' }], ...extra,
  })
  it('取待核实事实并按事实合并多个包的重复卡', () => {
    const facts = externalUnverifiedFacts(parse([external('f1'), external('f1', { packId: 'p-2', cardId: 'ext-2' }), card({ cardId: 'other' })]))
    expect(facts).toEqual([{ factId: 'f1', itemCode: '2160-0', itemCodes: ['2160-0'], recordType: 'Observation', recordVersion: '3', summary: '外院血清肌酐待形式核实' }])
  })
})
