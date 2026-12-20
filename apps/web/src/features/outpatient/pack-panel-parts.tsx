import { Button } from '@clinmesh/ui/components/button'
import { useState, type ReactNode } from 'react'
import { PackDismissForm, PackDismissedLine, PackSourceTag, useDismissClinicalPrompt } from '../cds/index.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { usePackPanelSupport, type PackPanelSupport } from './pack-panel-support.tsx'
import { packDismissLabel, type PackSuggestionRow } from './pack-suggestion-model.ts'
import type { PreparationDraft } from './doctor-preparation-state.tsx'

/** 不可勾选的专病包待开行：识别提示（待排诊断）、功能检查或目录里没有对应项目的排雷项。 */
export function PackPendingRow({ children, locale, onDismiss, pack, row }: {
  children?: ReactNode
  locale: WorkspaceLocale
  onDismiss?: (() => void) | undefined
  pack: PackPanelSupport
  row: PackSuggestionRow
}) {
  const zh = locale === 'zh-CN'
  const dismissLabel = packDismissLabel(row) ?? (zh ? '移除' : 'Remove')
  return <div aria-label={row.label} className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border bg-card px-2.5 py-2" role="group">
    <div className="min-w-0 basis-[calc(100%-1.75rem)] flex-1">
      <p className="break-words font-medium">{row.label}</p>
      {row.subtitle ? <p className="break-words text-xs text-muted-foreground">{row.subtitle}</p> : null}
      {row.blockedReasonZh ? <p className="break-words text-xs text-muted-foreground">{row.blockedReasonZh}</p> : null}
      <PackExternalVerify codes={row.itemCodes} locale={locale} pack={pack} />
    </div>
    <PackSourceTag purposeZh={row.tipOnly ? zh ? '只提示' : 'Prompt only' : row.purposeZh} titleZh={pack.packTitle(row.packId) ?? (zh ? '专病包' : 'Disease pack')} />
    {onDismiss ? <Button aria-label={`${dismissLabel}${zh ? '' : ' '}${row.label}`} onClick={onDismiss} size="sm" type="button" variant="ghost">{dismissLabel}</Button> : null}
    {children}
  </div>
}

/** 排雷项已开显示“已开”，已出结果显示结果文字，不再列为待开。 */
export function PackSettledRows({ locale, pack, rows }: { locale: WorkspaceLocale; pack: PackPanelSupport; rows: readonly PackSuggestionRow[] }) {
  const zh = locale === 'zh-CN'
  return rows.length === 0 ? null : <section aria-label={zh ? '专病包排查已开具' : 'Disease pack screening issued'} className="flex min-w-0 flex-col gap-1 text-xs" role="region">
    {rows.map(row => <p className="break-words text-muted-foreground" key={row.key}>{`${row.label} · ${row.settledText} · ${pack.packTitle(row.packId) ?? (zh ? '专病包' : 'Disease pack')}${row.purposeZh ? ` · ${row.purposeZh}` : ''}`}</p>)}
  </section>
}

/** 外院待核实事实的“核实外院结果／诊断”链接；本页核实后改显已核实。 */
export function PackExternalVerify({ codes, locale, pack }: { codes: readonly string[]; locale: WorkspaceLocale; pack: PackPanelSupport }) {
  const { done, pending } = pack.externalFactsFor(codes)
  if (pending.length === 0 && done.length === 0) return null
  const zh = locale === 'zh-CN'
  const subject = (fact: { recordType: string }) => fact.recordType === 'ClinicalReportedFact' ? zh ? '患者自报' : 'Patient report' : fact.recordType === 'Condition' ? zh ? '外院诊断' : 'Outside diagnosis' : zh ? '外院结果' : 'Outside result'
  const action = (fact: { recordType: string }) => fact.recordType === 'ClinicalReportedFact' ? zh ? '采信患者自报' : 'Verify patient report' : zh ? `核实${subject(fact)}` : `Verify ${subject(fact).toLowerCase()}`
  const groups = new Map<string, typeof pending>()
  for (const fact of pending) {
    const key = fact.date && fact.itemCode ? JSON.stringify([fact.itemCode, fact.date, fact.recordType]) : fact.factId
    groups.set(key, [...(groups.get(key) ?? []), fact])
  }
  return <div className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground" data-external-verify="">
    {done.map(fact => <p key={fact.factId}>{zh ? `${subject(fact)}已核实` : `${subject(fact)} verified`}</p>)}
    {Array.from(groups, ([key, entries]) =>
      <div className="flex flex-wrap items-center gap-x-1" key={key}>
        <span>{entries[0]!.summary}</span>
        <span>{entries[0]!.date ?? (zh ? '日期不详' : 'Unknown date')}</span>
        {entries.map((fact, index) => <span key={fact.factId}>
          <Button className="h-auto p-0 text-xs text-info" data-agent-confirm={action(fact)} disabled={pack.verify.isPending} onClick={() => pack.verify.run(fact)} size="sm" type="button" variant="link">
            {action(fact)}{entries.length > 1 && ' ' + (index + 1)}
          </Button>
          {pack.verify.failedFactId === fact.factId && pack.verify.error !== null ? <span className="text-destructive" role="alert">{getWorkspaceErrorMessage(pack.verify.error, getWorkspaceMessages(locale))}</span> : null}
        </span>)}
      </div>)}
  </div>
}

/**
 * 门诊单轨待签批区内的专病包建议行（排雷清单与识别提示）：
 * 可开立的排雷检验项支持一键加入待签批变更，非开立提示行支持忽略并落审计，
 * 已开／已出结果项展示状态摘要，外院待核实事实保持原受审计核实入口。
 */
export function OutpatientPackSuggestionsSection({
  adoptedCatalogItemIds,
  caseId,
  disabled = false,
  enabled,
  kind,
  locale,
  onAdoptOrderableRow,
  revision,
  scope,
}: {
  readonly adoptedCatalogItemIds?: ReadonlySet<string> | undefined
  readonly caseId: string
  readonly disabled?: boolean | undefined
  readonly enabled: boolean
  readonly kind: PackSuggestionRow['kind']
  readonly locale: WorkspaceLocale
  readonly onAdoptOrderableRow?: ((draft: PreparationDraft) => void) | undefined
  readonly revision?: string | undefined
  readonly scope: unknown
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const pack = usePackPanelSupport({ caseId, enabled, kind, revision, scope })
  const packDismiss = useDismissClinicalPrompt({ caseId, kind: 'outpatient' }, scope)
  const [dismissingKey, setDismissingKey] = useState<string>()

  if (pack.rows.length === 0) return null

  const orderablePending = pack.rows.filter(row => row.state === 'pending' && row.value !== undefined)
  const displayPending = pack.rows.filter(row => row.state === 'pending' && row.value === undefined)
  const settledRows = pack.rows.filter(row => row.state === 'ordered' || row.state === 'resulted')
  const dismissedItems = pack.rows.flatMap(row => row.dismissedNoteZh === undefined ? [] : [{ id: row.key, label: row.label, note: row.dismissedNoteZh }])

  const renderDismissForm = (row: PackSuggestionRow) => (
    dismissingKey === row.key && row.dismiss !== undefined
      ? (
          <div className="basis-full">
            <PackDismissForm
              dismiss={packDismiss}
              locale={locale}
              onCancel={() => setDismissingKey(undefined)}
              onDone={() => setDismissingKey(undefined)}
              target={row.dismiss}
              timing="encounter-open"
            />
          </div>
        )
      : null
  )

  const renderPending = (row: PackSuggestionRow) => (
        <PackPendingRow
          key={row.key}
          locale={locale}
          onDismiss={row.dismiss === undefined ? undefined : () => {
            packDismiss.reset()
            setDismissingKey(row.key)
          }}
          pack={pack}
          row={row}
        >
          {renderDismissForm(row)}
        </PackPendingRow>
  )
  const referrals = displayPending.filter(row => row.referral)
  return (
    <div className="flex min-w-0 flex-col gap-2" data-pack-suggestions="">
      {orderablePending.map((row) => {
        const draft = row.value
        const catalogItemId = draft?.kind === 'laboratory' ? draft.catalogItemId : undefined
        const alreadyAdopted = catalogItemId !== undefined && (adoptedCatalogItemIds?.has(catalogItemId) ?? false)
        const dismissLabel = packDismissLabel(row) ?? (zh ? '移除' : 'Remove')
        return (
          <div
            aria-label={row.label}
            className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border bg-card px-2.5 py-2"
            key={row.key}
            role="group"
          >
            <div className="min-w-0 basis-[calc(100%-1.75rem)] flex-1">
              <p className="break-words text-sm font-medium">{row.label}</p>
              {row.subtitle ? <p className="break-words text-xs text-muted-foreground">{row.subtitle}</p> : null}
              <PackExternalVerify codes={row.itemCodes} locale={locale} pack={pack} />
            </div>
            <PackSourceTag
              purposeZh={row.tipOnly ? (zh ? '只提示' : 'Prompt only') : row.purposeZh}
              titleZh={pack.packTitle(row.packId) ?? (zh ? '专病包' : 'Disease pack')}
            />
            {draft !== undefined && onAdoptOrderableRow !== undefined ? (
              <Button data-agent-responsibility=""
                aria-label={`${zh ? '加入待签批' : 'Add to pending'} ${row.label}`}
                disabled={disabled || alreadyAdopted}
                onClick={() => onAdoptOrderableRow(draft)}
                size="sm"
                type="button"
                variant="outline"
              >
                {alreadyAdopted ? (zh ? '已加入待签批' : 'Added') : (zh ? '加入待签批' : 'Add to pending')}
              </Button>
            ) : null}
            {row.dismiss !== undefined ? (
              <Button
                aria-label={`${dismissLabel}${zh ? '' : ' '}${row.label}`}
                onClick={() => {
                  packDismiss.reset()
                  setDismissingKey(row.key)
                }}
                size="sm"
                type="button"
                variant="ghost"
              >
                {dismissLabel}
              </Button>
            ) : null}
            {renderDismissForm(row)}
          </div>
        )
      })}
      {displayPending.filter(row => !row.referral).map(renderPending)}
      {referrals.length > 0 && <details className="space-y-2 text-sm">
        <summary className="cursor-pointer text-muted-foreground">{zh ? '本院未开展' : 'Unavailable locally'} · {referrals.length}</summary>
        {referrals.map(renderPending)}
      </details>}
      <PackSettledRows locale={locale} pack={pack} rows={settledRows} />
      {dismissedItems.map(item => (
        <PackDismissedLine data-pack-dismissed="" key={item.id} label={item.label} locale={locale} note={item.note} />
      ))}
    </div>
  )
}
