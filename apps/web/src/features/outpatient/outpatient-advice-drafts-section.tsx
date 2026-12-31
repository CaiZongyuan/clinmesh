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
import { ChevronRightIcon, CircleAlertIcon } from 'lucide-react'
import { useMemo, useState } from 'react'
import type {
  ClinicalChangesetInvestigationKind,
  ClinicalChangesetView,
  EditGroupInput,
} from '@clinmesh/contracts/clinical-proposal'
import type { OutpatientAdviceCandidate } from '@clinmesh/contracts/clinical-prompt-cards'
import type { CaseLaboratoryCatalogSearch, ClinicalCatalog, ClinicalDocumentContent, DoctorCaseDetail } from '@clinmesh/contracts/his'
import type { ClinicalChangesetController } from '../clinical-proposal/index.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { AdviceCandidatesList, matchCandidateDraft } from './advice-candidates.tsx'
import { ADVICE_ADD_BUTTON_CLASS, ADVICE_LINK_BUTTON_CLASS, AdviceCode, AdviceDone, AdviceEvidence, AdviceItem } from './advice-row.tsx'
import {
  buildOutpatientAdviceDraftCards,
  buildOutpatientDismissedDraftCards,
  type AdviceDismissedDraftCardItem,
  type AdviceDraftCardItem,
} from './outpatient-advice-drafts-model.ts'
import type { AdviceOverviewCandidateAnnotation, AdviceRuleOutGap } from './outpatient-advice-overview-model.ts'

export interface AdviceDraftLocateTarget {
  readonly section: 'record' | 'diagnosis' | 'laboratory' | 'prescription'
  readonly investigationKind?: ClinicalChangesetInvestigationKind | undefined
  readonly fieldPath?: string | undefined
  readonly rowId?: string | undefined
}

/** 同一份待签变更按右栏位置取不同部分：顶部提醒、三个诊疗行、底部汇总。 */
export type AdviceDraftsView = 'notices' | 'diagnosis' | 'investigation' | 'prescription' | 'summary'

export interface AdviceDomainSuggestions {
  readonly caseId: string
  readonly pack: { readonly titleZh: string; readonly titleEn: string; readonly version: string }
  readonly items: readonly OutpatientAdviceCandidate[]
  readonly gaps?: readonly AdviceRuleOutGap[] | undefined
  readonly annotations?: Readonly<Record<string, AdviceOverviewCandidateAnnotation>> | undefined
  readonly detail: DoctorCaseDetail | undefined
  readonly disabled: boolean
  readonly addAllSlot?: HTMLElement | null | undefined
}

function precheckSourceLabel(source: string, zh: boolean): string {
  if (source === 'cds') return 'CDS'
  if (source === 'catalog') return zh ? '目录核验' : 'Catalog'
  if (source === 'schema') return zh ? '结构校验' : 'Schema'
  return zh ? '业务规则' : 'Rule'
}

export function OutpatientAdviceDraftsSection({
  view,
  items,
  dismissedItems = [],
  suggestions,
  changeset,
  evidence,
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
  readonly view: AdviceDraftsView
  readonly items: readonly AdviceDraftCardItem[]
  readonly dismissedItems?: readonly AdviceDismissedDraftCardItem[] | undefined
  readonly suggestions?: AdviceDomainSuggestions | undefined
  readonly changeset?: ClinicalChangesetView | null | undefined
  /** 待签诊断的依据，按行 ID 对应。 */
  readonly evidence?: ReadonlyMap<string, AdviceOverviewCandidateAnnotation> | undefined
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
  const [expandedEvidence, setExpandedEvidence] = useState<Record<string, boolean>>({})
  const [openList, setOpenList] = useState<'adopted' | 'dismissed' | null>(null)
  const [conflictDialogItem, setConflictDialogItem] = useState<AdviceDraftCardItem | null>(null)
  const [blockedDialogItem, setBlockedDialogItem] = useState<AdviceDraftCardItem | null>(null)
  const [undoConfirmItem, setUndoConfirmItem] = useState<AdviceDraftCardItem | null>(null)
  const [actionBusy, setActionBusy] = useState(false)

  const effectiveDisabled = disabled || actionBusy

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

  const locateItem = (item: AdviceDraftCardItem) => onLocate?.({
    section: item.section,
    investigationKind: item.investigationKind,
    fieldPath: item.fieldPath,
    rowId: item.rowId,
  })

  const requestUndo = (item: AdviceDraftCardItem) => {
    if (item.undoInfo?.wasDoctorEdited) setUndoConfirmItem(item)
    else void executeUndo(item).catch(() => {})
  }

  const undoButton = (item: AdviceDraftCardItem) => item.undoInfo && onUndoAdopted ? (
    <Button
      agentResponsibility
      className="h-6 px-1.5 text-xs text-muted-foreground"
      data-testid={`draft-undo-btn-${item.id}`}
      disabled={effectiveDisabled}
      onClick={() => requestUndo(item)}
      size="xs"
      type="button"
      variant="ghost"
    >
      {zh ? '撤销' : 'Undo'}
    </Button>
  ) : null

  const dismissButton = (item: AdviceDraftCardItem) => item.canDismiss && item.draftId ? (
    <Button
      agentResponsibility
      className="h-6 px-1.5 text-xs text-muted-foreground"
      data-testid={`draft-dismiss-btn-${item.draftId}`}
      disabled={effectiveDisabled}
      onClick={() => { void runDismissWithToast(item.groupId, item.draftId!, item.title).catch(() => {}) }}
      size="xs"
      type="button"
      variant="ghost"
    >
      {zh ? '忽略' : 'Dismiss'}
    </Button>
  ) : null

  const locateButton = (item: AdviceDraftCardItem) => onLocate ? (
    <Button className={ADVICE_LINK_BUTTON_CLASS} onClick={() => locateItem(item)} size="xs" type="button" variant="link">
      {zh ? '去核对' : 'Inspect'}
    </Button>
  ) : null

  const renderNotice = (item: AdviceDraftCardItem) => {
    const blocked = item.status === 'blocked'
    const name = item.fieldLabel ?? item.title
    const hasBlockedDialog = blocked && (item.precheckIssues?.length ?? 0) > 0
    const hasConflictDialog = !blocked && Boolean(item.conflictResolution && onResolveConflict)
    return (
      <div
        className={cn(
          'mx-3.5 mb-2 flex items-start gap-2 rounded-md border px-2.5 py-2 text-xs leading-relaxed',
          blocked ? 'border-destructive/35 bg-destructive/10 text-destructive' : 'border-warning/40 bg-warning/10 text-warning',
        )}
        data-draft-status={item.status}
        data-testid={`advice-draft-card-${item.id}`}
        key={item.id}
      >
        <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
        <p className="m-0 min-w-0 flex-1 break-words">
          <strong className="block">
            {blocked ? (zh ? `${name}已拦截` : `${name} blocked`) : (zh ? `${name}有冲突` : `${name} conflicts`)}
          </strong>
          {item.alertText}
        </p>
        {hasConflictDialog ? (
          <Button
            className="h-6 px-1.5 text-xs text-warning"
            data-testid={`draft-conflict-btn-${item.draftId ?? item.id}`}
            disabled={effectiveDisabled}
            onClick={() => setConflictDialogItem(item)}
            size="xs"
            type="button"
            variant="ghost"
          >
            {zh ? '对比处理' : 'Compare'}
          </Button>
        ) : hasBlockedDialog ? (
          <Button
            className="h-6 px-1.5 text-xs text-destructive"
            data-testid={`draft-blocked-btn-${item.draftId ?? item.id}`}
            onClick={() => setBlockedDialogItem(item)}
            size="xs"
            type="button"
            variant="ghost"
          >
            {zh ? '查看原因' : 'View reason'}
          </Button>
        ) : (
          <span className="flex shrink-0 items-center">{dismissButton(item)}{locateButton(item)}</span>
        )}
      </div>
    )
  }

  const renderDraft = (item: AdviceDraftCardItem) => {
    const note = item.rowId ? evidence?.get(item.rowId) : undefined
    const sections = item.evidenceSections
    const caseBasis = sections?.caseBasis ?? []
    const guideline = sections?.guidelineRef ?? item.citation
    const hasEvidence = Boolean(sections?.rationale || caseBasis.length > 0 || guideline)
    const evidenceOpen = Boolean(expandedEvidence[item.id])
    return (
      <AdviceItem
        aside={item.status === 'adopted' ? (
          <>
            {undoButton(item)}
            <AdviceDone>{zh ? '待签' : 'To sign'}</AdviceDone>
          </>
        ) : item.status === 'stale' ? (
          <>
            {dismissButton(item)}
            <span className="text-warning">{zh ? '资料已变化' : 'Outdated'}</span>
          </>
        ) : (
          <>
            {dismissButton(item)}
            {item.canAdopt && item.draftId ? (
              <Button
                agentResponsibility
                className={ADVICE_ADD_BUTTON_CLASS}
                data-testid={`draft-adopt-btn-${item.draftId}`}
                disabled={effectiveDisabled}
                onClick={() => { void Promise.resolve(onAdopt(item.groupId, item.draftId!)).catch(showActionError) }}
                size="xs"
                type="button"
                variant="outline"
              >
                {zh ? '加入' : 'Add'}
              </Button>
            ) : null}
          </>
        )}
        key={item.id}
        status={item.status}
        testId={`advice-draft-card-${item.id}`}
        title={<>{item.title}<AdviceCode code={item.code} /></>}
      >
        <p className="m-0 break-words whitespace-pre-wrap">
          {[item.preview, item.sourceCatalogLabel, item.referencePriceText].filter(Boolean).join(' · ')}
        </p>
        {item.trackConflictText ? <p className="m-0 text-warning">{item.trackConflictText}</p> : null}
        {item.alertText ? <p className="m-0 text-warning">{item.alertText}</p> : null}
        {item.catalogUnavailableHint ? <p className="m-0 text-warning">{item.catalogUnavailableHint}</p> : null}
        <AdviceEvidence missingEvidence={note?.missingEvidence} rationale={note?.rationale} zh={zh} />
        {evidenceOpen && hasEvidence ? (
          <div className="flex flex-col gap-0.5" data-testid={`draft-evidence-${item.id}`}>
            {sections?.rationale ? <p className="m-0"><strong className="font-medium text-foreground">{zh ? '推荐理由：' : 'Rationale: '}</strong>{sections.rationale}</p> : null}
            {caseBasis.length > 0 ? <p className="m-0"><strong className="font-medium text-foreground">{zh ? '病例依据：' : 'Case basis: '}</strong><span>{caseBasis.join('；')}</span></p> : null}
            {guideline ? <p className="m-0"><strong className="font-medium text-foreground">{zh ? '指南参考：' : 'Guideline: '}</strong><span>{guideline}</span></p> : null}
          </div>
        ) : null}
        <div className="-ml-1 flex flex-wrap items-center">
          {hasEvidence ? (
            <Button
              aria-expanded={evidenceOpen}
              className={ADVICE_LINK_BUTTON_CLASS}
              data-testid={`draft-evidence-toggle-${item.id}`}
              onClick={() => setExpandedEvidence(prev => ({ ...prev, [item.id]: !prev[item.id] }))}
              size="xs"
              type="button"
              variant="link"
            >
              {evidenceOpen ? (zh ? '收起依据' : 'Hide evidence') : (zh ? '依据' : 'Evidence')}
            </Button>
          ) : null}
          {item.catalogUnavailableHint && onLocate ? (
            <Button className={ADVICE_LINK_BUTTON_CLASS} onClick={() => locateItem(item)} size="xs" type="button" variant="link">
              {zh ? '去目录手动选' : 'Pick in catalog'}
            </Button>
          ) : locateButton(item)}
        </div>
      </AdviceItem>
    )
  }

  const renderDomain = (domain: 'diagnosis' | 'investigation' | 'prescription') => {
    const domainItems = items.filter(item => item.domain === domain && (item.status === 'pending' || item.status === 'stale' || item.status === 'adopted'))
    const claimed = new Set(suggestions?.items.flatMap(candidate => {
      const match = matchCandidateDraft(candidate, domainItems, changeset)
      return match ? [match.id] : []
    }))
    return (
      <>
        {suggestions ? (
          <AdviceCandidatesList
            {...suggestions}
            disabled={suggestions.disabled || effectiveDisabled}
            draftItems={domainItems}
            onLocate={onLocate ? locateItem : undefined}
            onOpenInvestigations={onLocate ? () => onLocate({ section: 'laboratory' }) : undefined}
            onUndo={onUndoAdopted ? requestUndo : undefined}
            zh={zh}
          />
        ) : null}
        {domainItems.filter(item => !claimed.has(item.id)).map(renderDraft)}
        {items.filter(item => item.domain === domain && item.status === 'blocked').map(item => (
          <AdviceItem aside={<span className="text-destructive">{zh ? '已拦截' : 'Blocked'}</span>} key={item.id} title={item.title} />
        ))}
      </>
    )
  }

  const renderSummary = () => {
    const record = items.filter(item => item.domain === 'record')
    const toReview = record.filter(item => item.status === 'pending' || item.status === 'stale').length
    const adopted = record.filter(item => item.status === 'adopted')
    if (toReview + adopted.length + dismissedItems.length === 0) return null
    const listToggle = (list: 'adopted' | 'dismissed', label: string) => (
      <Button
        aria-expanded={openList === list}
        className="h-7 gap-0.5 px-0 text-xs text-muted-foreground hover:bg-transparent aria-expanded:bg-transparent"
        data-testid={`${list}-drafts-toggle`}
        onClick={() => setOpenList(current => current === list ? null : list)}
        size="xs"
        type="button"
        variant="ghost"
      >
        {label}
        <ChevronRightIcon aria-hidden="true" className={cn('size-3', openList === list && 'rotate-90')} />
      </Button>
    )
    return (
      <div className="border-t border-border px-3.5 py-1.5" data-testid="advice-drafts-summary">
        <div className="flex flex-wrap items-center gap-x-4">
          {toReview > 0 ? (
            <Button
              className="h-7 gap-0.5 px-0 text-xs text-muted-foreground hover:bg-transparent"
              data-testid="record-drafts-link"
              disabled={!onLocate}
              onClick={() => onLocate?.({ section: 'record' })}
              size="xs"
              type="button"
              variant="ghost"
            >
              {zh ? `病历 ${toReview} 条待核对` : `${toReview} EMR drafts to review`}
              <ChevronRightIcon aria-hidden="true" className="size-3" />
            </Button>
          ) : null}
          {adopted.length > 0 ? listToggle('adopted', zh ? `病历已采纳 ${adopted.length} 条` : `${adopted.length} EMR drafts adopted`) : null}
          {dismissedItems.length > 0 ? listToggle('dismissed', zh ? `已忽略 ${dismissedItems.length} 条` : `${dismissedItems.length} dismissed`) : null}
        </div>
        {openList === 'adopted' ? adopted.map(item => (
          <AdviceItem aside={undoButton(item)} key={item.id} title={item.fieldLabel ?? item.title} />
        )) : null}
        {openList === 'dismissed' ? dismissedItems.map(entry => (
          <AdviceItem
            aside={onRestore ? (
              <Button
                agentResponsibility
                className="h-6 px-1.5 text-xs text-info"
                data-testid={`restore-dismissed-btn-${entry.draftId}`}
                disabled={effectiveDisabled}
                onClick={() => { void runRestoreWithToast(entry.groupId, entry.draftId, entry.title).catch(() => {}) }}
                size="xs"
                type="button"
                variant="ghost"
              >
                {zh ? '恢复' : 'Restore'}
              </Button>
            ) : undefined}
            key={entry.id}
            testId={`dismissed-draft-row-${entry.draftId}`}
            title={<>{entry.title}<AdviceCode code={entry.code} /></>}
          >
            <p className="m-0 line-clamp-2">{entry.domainTag} · {entry.preview}</p>
          </AdviceItem>
        )) : null}
      </div>
    )
  }

  return (
    <>
      {view === 'notices' ? items.filter(item => item.status === 'blocked' || item.status === 'conflict').map(renderNotice)
        : view === 'summary' ? renderSummary()
          : renderDomain(view)}

      {/* 手改冲突：默认保留医生内容 */}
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
                ? '检测到中栏该字段存在医生手改内容。默认保留您的内容；也可以把建议追加到末尾，或用建议覆盖。'
                : 'Manual clinician edits detected in this field. Your text is kept by default; you may append or overwrite.'}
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
            <Button
              agentResponsibility
              data-testid="conflict-overwrite-btn"
              disabled={effectiveDisabled}
              onClick={() => { void handleResolveConflictAction('overwrite').catch(() => {}) }}
              size="sm"
              type="button"
              variant="outline"
            >
              {zh ? '覆盖为建议内容' : 'Overwrite'}
            </Button>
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
              data-testid="conflict-keep-btn"
              disabled={effectiveDisabled}
              onClick={() => {
                const target = conflictDialogItem
                if (!target?.draftId) return
                setConflictDialogItem(null)
                void runDismissWithToast(target.groupId, target.draftId, target.title).catch(() => {})
              }}
              size="sm"
              type="button"
            >
              {zh ? '保留我的' : 'Keep mine'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 安全拦截原因 */}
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

      {/* 撤销医生改过的条目前确认 */}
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
    </>
  )
}

export function OutpatientAdviceDraftsPanel({
  view,
  suggestions,
  evidence,
  withdrawnDraftIds,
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
  onLocate,
}: {
  readonly view: AdviceDraftsView
  readonly suggestions?: AdviceDomainSuggestions | undefined
  readonly evidence?: ReadonlyMap<string, AdviceOverviewCandidateAnnotation> | undefined
  readonly withdrawnDraftIds?: ReadonlySet<string> | undefined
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
    () => buildOutpatientAdviceDraftCards(changeset, lookup).filter(item => !item.draftId || !withdrawnDraftIds?.has(item.draftId)),
    [changeset, lookup, withdrawnDraftIds],
  )
  const dismissedItems = useMemo(
    () => buildOutpatientDismissedDraftCards(changeset, lookup),
    [changeset, lookup],
  )

  const handleResolveConflict = controller ? async (item: AdviceDraftCardItem, mode: 'append' | 'overwrite') => {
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
  } : undefined

  const handleUndoAdopted = controller ? async (item: AdviceDraftCardItem) => {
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
  } : undefined

  const handleRedoAdopted = controller ? async (item: AdviceDraftCardItem) => {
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
  } : undefined

  return (
    <OutpatientAdviceDraftsSection
      changeset={changeset}
      evidence={evidence}
      suggestions={suggestions}
      view={view}
      disabled={disabled}
      dismissedItems={dismissedItems}
      items={items}
      onAdopt={(groupId, draftId) => controller?.adoptMutation.mutateAsync({ scope: 'entry', groupId, draftId })}
      onDismiss={(groupId, draftId) => controller?.dismissMutation.mutateAsync({ mode: 'entries', groupId, draftIds: [draftId] })}
      onLocate={onLocate}
      onRedoAdopted={handleRedoAdopted}
      onResolveConflict={handleResolveConflict}
      onRestore={controller ? (groupId, draftId) => controller.restoreMutation.mutateAsync({ groupId, draftIds: [draftId] }) : undefined}
      onUndoAdopted={handleUndoAdopted}
      zh={locale === 'zh-CN'}
    />
  )
}
