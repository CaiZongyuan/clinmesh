import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@clinmesh/ui/components/alert-dialog'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { toast } from '@clinmesh/ui/components/toast'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  ArrowRightIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleAlertIcon,
  GitCompareArrowsIcon,
  HistoryIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  Undo2Icon,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type {
  ClinicalChangesetInvestigationKind,
  ClinicalChangesetView,
  EditGroupInput,
} from '@clinmesh/contracts/clinical-proposal'
import type { CaseLaboratoryCatalogSearch, ClinicalCatalog, ClinicalDocumentContent, DoctorCaseDetail } from '@clinmesh/contracts/his'
import type { ClinicalChangesetController } from '../clinical-proposal/index.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  ADVICE_DRAFT_DOMAIN_ORDER,
  buildOutpatientAdviceDraftCards,
  buildOutpatientDismissedDraftCards,
  type AdviceDismissedDraftCardItem,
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

function precheckSourceLabel(source: string, zh: boolean): string {
  if (source === 'cds') return 'CDS'
  if (source === 'catalog') return zh ? '目录核验' : 'Catalog'
  if (source === 'schema') return zh ? '结构校验' : 'Schema'
  return zh ? '业务规则' : 'Rule'
}

export function OutpatientAdviceDraftsSection({
  items,
  dismissedItems = [],
  zh,
  disabled,
  onAdopt,
  onDismiss,
  onRestore,
  onResolveConflict,
  onUndoAdopted,
  onRedoAdopted,
  onLocate,
}: {
  readonly items: readonly AdviceDraftCardItem[]
  readonly dismissedItems?: readonly AdviceDismissedDraftCardItem[] | undefined
  readonly zh: boolean
  readonly disabled: boolean
  readonly onAdopt: (groupId: string, draftId: string) => void | Promise<unknown>
  readonly onDismiss: (groupId: string, draftId: string) => void | Promise<unknown>
  readonly onRestore?: ((groupId: string, draftId: string) => void | Promise<unknown>) | undefined
  readonly onResolveConflict?: ((item: AdviceDraftCardItem, mode: 'append' | 'overwrite') => void | Promise<unknown>) | undefined
  readonly onUndoAdopted?: ((item: AdviceDraftCardItem) => void | Promise<unknown>) | undefined
  readonly onRedoAdopted?: ((item: AdviceDraftCardItem) => void | Promise<unknown>) | undefined
  readonly onLocate?: ((target: AdviceDraftLocateTarget) => void) | undefined
}): React.JSX.Element | null {
  const [filter, setFilter] = useState<'all' | AdviceDraftDomain>('all')
  const [expandedGroups, setExpandedGroups] = useState<Partial<Record<AdviceDraftDomain, boolean>>>({})
  const [expandedEvidence, setExpandedEvidence] = useState<Record<string, boolean>>({})
  const [dismissedDrawerOpen, setDismissedDrawerOpen] = useState(false)
  const [conflictDialogItem, setConflictDialogItem] = useState<AdviceDraftCardItem | null>(null)
  const [blockedDialogItem, setBlockedDialogItem] = useState<AdviceDraftCardItem | null>(null)
  const [undoConfirmItem, setUndoConfirmItem] = useState<AdviceDraftCardItem | null>(null)
  const [actionBusy, setActionBusy] = useState(false)

  if (items.length === 0 && dismissedItems.length === 0) return null

  const effectiveDisabled = disabled || actionBusy

  const filterChips: ReadonlyArray<{ key: 'all' | AdviceDraftDomain; label: string }> = [
    { key: 'all', label: zh ? '全部' : 'All' },
    { key: 'diagnosis', label: zh ? '诊断' : 'Dx' },
    { key: 'investigation', label: zh ? '检验检查' : 'Orders' },
    { key: 'prescription', label: zh ? '处方' : 'Rx' },
    { key: 'record', label: zh ? '病历' : 'EMR' },
  ]

  const visibleDomains = filter === 'all' ? ADVICE_DRAFT_DOMAIN_ORDER : [filter]
  const filteredItems = items.filter(item => filter === 'all' || item.domain === filter)

  const showActionError = (error: unknown) => {
    const message = error instanceof Error && error.message.trim().length > 0
      ? error.message
      : (zh ? '请刷新待签批草稿后重试。' : 'Refresh clinical drafts and retry.')
    toast.add({
      title: zh ? '操作未完成' : 'Action failed',
      description: message,
      type: 'error',
    })
  }

  const runDismissWithToast = async (groupId: string, draftId: string, title: string) => {
    setActionBusy(true)
    try {
      await onDismiss(groupId, draftId)
      toast.add({
        title: zh ? '已忽略建议' : 'Suggestion dismissed',
        description: title,
        type: 'info',
        ...(onRestore ? {
          action: {
            label: zh ? '撤销' : 'Undo',
            onAction: () => {
              void Promise.resolve(onRestore(groupId, draftId)).catch(showActionError)
            },
          },
        } : {}),
      })
    } catch (error) {
      showActionError(error)
    } finally {
      setActionBusy(false)
    }
  }

  const runRestoreWithToast = async (groupId: string, draftId: string, title: string) => {
    if (!onRestore) return
    setActionBusy(true)
    try {
      await onRestore(groupId, draftId)
      toast.add({
        title: zh ? '已恢复建议' : 'Suggestion restored',
        description: title,
        type: 'success',
      })
    } catch (error) {
      showActionError(error)
    } finally {
      setActionBusy(false)
    }
  }

  const executeUndo = async (item: AdviceDraftCardItem) => {
    if (!onUndoAdopted) return
    setActionBusy(true)
    try {
      await onUndoAdopted(item)
      setUndoConfirmItem(null)
      toast.add({
        title: zh ? '已撤销草稿条目' : 'Draft entry reverted',
        description: item.title,
        type: 'info',
        ...(onRedoAdopted ? {
          action: {
            label: zh ? '复原' : 'Restore',
            onAction: () => {
              void Promise.resolve(onRedoAdopted(item)).catch(showActionError)
            },
          },
        } : {}),
      })
    } catch (error) {
      showActionError(error)
    } finally {
      setActionBusy(false)
    }
  }

  const handleResolveConflictAction = async (mode: 'append' | 'overwrite') => {
    if (!conflictDialogItem || !onResolveConflict) return
    const target = conflictDialogItem
    setActionBusy(true)
    try {
      await onResolveConflict(target, mode)
      setConflictDialogItem(null)
      toast.add({
        title: mode === 'append'
          ? (zh ? '已追加建议至字段末尾' : 'Appended suggestion to field')
          : (zh ? '已替换为建议内容' : 'Replaced field with suggestion'),
        description: target.title,
        type: 'success',
      })
    } catch (error) {
      showActionError(error)
    } finally {
      setActionBusy(false)
    }
  }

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
      {items.length > 0 ? (
        <>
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
                        const hasEvidence = Boolean(
                          item.evidenceSections?.rationale
                          || (item.evidenceSections?.caseBasis?.length ?? 0) > 0
                          || item.evidenceSections?.guidelineRef
                          || item.citation,
                        )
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
                              {item.sourceCatalogLabel ? (
                                <Badge className="px-1.5 py-0 text-[11px]" variant="outline">{item.sourceCatalogLabel}</Badge>
                              ) : null}
                              {item.referencePriceText ? (
                                <Badge className="px-1.5 py-0 text-[11px] tabular-nums" variant="secondary">
                                  {item.referencePriceText}
                                </Badge>
                              ) : null}
                            </div>

                            <div className="rounded-md border border-border/80 bg-muted/40 px-2.5 py-1.5 text-xs leading-relaxed text-foreground/90 whitespace-pre-wrap">
                              {item.preview}
                            </div>

                            {item.catalogUnavailableHint ? (
                              <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-md border border-dashed border-warning/40 bg-warning/10 px-2 py-1.5 text-xs text-warning">
                                <span className="min-w-0 flex-1">{item.catalogUnavailableHint}</span>
                                {onLocate ? (
                                  <Button
                                    className="h-6 shrink-0 px-2 text-xs text-warning"
                                    onClick={() => onLocate({
                                      section: item.section,
                                      investigationKind: item.investigationKind,
                                    })}
                                    size="xs"
                                    type="button"
                                    variant="ghost"
                                  >
                                    {zh ? '去目录手动选' : 'Pick in catalog'}
                                  </Button>
                                ) : null}
                              </div>
                            ) : null}

                            {item.trackConflictText ? (
                              <div className="flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2 py-1.5 text-xs text-warning">
                                <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                                <span>{item.trackConflictText}</span>
                              </div>
                            ) : null}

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

                            {isEvOpen && hasEvidence ? (
                              <div
                                className="flex flex-col gap-1 rounded-r-md border-l-2 border-info/50 bg-muted/30 px-2.5 py-1.5 text-xs leading-relaxed text-muted-foreground"
                                data-testid={`draft-evidence-${item.id}`}
                              >
                                {item.evidenceSections?.rationale ? (
                                  <p className="m-0">
                                    <strong className="text-foreground">{zh ? '推荐理由：' : 'Rationale: '}</strong>
                                    {item.evidenceSections.rationale}
                                  </p>
                                ) : null}
                                {(item.evidenceSections?.caseBasis?.length ?? 0) > 0 ? (
                                  <div>
                                    <strong className="text-foreground">{zh ? '病例依据：' : 'Case basis: '}</strong>
                                    <span>{item.evidenceSections!.caseBasis!.join('；')}</span>
                                  </div>
                                ) : null}
                                {(item.evidenceSections?.guidelineRef ?? item.citation) ? (
                                  <p className="m-0">
                                    <strong className="text-foreground">{zh ? '指南参考：' : 'Guideline: '}</strong>
                                    {item.evidenceSections?.guidelineRef ?? item.citation}
                                  </p>
                                ) : null}
                              </div>
                            ) : null}

                            <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                              <div className="flex items-center gap-1">
                                {hasEvidence ? (
                                  <Button
                                    aria-expanded={isEvOpen}
                                    className="h-6.5 px-2 text-xs text-muted-foreground"
                                    data-testid={`draft-evidence-toggle-${item.id}`}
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
                                    data-testid={`draft-dismiss-btn-${item.draftId}`}
                                    disabled={effectiveDisabled}
                                    onClick={() => { void runDismissWithToast(item.groupId, item.draftId!, item.title).catch(() => {}) }}
                                    size="xs"
                                    type="button"
                                    variant="ghost"
                                  >
                                    {zh ? '忽略' : 'Dismiss'}
                                  </Button>
                                ) : null}
                                {item.status === 'conflict' && item.conflictResolution && onResolveConflict ? (
                                  <Button
                                    className="h-6.5 gap-1 border-warning/50 bg-warning/10 px-2 text-xs text-warning hover:bg-warning/15 hover:text-warning"
                                    data-testid={`draft-conflict-btn-${item.draftId ?? item.id}`}
                                    disabled={effectiveDisabled}
                                    onClick={() => setConflictDialogItem(item)}
                                    size="xs"
                                    type="button"
                                    variant="outline"
                                  >
                                    <GitCompareArrowsIcon aria-hidden="true" className="size-3" />
                                    {zh ? '对比处理' : 'Compare'}
                                  </Button>
                                ) : null}
                                {item.status === 'blocked' && (item.precheckIssues?.length ?? 0) > 0 ? (
                                  <Button
                                    className="h-6.5 gap-1 border-destructive/40 bg-destructive/10 px-2 text-xs text-destructive hover:bg-destructive/15 hover:text-destructive"
                                    data-testid={`draft-blocked-btn-${item.draftId ?? item.id}`}
                                    onClick={() => setBlockedDialogItem(item)}
                                    size="xs"
                                    type="button"
                                    variant="outline"
                                  >
                                    <ShieldAlertIcon aria-hidden="true" className="size-3" />
                                    {zh ? '查看拦截原因' : 'View reason'}
                                  </Button>
                                ) : null}
                                {item.canAdopt && item.draftId ? (
                                  <Button
                                    agentResponsibility
                                    className="h-6.5 gap-1 px-2 text-xs"
                                    data-testid={`draft-adopt-btn-${item.draftId}`}
                                    disabled={effectiveDisabled}
                                    onClick={() => { void Promise.resolve(onAdopt(item.groupId, item.draftId!)).catch(showActionError) }}
                                    size="xs"
                                    type="button"
                                    variant="default"
                                  >
                                    <CheckIcon aria-hidden="true" className="size-3" />
                                    {zh ? '采纳' : 'Adopt'}
                                  </Button>
                                ) : null}
                                {item.status === 'adopted' && item.undoInfo && onUndoAdopted ? (
                                  <Button
                                    agentResponsibility
                                    className="h-6.5 gap-1 px-2 text-xs text-muted-foreground hover:text-destructive"
                                    data-testid={`draft-undo-btn-${item.id}`}
                                    disabled={effectiveDisabled}
                                    onClick={() => {
                                      if (item.undoInfo?.wasDoctorEdited) {
                                        setUndoConfirmItem(item)
                                      } else {
                                        void executeUndo(item).catch(() => {})
                                      }
                                    }}
                                    size="xs"
                                    type="button"
                                    variant="ghost"
                                  >
                                    <Undo2Icon aria-hidden="true" className="size-3" />
                                    {zh ? '撤销' : 'Undo'}
                                  </Button>
                                ) : null}
                                {item.status === 'adopted' && onLocate ? (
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
        </>
      ) : null}

      {/* Dismissed Suggestions History Drawer (same-visit server-backed restore) */}
      {dismissedItems.length > 0 ? (
        <section
          className="overflow-hidden rounded-lg border border-dashed border-border bg-muted/20"
          data-testid="dismissed-drafts-drawer"
        >
          <Button
            aria-expanded={dismissedDrawerOpen}
            className="h-auto w-full justify-between gap-2 rounded-none px-3 py-2 text-left text-xs font-medium text-muted-foreground hover:bg-muted/40 hover:text-foreground"
            data-testid="dismissed-drafts-toggle"
            onClick={() => setDismissedDrawerOpen(prev => !prev)}
            size="sm"
            type="button"
            variant="ghost"
          >
            <span className="inline-flex items-center gap-1.5">
              <HistoryIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span>{zh ? `已忽略的建议（${dismissedItems.length}）` : `Dismissed suggestions (${dismissedItems.length})`}</span>
            </span>
            {dismissedDrawerOpen
              ? <ChevronUpIcon aria-hidden="true" className="size-3.5 shrink-0" />
              : <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0" />}
          </Button>
          {dismissedDrawerOpen ? (
            <div className="flex flex-col gap-1.5 border-t border-border/60 p-2">
              {dismissedItems.map(entry => (
                <div
                  className="flex items-start justify-between gap-2 rounded-md border border-border/80 bg-card px-2.5 py-2 text-xs"
                  data-testid={`dismissed-draft-row-${entry.draftId}`}
                  key={entry.id}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge className="px-1.5 py-0 text-[10px]" variant="secondary">{entry.domainTag}</Badge>
                      <span className="font-medium text-foreground">
                        {entry.title}
                        {entry.code ? <span className="ml-1 font-mono text-[11px] font-normal text-muted-foreground">({entry.code})</span> : null}
                      </span>
                    </div>
                    <p className="m-0 line-clamp-2 text-muted-foreground">{entry.preview}</p>
                  </div>
                  {onRestore ? (
                    <Button
                      agentResponsibility
                      className="h-6.5 shrink-0 gap-1 px-2 text-xs"
                      data-testid={`restore-dismissed-btn-${entry.draftId}`}
                      disabled={effectiveDisabled}
                      onClick={() => { void runRestoreWithToast(entry.groupId, entry.draftId, entry.title).catch(() => {}) }}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      <RotateCcwIcon aria-hidden="true" className="size-3" />
                      {zh ? '恢复建议' : 'Restore'}
                    </Button>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {/* S1 Conflict Resolution Dialog: Doctor manual edit vs Agent draft */}
      <AlertDialog
        onOpenChange={open => { if (!open) setConflictDialogItem(null) }}
        open={conflictDialogItem !== null}
        pending={actionBusy}
      >
        <AlertDialogContent
          className="sm:max-w-lg"
          data-agent-hidden=""
          data-testid="draft-conflict-dialog"
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              {zh
                ? `手改内容对比：${conflictDialogItem?.conflictResolution?.fieldLabel ?? ''}`
                : `Compare manual edit: ${conflictDialogItem?.conflictResolution?.fieldLabel ?? ''}`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {zh
                ? '检测到中栏该字段存在医生手改内容。请选择将智能体建议追加至末尾，或覆盖当前内容（绝不静默覆盖）。'
                : 'Manual clinician edits detected in this field. Choose whether to append or overwrite.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {conflictDialogItem?.conflictResolution ? (
            <div className="grid grid-cols-1 gap-2.5 text-xs sm:grid-cols-2">
              <div className="flex flex-col gap-1 rounded-md border border-border bg-muted/30 p-2.5">
                <span className="font-semibold text-foreground">{zh ? '当前医生手改' : 'Current clinician text'}</span>
                <p className="m-0 max-h-40 overflow-y-auto whitespace-pre-wrap text-foreground/90">
                  {conflictDialogItem.conflictResolution.currentValue || (zh ? '（当前为空）' : '(Empty)')}
                </p>
              </div>
              <div className="flex flex-col gap-1 rounded-md border border-info/40 bg-info/5 p-2.5">
                <span className="font-semibold text-info">{zh ? '智能体建议' : 'Assistant suggestion'}</span>
                <p className="m-0 max-h-40 overflow-y-auto whitespace-pre-wrap text-foreground/90">
                  {conflictDialogItem.conflictResolution.proposedValue}
                </p>
              </div>
            </div>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel size="sm">{zh ? '取消' : 'Cancel'}</AlertDialogCancel>
            {conflictDialogItem?.conflictResolution?.canAppend ? (
              <Button
                agentResponsibility
                data-testid="conflict-append-btn"
                disabled={effectiveDisabled}
                onClick={() => { void handleResolveConflictAction('append').catch(() => {}) }}
                size="sm"
                type="button"
                variant="outline"
              >
                {zh ? '追加到末尾' : 'Append'}
              </Button>
            ) : null}
            <Button
              agentResponsibility
              data-testid="conflict-overwrite-btn"
              disabled={effectiveDisabled}
              onClick={() => { void handleResolveConflictAction('overwrite').catch(() => {}) }}
              size="sm"
              type="button"
              variant="default"
            >
              {zh ? '覆盖为建议内容' : 'Overwrite'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* S1 Safety Blocked Detail Dialog */}
      <AlertDialog
        onOpenChange={open => { if (!open) setBlockedDialogItem(null) }}
        open={blockedDialogItem !== null}
        pending={actionBusy}
      >
        <AlertDialogContent
          className="sm:max-w-md"
          data-agent-hidden=""
          data-testid="draft-blocked-dialog"
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{zh ? '临床安全拦截详情' : 'Clinical Safety Block Details'}</AlertDialogTitle>
            <AlertDialogDescription>
              {blockedDialogItem?.title}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ul className="m-0 flex list-none flex-col gap-2 p-0 text-xs">
            {(blockedDialogItem?.precheckIssues ?? []).map((issue, idx) => (
              <li
                className="flex flex-col gap-1 rounded-md border border-destructive/35 bg-destructive/10 p-2.5 text-destructive"
                key={`${issue.code}:${idx}`}
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge className="px-1.5 py-0 text-[10px]" variant="destructive">
                    {issue.severity === 'hard-block' ? (zh ? '硬拦截' : 'Hard block') : (zh ? '警示' : 'Warning')}
                  </Badge>
                  <Badge className="px-1.5 py-0 text-[10px]" variant="outline">
                    {precheckSourceLabel(issue.source, zh)}
                  </Badge>
                  <span className="font-mono text-[11px]">{issue.code}</span>
                </div>
                <p className="m-0 leading-relaxed text-foreground">{issue.message}</p>
              </li>
            ))}
          </ul>
          <AlertDialogFooter>
            <AlertDialogCancel size="sm">{zh ? '关闭' : 'Close'}</AlertDialogCancel>
            {blockedDialogItem && onLocate ? (
              <Button
                onClick={() => {
                  const target = blockedDialogItem
                  setBlockedDialogItem(null)
                  onLocate({
                    section: target.section,
                    investigationKind: target.investigationKind,
                    fieldPath: target.fieldPath,
                    rowId: target.rowId,
                  })
                }}
                size="sm"
                type="button"
                variant="outline"
              >
                {zh ? '定位中栏' : 'Locate'}
              </Button>
            ) : null}
            {blockedDialogItem?.draftId ? (
              <Button
                agentResponsibility
                data-testid="blocked-dismiss-btn"
                disabled={effectiveDisabled}
                onClick={() => {
                  const target = blockedDialogItem
                  setBlockedDialogItem(null)
                  void runDismissWithToast(target.groupId, target.draftId!, target.title).catch(() => {})
                }}
                size="sm"
                type="button"
                variant="destructive"
              >
                {zh ? '忽略此建议' : 'Dismiss suggestion'}
              </Button>
            ) : null}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* S3 Undo Confirmation Dialog when doctor manually edited the adopted row */}
      <AlertDialog
        onOpenChange={open => { if (!open) setUndoConfirmItem(null) }}
        open={undoConfirmItem !== null}
        pending={actionBusy}
      >
        <AlertDialogContent
          className="sm:max-w-sm"
          data-agent-hidden=""
          data-testid="draft-undo-confirm-dialog"
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{zh ? '确认撤销已手改草稿？' : 'Revert manually edited draft?'}</AlertDialogTitle>
            <AlertDialogDescription>
              {zh
                ? `检测到您曾手动修改「${undoConfirmItem?.title ?? ''}」。撤销将从待签批草稿中移除该条目（仍可通过提示条一键复原）。`
                : `Manual edits detected on "${undoConfirmItem?.title ?? ''}". Reverting removes it from the draft (restorable from the undo toast).`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="sm">{zh ? '保留手改' : 'Keep edits'}</AlertDialogCancel>
            <Button
              agentResponsibility
              data-testid="undo-confirm-btn"
              disabled={effectiveDisabled}
              onClick={() => {
                if (undoConfirmItem) void executeUndo(undoConfirmItem).catch(() => {})
              }}
              size="sm"
              type="button"
              variant="destructive"
            >
              {zh ? '确认撤销' : 'Confirm undo'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}

export function OutpatientAdviceDraftsPanel({
  changeset,
  controller,
  adviceCitations,
  catalog,
  detail,
  workingDocument,
  laboratoryCatalog,
  resolvedLaboratoryItems,
  serviceNames,
  serviceLookupPending,
  locale,
  disabled,
  onAdopt,
  onDismiss,
  onRestore,
  onResolveConflict,
  onUndoAdopted,
  onRedoAdopted,
  onLocate,
}: {
  readonly changeset: ClinicalChangesetView | null | undefined
  readonly controller?: ClinicalChangesetController | undefined
  readonly adviceCitations?: ReadonlyMap<string, string> | undefined
  readonly catalog?: ClinicalCatalog | undefined
  readonly detail?: DoctorCaseDetail | undefined
  readonly workingDocument?: ClinicalDocumentContent | undefined
  readonly laboratoryCatalog?: ClinicalCatalog['laboratory'] | undefined
  readonly resolvedLaboratoryItems?: readonly CaseLaboratoryCatalogSearch['items'][number][] | undefined
  readonly serviceNames?: ReadonlyMap<string, string> | undefined
  readonly serviceLookupPending?: Readonly<Partial<Record<ClinicalChangesetInvestigationKind, boolean>>> | undefined
  readonly locale: WorkspaceLocale
  readonly disabled: boolean
  readonly onAdopt?: ((groupId: string, draftId: string) => void | Promise<unknown>) | undefined
  readonly onDismiss?: ((groupId: string, draftId: string) => void | Promise<unknown>) | undefined
  readonly onRestore?: ((groupId: string, draftId: string) => void | Promise<unknown>) | undefined
  readonly onResolveConflict?: ((item: AdviceDraftCardItem, mode: 'append' | 'overwrite') => void | Promise<unknown>) | undefined
  readonly onUndoAdopted?: ((item: AdviceDraftCardItem) => void | Promise<unknown>) | undefined
  readonly onRedoAdopted?: ((item: AdviceDraftCardItem) => void | Promise<unknown>) | undefined
  readonly onLocate?: ((target: AdviceDraftLocateTarget) => void) | undefined
}): React.JSX.Element | null {
  const lookup = useMemo(() => ({
    adviceCitations,
    catalog,
    detail,
    workingDocument,
    laboratoryCatalog,
    resolvedLaboratoryItems,
    locale,
    serviceNames,
    serviceLookupPending,
  }), [adviceCitations, catalog, detail, workingDocument, laboratoryCatalog, resolvedLaboratoryItems, locale, serviceNames, serviceLookupPending])

  const items = useMemo(
    () => buildOutpatientAdviceDraftCards(changeset, lookup),
    [changeset, lookup],
  )
  const dismissedItems = useMemo(
    () => buildOutpatientDismissedDraftCards(changeset, lookup),
    [changeset, lookup],
  )

  const handleResolveConflict = onResolveConflict ?? (controller ? async (item: AdviceDraftCardItem, mode: 'append' | 'overwrite') => {
    if (!item.conflictResolution || !item.draftId) return
    const { fieldPath, currentValue, proposedValue } = item.conflictResolution
    const nextValue = mode === 'append' && currentValue.length > 0
      ? `${currentValue}\n${proposedValue}`
      : proposedValue
    await controller.enqueueEdit([{
      groupId: item.groupId,
      groupKind: 'clinical-note',
      action: 'patch',
      operations: [{
        kind: 'set',
        fieldPath,
        value: nextValue,
        adoptedFromDraftId: item.draftId,
      }],
    }])
  } : undefined)

  const handleUndoAdopted = onUndoAdopted ?? (controller ? async (item: AdviceDraftCardItem) => {
    if (!item.undoInfo) return
    const { undoInfo } = item
    if (undoInfo.kind === 'delete-row' && undoInfo.rowId) {
      const edit: EditGroupInput = {
        groupId: item.groupId,
        groupKind: undoInfo.groupKind,
        ...(undoInfo.investigationKind ? { investigationKind: undoInfo.investigationKind } : {}),
        action: 'patch',
        operations: [{
          kind: 'delete-row',
          fieldPath: undoInfo.fieldPath,
          rowId: undoInfo.rowId,
        }],
      }
      await controller.enqueueEdit([edit])
    } else if (undoInfo.kind === 'clear-medication-conclusion') {
      await controller.enqueueEdit([{
        groupId: item.groupId,
        groupKind: 'medication-conclusion',
        action: 'patch',
        operations: [
          { kind: 'clear', fieldPath: 'medicationConclusion.decision' },
          { kind: 'clear', fieldPath: 'medicationConclusion.reason' },
        ],
      }])
    } else if (undoInfo.kind === 'clear-note-field') {
      await controller.enqueueEdit([{
        groupId: item.groupId,
        groupKind: 'clinical-note',
        action: 'patch',
        operations: [{ kind: 'clear', fieldPath: undoInfo.fieldPath }],
      }])
    }
  } : undefined)

  const handleRedoAdopted = onRedoAdopted ?? (controller ? async (item: AdviceDraftCardItem) => {
    if (!item.undoInfo) return
    const { undoInfo } = item
    if (undoInfo.kind === 'delete-row' && undoInfo.rowId && undoInfo.rowSnapshot) {
      await controller.enqueueEdit([{
        groupKind: undoInfo.groupKind,
        ...(undoInfo.investigationKind ? { investigationKind: undoInfo.investigationKind } : {}),
        action: 'patch',
        operations: [{
          kind: 'upsert-row',
          fieldPath: undoInfo.fieldPath,
          rowId: undoInfo.rowId,
          value: undoInfo.rowSnapshot,
        }],
      }])
    } else if (undoInfo.kind === 'clear-medication-conclusion') {
      await controller.enqueueEdit([{
        groupKind: 'medication-conclusion',
        action: 'patch',
        operations: [
          { kind: 'set', fieldPath: 'medicationConclusion.decision', value: 'no-medication' },
          ...(undoInfo.medicationConclusionSnapshot?.reason
            ? [{ kind: 'set' as const, fieldPath: 'medicationConclusion.reason', value: undoInfo.medicationConclusionSnapshot.reason }]
            : []),
        ],
      }])
    } else if (undoInfo.kind === 'clear-note-field' && undoInfo.previousNoteValue !== undefined) {
      await controller.enqueueEdit([{
        groupKind: 'clinical-note',
        action: 'patch',
        operations: [{ kind: 'set', fieldPath: undoInfo.fieldPath, value: undoInfo.previousNoteValue }],
      }])
    }
  } : undefined)

  return (
    <OutpatientAdviceDraftsSection
      disabled={disabled}
      dismissedItems={dismissedItems}
      items={items}
      onAdopt={onAdopt ?? ((groupId, draftId) => controller?.adoptMutation.mutateAsync({ scope: 'entry', groupId, draftId }))}
      onDismiss={onDismiss ?? ((groupId, draftId) => controller?.dismissMutation.mutateAsync({ mode: 'entries', groupId, draftIds: [draftId] }))}
      onLocate={onLocate}
      onRedoAdopted={handleRedoAdopted}
      onResolveConflict={handleResolveConflict}
      onRestore={onRestore ?? (controller ? (groupId, draftId) => controller.restoreMutation.mutateAsync({ groupId, draftIds: [draftId] }) : undefined)}
      onUndoAdopted={handleUndoAdopted}
      zh={locale === 'zh-CN'}
    />
  )
}
