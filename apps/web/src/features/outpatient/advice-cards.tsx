import type { ClinicalChangesetView } from '@clinmesh/contracts/clinical-proposal'
import type {
  OutpatientAdviceCandidate,
  OutpatientAdviceRevision,
} from '@clinmesh/contracts/clinical-prompt-cards'
import type {
  ClinicalCatalog,
  ClinicalDocumentContent,
  DoctorCaseDetail,
  EncounterCompletionPreview,
} from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  BookOpenIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  FileTextIcon,
  MessagesSquareIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  StethoscopeIcon,
  TriangleAlertIcon,
  XIcon,
} from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useAssistantRailControls } from '../../shell/advice-slot.tsx'
import { formatClinicalDateTime, formatClinicalTime, useClinicalNow } from '../../shell/clinical-date-time.ts'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import { reportRecords, reportStatus, reportStatusLabel } from '../../shell/outpatient-report-records.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { askAdvice } from '../assistant/index.ts'
import { useDiseasePacks, useToggleDiseasePack } from '../cds/index.ts'
import { useFloatingConsultationStore } from './floating-consultation-store.ts'
import { OutpatientAdviceActionDock } from './outpatient-advice-action-dock.tsx'
import type { AdviceDraftLocateTarget } from './outpatient-advice-drafts-section.tsx'
import {
  deriveOutpatientAdviceOverview,
  isInvestigationOptionAdded,
  type AdviceOverviewCardKey,
  type AdviceStageNextAction,
} from './outpatient-advice-overview-model.ts'
import { useOutpatientChangeset } from './outpatient-changeset-context.tsx'

const loadDraftsPanel = () => import('./outpatient-advice-drafts-section.tsx').then(mod => ({ default: mod.OutpatientAdviceDraftsPanel }))
const loadCandidatesList = () => import('./advice-candidates.tsx').then(mod => ({ default: mod.AdviceCandidatesList }))
const OutpatientAdviceDraftsPanel = lazyWorkspace(loadDraftsPanel, 'parent')
const AdviceCandidatesList = lazyWorkspace(loadCandidatesList, 'parent')

function summarizeChangesetDraftCounts(changeset: ClinicalChangesetView | null | undefined): {
  readonly totalItems: number
  readonly pendingDrafts: number
  readonly prescriptionItems: number
} {
  if (!changeset) return { totalItems: 0, pendingDrafts: 0, prescriptionItems: 0 }
  let totalItems = 0
  let pendingDrafts = 0
  let prescriptionItems = 0
  for (const group of changeset.groups) {
    if (group.status !== 'draft') continue
    if (
      group.groupKind !== 'diagnosis-set'
      && group.groupKind !== 'investigation-batch'
      && group.groupKind !== 'prescription-sheet'
      && group.groupKind !== 'medication-conclusion'
      && group.groupKind !== 'clinical-note'
    ) continue
    const draftCount = group.agentDrafts.length
    pendingDrafts += draftCount
    totalItems += draftCount
    const isRx = group.groupKind === 'prescription-sheet' || group.groupKind === 'medication-conclusion'
    if (isRx) prescriptionItems += draftCount
    if (group.groupKind === 'clinical-note') continue
    const adoptedCount = group.groupKind === 'medication-conclusion'
      ? (group.payload.decision === 'no-medication' ? 1 : 0)
      : (Array.isArray(group.payload.items) ? group.payload.items.length : 0)
    totalItems += adoptedCount
    if (isRx) prescriptionItems += adoptedCount
  }
  return { totalItems, pendingDrafts, prescriptionItems }
}

function AdviceCard({ title, update, children }: { title: string; update?: string | undefined; children: ReactNode }) {
  return (
    <section
      className="cm-advice-card has-[>div:empty]:hidden relative shrink-0 overflow-hidden rounded-lg border bg-card px-3 pt-2.5 pb-[11px]"
      data-updated={update ? '' : undefined}
    >
      <h3 className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
        {title}
        {update ? (
          <span className="inline-flex items-center gap-1 text-info">
            <span className="size-1.5 rounded-full bg-info" />
            {update}
          </span>
        ) : null}
      </h3>
      {children}
    </section>
  )
}

export interface NewAdviceDocument { title: string; version: number; verify: () => void }

export function AdviceReports({ detail, locale, onRead, onReview, embedded = false }: {
  detail: DoctorCaseDetail
  locale: WorkspaceLocale
  onRead?: ((id: string) => void) | undefined
  onReview?: (() => void) | undefined
  embedded?: boolean | undefined
}) {
  const zh = locale === 'zh-CN'
  const reports = reportRecords(detail, locale).flatMap(record => {
    const status = reportStatus(record, detail)
    return record.request.report && status ? [{ title: record.title, report: record.request.report, status } as const] : []
  })
  if (!reports.length) return null
  const unread = reports.filter(item => item.status === '待查看').length
  const review = unread === 0 && onReview
  const body = (
    <>
      <p className="text-xs text-muted-foreground">
        {zh ? `已更新 · ${unread} 份待查看` : `${unread} unread`}
      </p>
      <ul className="divide-y divide-border/60">
        {reports.map(({ title, report, status }) => (
          <li key={report.diagnosticReportId} className="flex items-start gap-2 py-1.5">
            <div className="min-w-0 flex-1">
              <p role="status" className={cn('text-[13px] font-medium', status === '待查看' ? 'text-warning' : status === '已复核' ? 'text-success' : 'text-info')}>
                {title} · {zh ? `第 ${report.revisionNumber} 版` : `v${report.revisionNumber} · `}{reportStatusLabel(status, locale)}
              </p>
              <p className="text-xs text-muted-foreground tabular-nums">
                {zh ? '签发' : 'Issued'} {formatClinicalDateTime(report.issuedAt, locale)}
              </p>
              <p className="line-clamp-2 text-xs text-foreground/85">
                {'impression' in report ? report.impression : 'diagnosis' in report ? report.diagnosis : report.conclusion.trim()}
              </p>
            </div>
            {onRead ? (
              <Button
                size="xs"
                variant="link"
                aria-label={zh ? `阅读本院报告：${title}` : `Read local report: ${title}`}
                onClick={() => onRead(report.diagnosticReportId)}
              >
                {zh ? '阅读' : 'Read'}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {review ? (
        <div className="flex items-center gap-1.5 pt-1 text-xs">
          <span className="font-medium text-foreground">{zh ? '综合评估' : 'Assessment'}</span>
          <span className="text-muted-foreground">{zh ? '待医生判断' : 'Pending clinician judgment'}</span>
          <Button className="ml-auto" size="xs" variant="outline" onClick={review}>
            {zh ? '查看病历建议' : 'Review note'}
          </Button>
        </div>
      ) : null}
    </>
  )
  if (embedded) {
    return (
      <div className="space-y-1">
        <div className="text-xs font-semibold text-muted-foreground">{zh ? '本院报告' : 'Local reports'}</div>
        {body}
      </div>
    )
  }
  return <AdviceCard title={zh ? '本院报告' : 'Local reports'}>{body}</AdviceCard>
}

function OverviewCollapsibleCard({
  cardKey,
  title,
  collapsedHint,
  open,
  updatedLabel,
  zh,
  onToggle,
  children,
}: {
  readonly cardKey: AdviceOverviewCardKey
  readonly title: string
  readonly collapsedHint: string
  readonly open: boolean
  readonly updatedLabel?: string | undefined
  readonly zh: boolean
  readonly onToggle: () => void
  readonly children: ReactNode
}): React.JSX.Element {
  return (
    <section
      className="cm-advice-card relative overflow-hidden rounded-lg border border-border bg-card"
      data-testid={`overview-card-${cardKey}`}
      data-updated={updatedLabel ? '' : undefined}
    >
      <div className="relative flex items-center justify-between gap-2 px-3 py-2 transition-colors hover:bg-muted/40">
        <h3 className="pointer-events-none m-0 inline-flex shrink-0 items-center gap-1.5 text-[13.5px] font-semibold text-foreground">
          <span>{title}</span>
          {updatedLabel ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-info">
              <span aria-hidden="true" className="size-1.5 rounded-full bg-info" />
              {updatedLabel}
            </span>
          ) : null}
        </h3>
        {!open ? (
          <span className="pointer-events-none min-w-0 flex-1 truncate text-xs font-normal text-muted-foreground">
            {collapsedHint}
          </span>
        ) : null}
        <Button
          aria-expanded={open}
          aria-label={open ? (zh ? `收起${title}` : `Collapse ${title}`) : (zh ? `展开${title}` : `Expand ${title}`)}
          className="static size-6 shrink-0 cursor-pointer p-0 text-muted-foreground hover:bg-transparent hover:text-foreground aria-expanded:bg-transparent active:not-aria-[haspopup]:translate-none before:absolute before:inset-0 before:cursor-pointer before:content-['']"
          data-testid={`overview-toggle-${cardKey}`}
          onClick={onToggle}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          {open
            ? <ChevronUpIcon aria-hidden="true" className="size-3.5" />
            : <ChevronDownIcon aria-hidden="true" className="size-3.5" />}
        </Button>
      </div>
      {open ? (
        <div className="flex flex-col gap-2 border-t border-border/60 px-3 pt-2 pb-2.5 text-[13px] leading-relaxed text-foreground/90">
          {children}
        </div>
      ) : null}
    </section>
  )
}

export function AdviceCards({
  detail,
  newDocument,
  caseId,
  scope,
  revision,
  locale,
  revisions,
  updating,
  refreshError,
  onRetry,
  onReadReport,
  onReviewAssessment,
  catalog,
  laboratoryCatalog,
  investigationServiceNames,
  completion,
  workingDocument,
  onNavigateSection,
  onOpenCompletion,
}: {
  detail: DoctorCaseDetail | undefined
  newDocument?: NewAdviceDocument | undefined
  caseId: string
  scope: string
  revision: string
  locale: WorkspaceLocale
  revisions: OutpatientAdviceRevision[]
  updating: boolean
  refreshError: boolean
  onRetry: () => void
  onReadReport?: ((reportId: string) => void) | undefined
  onReviewAssessment?: (() => void) | undefined
  catalog?: ClinicalCatalog | undefined
  laboratoryCatalog?: ClinicalCatalog['laboratory'] | undefined
  investigationServiceNames?: ReadonlyMap<string, string> | undefined
  completion?: EncounterCompletionPreview | undefined
  workingDocument?: ClinicalDocumentContent | undefined
  onNavigateSection?: ((target: AdviceDraftLocateTarget) => void) | undefined
  onOpenCompletion?: (() => void) | undefined
}) {
  const zh = locale === 'zh-CN'
  const target = { kind: 'outpatient', caseId } as const
  const packs = useDiseasePacks(target, scope, { revision })
  const toggle = useToggleDiseasePack(target, scope)
  const entries = packs.data?.subjectKind === 'outpatient' && packs.data.subjectId === caseId ? packs.data.packs : []

  const current = revisions[0]
  const context = useOutpatientChangeset()
  const controller = context?.clinicalProposalEnabled ? context.controller : undefined
  const refresh = controller?.refreshChangeset
  useEffect(() => {
    if (current?.candidates?.some(item => item.draftId)) void refresh?.().catch(() => {})
  }, [current?.revision, current?.candidates, refresh])

  const active = entries.find(entry => entry.outpatientSelection?.forAdvice)
    ?? entries.find(entry => entry.packType !== 'recognition' && entry.outpatientSelection?.state === 'adopted')
  const recognitionPacks = entries.filter(
    entry => entry.packType === 'recognition'
      && (entry.activationStatus === 'active' || entry.bindingStatus === 'adopted'),
  )
  const matching = Boolean(active?.outpatientSelection?.forAdvice && current && active.packId === current.packId && active.version === current.packVersion)
  const [change, setChange] = useState(false)
  const eligible = entries.filter(entry => entry.packType !== 'recognition' && entry.outpatientSelection?.actions.some(action => action === 'enable' || action === 'replace'))
  const suggestions = eligible.filter(entry => entry.outpatientSelection?.state === 'candidate')
  const recommendation = current?.suggestedPack
  const primary = recommendation
    ? suggestions.find(entry => entry.packId === recommendation.packId && entry.version === recommendation.packVersion)
    : suggestions.find(entry => entry.bindingStatus === 'suggested') ?? (eligible.length === 1 ? suggestions[0] : undefined)
  const choices = change ? eligible : !active && primary ? [primary] : []

  const togglePack = async (entry: typeof eligible[number], enable: boolean) => {
    if (toggle.isPending) return
    await toggle.mutateAsync({
      packId: entry.packId,
      expectedVersion: entry.manualOverrideVersion,
      overrideMode: enable ? 'enabled' : 'disabled',
      ...(active && enable && entry.outpatientSelection?.actions.includes('replace') && {
        replace: { packId: active.packId, expectedVersion: active.manualOverrideVersion },
      }),
    })
    setChange(false)
    await refresh?.()
  }

  const { differentialItems, investigationItems, managementItems } = useMemo(() => {
    if (!matching || !current?.candidates?.length) {
      return {
        differentialItems: [] as OutpatientAdviceCandidate[],
        investigationItems: [] as OutpatientAdviceCandidate[],
        managementItems: [] as OutpatientAdviceCandidate[],
      }
    }
    const ignored = new Set(current.ignoredCandidateSources ?? [])
    const differential: OutpatientAdviceCandidate[] = []
    const investigation: OutpatientAdviceCandidate[] = []
    const management: OutpatientAdviceCandidate[] = []
    for (const item of current.candidates) {
      if (ignored.has(item.source)) continue
      if (item.kind === 'differential') differential.push(item)
      else if (item.kind === 'investigation') investigation.push(item)
      else if (item.kind === 'management') management.push(item)
    }
    return {
      differentialItems: differential,
      investigationItems: investigation,
      managementItems: management,
    }
  }, [current?.candidates, current?.ignoredCandidateSources, matching])

  const draftCounts = useMemo(
    () => summarizeChangesetDraftCounts(controller?.changeset),
    [controller?.changeset],
  )
  const prescriptionDraftCount = draftCounts.prescriptionItems

  const overview = useMemo(
    () => deriveOutpatientAdviceOverview({
      changeset: controller?.changeset,
      completion,
      detail,
      differentialCandidates: differentialItems,
      hasActiveSpecialtyPack: Boolean(active),
      investigationCandidates: investigationItems,
      locale,
      managementCandidates: managementItems,
      prescriptionDraftCount,
      revision: current,
      workingDocument,
    }),
    [active, completion, controller?.changeset, current, detail, differentialItems, investigationItems, locale, managementItems, prescriptionDraftCount, workingDocument],
  )

  const overviewScopeKey = `${caseId}:${overview.stage}:${Boolean(active)}:${differentialItems.length}:${investigationItems.length}:${managementItems.length}`
  const [manualOverviewOpen, setManualOverviewOpen] = useState<
    Record<string, Partial<Record<AdviceOverviewCardKey, boolean>>>
  >({})
  const overviewOpen = useMemo<Readonly<Record<AdviceOverviewCardKey, boolean>>>(() => {
    const overrides = manualOverviewOpen[overviewScopeKey] ?? {}
    return {
      keyInfo: overrides.keyInfo ?? overview.defaultOpen.keyInfo,
      diagnosis: overrides.diagnosis ?? overview.defaultOpen.diagnosis,
      workup: overrides.workup ?? overview.defaultOpen.workup,
      treatment: overrides.treatment ?? overview.defaultOpen.treatment,
    }
  }, [manualOverviewOpen, overview.defaultOpen, overviewScopeKey])

  const allOverviewOpen = overviewOpen.keyInfo
    && overviewOpen.diagnosis
    && overviewOpen.workup
    && overviewOpen.treatment

  const toggleOverviewCard = (key: AdviceOverviewCardKey) => {
    setManualOverviewOpen(prev => {
      const currentOpen = prev[overviewScopeKey]?.[key] ?? overview.defaultOpen[key]
      return {
        ...prev,
        [overviewScopeKey]: {
          ...prev[overviewScopeKey],
          [key]: !currentOpen,
        },
      }
    })
  }

  const toggleAllOverviewCards = () => {
    const next = !allOverviewOpen
    setManualOverviewOpen(prev => ({
      ...prev,
      [overviewScopeKey]: {
        keyInfo: next,
        diagnosis: next,
        workup: next,
        treatment: next,
      },
    }))
  }

  const now = useClinicalNow()
  const time = current && formatClinicalTime(current.recordedAt, locale, now)
  const rail = useAssistantRailControls()
  const [askFailed, setAskFailed] = useState(false)
  const changed = zh ? '有更新' : 'Updated'
  const addedLabel = zh ? '新增' : 'New'

  const sectionUpdateLabel = (kind: 'differential' | 'investigation' | 'management'): string | undefined => {
    if (!current?.updatedSections?.includes(kind)) return undefined
    return revisions[1]?.candidates?.some(item => item.kind === kind) ? changed : addedLabel
  }

  // Sync live pending count to the single-line Right Rail header tab pill
  const setAdvicePendingCount = rail?.setAdvicePendingCount
  const pendingDraftCount = draftCounts.pendingDrafts
  const unlinkedCandidateCount = [...differentialItems, ...investigationItems]
    .filter(item => {
      if (item.draftId) return false
      const { ordered, manuallyAdded } = isInvestigationOptionAdded(item, detail, controller?.changeset)
      return !ordered && !manuallyAdded
    }).length
  const headerPendingCount = pendingDraftCount + unlinkedCandidateCount
  useEffect(() => {
    setAdvicePendingCount?.(headerPendingCount)
  }, [headerPendingCount, setAdvicePendingCount])
  useEffect(() => () => setAdvicePendingCount?.(0), [setAdvicePendingCount])

  const handleAskQuestion = (question: string) => {
    const store = useFloatingConsultationStore.getState()
    store.setDraft(caseId, question)
    store.setExpanded(true)
  }

  const handleNextAction = (action: AdviceStageNextAction) => {
    if (action.target === 'consultation') {
      useFloatingConsultationStore.getState().setExpanded(true)
      return
    }
    if (action.target === 'completion') {
      if (onOpenCompletion) {
        onOpenCompletion()
        return
      }
      onNavigateSection?.({ section: 'record' })
      return
    }
    onNavigateSection?.({ section: action.target })
  }

  const showSpecialtyDock = Boolean(active) || recognitionPacks.length > 0 || choices.length > 0 || eligible.length > 0 || toggle.isError || packs.isError
  const headings = zh
    ? { differential: '鉴别', investigation: '检查', management: '排危提醒（请核实适用条件）' }
    : { differential: 'Differential', investigation: 'Investigations', management: 'Rule-out reminders (verify conditions)' }
  const candidateDisabled = updating || refreshError || toggle.isPending
  const draftActionBusy = Boolean(controller?.adoptMutation.isPending || controller?.dismissMutation.isPending)

  return (
    <div
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden text-sm wrap-anywhere"
      data-advice-rail-scope={caseId}
      data-advice-revision={current?.revision}
      data-advice-updating={updating ? 'true' : undefined}
    >
      {/* Compact Specialty Companion Dock (1030 AssistantSpecialtyDock style) */}
      {showSpecialtyDock ? (
        <section
          aria-label={zh ? '专病伴随条' : 'Specialty companion bar'}
          className="flex shrink-0 flex-col gap-1.5 border-b border-border bg-muted/30 px-3 py-2"
          data-testid="advice-specialty-dock"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              <StethoscopeIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
              {active ? (
                <Badge className="max-w-full truncate text-[11px]" variant="info">
                  {zh ? active.titleZh : active.titleEn}
                  {' · '}
                  {active.bindingSource === 'specialist-visit'
                    ? (zh ? '按号别启用' : 'By registration')
                    : (zh ? '手动启用' : 'Manual')}
                </Badge>
              ) : (
                <Badge className="text-[11px]" variant="outline">
                  {zh ? '未启用专病管理包' : 'No active specialty pack'}
                </Badge>
              )}
              {recognitionPacks.map(pack => (
                <Badge className="max-w-full truncate text-[11px]" key={pack.packId} variant="warning">
                  {zh ? `${pack.titleZh} · 只提示` : `${pack.titleEn} · Notice`}
                </Badge>
              ))}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {active ? (
                <Button variant="ghost" size="xs" aria-expanded={change} onClick={() => setChange(!change)}>
                  {zh ? '更换' : 'Change'}
                </Button>
              ) : !primary && eligible.length > 0 ? (
                <Button variant="outline" size="xs" aria-expanded={change} onClick={() => setChange(!change)}>
                  {zh ? '选择专病包' : 'Choose pack'}
                </Button>
              ) : null}
            </div>
          </div>

          {active?.outpatientSelection?.actions.includes('disable') && change ? (
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">
                {zh ? '切换或停用当前专病包' : 'Switch or disable active pack'}
              </span>
              <Button
                variant="outline"
                size="xs"
                disabled={toggle.isPending}
                data-agent-confirm={zh ? '停用' : 'Disable'}
                onClick={() => { void togglePack(active, false).catch(() => {}) }}
              >
                {zh ? '停用' : 'Disable'}
              </Button>
            </div>
          ) : null}

          {choices.map(entry => (
            <div
              key={entry.packId}
              className="group flex shrink-0 items-center gap-2 rounded-lg border border-dashed border-info/35 bg-card px-2.5 py-1.5 text-[12.5px] text-muted-foreground"
            >
              <BookOpenIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
              <span
                className="min-w-0 flex-1 truncate text-foreground"
                title={recommendation?.packId === entry.packId
                  ? [entry.packId + '@' + entry.version, 'v' + recommendation.factVersion, recommendation.quote].filter(Boolean).join(' · ')
                  : entry.version}
              >
                {zh ? '可启用：' + entry.titleZh : 'Available: ' + entry.titleEn}
              </span>
              <Button
                className="shrink-0"
                size="xs"
                variant="outline"
                disabled={toggle.isPending}
                data-agent-confirm={zh ? '启用' : 'Enable'}
                onClick={() => { void togglePack(entry, true).catch(() => {}) }}
              >
                {active && entry.outpatientSelection?.actions.includes('replace')
                  ? (zh ? '更换为此包' : 'Switch')
                  : (zh ? '启用' : 'Enable')}
              </Button>
              {!change && entry.outpatientSelection?.actions.includes('ignore') ? (
                <Button
                  className="px-1 opacity-70 hover:opacity-100 focus:opacity-100"
                  size="xs"
                  variant="ghost"
                  data-agent-confirm={zh ? '本次忽略' : 'Ignore this time'}
                  disabled={toggle.isPending}
                  aria-label={zh ? '本次忽略' : 'Ignore this time'}
                  title={zh ? '本次忽略' : 'Ignore this time'}
                  onClick={() => { void togglePack(entry, false).catch(() => {}) }}
                >
                  <XIcon aria-hidden="true" className="size-3.5" />
                </Button>
              ) : null}
            </div>
          ))}

          {(toggle.isError || packs.isError) ? (
            <div role="alert" className="flex items-center gap-2 text-xs text-destructive">
              <span className="min-w-0 flex-1">
                {toggle.error?.message || packs.error?.message || (zh ? '专病包更新失败' : 'Pack update failed')}
              </span>
              <Button
                size="xs"
                variant="outline"
                disabled={packs.isFetching}
                onClick={() => {
                  toggle.reset()
                  void packs.refetch()
                }}
              >
                {zh ? '刷新专病包' : 'Refresh packs'}
              </Button>
            </div>
          ) : null}
        </section>
      ) : null}

      {/* Scrollable Main Stream: Status → External Doc Alert → ① 4-Card Live Overview → ② Collapsed Drafts */}
      <div className="cm-assistant-scroll flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3 pt-2.5 pb-3.5">
        <div role="status" aria-label={zh ? '建议生成' : 'Advice generation'} className="flex shrink-0 items-center gap-1.5 px-0.5 text-xs text-muted-foreground">
          {updating ? (
            <>
              <span className="font-medium text-info">{zh ? '正在更新' : 'Updating'}</span>
              <span className="cm-advice-progress relative ml-1 h-0.5 flex-1 overflow-hidden rounded bg-info/15" />
            </>
          ) : refreshError ? (
            <>
              <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
              <span className="text-destructive">
                {zh
                  ? (time ? `更新未完成，以下为 ${time} 的建议` : '更新未完成')
                  : (time ? `Update failed. Showing advice from ${time}` : 'Update failed')}
              </span>
              <Button className="ml-auto shrink-0" size="xs" variant="ghost" onClick={onRetry}>
                <RefreshCwIcon aria-hidden="true" className="size-3" />
                {zh ? '重试' : 'Retry'}
              </Button>
            </>
          ) : current ? (
            <time
              className="inline-flex items-center gap-1 tabular-nums"
              dateTime={current.recordedAt}
              title={zh ? `第 ${current.revision} 版` : `v${current.revision}`}
            >
              <ClockIcon aria-hidden="true" className="size-3.5" />
              {zh ? '建议更新' : 'Advice updated'} {time}
            </time>
          ) : null}
        </div>

        {newDocument ? (
          <div className="flex shrink-0 items-center gap-2 rounded-lg border border-warning/25 bg-warning/10 px-2.5 py-2 text-[12.5px] text-warning">
            <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1">
              <b>{zh ? '有新资料' : 'New document'}</b> · {newDocument.title} {zh ? `第 ${newDocument.version} 版待核验` : `v${newDocument.version} pending`}
            </span>
            <Button className="ml-auto shrink-0 text-warning" size="xs" variant="link" onClick={newDocument.verify}>
              {zh ? '去核验' : 'Verify'}
            </Button>
          </div>
        ) : null}

        {/* ① 4-Card Live Clinical Overview (Exact 1030 structure & density) */}
        <section
          aria-label={zh ? '患者总体情况实时总览' : 'Live patient clinical overview'}
          className="flex shrink-0 flex-col gap-2 rounded-xl border border-border/80 bg-muted/35 p-2.5"
          data-testid="clinical-overview-section"
        >
          <div className="flex items-center justify-between gap-2 px-0.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="shrink-0 text-[13.5px] font-semibold text-foreground">
                {zh ? '患者总体情况' : 'Patient Overview'}
              </span>
              <span className="truncate text-xs text-muted-foreground">
                {overview.stageMeta}
              </span>
            </div>
            <Button
              className="h-6 shrink-0 px-1.5 text-xs text-info hover:text-info"
              data-testid="overview-toggle-all"
              onClick={toggleAllOverviewCards}
              size="xs"
              type="button"
              variant="ghost"
            >
              {allOverviewOpen ? (zh ? '全部收起' : 'Collapse all') : (zh ? '全部展开' : 'Expand all')}
            </Button>
          </div>

          {/* 1. 关键信息分析 */}
          <OverviewCollapsibleCard
            cardKey="keyInfo"
            collapsedHint={overview.keyInfo.collapsedHint}
            onToggle={() => toggleOverviewCard('keyInfo')}
            open={overviewOpen.keyInfo}
            title={zh ? '关键信息分析' : 'Key Clinical Info'}
            updatedLabel={overview.keyInfo.updated ? changed : undefined}
            zh={zh}
          >
            <p className="m-0 leading-[1.65]">
              {overview.keyInfo.judgment ?? overview.keyInfo.deterministicSummary}
            </p>

            {overview.keyInfo.questions.length > 0 ? (
              <div className="flex flex-col gap-1.5" data-testid="advice-followup-questions">
                <span className="text-xs font-medium text-muted-foreground">
                  {zh ? '建议补问（点击带入诊室问诊）' : 'Follow-up questions (click to fill consultation)'}
                </span>
                <div className="flex flex-col gap-1.5">
                  {overview.keyInfo.questions.map(question => (
                    <Button
                      className="h-auto w-full justify-between gap-2 rounded-md border-info/35 bg-info/5 px-2.5 py-1.5 text-left text-[12.5px] font-normal whitespace-normal text-foreground hover:bg-info/15"
                      key={question}
                      onClick={() => handleAskQuestion(question)}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      <span className="min-w-0 flex-1 leading-snug">{question}</span>
                      <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-info">
                        <MessagesSquareIcon aria-hidden="true" className="size-3" />
                        {zh ? '追问' : 'Ask'}
                      </span>
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}

            {overview.keyInfo.missing.length > 0 ? (
              <div
                className="flex flex-col gap-1 rounded-md border border-dashed border-border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground"
                data-testid="advice-missing-info"
              >
                <span className="font-semibold text-warning">{zh ? '缺失信息' : 'Missing information'}</span>
                <ul className="m-0 list-disc space-y-0.5 pl-4">
                  {overview.keyInfo.missing.map(item => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </OverviewCollapsibleCard>

          {/* 2. 临床诊断与评估 */}
          <OverviewCollapsibleCard
            cardKey="diagnosis"
            collapsedHint={overview.diagnosis.collapsedHint}
            onToggle={() => toggleOverviewCard('diagnosis')}
            open={overviewOpen.diagnosis}
            title={zh ? '临床诊断与评估' : 'Diagnosis & Assessment'}
            updatedLabel={sectionUpdateLabel('differential')}
            zh={zh}
          >
            {overview.diagnosis.confirmedEntries.length === 0 && differentialItems.length === 0 ? (
              <p className="m-0 text-xs text-muted-foreground">
                {active
                  ? (zh ? '当前暂无已确认诊断或鉴别候选，可在中栏诊断页录入初步诊断。' : 'No recorded diagnoses or differentials yet.')
                  : (zh ? '当前未启用专病包且无已录诊断，通用层不输出疾病诊断或鉴别建议。' : 'No active specialty pack; general advice does not suggest diagnoses.')}
              </p>
            ) : null}

            {overview.diagnosis.confirmedEntries.map(entry => (
              <div className="flex flex-col gap-1 border-b border-border/60 pb-2 last:border-b-0 last:pb-0" key={entry.id}>
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="font-semibold text-foreground">
                    {entry.display}
                    {entry.code ? (
                      <span className="ml-1 font-mono text-xs font-normal text-muted-foreground">({entry.code})</span>
                    ) : null}
                  </span>
                  <Badge className="px-2 py-0.5 text-xs" variant={entry.tone}>
                    {entry.roleLabel} · {entry.statusLabel}
                  </Badge>
                </div>
                {entry.note ? <p className="m-0 text-xs text-muted-foreground">{entry.note}</p> : null}
              </div>
            ))}

            {differentialItems.length > 0 && active ? (
              <div className="space-y-1">
                <h4 className="m-0 text-xs font-semibold text-muted-foreground">{headings.differential}</h4>
                <AdviceCandidatesList
                  caseId={caseId}
                  detail={detail}
                  disabled={candidateDisabled}
                  items={differentialItems}
                  key={`${caseId}:differential`}
                  pack={active}
                  zh={zh}
                />
              </div>
            ) : null}
          </OverviewCollapsibleCard>

          {/* 3. 检查建议 */}
          <OverviewCollapsibleCard
            cardKey="workup"
            collapsedHint={overview.workup.collapsedHint}
            onToggle={() => toggleOverviewCard('workup')}
            open={overviewOpen.workup}
            title={zh ? '检查建议' : 'Workup Recommendations'}
            updatedLabel={sectionUpdateLabel('investigation')}
            zh={zh}
          >
            {detail?.caseId === caseId && detail.patient.id ? (
              <AdviceReports
                detail={detail}
                embedded
                locale={locale}
                onRead={onReadReport}
                onReview={onReviewAssessment}
              />
            ) : null}

            {overview.workup.orderedPending.length > 0 ? (
              <div className="flex flex-col gap-1">
                {overview.workup.orderedPending.map(entry => (
                  <div className="flex items-center justify-between gap-2 text-xs" key={entry.id}>
                    <span className="truncate font-medium text-foreground">{entry.name}</span>
                    <Badge className="shrink-0 px-1.5 py-0 text-[11px]" variant="warning">
                      {zh ? `${entry.category} · 待回报` : `${entry.category} · Pending`}
                    </Badge>
                  </div>
                ))}
              </div>
            ) : null}

            {investigationItems.length > 0 && active ? (
              <div className="space-y-1">
                <h4 className="m-0 text-xs font-semibold text-muted-foreground">{headings.investigation}</h4>
                <AdviceCandidatesList
                  caseId={caseId}
                  detail={detail}
                  disabled={candidateDisabled}
                  items={investigationItems}
                  key={`${caseId}:investigation`}
                  pack={active}
                  zh={zh}
                />
              </div>
            ) : null}

            {overview.workup.reportCount === 0 && overview.workup.orderedPending.length === 0 && investigationItems.length === 0 ? (
              <p className="m-0 text-xs text-muted-foreground">
                {active
                  ? (zh ? '暂无本院报告或待开检查候选。' : 'No local reports or suggested investigations yet.')
                  : (zh ? '暂无已开检验检查或本院报告；启用专病包后将呈现对应排查建议。' : 'No orders or reports yet.')}
              </p>
            ) : null}
          </OverviewCollapsibleCard>

          {/* 4. 治疗与处方建议 */}
          <OverviewCollapsibleCard
            cardKey="treatment"
            collapsedHint={overview.treatment.collapsedHint}
            onToggle={() => toggleOverviewCard('treatment')}
            open={overviewOpen.treatment}
            title={zh ? '治疗与处方建议' : 'Treatment & Prescription'}
            updatedLabel={sectionUpdateLabel('management')}
            zh={zh}
          >
            {overview.treatment.allergyLabels.length > 0 ? (
              <div className="flex items-start gap-1.5 rounded-md border border-warning/35 bg-warning/10 px-2.5 py-1.5 text-xs text-warning">
                <ShieldAlertIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                <span>
                  {zh
                    ? `过敏红线：${overview.treatment.allergyLabels.join('、')}，开方前请核验禁忌。`
                    : `Allergies: ${overview.treatment.allergyLabels.join(', ')}.`}
                </span>
              </div>
            ) : null}

            {overview.treatment.issuedMedications.map(item => (
              <div className="flex flex-col gap-0.5 border-b border-border/60 pb-1.5 last:border-b-0 last:pb-0" key={item.id}>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">{item.display}</span>
                  <Badge className="px-1.5 py-0 text-[11px]" variant="success">{zh ? '已签发' : 'Issued'}</Badge>
                </div>
                {item.detail ? <span className="text-xs text-muted-foreground tabular-nums">{item.detail}</span> : null}
              </div>
            ))}

            {overview.treatment.hasNoMedication ? (
              <p className="m-0 text-xs text-muted-foreground">
                {zh ? '已确认本次就诊无需用药。' : 'No medication confirmed for this encounter.'}
              </p>
            ) : null}

            {managementItems.length > 0 && active ? (
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="m-0 text-xs font-semibold text-muted-foreground">{headings.management}</h4>
                  <Badge className="px-1.5 py-0 text-[11px]" variant="warning">{zh ? '仅核实 · 不入草稿' : 'Verify only'}</Badge>
                </div>
                <AdviceCandidatesList
                  caseId={caseId}
                  detail={detail}
                  disabled={candidateDisabled}
                  items={managementItems}
                  key={`${caseId}:management`}
                  pack={active}
                  zh={zh}
                />
              </div>
            ) : null}

            {overview.treatment.issuedMedications.length === 0
              && !overview.treatment.hasNoMedication
              && managementItems.length === 0
              && overview.treatment.allergyLabels.length === 0 ? (
                <p className="m-0 text-xs text-muted-foreground">
                  {zh ? '待确证主诊断并核实安全红线后于中栏处方页拟定治疗方案。' : 'Formulate treatment plan in the Prescription tab once primary diagnosis is confirmed.'}
                </p>
              ) : null}
          </OverviewCollapsibleCard>
        </section>

        {/* ② Bottom Collapsible Single-Track Drafts & Suggestions Section (lazy chunk when drafts exist) */}
        {draftCounts.totalItems > 0 ? (
          <OutpatientAdviceDraftsPanel
            adviceCitations={context?.adviceCitations}
            catalog={catalog}
            changeset={controller?.changeset}
            detail={detail}
            disabled={draftActionBusy || updating || refreshError}
            laboratoryCatalog={laboratoryCatalog}
            locale={locale}
            onAdopt={(groupId, draftId) => controller?.adoptMutation.mutate({ scope: 'entry', groupId, draftId })}
            onDismiss={(groupId, draftId) => controller?.dismissDraft(groupId, draftId)}
            onLocate={onNavigateSection}
            serviceNames={investigationServiceNames}
          />
        ) : null}
      </div>

      {/* ③ Sticky Collapsible Bottom Action Dock */}
      <OutpatientAdviceActionDock
        askFailed={askFailed}
        canAskWhy={Boolean(current)}
        nextActions={overview.nextActions}
        onAskWhy={() => {
          rail?.openRail('chat')
          if (current) setAskFailed(!askAdvice(caseId, current))
        }}
        onNextAction={onNavigateSection ? handleNextAction : undefined}
        onRetry={onRetry}
        refreshError={refreshError}
        updating={updating}
        workingPhrases={overview.workingPhrases}
        zh={zh}
      />
    </div>
  )
}
