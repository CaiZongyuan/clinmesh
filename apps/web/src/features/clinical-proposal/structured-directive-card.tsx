import { formatMedicationFrequency, formatMedicationRoute } from '@clinmesh/core/medication-safety'
import { medicationRouteSchema } from '@clinmesh/contracts/medication-safety'
import type { ClinicalDirectiveReceiptView } from '@clinmesh/contracts/clinical-proposal'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { CheckCircle2Icon, ClipboardListIcon } from 'lucide-react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { formatChangesetGroupLabel } from './merge-layer.ts'

function summarizeStructuredPayload(
  directive: ClinicalDirectiveReceiptView,
  locale: WorkspaceLocale,
): string[] {
  const zh = locale === 'zh-CN'
  const summary = directive.structuredSummary
  const lines: string[] = []
  const items = summary.items
  if (Array.isArray(items)) {
    for (const raw of items) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
      const item = raw as Record<string, unknown>
      const name = typeof item.display === 'string' && item.display.trim().length > 0
        ? item.display
        : typeof item.name === 'string' && item.name.trim().length > 0
          ? item.name
          : typeof item.catalogItemId === 'string'
            ? item.catalogItemId
            : typeof item.serviceId === 'string'
              ? item.serviceId
              : ''
      const detailParts: string[] = []
      if (typeof item.doseText === 'string' && item.doseText.length > 0) detailParts.push(item.doseText)
      if (typeof item.frequencyCode === 'string' && item.frequencyCode.length > 0) detailParts.push(formatMedicationFrequency(item.frequencyCode, locale))
      const route = medicationRouteSchema.safeParse(item.routeCode)
      if (route.success) detailParts.push(formatMedicationRoute(route.data, locale))
      if (typeof item.courseDays === 'number') detailParts.push(`${item.courseDays} ${zh ? '天' : 'days'}`)
      if (typeof item.instructions === 'string' && item.instructions.length > 0) detailParts.push(item.instructions)
      for (const field of ['strength', 'packageDescription', 'manufacturer']) if (typeof item[field] === 'string') detailParts.push(item[field])
      if (typeof item.sourceProcedureReference === 'string') detailParts.push(`${zh ? '送检手术' : 'Source procedure'}：${typeof item.sourceProcedureDisplay === 'string' ? `${item.sourceProcedureDisplay} · ` : ''}${item.sourceProcedureReference}`)
      if (typeof item.quantity === 'number') detailParts.push(`${zh ? '数量' : 'Qty'} ${item.quantity}`)
      if (typeof item.indication === 'string' && item.indication.length > 0) detailParts.push(item.indication)
      if (typeof item.indicationCode === 'string' && item.indicationCode.length > 0) detailParts.push(item.indicationCode)
      if (typeof item.purpose === 'string' && item.purpose.length > 0) detailParts.push(item.purpose)
      if (name.length > 0 || detailParts.length > 0) {
        lines.push([name, ...detailParts].filter(Boolean).join(' · '))
      }
    }
  }
  if (directive.directiveKind === 'medication-conclusion') {
    const reason = typeof summary.reason === 'string' && summary.reason.trim().length > 0
      ? summary.reason.trim()
      : undefined
    lines.push(reason === undefined ? (zh ? '无需用药' : 'No medication') : `${zh ? '无需用药' : 'No medication'} · ${reason}`)
  }
  return lines
}

/**
 * 门诊结构化指令回执卡片（A6）：
 * - 严格仅呈现「待录入医院系统」与「确认已录入」（已确认后呈现「已确认录入」）；
 * - 不附任何制度说明文字，从不显示为已写入医院系统；
 * - 「确认已录入」按钮标有 `data-agent-confirm`，代表医生本人高危声明。
 */
export function StructuredDirectiveCard({
  directive,
  locale,
  disabled = false,
  pending = false,
  onAcknowledge,
}: {
  readonly directive: ClinicalDirectiveReceiptView
  readonly locale: WorkspaceLocale
  readonly disabled?: boolean | undefined
  readonly pending?: boolean | undefined
  readonly onAcknowledge: (directive: ClinicalDirectiveReceiptView) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const isPending = directive.status === 'pending-copy-acknowledgement'
  const title = formatChangesetGroupLabel(
    directive.directiveKind,
    directive.investigationKind ?? null,
    locale,
  )
  const lines = summarizeStructuredPayload(directive, locale)

  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-warning/45 bg-warning/8 px-3 py-2.5 text-sm"
      data-directive-id={directive.directiveId}
      data-directive-status={directive.status}
      data-testid={`structured-directive-card-${directive.directiveId}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <ClipboardListIcon aria-hidden="true" className="size-4 shrink-0 text-warning" />
          <span className="font-medium text-foreground">{title}</span>
          <Badge variant={isPending ? 'warning' : 'secondary'}>
            {isPending
              ? (zh ? '待录入医院系统' : 'Pending hospital system entry')
              : (zh ? '已确认录入' : 'Entry confirmed')}
          </Badge>
        </div>
        {isPending ? (
          <Button
            data-agent-confirm={zh ? '确认已录入医院系统' : 'Confirm entered into hospital system'}
            data-testid={`structured-directive-ack-${directive.directiveId}`}
            disabled={disabled || pending}
            onClick={() => onAcknowledge(directive)}
            size="sm"
            type="button"
          >
            <CheckCircle2Icon aria-hidden="true" className="size-3.5" data-icon="inline-start" />
            {zh ? '确认已录入' : 'Confirm entered'}
          </Button>
        ) : null}
      </div>
      {lines.length > 0 ? (
        <ul className="space-y-1 text-xs text-foreground">
          {lines.map((line, index) => (
            <li className="break-words" key={`${directive.directiveId}-line-${index}`}>
              {line}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

export function StructuredDirectivesList({
  directives,
  locale,
  disabled = false,
  pendingDirectiveId,
  onAcknowledge,
}: {
  readonly directives: readonly ClinicalDirectiveReceiptView[]
  readonly locale: WorkspaceLocale
  readonly disabled?: boolean | undefined
  readonly pendingDirectiveId?: string | null | undefined
  readonly onAcknowledge: (directive: ClinicalDirectiveReceiptView) => void
}): React.JSX.Element | null {
  if (directives.length === 0) return null
  return (
    <section
      aria-label={locale === 'zh-CN' ? '待录入医院系统指令' : 'Structured directives'}
      className="flex flex-col gap-2"
      data-testid="structured-directives-list"
    >
      {directives.map(directive => (
        <StructuredDirectiveCard
          directive={directive}
          disabled={disabled}
          key={directive.directiveId}
          locale={locale}
          onAcknowledge={onAcknowledge}
          pending={pendingDirectiveId === directive.directiveId}
        />
      ))}
    </section>
  )
}
