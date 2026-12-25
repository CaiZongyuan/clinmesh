import type { ClinicalPromptCard, ClinicalPromptRuleOutItem, ClinicalPromptSuggestion } from '@clinmesh/contracts/clinical-prompt-cards'
import type { PackDismissTarget } from '../cds/index.ts'
import type { PreparationDraft } from './doctor-preparation-state.tsx'

/** 专病包提示卡在「待开具检验」「待确认诊断」建议清单里的一行。纯数据，不含界面元素。 */
export interface PackSuggestionRow {
  /** 不可勾选的原因（功能检查项目、目录无对应项目等）。 */
  referral?: boolean
  blockedReasonZh?: string | undefined
  /** 不采纳目标；`ruleOutItemId` 只在逐项不采纳排雷项时给出。 */
  dismiss?: PackDismissTarget | undefined
  /** 已逐项不采纳时的原因说明，留痕显示。 */
  dismissedNoteZh?: string | undefined
  itemCodes: readonly string[]
  key: string
  kind: 'diagnosis' | 'laboratory'
  label: string
  packId: string | null
  purposeZh?: string | undefined
  /** 已开显示“已开”，已出结果显示结果文字；这两类不再列为待开。 */
  settledText?: string | undefined
  state: 'dismissed' | 'ordered' | 'pending' | 'resulted'
  subtitle?: string | undefined
  /** 识别包“只提示”：不拦截、诊断行无勾选框。 */
  tipOnly: boolean
  /** 可勾选开具的草稿值；缺省表示该行不可勾选。 */
  value?: PreparationDraft | undefined
}

export interface ExternalUnverifiedFact {
  date?: string | undefined
  factId: string
  itemCode: string | undefined
  itemCodes: readonly string[]
  recordType: string
  sourceReference?: string | undefined
  recordVersion: string
  summary: string
}

const examinationReasonZh = '功能检查项目，请在上方快捷补加或检索行开具'

/** 建议与排雷项共有的可开立引用字段（排雷项的目录字段可为 null）。 */
type OrderableSuggestion = {
  [K in 'allowedIndicationCodes' | 'catalogItemId' | 'catalogItemKind' | 'catalogUnavailableReasonZh' | 'reviewedService']?: ClinicalPromptSuggestion[K] | null
}

/** 后端给出的可开立引用（目录项、带价复核快照、允许的适应症）→ 勾选值；没有引用时给不可勾选原因。 */
function orderable(item: OrderableSuggestion): Pick<PackSuggestionRow, 'blockedReasonZh' | 'value' | 'referral'> {
  if (item.catalogItemKind === 'laboratory' && item.catalogItemId) {
    if (!item.reviewedService) return { blockedReasonZh: '医院目录中没有可开立的对应项目' }
    const indicationCode = item.allowedIndicationCodes?.[0]
    if (!indicationCode) return { blockedReasonZh: '目录未提供可用指征' }
    return { value: { catalogItemId: item.catalogItemId, indicationCode, kind: 'laboratory', reviewedService: item.reviewedService, source: 'manual' } }
  }
  return { referral: item.catalogItemKind !== 'examination' && !item.catalogItemId, blockedReasonZh: item.catalogUnavailableReasonZh ?? (item.catalogItemKind === 'examination' ? examinationReasonZh : '医院目录中没有对应项目') }
}

function ruleOutRow(card: ClinicalPromptCard, item: ClinicalPromptRuleOutItem): PackSuggestionRow {
  const subtitle = [item.latestResult?.summaryZh, item.noteZh].filter(Boolean).join(' · ') || undefined
  const common = { subtitle, itemCodes: item.itemCodes, key: `${card.cardId}#${item.id}`, kind: 'laboratory' as const, label: item.labelZh, packId: card.packId, purposeZh: item.purposeZh, tipOnly: false }
  if (item.dismissal) return { ...common, dismissedNoteZh: item.dismissal.note, state: 'dismissed' }
  if (item.status !== 'not-ordered') return { ...common, settledText: item.status === 'ordered' ? '已开' : item.resultText ?? '已出结果', state: item.status }
  return { ...common, dismiss: { cardId: card.cardId, packId: card.packId, ruleOutItemId: item.id }, ...orderable(item), state: 'pending' }
}

function recognitionRows(kind: PackSuggestionRow['kind'], card: ClinicalPromptCard): PackSuggestionRow[] {
  const dismiss = { cardId: card.cardId, packId: card.packId }
  if (kind === 'diagnosis') {
    return [{ dismiss, itemCodes: [], key: card.cardId, kind, label: `${card.diseaseNameZh ?? card.summary}（待排）`, packId: card.packId,
      state: 'pending', subtitle: card.factSummaryZh ?? card.summary, tipOnly: true }]
  }
  return card.suggestions.filter(suggestion => suggestion.actionKind === 'draft-order').map(suggestion => ({
    dismiss, itemCodes: suggestion.itemCodes ?? [], key: `${card.cardId}#${suggestion.id}`, kind, label: suggestion.labelZh, packId: card.packId,
    state: 'pending' as const, tipOnly: true,
    ...orderable(suggestion),
  }))
}

/** 行尾不采纳按钮文字：只提示的识别行叫“忽略”，其余沿用页面的“移除”。 */
export const packDismissLabel = (row: Pick<PackSuggestionRow, 'tipOnly'>): string | undefined => row.tipOnly ? '忽略' : undefined

/** 开病历时的提示卡 → 当前清单（检验或诊断）要出的专病包行；已不采纳的卡不出行。 */
export function packSuggestionRows(kind: PackSuggestionRow['kind'], cards: readonly ClinicalPromptCard[]): PackSuggestionRow[] {
  return cards.filter(card => card.dismissal === null).flatMap(card => {
    if (card.category === 'rule-out-checklist') return kind === 'laboratory' ? card.ruleOutItems.map(item => ruleOutRow(card, item)) : []
    if (card.category === 'recognition') return recognitionRows(kind, card)
    return []
  })
}

/** 报告到达时的外院待核实事实；多个包对同一事实各出一张卡，按事实合并。 */
export function externalUnverifiedFacts(cards: readonly ClinicalPromptCard[]): ExternalUnverifiedFact[] {
  const facts = new Map<string, ExternalUnverifiedFact>()
  for (const card of cards) {
    const suggestion = card.suggestions.find(item => item.actionKind === 'verify-external-fact' || item.actionKind === 'verify-reported-fact')
    const ref = card.basedOnFactVersions[0]
    if (suggestion === undefined || ref === undefined || facts.has(ref.factId)) continue
    facts.set(ref.factId, {
      factId: ref.factId,
      itemCode: ref.itemCode,
      itemCodes: suggestion.itemCodes ?? [],
      recordType: ref.recordType,
      ...(ref.recordType === 'ClinicalReportedFact' ? { sourceReference: ref.recordId } : {}),
      recordVersion: ref.recordVersion,
      summary: card.factSummaryZh ?? card.summary,
    })
  }
  return [...facts.values()]
}

/** 汇总表尾快捷补加条需去重的检验目录项：已入待签批、AI 建议行及专病未处理高危排雷项。 */
export function collectExcludedQuickLabIds({
  adoptedIds,
  agentDraftIds,
  packRows,
}: {
  readonly adoptedIds: Iterable<string>
  readonly agentDraftIds: Iterable<string>
  readonly packRows: readonly PackSuggestionRow[]
}): ReadonlySet<string> {
  const ids = new Set<string>(adoptedIds)
  for (const id of agentDraftIds) ids.add(id)
  for (const row of packRows) {
    if (!row.tipOnly && row.state === 'pending' && row.value?.kind === 'laboratory') {
      ids.add(row.value.catalogItemId)
    }
  }
  return ids
}
