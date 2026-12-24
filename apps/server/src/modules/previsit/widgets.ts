import type { PrevisitRecord } from '@clinmesh/contracts/patient-channel'
import { previsitWidgetSchema, type PrevisitWidget } from '@clinmesh/contracts/previsit-turn'
import { unsafe } from './output-guard.ts'

export interface WidgetValidationContext {
  readonly forbiddenTerms: readonly string[]
  readonly authorizedRecords: readonly PrevisitRecord[]
  readonly visibleFactIds: ReadonlySet<string>
}

const UNCERTAIN_OPTION_RE = /^(?:不确定|不清楚|不太清楚|说不清|记不清|不知道)$/u

function normalizeChoiceKey(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[\s，,。！？!?.、·/／()（）【】[\]「」“”"'-]+/gu, '')
    .toLowerCase()
}

export function validateAndBuildWidget(
  rawWidget: unknown,
  context: WidgetValidationContext,
): { readonly ok: true; readonly widget: PrevisitWidget } | { readonly ok: false; readonly reason: string } {
  const parsed = previsitWidgetSchema.safeParse(rawWidget)
  if (!parsed.success) {
    return { ok: false, reason: 'widget_schema_invalid' }
  }
  const widget = parsed.data
  const texts: string[] = [widget.title]
  if ('prompt' in widget && widget.prompt) texts.push(widget.prompt)
  if ('placeholder' in widget && widget.placeholder) texts.push(widget.placeholder)
  if ('options' in widget) {
    const seenKeys = new Set<string>()
    for (const option of widget.options) {
      texts.push(option.label)
      if ('description' in option && option.description) texts.push(option.description)
      const key = normalizeChoiceKey(option.label)
      if (key.length > 0 && seenKeys.has(key)) {
        return { ok: false, reason: 'widget_duplicate_options' }
      }
      seenKeys.add(key)
    }
  }
  if (texts.some(text => unsafe(text, context.forbiddenTerms))) {
    return { ok: false, reason: 'widget_guard_rejected' }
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
