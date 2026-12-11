import { Button } from '@clinmesh/ui/components/button'
import { useId, type ReactNode } from 'react'
import { PackSourceTag } from '../cds/index.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import type { PackPanelSupport } from './pack-panel-support.tsx'
import { packDismissLabel, type PackSuggestionRow } from './pack-suggestion-model.ts'

/** 不可勾选的专病提示或排查项。 */
export function PackPendingRow({ action, children, dismissDisabled, locale, onDismiss, pack, row }: {
  action?: ReactNode
  children?: ReactNode
  dismissDisabled?: boolean
  locale: WorkspaceLocale
  onDismiss?: (() => void) | undefined
  pack: PackPanelSupport
  row: PackSuggestionRow
}) {
  const zh = locale === 'zh-CN'
  const dismissLabel = packDismissLabel(row, zh) ?? (zh ? '移除' : 'Remove')
  return <div aria-label={row.label} className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border bg-card px-2.5 py-2" role="group">
    <div className="min-w-0 basis-[calc(100%-1.75rem)] flex-1">
      <p className="break-words font-medium">{row.label}</p>
      {row.subtitle ? <p className="break-words text-xs text-muted-foreground">{row.subtitle}</p> : null}
      {row.blockedReasonZh ? <p className="break-words text-xs text-muted-foreground">{row.blockedReasonZh}</p> : null}
      {row.tipOnly ? null : <PackExternalVerify codes={row.itemCodes} locale={locale} pack={pack} />}
    </div>
    <PackSourceTag purposeZh={row.tipOnly ? zh ? '只提示' : 'Prompt only' : row.purposeZh} titleZh={pack.packTitle(row.packId) ?? (zh ? '专病包' : 'Disease pack')} />
    {action}
    {onDismiss ? <Button aria-label={`${dismissLabel}${zh ? '' : ' '}${row.label}`} data-agent-confirm={row.tipOnly ? dismissLabel : undefined} disabled={dismissDisabled} onClick={onDismiss} size="sm" type="button" variant="ghost">{dismissLabel}</Button> : null}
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
export function PackExternalVerify({ codes, locale, pack, section = false }: { codes: readonly string[]; locale: WorkspaceLocale; pack: PackPanelSupport; section?: boolean }) {
  const id = useId()
  const { done, pending } = pack.externalFactsFor(codes)
  if (pending.length === 0 && done.length === 0) return null
  const zh = locale === 'zh-CN'
  const subject = (fact: { recordType: string }) => fact.recordType === 'Condition' ? zh ? '外院诊断' : 'Outside diagnosis' : zh ? '外院结果' : 'Outside result'
  const title = zh ? '外院记录核实' : 'Verify outside records'
  return <div aria-label={section ? title : undefined} role={section ? 'region' : undefined}
    className={section ? 'flex min-w-0 flex-col gap-1 rounded-lg border p-3 text-xs text-muted-foreground' : 'flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground'} data-external-verify="">
    {section ? <h4 className="text-sm font-semibold text-foreground">{title}</h4> : null}
    {done.map(fact => <p key={fact.factId}>{`${fact.summary} · ${zh ? '已核实' : 'Verified'}`}</p>)}
    {pending.map((fact, index) => <p className="flex flex-wrap items-center gap-x-1" key={fact.factId}>
      <span id={`${id}-${index}`}>{zh ? `${fact.summary}，核实前不参与评分` : `${fact.summary}. Excluded from scoring until verified.`}</span>
      <Button aria-describedby={`${id}-${index}`} className="h-auto p-0 text-xs text-info" data-agent-confirm={`${zh ? '核实' : 'Verify '}${subject(fact)}`} disabled={pack.verify.isPending} onClick={() => pack.verify.run(fact)} size="sm" type="button" variant="link">
        {zh ? `核实${subject(fact)}` : `Verify ${subject(fact).toLowerCase()}`}
      </Button>
      {pack.verify.failedFactId === fact.factId && pack.verify.error !== null ? <span className="text-destructive" role="alert">{getWorkspaceErrorMessage(pack.verify.error, getWorkspaceMessages(locale))}</span> : null}
    </p>)}
  </div>
}
