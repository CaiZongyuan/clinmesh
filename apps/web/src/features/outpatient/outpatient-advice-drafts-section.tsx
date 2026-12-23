import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  ArrowRightIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleAlertIcon,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type {
  ClinicalChangesetInvestigationKind,
  ClinicalChangesetView,
} from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalCatalog, DoctorCaseDetail } from '@clinmesh/contracts/his'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  ADVICE_DRAFT_DOMAIN_ORDER,
  buildOutpatientAdviceDraftCards,
  type AdviceDraftCardItem,
  type AdviceDraftDomain,
} from './outpatient-advice-drafts-model.ts'

export interface AdviceDraftLocateTarget {
  readonly section: 'record' | 'diagnosis' | 'laboratory' | 'prescription'
  readonly investigationKind?: ClinicalChangesetInvestigationKind | undefined
  readonly fieldPath?: string | undefined
  readonly rowId?: string | undefined
}

function domainLabel(domain: AdviceDraftDomain, zh: boolean): string {
  switch (domain) {
    case 'diagnosis':
      return zh ? '诊断' : 'Diagnosis'
    case 'investigation':
      return zh ? '检验检查' : 'Investigations'
    case 'prescription':
      return zh ? '处方' : 'Prescription'
    case 'record':
      return zh ? '病历录入' : 'Medical Record'
  }
}

export function OutpatientAdviceDraftsSection({
  items,
  zh,
  disabled,
  onAdopt,
  onDismiss,
  onLocate,
}: {
  readonly items: readonly AdviceDraftCardItem[]
  readonly zh: boolean
  readonly disabled: boolean
  readonly onAdopt: (groupId: string, draftId: string) => void
  readonly onDismiss: (groupId: string, draftId: string) => void
  readonly onLocate?: ((target: AdviceDraftLocateTarget) => void) | undefined
}): React.JSX.Element | null {
  const [filter, setFilter] = useState<'all' | AdviceDraftDomain>('all')
  const [expandedGroups, setExpandedGroups] = useState<Partial<Record<AdviceDraftDomain, boolean>>>({})
  const [expandedEvidence, setExpandedEvidence] = useState<Record<string, boolean>>({})

  if (items.length === 0) return null

  const filterChips: ReadonlyArray<{ key: 'all' | AdviceDraftDomain; label: string }> = [
    { key: 'all', label: zh ? '全部' : 'All' },
    { key: 'diagnosis', label: zh ? '诊断' : 'Dx' },
    { key: 'investigation', label: zh ? '检验检查' : 'Orders' },
    { key: 'prescription', label: zh ? '处方' : 'Rx' },
    { key: 'record', label: zh ? '病历' : 'EMR' },
  ]

  const visibleDomains = filter === 'all' ? ADVICE_DRAFT_DOMAIN_ORDER : [filter]
  const filteredItems = items.filter(item => filter === 'all' || item.domain === filter)

  const renderStatusBadge = (item: AdviceDraftCardItem) => {
    switch (item.status) {
      case 'blocked':
        return <Badge className="px-2 py-0.5 text-xs" variant="destructive">{zh ? '安全拦截' : 'Blocked'}</Badge>
      case 'conflict':
        return <Badge className="px-2 py-0.5 text-xs" variant="warning">{zh ? '手改冲突' : 'Conflict'}</Badge>
      case 'stale':
        return <Badge className="px-2 py-0.5 text-xs" variant="warning">{zh ? '待核对' : 'Review'}</Badge>
      case 'adopted':
        return <Badge className="px-2 py-0.5 text-xs" variant="success">{zh ? '已入中栏草稿' : 'In draft'}</Badge>
      default:
        return <Badge className="px-2 py-0.5 text-xs" variant="info">{zh ? '待采纳' : 'Pending'}</Badge>
    }
  }

  const cardAccentClass = (status: AdviceDraftCardItem['status']) => {
    switch (status) {
      case 'blocked':
        return 'border-l-[3px] border-l-destructive'
      case 'conflict':
      case 'stale':
        return 'border-l-[3px] border-l-warning bg-warning/5'
      case 'adopted':
        return 'border-l-[3px] border-l-success bg-success/5'
      default:
        return 'border-l-[3px] border-l-info'
    }
  }

  return (
    <section
      aria-label={zh ? '待核对建议与草稿明细' : 'Pending suggestions and draft details'}
      className="flex shrink-0 flex-col gap-2 pt-0.5"
      data-testid="clinical-drafts-section"
    >
      <div className="flex items-center justify-between gap-2 px-0.5 text-xs font-semibold text-muted-foreground">
        <span>
          {zh ? '待核对建议 / 单轨草稿明细' : 'Suggestions & Single-Track Drafts'}（{items.length}）
        </span>
      </div>

      <div
        aria-label={zh ? '按临床域筛选草稿明细' : 'Filter draft details by domain'}
        className="flex flex-wrap gap-1.5"
        role="group"
      >
        {filterChips.map(chip => {
          const count = items.filter(item => chip.key === 'all' || item.domain === chip.key).length
          const active = filter === chip.key
          return (
            <Button
              aria-pressed={active}
              className={cn(
                'h-6.5 gap-1 rounded-full px-2.5 text-xs',
                active
                  ? 'border-info/50 bg-info/10 text-info hover:bg-info/15 hover:text-info'
                  : 'text-muted-foreground',
              )}
              data-testid={`advice-drafts-filter-${chip.key}`}
              key={chip.key}
              onClick={() => {
                setFilter(chip.key)
                if (chip.key !== 'all') {
                  setExpandedGroups(prev => ({ ...prev, [chip.key]: true }))
                }
              }}
              size="xs"
              type="button"
              variant="outline"
            >
              <span>{chip.label}</span>
              {count > 0 ? <span className="font-semibold tabular-nums">{count}</span> : null}
            </Button>
          )
        })}
      </div>

      {filteredItems.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border/80 bg-muted/20 px-3 py-2.5 text-center text-xs text-muted-foreground">
          {zh
            ? `当前「${filter === 'all' ? '全部' : domainLabel(filter, true)}」分类暂无待核对草稿条目。`
            : 'No active draft items in this category.'}
        </div>
      ) : (
        visibleDomains.map(domain => {
          const group = filteredItems.filter(item => item.domain === domain)
          if (group.length === 0) return null
          const blockedCount = group.filter(item => item.status === 'blocked').length
          const conflictCount = group.filter(item => item.status === 'conflict' || item.status === 'stale').length
          const pendingCount = group.filter(item => item.status === 'pending').length
          const adoptedCount = group.filter(item => item.status === 'adopted').length
          const hasAlert = blockedCount > 0 || conflictCount > 0
          const isOpen = expandedGroups[domain] !== undefined
            ? expandedGroups[domain]
            : (hasAlert || filter === domain)

          const groupBadge = blockedCount > 0
            ? <Badge className="px-2 py-0.5 text-xs" variant="destructive">{zh ? `安全拦截 ${blockedCount}` : `Blocked ${blockedCount}`}</Badge>
            : conflictCount > 0
              ? <Badge className="px-2 py-0.5 text-xs" variant="warning">{zh ? `需核对 ${conflictCount}` : `Review ${conflictCount}`}</Badge>
              : pendingCount > 0
                ? <Badge className="px-2 py-0.5 text-xs" variant="info">{zh ? `待采纳 ${pendingCount}` : `Pending ${pendingCount}`}</Badge>
                : <Badge className="px-2 py-0.5 text-xs" variant="success">{zh ? `已入草稿 ${adoptedCount}` : `Draft ${adoptedCount}`}</Badge>

          return (
            <section
              className={cn(
                'overflow-hidden rounded-lg border bg-card',
                blockedCount > 0
                  ? 'border-destructive/45'
                  : conflictCount > 0
                    ? 'border-warning/50'
                    : 'border-border',
              )}
              data-group-open={isOpen ? 'true' : 'false'}
              data-testid={`draft-group-${domain}`}
              key={domain}
            >
              <Button
                aria-expanded={isOpen}
                className="h-auto w-full justify-between gap-2 rounded-none px-3 py-2 text-left text-[13px] font-semibold text-foreground hover:bg-muted/40"
                data-testid={`draft-group-toggle-${domain}`}
                onClick={() => setExpandedGroups(prev => ({ ...prev, [domain]: !isOpen }))}
                size="sm"
                type="button"
                variant="ghost"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  {isOpen
                    ? <ChevronUpIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                    : <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />}
                  <span className="truncate">{domainLabel(domain, zh)}（{group.length}）</span>
                </span>
                <span className="shrink-0">{groupBadge}</span>
              </Button>

              {isOpen ? (
                <div className="flex flex-col gap-2 border-t border-border/70 bg-muted/20 p-2">
                  {group.map(item => {
                    const isEvOpen = Boolean(expandedEvidence[item.id])
                    const hasCitation = Boolean(item.citation)
                    return (
                      <article
                        className={cn(
                          'flex flex-col gap-1.5 rounded-lg border border-border bg-card p-2.5 text-[12.5px] transition-colors',
                          cardAccentClass(item.status),
                        )}
                        data-draft-status={item.status}
                        data-testid={`advice-draft-card-${item.id}`}
                        key={item.id}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1 text-[13px] font-semibold leading-snug text-foreground">
                            {item.title}
                            {item.code ? (
                              <span className="ml-1 font-mono text-xs font-normal text-muted-foreground">
                                ({item.code})
                              </span>
                            ) : null}
                          </div>
                          <div className="shrink-0">{renderStatusBadge(item)}</div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge className="px-1.5 py-0 text-[11px]" variant="secondary">{item.domainTag}</Badge>
                          <Badge className="px-1.5 py-0 text-[11px]" variant="outline">{item.sourceLabel}</Badge>
                        </div>

                        <div className="rounded-md border border-border/80 bg-muted/40 px-2.5 py-1.5 text-xs leading-relaxed text-foreground/90 whitespace-pre-wrap">
                          {item.preview}
                        </div>

                        {item.alertText ? (
                          <div
                            className={cn(
                              'flex items-start gap-1.5 rounded-md border px-2 py-1.5 text-xs leading-relaxed',
                              item.status === 'blocked'
                                ? 'border-destructive/35 bg-destructive/10 text-destructive'
                                : 'border-warning/40 bg-warning/10 text-warning',
                            )}
                          >
                            <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                            <span>{item.alertText}</span>
                          </div>
                        ) : null}

                        {isEvOpen && hasCitation ? (
                          <div className="rounded-r-md border-l-2 border-info/50 bg-muted/30 px-2.5 py-1.5 text-xs leading-relaxed text-muted-foreground">
                            <strong className="text-foreground">{zh ? '来源依据：' : 'Source: '}</strong>
                            {item.citation}
                          </div>
                        ) : null}

                        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                          <div className="flex items-center gap-1">
                            {hasCitation ? (
                              <Button
                                aria-expanded={isEvOpen}
                                className="h-6.5 px-2 text-xs text-muted-foreground"
                                onClick={() => setExpandedEvidence(prev => ({ ...prev, [item.id]: !prev[item.id] }))}
                                size="xs"
                                type="button"
                                variant="ghost"
                              >
                                <BookOpenIcon aria-hidden="true" className="size-3" />
                                {isEvOpen ? (zh ? '收起依据' : 'Hide') : (zh ? '依据' : 'Source')}
                              </Button>
                            ) : null}
                            {onLocate ? (
                              <Button
                                className="h-6.5 px-2 text-xs text-muted-foreground"
                                onClick={() => onLocate({
                                  section: item.section,
                                  investigationKind: item.investigationKind,
                                  fieldPath: item.fieldPath,
                                  rowId: item.rowId,
                                })}
                                size="xs"
                                type="button"
                                variant="ghost"
                              >
                                {zh ? '定位中栏' : 'Locate'}
                              </Button>
                            ) : null}
                          </div>

                          <div className="flex items-center gap-1">
                            {item.canDismiss && item.draftId ? (
                              <Button
                                agentResponsibility
                                className="h-6.5 px-2 text-xs"
                                disabled={disabled}
                                onClick={() => onDismiss(item.groupId, item.draftId!)}
                                size="xs"
                                type="button"
                                variant="ghost"
                              >
                                {zh ? '忽略' : 'Dismiss'}
                              </Button>
                            ) : null}
                            {item.canAdopt && item.draftId ? (
                              <Button
                                agentResponsibility
                                className="h-6.5 gap-1 px-2 text-xs"
                                disabled={disabled}
                                onClick={() => onAdopt(item.groupId, item.draftId!)}
                                size="xs"
                                type="button"
                                variant="default"
                              >
                                <CheckIcon aria-hidden="true" className="size-3" />
                                {zh ? '采纳' : 'Adopt'}
                              </Button>
                            ) : item.status === 'adopted' && onLocate ? (
                              <Button
                                className="h-6.5 gap-1 border-info/40 bg-info/10 px-2 text-xs text-info hover:bg-info/15 hover:text-info"
                                onClick={() => onLocate({
                                  section: item.section,
                                  investigationKind: item.investigationKind,
                                  fieldPath: item.fieldPath,
                                  rowId: item.rowId,
                                })}
                                size="xs"
                                type="button"
                                variant="outline"
                              >
                                {zh ? '去核对' : 'Inspect'}
                                <ArrowRightIcon aria-hidden="true" className="size-3" />
                              </Button>
                            ) : null}
                          </div>
                        </div>
                      </article>
                    )
                  })}
                </div>
              ) : null}
            </section>
          )
        })
      )}
    </section>
  )
}

export function OutpatientAdviceDraftsPanel({
  changeset,
  adviceCitations,
  catalog,
  detail,
  laboratoryCatalog,
  serviceNames,
  locale,
  disabled,
  onAdopt,
  onDismiss,
  onLocate,
}: {
  readonly changeset: ClinicalChangesetView | null | undefined
  readonly adviceCitations?: ReadonlyMap<string, string> | undefined
  readonly catalog?: ClinicalCatalog | undefined
  readonly detail?: DoctorCaseDetail | undefined
  readonly laboratoryCatalog?: ClinicalCatalog['laboratory'] | undefined
  readonly serviceNames?: ReadonlyMap<string, string> | undefined
  readonly locale: WorkspaceLocale
  readonly disabled: boolean
  readonly onAdopt: (groupId: string, draftId: string) => void
  readonly onDismiss: (groupId: string, draftId: string) => void
  readonly onLocate?: ((target: AdviceDraftLocateTarget) => void) | undefined
}): React.JSX.Element | null {
  const items = useMemo(
    () => buildOutpatientAdviceDraftCards(changeset, {
      adviceCitations,
      catalog,
      detail,
      laboratoryCatalog,
      locale,
      serviceNames,
    }),
    [adviceCitations, catalog, changeset, detail, laboratoryCatalog, locale, serviceNames],
  )
  return (
    <OutpatientAdviceDraftsSection
      disabled={disabled}
      items={items}
      onAdopt={onAdopt}
      onDismiss={onDismiss}
      onLocate={onLocate}
      zh={locale === 'zh-CN'}
    />
  )
}
