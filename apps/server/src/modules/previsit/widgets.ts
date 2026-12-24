import type { PrevisitRecord } from '@clinmesh/contracts/patient-channel'
import { previsitWidgetSchema, type PrevisitWidget } from '@clinmesh/contracts/previsit-turn'
import { guardRule, isSafeHistoryConditionLabel } from './output-guard.ts'

export interface WidgetValidationContext {
  readonly forbiddenTerms: readonly string[]
  readonly authorizedRecords: readonly PrevisitRecord[]
  readonly visibleFactIds: ReadonlySet<string>
  readonly topic?: string | undefined
}

const UNCERTAIN_OPTION_RE = /^(?:不确定|不清楚|不太清楚|说不清|记不清|不知道)$/u
const HISTORY_TOPIC_RE = /^history\./i
const HISTORY_TITLE_RE = /(?:既往|慢病|基础病|慢性病|家族史|病史)/u

function normalizeChoiceKey(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[\s，,。！？!?.、·/／()（）【】[\]「」“”"'-]+/gu, '')
    .toLowerCase()
}

export function validateAndBuildWidget(
  rawWidget: unknown,
  context: WidgetValidationContext,
):
  | { readonly ok: true; readonly widget: PrevisitWidget }
  | { readonly ok: false; readonly reason: string; readonly detail?: string | undefined } {
  const parsed = previsitWidgetSchema.safeParse(rawWidget)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    const path = first && first.path.length > 0 ? `${first.path.join('.')}: ` : ''
    return { ok: false, reason: 'widget_schema_invalid', detail: `${path}${first?.message ?? '控件字段不符合规范'}` }
  }
  const widget = parsed.data
  const allowHistoryDiseaseOption = (widget.kind === 'single_choice' || widget.kind === 'multi_choice')
    && (HISTORY_TOPIC_RE.test(context.topic ?? '') || HISTORY_TITLE_RE.test(widget.title))
  const textChecks: Array<{ readonly text: string; readonly allowHistoryDisease?: boolean }> = [{ text: widget.title }]
  if ('prompt' in widget && widget.prompt) textChecks.push({ text: widget.prompt })
  if ('placeholder' in widget && widget.placeholder) textChecks.push({ text: widget.placeholder })
  if ('options' in widget) {
    const seenKeys = new Set<string>()
    for (const option of widget.options) {
      textChecks.push({ text: option.label, allowHistoryDisease: allowHistoryDiseaseOption })
      if ('description' in option && option.description) textChecks.push({ text: option.description })
      const key = normalizeChoiceKey(option.label)
      if (key.length > 0 && seenKeys.has(key)) {
        return { ok: false, reason: 'widget_duplicate_options', detail: `选项「${option.label}」与已有选项重复，请去重` }
      }
      seenKeys.add(key)
    }
  }
  for (const item of textChecks) {
    const hit = guardRule(item.text, context.forbiddenTerms)
    if (!hit) continue
    if (hit === 'diagnosis' && item.allowHistoryDisease && isSafeHistoryConditionLabel(item.text, context.forbiddenTerms)) {
      continue
    }
    return {
      ok: false,
      reason: 'widget_guard_rejected',
      detail: `「${item.text}」触发安全校验（${hit}），请改为中性核实表述，不要包含诊断断言、具体药名、剂量指令或禁词`,
    }
  }

  if (widget.kind === 'single_choice') {
    const normalizedOptions = widget.options.map(option => (
      option.role === 'deny' && UNCERTAIN_OPTION_RE.test(option.label.trim())
        ? { ...option, role: 'unknown' as const }
        : option
    ))
    return { ok: true, widget: { ...widget, options: normalizedOptions } }
  }

  if (widget.kind === 'multi_choice') {
    const normalizedOptions = widget.options.map(option => (
      option.role === 'deny' && UNCERTAIN_OPTION_RE.test(option.label.trim())
        ? { ...option, role: 'unknown' as const }
        : option
    ))
    return { ok: true, widget: { ...widget, options: normalizedOptions } }
  }

  if (widget.kind === 'conflict' && !context.visibleFactIds.has(widget.factId)) {
    return { ok: false, reason: 'widget_fact_not_found' }
  }

  if (widget.kind === 'medication') {
    if (widget.records && widget.records.length > 0) {
      const authorizedById = new Map(
        context.authorizedRecords
          .filter(item => item.type === 'prescription')
          .map(item => [item.id, item] as const),
      )
      const verified: PrevisitRecord[] = []
      for (const record of widget.records) {
        const match = authorizedById.get(record.id)
        if (!match) return { ok: false, reason: 'widget_record_unauthorized' }
        verified.push(match)
      }
      return { ok: true, widget: { ...widget, records: verified } }
    }
  }

  return { ok: true, widget }
}
