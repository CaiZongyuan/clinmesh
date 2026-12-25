import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { ChevronDownIcon, ChevronUpIcon, InfoIcon, ShieldAlertIcon } from 'lucide-react'
import { useState } from 'react'
import { PackDismissedLine, PackDismissPopover, PackSourceTag, useDismissClinicalPrompt } from '../cds/index.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { usePackPanelSupport, type PackPanelSupport } from './pack-panel-support.tsx'
import { packDismissLabel, type PackSuggestionRow } from './pack-suggestion-model.ts'
import type { PreparationDraft } from './doctor-preparation-state.tsx'

/** 排雷项已开显示“已开”，已出结果显示结果文字，不再列为待开。 */
export function PackSettledRows({ locale, pack, rows }: { locale: WorkspaceLocale; pack: PackPanelSupport; rows: readonly PackSuggestionRow[] }) {
  const zh = locale === 'zh-CN'
  return rows.length === 0 ? null : <section aria-label={zh ? '专病包排查已开具' : 'Disease pack screening issued'} className="flex min-w-0 flex-col gap-1 text-xs" role="region">
    {rows.map(row => <p className="break-words text-muted-foreground" key={row.key}>{`${row.label} · ${row.settledText} · ${pack.packTitle(row.packId) ?? (zh ? '专病包' : 'Disease pack')}${row.purposeZh ? ` · ${row.purposeZh}` : ''}`}</p>)}
  </section>
}

/** 外院待核实事实的紧凑内联“核实外院结果／诊断”胶囊条；本页核实后改显已核实。 */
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
  return <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground" data-external-verify="">
    {done.map(fact => (
      <span className="inline-flex items-center rounded-md bg-success/10 px-1.5 py-0.5 text-xs text-success" key={fact.factId}>
        {zh ? `${subject(fact)}已核实` : `${subject(fact)} verified`}
      </span>
    ))}
    {Array.from(groups, ([key, entries]) => (
      <div className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-md border border-info/25 bg-info/8 px-2 py-0.5 text-xs text-muted-foreground" key={key}>
        <span className="break-words">{entries[0]!.summary}</span>
        <span className="text-[11px] opacity-80">{entries[0]!.date ?? (zh ? '日期不详' : 'Unknown date')}</span>
        {entries.map((fact, index) => <span className="inline-flex items-center gap-1" key={fact.factId}>
          <Button className="h-auto p-0 text-xs font-medium text-info" data-agent-confirm={action(fact)} disabled={pack.verify.isPending} onClick={() => pack.verify.run(fact)} size="xs" type="button" variant="link">
            {action(fact)}{entries.length > 1 && ' ' + (index + 1)}
          </Button>
          {pack.verify.failedFactId === fact.factId && pack.verify.error !== null ? <span className="text-destructive" role="alert">{getWorkspaceErrorMessage(pack.verify.error, getWorkspaceMessages(locale))}</span> : null}
        </span>)}
      </div>
    ))}
  </div>
}

/**
 * 门诊待签批区下方的紧凑可折叠专病规则提示条（排雷清单与识别提示）：
 * 存在未入待签批表的高危排雷项时默认展开紧凑单行清单；仅剩「只提示」识别卡或全部已入表／已处理时默认折叠为 1 行摘要条。
 * 高危排雷项通过微弹层 1 键原因胶囊或自定义理由受控忽略；非阻断识别卡支持 1 键轻量忽略并自动落受控审计。
 */
export function OutpatientPackSuggestionsSection({
  adoptedCatalogItemIds,
  caseId,
  disabled = false,
  enabled,
  kind,
  locale,
  onAdoptOrderableRow,
  pack: providedPack,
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
  readonly pack?: PackPanelSupport | undefined
  readonly revision?: string | undefined
  readonly scope: unknown
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const internalPack = usePackPanelSupport({ caseId, enabled: providedPack === undefined && enabled, kind, revision, scope })
  const pack = providedPack ?? internalPack
  const packDismiss = useDismissClinicalPrompt({ caseId, kind: 'outpatient' }, scope)
  const [expandedState, setExpandedState] = useState<{ caseId: string; expanded: boolean } | null>(null)

  if (pack.rows.length === 0) return null

  const orderablePending = pack.rows.filter(row => row.state === 'pending' && row.value !== undefined)
  const adoptedOrderablePending = orderablePending.filter((row) => {
    const catalogItemId = row.value?.kind === 'laboratory' ? row.value.catalogItemId : undefined
    return catalogItemId !== undefined && (adoptedCatalogItemIds?.has(catalogItemId) ?? false)
  })
  const unhandledOrderablePending = orderablePending.filter((row) => {
    const catalogItemId = row.value?.kind === 'laboratory' ? row.value.catalogItemId : undefined
    return catalogItemId === undefined || !(adoptedCatalogItemIds?.has(catalogItemId) ?? false)
  })
  const displayPending = pack.rows.filter(row => row.state === 'pending' && row.value === undefined)
  const nonReferralDisplayPending = displayPending.filter(row => !row.referral)
  const referrals = displayPending.filter(row => row.referral)
  const settledRows = pack.rows.filter(row => row.state === 'ordered' || row.state === 'resulted')
  const dismissedItems = pack.rows.flatMap(row => row.dismissedNoteZh === undefined ? [] : [{ id: row.key, label: row.label, note: row.dismissedNoteZh }])

  const unhandledRuleOutCount = unhandledOrderablePending.filter(row => !row.tipOnly).length
    + nonReferralDisplayPending.filter(row => !row.tipOnly).length
    + referrals.filter(row => !row.tipOnly).length
  const recognitionPendingCount = unhandledOrderablePending.filter(row => row.tipOnly).length
    + nonReferralDisplayPending.filter(row => row.tipOnly).length
    + referrals.filter(row => row.tipOnly).length
  const verifiableItemCodes = [...new Set(
    pack.rows.filter(row => row.state === 'pending').flatMap(row => row.itemCodes),
  )]
  const externalPendingCount = verifiableItemCodes.length === 0 ? 0 : pack.externalFactsFor(verifiableItemCodes).pending.length

  const hasUnhandledRuleOut = unhandledRuleOutCount > 0
  const userExpanded = expandedState?.caseId === caseId ? expandedState.expanded : null
  const expanded = userExpanded ?? hasUnhandledRuleOut

  const renderDismissControl = (row: PackSuggestionRow) => {
    if (row.dismiss === undefined) return null
    const dismissTarget = row.dismiss
    const dismissLabel = packDismissLabel(row) ?? (zh ? '移除' : 'Remove')
    const ariaLabel = `${dismissLabel}${zh ? '' : ' '}${row.label}`
    if (row.tipOnly) {
      return (
        <Button
          aria-label={ariaLabel}
          className="text-muted-foreground hover:text-foreground"
          data-agent-confirm={zh ? `忽略识别提示 ${row.label}` : `Dismiss recognition prompt ${row.label}`}
          disabled={disabled || packDismiss.isPending}
          onClick={() => {
            packDismiss.reset()
            packDismiss.mutate({
              cardId: dismissTarget.cardId,
              ...(dismissTarget.packId === null ? {} : { packId: dismissTarget.packId }),
              timing: 'encounter-open',
            })
          }}
          size="xs"
          type="button"
          variant="ghost"
        >
          {dismissLabel}
        </Button>
      )
    }
    return (
      <PackDismissPopover
        disabled={disabled}
        dismiss={packDismiss}
        locale={locale}
        target={dismissTarget}
        timing="encounter-open"
        triggerAriaLabel={ariaLabel}
        triggerLabel={dismissLabel}
      />
    )
  }

  const renderCompactRow = (row: PackSuggestionRow) => {
    const draft = row.value
    const showLightweightError = row.tipOnly
      && row.dismiss !== undefined
      && packDismiss.isError
      && packDismiss.variables?.cardId === row.dismiss.cardId
      && packDismiss.variables?.ruleOutItemId === undefined
    return (
      <div
        aria-label={row.label}
        className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 px-3 py-2 text-xs"
        key={row.key}
        role="group"
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="break-words text-sm font-medium text-foreground">{row.label}</span>
            <PackSourceTag
              purposeZh={row.tipOnly ? (zh ? '只提示' : 'Prompt only') : row.purposeZh}
              titleZh={pack.packTitle(row.packId) ?? (zh ? '专病包' : 'Disease pack')}
            />
          </div>
          {row.subtitle ? <p className="mt-0.5 break-words text-xs text-muted-foreground">{row.subtitle}</p> : null}
          {draft === undefined && row.blockedReasonZh ? <p className="mt-0.5 break-words text-xs text-muted-foreground">{row.blockedReasonZh}</p> : null}
          <PackExternalVerify codes={row.itemCodes} locale={locale} pack={pack} />
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {draft !== undefined && onAdoptOrderableRow !== undefined ? (
            <Button
              aria-label={`${zh ? '加入待签批' : 'Add to pending'} ${row.label}`}
              data-agent-responsibility=""
              disabled={disabled}
              onClick={() => onAdoptOrderableRow(draft)}
              size="xs"
              type="button"
              variant="outline"
            >
              {zh ? '加入待签批' : 'Add to pending'}
            </Button>
          ) : null}
          {renderDismissControl(row)}
        </div>
        {showLightweightError ? (
          <p className="basis-full text-xs text-destructive" role="alert">
            {getWorkspaceErrorMessage(packDismiss.error, getWorkspaceMessages(locale))}
          </p>
        ) : null}
      </div>
    )
  }

  const adoptedItemCodes = [...new Set(adoptedOrderablePending.flatMap(row => row.itemCodes))]
  const adoptedSummaryVisible = adoptedOrderablePending.length > 0
  const pendingRows = [...unhandledOrderablePending, ...nonReferralDisplayPending]

  return (
    <div
      className="overflow-hidden rounded-lg border border-border/80 bg-muted/20"
      data-pack-suggestions=""
      data-pack-suggestions-expanded={expanded ? 'true' : 'false'}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-3 py-1.5 text-xs">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {hasUnhandledRuleOut
            ? <ShieldAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
            : <InfoIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />}
          <span className="font-medium text-foreground">
            {zh ? '专病规则提示' : 'Disease pack prompts'}
          </span>
          {unhandledRuleOutCount > 0 ? (
            <Badge className="h-5 px-1.5 text-[11px]" variant="warning">
              {zh ? `排雷 ${unhandledRuleOutCount} 项` : `${unhandledRuleOutCount} rule-out`}
            </Badge>
          ) : null}
          {adoptedOrderablePending.length > 0 ? (
            <Badge className="h-5 px-1.5 text-[11px]" variant="success">
              {zh ? `已入待签 ${adoptedOrderablePending.length} 项` : `${adoptedOrderablePending.length} staged`}
            </Badge>
          ) : null}
          {recognitionPendingCount > 0 ? (
            <Badge className="h-5 px-1.5 text-[11px]" variant="info">
              {zh ? `识别提示 ${recognitionPendingCount} 项` : `${recognitionPendingCount} recognition`}
            </Badge>
          ) : null}
          {externalPendingCount > 0 ? (
            <Badge className="h-5 px-1.5 text-[11px]" variant="outline">
              {zh ? `外院待核实 ${externalPendingCount}` : `${externalPendingCount} external`}
            </Badge>
          ) : null}
          {!expanded && settledRows.length > 0 ? (
            <span className="text-muted-foreground">
              {zh ? `已开 ${settledRows.length}` : `${settledRows.length} issued`}
            </span>
          ) : null}
          {!expanded && dismissedItems.length > 0 ? (
            <span className="text-muted-foreground">
              {zh ? `已不采纳 ${dismissedItems.length}` : `${dismissedItems.length} dismissed`}
            </span>
          ) : null}
        </div>
        <Button
          aria-expanded={expanded}
          aria-label={expanded
            ? (zh ? '收起专病规则提示' : 'Collapse disease pack prompts')
            : (zh ? '展开专病规则提示' : 'Expand disease pack prompts')}
          className="gap-1 text-muted-foreground hover:text-foreground"
          onClick={() => setExpandedState({ caseId, expanded: !expanded })}
          size="xs"
          type="button"
          variant="ghost"
        >
          <span>{expanded ? (zh ? '收起' : 'Collapse') : (zh ? '展开' : 'Expand')}</span>
          {expanded
            ? <ChevronUpIcon aria-hidden="true" className="size-3.5" />
            : <ChevronDownIcon aria-hidden="true" className="size-3.5" />}
        </Button>
      </div>

      {expanded ? (
        <div className="divide-y divide-border/60 border-t border-border/70 bg-card">
          {pendingRows.map(renderCompactRow)}
          {adoptedSummaryVisible ? (
            <div className="bg-muted/15 px-3 py-1.5 text-xs text-muted-foreground" data-pack-adopted-summary="">
              <p className="break-words">
                {zh
                  ? `已加入待签批：${adoptedOrderablePending.map(row => row.label).join('、')}`
                  : `In pending table: ${adoptedOrderablePending.map(row => row.label).join(', ')}`}
              </p>
              <PackExternalVerify codes={adoptedItemCodes} locale={locale} pack={pack} />
            </div>
          ) : null}
          {referrals.length > 0 ? (
            <div className="px-3 py-1.5">
              <details className="space-y-1.5 text-xs">
                <summary className="cursor-pointer text-muted-foreground">
                  {zh ? '本院未开展' : 'Unavailable locally'} · {referrals.length}
                </summary>
                <div className="divide-y divide-border/50 rounded-md border border-border/60 bg-muted/10">
                  {referrals.map(renderCompactRow)}
                </div>
              </details>
            </div>
          ) : null}
          {settledRows.length > 0 || dismissedItems.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-1 bg-muted/20 px-3 py-1.5 text-xs">
              <PackSettledRows locale={locale} pack={pack} rows={settledRows} />
              {dismissedItems.map(item => (
                <PackDismissedLine data-pack-dismissed="" key={item.id} label={item.label} locale={locale} note={item.note} />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
