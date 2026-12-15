import type { ClinicalPromptCard, ClinicalPromptRuleOutItem, ClinicalPromptSuggestion } from '@clinmesh/contracts/clinical-prompt-cards'
import type { ReviewedInvestigationService } from '@clinmesh/contracts/investigation-billing'
import type { PackDismissTarget } from '../cds/index.ts'
import type { PreparationDraft } from './doctor-preparation-state.tsx'

/** 专病包提示卡在「待开具检验」「待开具功能检查」「待确认诊断」建议清单里的一行。纯数据，不含界面元素。 */
export interface PackSuggestionRow {
  /** 不可勾选的原因（目录无对应项目等）。 */
  blockedReasonZh?: string | undefined
  /** 不采纳目标；`ruleOutItemId` 只在逐项不采纳排雷项时给出。 */
  dismiss?: PackDismissTarget | undefined
  diseaseName?: string | undefined
  /** 已逐项不采纳时的原因说明，留痕显示。 */
  dismissedNoteZh?: string | undefined
  /** 可在「功能检查」页直接勾选开具的项目载荷。 */
  examinationOrder?: {
    indication: string
    reviewedService?: ReviewedInvestigationService | undefined
    serviceId: string
  } | undefined
  itemCodes: readonly string[]
  key: string
  kind: 'diagnosis' | 'examination' | 'laboratory'
  label: string
  packId: string | null
  purposeZh?: string | undefined
  /** 已开显示“已开”，已出结果显示结果文字；这两类不再列为待开。 */
  settledText?: string | undefined
  state: 'dismissed' | 'ordered' | 'pending' | 'resulted'
  subtitle?: string | undefined
  /** 识别包“只提示”：不拦截、诊断行无勾选框。 */
  tipOnly: boolean
  /** 可勾选开具的草稿值（检验/诊断）；缺省表示该行不可勾选。 */
  value?: PreparationDraft | undefined
}

export interface ExternalUnverifiedFact {
  factId: string
  itemCode: string | undefined
  itemCodes: readonly string[]
  recordType: string
  recordVersion: string
  summary: string
}

/** 建议与排雷项共有的可开立引用字段（排雷项的目录字段可为 null）。 */
type OrderableSuggestion = {
  [K in 'allowedIndicationCodes' | 'catalogItemId' | 'catalogItemKind' | 'catalogUnavailableReasonZh' | 'reviewedService']?: ClinicalPromptSuggestion[K] | null
}

function ruleOutTargetKind(item: Pick<OrderableSuggestion, 'catalogItemKind'>): 'examination' | 'laboratory' {
  return item.catalogItemKind === 'examination' ? 'examination' : 'laboratory'
}

/** 后端给出的可开立引用（目录项、带价复核快照、允许的适应症）→ 勾选值；没有引用时给不可勾选原因。 */
function orderable(
  kind: 'examination' | 'laboratory',
  item: OrderableSuggestion,
  defaultIndication: string,
): Pick<PackSuggestionRow, 'blockedReasonZh' | 'examinationOrder' | 'value'> {
  if (kind === 'examination') {
    if (item.catalogItemKind === 'examination' && item.catalogItemId) {
      if (!item.reviewedService) return { blockedReasonZh: '医院目录中没有可开立的对应项目' }
      return {
        examinationOrder: {
          indication: defaultIndication,
          reviewedService: item.reviewedService,
          serviceId: item.catalogItemId,
        },
      }
    }
    return { blockedReasonZh: item.catalogUnavailableReasonZh ?? '医院目录中没有对应项目' }
  }
  if (item.catalogItemKind === 'laboratory' && item.catalogItemId) {
    if (!item.reviewedService) return { blockedReasonZh: '医院目录中没有可开立的对应项目' }
    const allowed = item.allowedIndicationCodes ?? []
    const indicationCode = allowed.length === 0 || allowed.includes('clinical-evaluation') ? 'clinical-evaluation' : allowed[0]!
    return { value: { catalogItemId: item.catalogItemId, indicationCode, kind: 'laboratory', reviewedService: item.reviewedService, source: 'manual' } }
  }
  return { blockedReasonZh: item.catalogUnavailableReasonZh ?? '医院目录中没有对应项目' }
}

function ruleOutRow(card: ClinicalPromptCard, item: ClinicalPromptRuleOutItem, kind: 'examination' | 'laboratory'): PackSuggestionRow {
  const subtitle = [item.latestResult?.summaryZh, item.noteZh].filter(Boolean).join(' · ') || undefined
  const common = { subtitle, itemCodes: item.itemCodes, key: `${card.cardId}#${item.id}`, kind, label: item.labelZh, packId: card.packId, purposeZh: item.purposeZh, tipOnly: false }
  if (item.dismissal) return { ...common, dismissedNoteZh: item.dismissal.note, state: 'dismissed' }
  if (item.status !== 'not-ordered') return { ...common, settledText: item.status === 'ordered' ? '已开' : item.resultText ?? '已出结果', state: item.status }
  return { ...common, dismiss: { cardId: card.cardId, packId: card.packId, ruleOutItemId: item.id }, ...orderable(kind, item, item.purposeZh || item.labelZh), state: 'pending' }
}

function recognitionRows(kind: PackSuggestionRow['kind'], card: ClinicalPromptCard): PackSuggestionRow[] {
  const dismiss = { cardId: card.cardId, packId: card.packId }
  if (kind === 'diagnosis') {
    return [{ dismiss, diseaseName: card.diseaseNameZh ?? undefined, itemCodes: [], key: card.cardId, kind, label: `${card.diseaseNameZh ?? card.summary}（待排）`, packId: card.packId,
      state: 'pending', subtitle: card.factSummaryZh ?? card.summary, tipOnly: true }]
  }
  return card.suggestions
    .filter(suggestion => suggestion.actionKind === 'draft-order' && ruleOutTargetKind(suggestion) === kind)
    .map(suggestion => ({
      dismiss, itemCodes: suggestion.itemCodes ?? [], key: `${card.cardId}#${suggestion.id}`, kind, label: suggestion.labelZh, packId: card.packId,
      state: 'pending' as const, tipOnly: true,
      ...orderable(kind, suggestion, suggestion.labelZh),
    }))
}

/** 识别卡在检验/功能检查区可能对应多项建议，按钮写明忽略范围。 */
export function packDismissLabel(row: Pick<PackSuggestionRow, 'kind' | 'tipOnly'>, zh: boolean): string | undefined {
  if (!row.tipOnly) return undefined
  return row.kind === 'laboratory' || row.kind === 'examination'
    ? (zh ? '忽略整张提示' : 'Dismiss entire prompt')
    : (zh ? '忽略' : 'Dismiss')
}

/** 开病历时的提示卡 → 当前清单（检验、功能检查或诊断）要出的专病包行；已不采纳的卡不出行。 */
export function packSuggestionRows(kind: PackSuggestionRow['kind'], cards: readonly ClinicalPromptCard[]): PackSuggestionRow[] {
  return cards.filter(card => card.dismissal === null).flatMap(card => {
    if (card.category === 'rule-out-checklist') {
      if (kind === 'diagnosis') return []
      return card.ruleOutItems
        .filter(item => ruleOutTargetKind(item) === kind)
        .map(item => ruleOutRow(card, item, kind))
    }
    if (card.category === 'recognition') return recognitionRows(kind, card)
    return []
  })
}

/** 报告到达时的外院待核实事实；多个包对同一事实各出一张卡，按事实合并。 */
export function externalUnverifiedFacts(cards: readonly ClinicalPromptCard[]): ExternalUnverifiedFact[] {
  const facts = new Map<string, ExternalUnverifiedFact>()
  for (const card of cards) {
    const suggestion = card.suggestions.find(item => item.actionKind === 'verify-external-fact')
    const ref = card.basedOnFactVersions[0]
    if (suggestion === undefined || ref === undefined || facts.has(ref.factId)) continue
    facts.set(ref.factId, { factId: ref.factId, itemCode: ref.itemCode, itemCodes: suggestion.itemCodes ?? [], recordType: ref.recordType, recordVersion: ref.recordVersion, summary: card.factSummaryZh ?? card.summary })
  }
  return [...facts.values()]
}
