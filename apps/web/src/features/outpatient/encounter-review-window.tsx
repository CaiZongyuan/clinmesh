import type { OutpatientAdviceRevision } from '@clinmesh/contracts/clinical-prompt-cards'
import type {
  AmbientTriggerRun,
  EncounterReviewFieldChange,
  EncounterReviewTimelineEntry,
} from '@clinmesh/contracts/encounter-review'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { useQueryClient } from '@tanstack/react-query'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BotIcon,
  CheckIcon,
  CircleAlertIcon,
  ClockIcon,
  FileDiffIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  SparklesIcon,
  XIcon,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useAssistantRailControls } from '../../shell/advice-slot.tsx'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { askAdvice, formatToolDisplayName } from '../assistant/index.ts'
import {
  CLINICAL_DOCUMENT_TO_NOTE_FIELD,
  clinicalDocumentFieldToChangesetPath,
  findOpenDraftGroup,
} from '../clinical-proposal/index.ts'
import {
  encounterReviewQueryKey,
  useEncounterReviewQuery,
  useEncounterReviewStore,
  usePauseAmbientTrigger,
  useRetryAmbientTrigger,
  type EncounterReviewTab,
} from './encounter-review-store.ts'
import { useOutpatientChangeset } from './outpatient-changeset-context.tsx'
import { SourceWindow } from './source-window.tsx'

type TimelineFilter = 'all' | 'previsit' | 'dialogue' | 'evidence' | 'record'

function timelineMatchesFilter(entry: EncounterReviewTimelineEntry, filter: TimelineFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'previsit') return entry.category === 'previsit'
  if (filter === 'dialogue') return entry.category === 'consultation' || entry.category === 'ambient-scribe'
  if (filter === 'evidence') return entry.category === 'external-document' || entry.category === 'investigation'
  return entry.category === 'clinical-document'
    || entry.category === 'diagnosis'
    || entry.category === 'medication'
    || entry.category === 'advice'
    || entry.category === 'completion'
    || entry.category === 'agent-work'
}

function categoryLabel(category: EncounterReviewTimelineEntry['category'], zh: boolean): string {
  const map: Record<EncounterReviewTimelineEntry['category'], [string, string]> = {
    previsit: ['诊前预问诊', 'Previsit'],
    consultation: ['诊间问诊', 'Consultation'],
    'ambient-scribe': ['面诊转写', 'Ambient scribe'],
    'external-document': ['外院资料', 'External doc'],
    investigation: ['检验检查', 'Investigation'],
    diagnosis: ['临床诊断', 'Diagnosis'],
    'clinical-document': ['门诊病历', 'Clinical note'],
    medication: ['用药处方', 'Medication'],
    completion: ['完诊归档', 'Completion'],
    advice: ['循证建议', 'Clinical advice'],
    'agent-work': ['助手整理', 'Assistant work'],
  }
  return zh ? map[category][0] : map[category][1]
}

const CLINICAL_FIELD_LABELS: Readonly<Record<string, [string, string]>> = {
  chiefComplaint: ['主诉', 'Chief complaint'],
  presentIllness: ['现病史', 'History of present illness'],
  historyOfPresentIllness: ['现病史', 'History of present illness'],
  pastHistory: ['既往史', 'Past history'],
  priorMedicalHistory: ['既往史', 'Past history'],
  familyHistory: ['家族史', 'Family history'],
  allergyHistory: ['过敏史', 'Allergy history'],
  physicalExamination: ['体格检查', 'Physical exam'],
  auxiliaryExamination: ['辅助检查', 'Auxiliary exam'],
  assessment: ['评估', 'Assessment'],
  disposition: ['处置', 'Disposition'],
  followUp: ['随访', 'Follow-up'],
}

function formatClinicalFieldLabel(fieldPath: string, zh: boolean): string {
  const key = fieldPath.startsWith('clinicalNote.') ? fieldPath.slice('clinicalNote.'.length) : fieldPath
  const pair = CLINICAL_FIELD_LABELS[key]
  return pair ? (zh ? pair[0] : pair[1]) : (zh ? '病历字段' : 'Record field')
}

function formatSourceRefLabel(ref: string, zh: boolean): string {
  if (ref.startsWith('ConsultationTurn/')) return zh ? '诊室问诊原话' : 'Consultation transcript'
  if (ref.startsWith('AmbientScribeSegment/')) return zh ? '面对面听写原话' : 'Face-to-face scribe'
  if (ref.startsWith('DocumentReference/')) return zh ? '外院核验原件' : 'Verified outside record'
  if (ref.startsWith('ClinicalReportedFact/')) return zh ? '已采信临床事实' : 'Adopted clinical fact'
  if (ref.startsWith('DiagnosticReport/')) return zh ? '本院已阅检查报告' : 'Reviewed hospital report'
  if (ref.startsWith('Encounter/')) return zh ? '本次门诊就诊记录' : 'Current encounter record'
  if (ref.startsWith('Previsit')) return zh ? '诊前预问诊记录' : 'Pre-visit intake'
  return zh ? '本次就诊关联依据' : 'Linked visit evidence'
}

function formatAdvicePackLabel(packId: string, zh: boolean): string {
  if (packId.includes('coronary') || packId.includes('chest')) {
    return zh ? '心血管内科循证建议' : 'Cardiology clinical guidance'
  }
  return zh ? '专病循证建议' : 'Clinical guidance'
}

function changeStatusMeta(status: EncounterReviewFieldChange['status'], zh: boolean): {
  label: string
  variant: 'warning' | 'info' | 'success' | 'outline' | 'secondary'
} {
  switch (status) {
    case 'pending-review':
      return { label: zh ? '待核对' : 'Needs review', variant: 'warning' }
    case 'auto-applied':
      return { label: zh ? '已自动带入' : 'Auto-drafted', variant: 'info' }
    case 'adopted':
      return { label: zh ? '已采纳' : 'Adopted', variant: 'success' }
    case 'kept':
      return { label: zh ? '已保留原文' : 'Kept doctor text', variant: 'outline' }
    case 'manual':
      return { label: zh ? '医生手写' : 'Clinician edit', variant: 'secondary' }
  }
}

function sourceKindLabel(sourceKind: EncounterReviewFieldChange['sourceKind'], zh: boolean): string {
  const map: Record<EncounterReviewFieldChange['sourceKind'], [string, string]> = {
    previsit: ['预问诊', 'Previsit'],
    'ambient-trigger': ['后台整理', 'Ambient draft'],
    'report-summary': ['报告摘要', 'Report summary'],
    'doctor-edit': ['医生手写', 'Clinician'],
    'assistant-chat': ['助手对话', 'Assistant chat'],
  }
  return zh ? map[sourceKind][0] : map[sourceKind][1]
}

function runStatusMeta(status: AmbientTriggerRun['status'], zh: boolean): {
  label: string
  variant: 'info' | 'warning' | 'success' | 'outline' | 'destructive'
} {
  switch (status) {
    case 'running':
      return { label: zh ? '进行中' : 'Running', variant: 'info' }
    case 'needs-review':
      return { label: zh ? '待核对' : 'Needs review', variant: 'warning' }
    case 'completed':
      return { label: zh ? '已完成' : 'Completed', variant: 'success' }
    case 'superseded':
      return { label: zh ? '已替代' : 'Superseded', variant: 'outline' }
    case 'failed':
      return { label: zh ? '失败' : 'Failed', variant: 'destructive' }
  }
}

function mapFieldKeyToChangesetPath(field: string): string {
  if (field.startsWith('clinicalNote.')) return field
  if (field in CLINICAL_DOCUMENT_TO_NOTE_FIELD) {
    return clinicalDocumentFieldToChangesetPath(field as keyof typeof CLINICAL_DOCUMENT_TO_NOTE_FIELD)
  }
  return `clinicalNote.${field}`
}

export function EncounterReviewWindow({
  caseId,
  hostManaged = false,
  patientName,
  locale,
  readOnly = false,
}: {
  caseId: string
  hostManaged?: boolean
  patientName: string
  locale: WorkspaceLocale
  readOnly?: boolean | undefined
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const railControls = useAssistantRailControls()
  const changesetContext = useOutpatientChangeset()
  const controller = changesetContext?.clinicalProposalEnabled ? changesetContext.controller : undefined

  const open = useEncounterReviewStore(state => state.open && state.caseId === caseId)
  const tab = useEncounterReviewStore(state => state.tab)
  const focusField = useEncounterReviewStore(state => state.focusField)
  const focusAdviceRevision = useEncounterReviewStore(state => state.focusAdviceRevision)
  const focusItemId = useEncounterReviewStore(state => state.focusItemId)
  const restoreTarget = useEncounterReviewStore(state => state.restoreTarget)
  const setTab = useEncounterReviewStore(state => state.setTab)
  const closeReview = useEncounterReviewStore(state => state.closeReview)
  const setMountedCaseId = useEncounterReviewStore(state => state.setMountedCaseId)

  useEffect(() => {
    if (hostManaged) return
    setMountedCaseId(caseId)
    return () => {
      if (useEncounterReviewStore.getState().mountedCaseId === caseId) {
        setMountedCaseId(null)
      }
    }
  }, [caseId, hostManaged, setMountedCaseId])

  const reviewQuery = useEncounterReviewQuery(caseId, open)
  const pauseMutation = usePauseAmbientTrigger(caseId)
  const retryMutation = useRetryAmbientTrigger(caseId)

  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>('all')
  const [selectedTimelineId, setSelectedTimelineId] = useState<string | null>(null)
  const [selectedChangeId, setSelectedChangeId] = useState<string | null>(null)
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [selectedAdviceRev, setSelectedAdviceRev] = useState<number | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [askFailed, setAskFailed] = useState(false)
  const [resolvingChangeId, setResolvingChangeId] = useState<string | null>(null)

  const data = reviewQuery.data
  const filteredTimeline = useMemo(
    () => (data?.timeline ?? []).filter(entry => timelineMatchesFilter(entry, timelineFilter)),
    [data?.timeline, timelineFilter],
  )
  const recordChanges = data?.recordChanges ?? []
  const agentWorkLog = data?.agentWorkLog ?? []
  const adviceHistory = data?.adviceHistory ?? []
  const latestAdviceRevision = adviceHistory[0]?.revision

  useEffect(() => {
    if (!open) return
    setActionError(null)
    setAskFailed(false)
    if (focusItemId) setSelectedTimelineId(focusItemId)
    if (focusAdviceRevision !== null) setSelectedAdviceRev(focusAdviceRevision)
  }, [open, focusItemId, focusAdviceRevision])

  useEffect(() => {
    if (!open || !focusField || recordChanges.length === 0) return
    const noteField = focusField in CLINICAL_DOCUMENT_TO_NOTE_FIELD
      ? CLINICAL_DOCUMENT_TO_NOTE_FIELD[focusField as keyof typeof CLINICAL_DOCUMENT_TO_NOTE_FIELD]
      : focusField
    const match = recordChanges.find(item => item.field === focusField || item.field === noteField)
    if (match) setSelectedChangeId(match.id)
  }, [open, focusField, recordChanges])

  if (!open) return null

  const activeTimeline = filteredTimeline.find(item => item.id === selectedTimelineId) ?? filteredTimeline.at(-1)
  const activeChange = recordChanges.find(item => item.id === selectedChangeId) ?? recordChanges[0]
  const activeRun = agentWorkLog.find(item => item.runId === selectedRunId) ?? agentWorkLog[0]
  const activeAdvice = adviceHistory.find(item => item.revision === selectedAdviceRev) ?? adviceHistory[0]

  const pendingChangeCount = recordChanges.filter(item => item.status === 'pending-review').length

  // Active list navigation for ← 更早 / 更新 →
  let activeIndex = -1
  let activeTotal = 0
  let goEarlier: (() => void) | undefined
  let goNewer: (() => void) | undefined

  if (tab === 'timeline') {
    activeTotal = filteredTimeline.length
    activeIndex = activeTimeline ? filteredTimeline.findIndex(item => item.id === activeTimeline.id) : -1
    if (activeIndex > 0) goEarlier = () => setSelectedTimelineId(filteredTimeline[activeIndex - 1]!.id)
    if (activeIndex >= 0 && activeIndex < activeTotal - 1) goNewer = () => setSelectedTimelineId(filteredTimeline[activeIndex + 1]!.id)
  } else if (tab === 'record-changes') {
    activeTotal = recordChanges.length
    activeIndex = activeChange ? recordChanges.findIndex(item => item.id === activeChange.id) : -1
    if (activeIndex < activeTotal - 1 && activeIndex >= 0) goEarlier = () => setSelectedChangeId(recordChanges[activeIndex + 1]!.id)
    if (activeIndex > 0) goNewer = () => setSelectedChangeId(recordChanges[activeIndex - 1]!.id)
  } else if (tab === 'agent-work') {
    activeTotal = agentWorkLog.length
    activeIndex = activeRun ? agentWorkLog.findIndex(item => item.runId === activeRun.runId) : -1
    if (activeIndex < activeTotal - 1 && activeIndex >= 0) goEarlier = () => setSelectedRunId(agentWorkLog[activeIndex + 1]!.runId)
    if (activeIndex > 0) goNewer = () => setSelectedRunId(agentWorkLog[activeIndex - 1]!.runId)
  } else if (tab === 'advice') {
    activeTotal = adviceHistory.length
    activeIndex = activeAdvice ? adviceHistory.findIndex(item => item.revision === activeAdvice.revision) : -1
    if (activeIndex < activeTotal - 1 && activeIndex >= 0) goEarlier = () => setSelectedAdviceRev(adviceHistory[activeIndex + 1]!.revision)
    if (activeIndex > 0) goNewer = () => setSelectedAdviceRev(adviceHistory[activeIndex - 1]!.revision)
  }

  async function handleAdoptChange(change: EncounterReviewFieldChange) {
    if (!controller || readOnly || !change.groupId || !change.draftId) return
    setActionError(null)
    setResolvingChangeId(change.id)
    try {
      const noteGroup = findOpenDraftGroup(controller.changeset, 'clinical-note')
      const liveDraft = noteGroup?.agentDrafts.find(draft => draft.draftId === change.draftId)
      if (liveDraft && liveDraft.kind === 'fill') {
        await controller.adoptMutation.mutateAsync({
          scope: 'entry',
          groupId: change.groupId,
          draftId: change.draftId,
          ...(liveDraft.stale || change.stale ? { confirmStale: true } : {}),
        })
      } else if (change.proposedValue !== undefined) {
        const fieldPath = mapFieldKeyToChangesetPath(change.field)
        await controller.enqueueEdit([{
          groupKind: 'clinical-note',
          groupId: change.groupId,
          action: 'patch',
          operations: [{
            kind: 'set',
            fieldPath,
            value: change.proposedValue,
            adoptedFromDraftId: change.draftId,
            ...(liveDraft?.stale || change.stale ? { confirmStale: true } : {}),
          }],
        }])
      }
      await queryClient.invalidateQueries({ queryKey: encounterReviewQueryKey(caseId) })
    } catch (error) {
      setActionError(error instanceof Error ? error.message : (zh ? '采纳失败，请核对最新病历版本。' : 'Unable to adopt suggestion.'))
    } finally {
      setResolvingChangeId(null)
    }
  }

  async function handleKeepDoctorText(change: EncounterReviewFieldChange) {
    if (!controller || readOnly || !change.groupId || !change.draftId) return
    setActionError(null)
    setResolvingChangeId(change.id)
    try {
      controller.dismissDraft(change.groupId, change.draftId)
      await queryClient.invalidateQueries({ queryKey: encounterReviewQueryKey(caseId) })
    } catch (error) {
      setActionError(error instanceof Error ? error.message : (zh ? '操作失败，请重试。' : 'Action failed.'))
    } finally {
      setResolvingChangeId(null)
    }
  }

  function handleAskCurrentAdvice(entry: OutpatientAdviceRevision) {
    railControls?.openRail('chat')
    if (!askAdvice(caseId, entry, false)) {
      setAskFailed(true)
      return
    }
    setAskFailed(false)
    closeReview()
  }

  const tabs: ReadonlyArray<{
    id: EncounterReviewTab
    label: string
    badge?: string | undefined
    badgeVariant?: 'warning' | 'info' | 'destructive' | 'secondary'
  }> = [
    { id: 'timeline', label: zh ? '诊疗时间线' : 'Timeline', badge: data ? String(data.timeline.length) : undefined, badgeVariant: 'secondary' },
    {
      id: 'record-changes',
      label: zh ? '病历变化' : 'Record changes',
      badge: pendingChangeCount > 0 ? (zh ? `${pendingChangeCount} 待核` : `${pendingChangeCount}`) : undefined,
      badgeVariant: 'warning',
    },
    {
      id: 'agent-work',
      label: zh ? 'Agent 工作记录' : 'Agent log',
      badge: data?.activeTriggerStatus === 'running'
        ? (zh ? '运行中' : 'Running')
        : data?.activeTriggerStatus === 'failed'
          ? (zh ? '异常' : 'Error')
          : agentWorkLog.length > 0 ? String(agentWorkLog.length) : undefined,
      badgeVariant: data?.activeTriggerStatus === 'failed' ? 'destructive' : data?.activeTriggerStatus === 'running' ? 'info' : 'secondary',
    },
    {
      id: 'advice',
      label: zh ? '建议与依据' : 'Advice & evidence',
      badge: adviceHistory.length > 0 ? String(adviceHistory.length) : undefined,
      badgeVariant: 'secondary',
    },
  ]

  return (
    <SourceWindow
      title={zh ? '诊疗回顾' : 'Encounter review'}
      heading={zh ? `诊疗回顾 · ${patientName}` : `Encounter review · ${patientName}`}
      close={closeReview}
      zh={zh}
      wide
      maximizable
      restoreTarget={restoreTarget}
    >
      <div className="flex h-full flex-col" data-testid="encounter-review-window">
        {/* Top segmented view switcher */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/20 px-4 py-2">
          <div role="tablist" aria-label={zh ? '诊疗回顾视图' : 'Encounter review views'} className="flex flex-wrap items-center gap-1">
            {tabs.map(item => (
              <Button
                key={item.id}
                role="tab"
                type="button"
                size="sm"
                aria-selected={tab === item.id}
                variant={tab === item.id ? 'secondary' : 'ghost'}
                className="gap-1.5"
                onClick={() => setTab(item.id)}
              >
                <span>{item.label}</span>
                {item.badge ? <Badge className="px-1.5 py-0 text-[11px] tabular-nums" variant={item.badgeVariant}>{item.badge}</Badge> : null}
              </Button>
            ))}
          </div>

          {!readOnly && data ? (
            <div className="flex items-center gap-1.5">
              <Button
                agentResponsibility
                type="button"
                size="xs"
                variant="outline"
                disabled={pauseMutation.isPending}
                onClick={() => pauseMutation.mutate(!data.paused)}
              >
                {data.paused ? <PlayIcon aria-hidden="true" className="size-3" /> : <PauseIcon aria-hidden="true" className="size-3" />}
                <span>{data.paused ? (zh ? '恢复后台整理' : 'Resume ambient') : (zh ? '暂停后台整理' : 'Pause ambient')}</span>
              </Button>
              <Button
                agentResponsibility
                type="button"
                size="xs"
                variant="ghost"
                disabled={retryMutation.isPending}
                onClick={() => retryMutation.mutate()}
              >
                <RefreshCwIcon aria-hidden="true" className={cn('size-3', retryMutation.isPending && 'animate-spin')} />
                <span>{zh ? '立即整理' : 'Refresh drafts'}</span>
              </Button>
            </div>
          ) : null}
        </div>

        {reviewQuery.isPending ? (
          <div className="p-6 text-sm text-muted-foreground" role="status">{zh ? '正在加载诊疗回顾…' : 'Loading encounter review…'}</div>
        ) : reviewQuery.isError ? (
          <div className="p-4">
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertDescription className="flex items-center justify-between gap-2">
                <span>{zh ? '诊疗回顾读取失败，请重试。' : 'Failed to load encounter review.'}</span>
                <Button size="xs" variant="outline" onClick={() => { void reviewQuery.refetch() }}>{zh ? '重试' : 'Retry'}</Button>
              </AlertDescription>
            </Alert>
          </div>
        ) : (
          <div className="grid min-h-[24rem] flex-1 grid-cols-1 md:grid-cols-[18.5rem_minmax(0,1fr)]">
            {/* Left list pane */}
            <div className="flex max-h-[58vh] flex-col gap-2 overflow-y-auto border-b border-border bg-muted/10 p-3 md:border-r md:border-b-0">
              {tab === 'timeline' ? (
                <>
                  <div className="flex flex-wrap gap-1" role="group" aria-label={zh ? '时间线筛选' : 'Timeline filter'}>
                    {([
                      ['all', zh ? '全部' : 'All'],
                      ['previsit', zh ? '诊前' : 'Previsit'],
                      ['dialogue', zh ? '问诊与口述' : 'Dialogue'],
                      ['evidence', zh ? '外院与报告' : 'Evidence'],
                      ['record', zh ? '病历与建议' : 'Record'],
                    ] as const).map(([key, label]) => (
                      <Button
                        key={key}
                        type="button"
                        size="xs"
                        variant={timelineFilter === key ? 'secondary' : 'ghost'}
                        onClick={() => setTimelineFilter(key)}
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                  {filteredTimeline.length === 0 ? (
                    <p className="py-6 text-center text-xs text-muted-foreground">{zh ? '当前筛选下暂无事件' : 'No timeline events'}</p>
                  ) : (
                    <ul className="space-y-1.5">
                      {filteredTimeline.map(entry => {
                        const selected = activeTimeline?.id === entry.id
                        return (
                          <li key={entry.id}>
                            <Button
                              type="button"
                              variant="ghost"
                              aria-pressed={selected}
                              onClick={() => setSelectedTimelineId(entry.id)}
                              className={cn(
                                'h-auto w-full flex-col items-stretch justify-start rounded-lg border p-2.5 text-left text-xs font-normal whitespace-normal transition-colors',
                                selected ? 'border-info bg-info/10 hover:bg-info/15' : 'border-border/70 bg-card hover:bg-muted/40',
                              )}
                            >
                              <div className="flex w-full items-center justify-between gap-1 text-[11px] text-muted-foreground">
                                <span className="font-medium text-foreground">{entry.actorLabel}</span>
                                <time className="tabular-nums">{formatClinicalDateTime(entry.at, locale)}</time>
                              </div>
                              <p className="mt-1 line-clamp-1 font-medium text-foreground">{entry.title}</p>
                              <p className="mt-0.5 line-clamp-2 text-muted-foreground">{entry.body}</p>
                              <div className="mt-1.5 flex flex-wrap gap-1">
                                <Badge variant="outline" className="px-1.5 py-0 text-[10px]">{categoryLabel(entry.category, zh)}</Badge>
                                {entry.examLane ? <Badge variant="info" className="px-1.5 py-0 text-[10px]">{zh ? '口述查体' : 'Oral exam'}</Badge> : null}
                              </div>
                            </Button>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </>
              ) : null}

              {tab === 'record-changes' ? (
                recordChanges.length === 0 ? (
                  <p className="py-6 text-center text-xs text-muted-foreground">{zh ? '暂无病历字段变化记录' : 'No record changes yet'}</p>
                ) : (
                  <ul className="space-y-1.5">
                    {recordChanges.map(change => {
                      const selected = activeChange?.id === change.id
                      const statusMeta = changeStatusMeta(change.status, zh)
                      return (
                        <li key={change.id}>
                          <Button
                            type="button"
                            variant="ghost"
                            aria-pressed={selected}
                            onClick={() => setSelectedChangeId(change.id)}
                            className={cn(
                              'h-auto w-full flex-col items-stretch justify-start rounded-lg border p-2.5 text-left text-xs font-normal whitespace-normal transition-colors',
                              selected ? 'border-info bg-info/10 hover:bg-info/15' : 'border-border/70 bg-card hover:bg-muted/40',
                            )}
                          >
                            <div className="flex w-full items-center justify-between gap-1.5">
                              <span className="font-semibold text-foreground">{change.fieldLabel}</span>
                              <Badge className="px-1.5 py-0 text-[10px]" variant={statusMeta.variant}>{statusMeta.label}</Badge>
                            </div>
                            <p className="mt-1 line-clamp-2 text-muted-foreground">
                              {change.proposedValue ?? change.currentValue}
                            </p>
                            <div className="mt-1 flex w-full items-center justify-between text-[11px] text-muted-foreground">
                              <span>{sourceKindLabel(change.sourceKind, zh)}</span>
                              <time className="tabular-nums">{formatClinicalDateTime(change.at, locale)}</time>
                            </div>
                          </Button>
                        </li>
                      )
                    })}
                  </ul>
                )
              ) : null}

              {tab === 'agent-work' ? (
                agentWorkLog.length === 0 ? (
                  <p className="py-6 text-center text-xs text-muted-foreground">{zh ? '尚无后台 Agent 整理记录' : 'No agent work runs yet'}</p>
                ) : (
                  <ul className="space-y-1.5">
                    {agentWorkLog.map(run => {
                      const selected = activeRun?.runId === run.runId
                      const meta = runStatusMeta(run.status, zh)
                      return (
                        <li key={run.runId}>
                          <Button
                            type="button"
                            variant="ghost"
                            aria-pressed={selected}
                            onClick={() => setSelectedRunId(run.runId)}
                            className={cn(
                              'h-auto w-full flex-col items-stretch justify-start rounded-lg border p-2.5 text-left text-xs font-normal whitespace-normal transition-colors',
                              selected ? 'border-info bg-info/10 hover:bg-info/15' : 'border-border/70 bg-card hover:bg-muted/40',
                            )}
                          >
                            <div className="flex w-full items-center justify-between gap-1.5">
                              <span className="font-semibold text-foreground">{run.triggerLabel}</span>
                              <Badge className="px-1.5 py-0 text-[10px]" variant={meta.variant}>{meta.label}</Badge>
                            </div>
                            <p className="mt-1 line-clamp-2 text-muted-foreground">{run.summary}</p>
                            <div className="mt-1 flex w-full items-center justify-between text-[11px] text-muted-foreground">
                              <span>{run.affectedFields.length > 0 ? (zh ? `影响 ${run.affectedFields.length} 项` : `${run.affectedFields.length} fields`) : (zh ? '无新增改动' : 'No changes')}</span>
                              <time className="tabular-nums">{formatClinicalDateTime(run.startedAt, locale)}</time>
                            </div>
                          </Button>
                        </li>
                      )
                    })}
                  </ul>
                )
              ) : null}

              {tab === 'advice' ? (
                adviceHistory.length === 0 ? (
                  <p className="py-6 text-center text-xs text-muted-foreground">{zh ? '暂无循证建议演化记录' : 'No clinical advice revisions yet'}</p>
                ) : (
                  <ul className="space-y-1.5">
                    {adviceHistory.map(entry => {
                      const selected = activeAdvice?.revision === entry.revision
                      const isCurrent = entry.revision === latestAdviceRevision
                      return (
                        <li key={entry.revision}>
                          <Button
                            type="button"
                            variant="ghost"
                            aria-pressed={selected}
                            onClick={() => setSelectedAdviceRev(entry.revision)}
                            className={cn(
                              'h-auto w-full flex-col items-stretch justify-start rounded-lg border p-2.5 text-left text-xs font-normal whitespace-normal transition-colors',
                              selected ? 'border-info bg-info/10 hover:bg-info/15' : 'border-border/70 bg-card hover:bg-muted/40',
                            )}
                          >
                            <div className="flex w-full items-center justify-between gap-1.5">
                              <span className="font-semibold text-foreground">
                                {zh ? `第 ${entry.revision} 版` : `v${entry.revision}`}{isCurrent ? (zh ? ' · 当前' : ' · Current') : ''}
                              </span>
                              {entry.guidance.generationMode === 'degraded' ? (
                                <Badge className="px-1.5 py-0 text-[10px]" variant="warning">{zh ? '降级' : 'Degraded'}</Badge>
                              ) : null}
                            </div>
                            <p className="mt-1 line-clamp-2 text-foreground">{entry.guidance.title}</p>
                            <p className="mt-1 text-[11px] text-muted-foreground">
                              {zh ? `纳入核实证据 ${entry.evidence.length} 项` : `${entry.evidence.length} verified evidence items`}
                            </p>
                          </Button>
                        </li>
                      )
                    })}
                  </ul>
                )
              ) : null}
            </div>

            {/* Right detail pane */}
            <div className="max-h-[58vh] space-y-4 overflow-y-auto p-4 text-sm wrap-anywhere">
              {actionError ? (
                <Alert variant="destructive">
                  <CircleAlertIcon aria-hidden="true" />
                  <AlertDescription className="text-xs">{actionError}</AlertDescription>
                </Alert>
              ) : null}

              {tab === 'timeline' && activeTimeline ? (
                <article className="space-y-3">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <Badge variant="outline">{categoryLabel(activeTimeline.category, zh)}</Badge>
                    <Badge variant="secondary">{activeTimeline.actorLabel}</Badge>
                    {activeTimeline.speaker ? (
                      <Badge variant="outline">
                        {activeTimeline.speaker === 'doctor' ? (zh ? '说话人：医生' : 'Doctor') : activeTimeline.speaker === 'patient' ? (zh ? '说话人：患者' : 'Patient') : (zh ? '其他' : 'Other')}
                      </Badge>
                    ) : null}
                    {activeTimeline.examLane ? <Badge variant="info">{zh ? '口述查体通道' : 'Oral exam lane'}</Badge> : null}
                    <span className="inline-flex items-center gap-1 tabular-nums">
                      <ClockIcon aria-hidden="true" className="size-3" />
                      {formatClinicalDateTime(activeTimeline.at, locale)}
                    </span>
                  </div>
                  <h3 className="text-base font-semibold text-foreground">{activeTimeline.title}</h3>
                  <div className="rounded-lg border border-border bg-muted/20 p-3 whitespace-pre-wrap leading-relaxed text-foreground">
                    {activeTimeline.body || (zh ? '（无正文）' : '(No text)')}
                  </div>
                  {activeTimeline.sourceRef ? (
                    <p className="text-xs text-muted-foreground">
                      {zh ? '依据来源：' : 'Evidence source: '}{formatSourceRefLabel(activeTimeline.sourceRef, zh)}
                    </p>
                  ) : null}
                </article>
              ) : null}

              {tab === 'record-changes' && activeChange ? (
                <article className="space-y-3" data-testid="encounter-review-change-detail">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <FileDiffIcon aria-hidden="true" className="size-4 text-info" />
                      <h3 className="text-base font-semibold text-foreground">{activeChange.fieldLabel}</h3>
                      <Badge variant={changeStatusMeta(activeChange.status, zh).variant}>
                        {changeStatusMeta(activeChange.status, zh).label}
                      </Badge>
                      {sourceKindLabel(activeChange.sourceKind, zh) !== changeStatusMeta(activeChange.status, zh).label ? (
                        <Badge variant="outline">{sourceKindLabel(activeChange.sourceKind, zh)}</Badge>
                      ) : null}
                      {activeChange.actorLabel && activeChange.actorLabel !== changeStatusMeta(activeChange.status, zh).label ? (
                        <span className="text-xs text-muted-foreground">{activeChange.actorLabel}</span>
                      ) : null}
                    </div>
                    <time className="text-xs text-muted-foreground tabular-nums">{formatClinicalDateTime(activeChange.at, locale)}</time>
                  </div>

                  <div className="grid gap-3">
                    <section className="rounded-lg border border-border bg-card p-3">
                      <h4 className="text-xs font-semibold text-muted-foreground">
                        {activeChange.previousValue !== undefined && activeChange.proposedValue === undefined
                          ? (zh ? '变更前内容' : 'Previous value')
                          : (zh ? '医生当前内容' : 'Current clinician content')}
                      </h4>
                      <p className="mt-1.5 whitespace-pre-wrap leading-relaxed text-foreground">
                        {(activeChange.previousValue !== undefined && activeChange.proposedValue === undefined
                          ? activeChange.previousValue
                          : activeChange.currentValue) || (zh ? '（当前为空）' : '(Empty)')}
                      </p>
                    </section>

                    {activeChange.proposedValue !== undefined ? (
                      <section className="rounded-lg border border-info/40 bg-info/5 p-3">
                        <h4 className="text-xs font-semibold text-info">{zh ? '助手新建议' : 'Assistant proposal'}</h4>
                        <p className="mt-1.5 whitespace-pre-wrap leading-relaxed text-foreground">{activeChange.proposedValue}</p>
                      </section>
                    ) : activeChange.previousValue !== undefined ? (
                      <section className="rounded-lg border border-success/40 bg-success/5 p-3">
                        <h4 className="text-xs font-semibold text-success">{zh ? '签署修订后内容' : 'Revised signed content'}</h4>
                        <p className="mt-1.5 whitespace-pre-wrap leading-relaxed text-foreground">{activeChange.currentValue}</p>
                      </section>
                    ) : null}
                  </div>

                  {activeChange.rationale ? (
                    <p className="rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">{zh ? '更新依据：' : 'Rationale: '}</span>
                      {activeChange.rationale}
                    </p>
                  ) : null}
                  {activeChange.sourceQuote ? (
                    <blockquote className="border-l-2 border-info/50 pl-3 text-xs text-muted-foreground">
                      {zh ? '原话摘录：' : 'Quote: '}“{activeChange.sourceQuote}”
                    </blockquote>
                  ) : null}
                  {activeChange.sourceReferences && activeChange.sourceReferences.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      <span>{zh ? '关联来源：' : 'References:'}</span>
                      {Array.from(new Set(activeChange.sourceReferences.map(ref => formatSourceRefLabel(ref, zh)))).map(label => (
                        <Badge key={label} variant="outline" className="text-[11px]">{label}</Badge>
                      ))}
                    </div>
                  ) : null}

                  {activeChange.status === 'pending-review' && activeChange.draftId && activeChange.groupId && !readOnly && controller ? (
                    <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
                      <Button
                        agentResponsibility
                        type="button"
                        size="sm"
                        disabled={resolvingChangeId === activeChange.id || controller.adoptMutation.isPending || controller.editMutation.isPending}
                        onClick={() => { void handleAdoptChange(activeChange) }}
                      >
                        <CheckIcon aria-hidden="true" className="size-3.5" />
                        <span>{zh ? '采纳助手建议' : 'Adopt assistant suggestion'}</span>
                      </Button>
                      <Button
                        agentResponsibility
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={resolvingChangeId === activeChange.id || controller.dismissMutation.isPending}
                        onClick={() => { void handleKeepDoctorText(activeChange) }}
                      >
                        <XIcon aria-hidden="true" className="size-3.5" />
                        <span>{zh ? '保留我的内容' : 'Keep my content'}</span>
                      </Button>
                    </div>
                  ) : null}
                </article>
              ) : null}

              {tab === 'agent-work' && activeRun ? (
                <article className="space-y-3" data-testid="encounter-review-agent-run-detail">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <BotIcon aria-hidden="true" className="size-4 text-info" />
                      <h3 className="text-base font-semibold text-foreground">{activeRun.triggerLabel}</h3>
                      <Badge variant={runStatusMeta(activeRun.status, zh).variant}>
                        {runStatusMeta(activeRun.status, zh).label}
                      </Badge>
                    </div>
                    <time className="text-xs text-muted-foreground tabular-nums">
                      {formatClinicalDateTime(activeRun.startedAt, locale)}
                    </time>
                  </div>

                  <p className="leading-relaxed text-foreground">{activeRun.summary}</p>

                  {activeRun.errorMessage ? (
                    <Alert variant="destructive">
                      <CircleAlertIcon aria-hidden="true" />
                      <AlertDescription className="text-xs">{activeRun.errorMessage}</AlertDescription>
                    </Alert>
                  ) : null}

                  {activeRun.affectedFields.length > 0 ? (
                    <div className="space-y-1">
                      <h4 className="text-xs font-medium text-muted-foreground">{zh ? '涉及病历字段' : 'Affected fields'}</h4>
                      <div className="flex flex-wrap gap-1.5">
                        {activeRun.affectedFields.map(field => (
                          <Badge key={field} variant="secondary">{formatClinicalFieldLabel(field, zh)}</Badge>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  <div className="space-y-1.5">
                    <h4 className="text-xs font-medium text-muted-foreground">{zh ? '工具调用记录' : 'Tool calls'}</h4>
                    {activeRun.toolCalls.length === 0 ? (
                      <p className="text-xs text-muted-foreground">{zh ? '无工具调用记录' : 'No tool calls recorded'}</p>
                    ) : (
                      <ul className="space-y-1.5">
                        {activeRun.toolCalls.map((call, idx) => (
                          <li key={`${call.name}-${idx}`} className="rounded-md border border-border/80 bg-muted/20 px-3 py-2 text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium text-foreground">{formatToolDisplayName(call.name, zh)}</span>
                              <Badge variant={call.status === 'done' ? 'success' : call.status === 'error' ? 'destructive' : 'info'}>
                                {call.status === 'done' ? (zh ? '完成' : 'Done') : call.status === 'error' ? (zh ? '失败' : 'Error') : (zh ? '执行中' : 'Running')}
                              </Badge>
                            </div>
                            <p className="mt-1 text-muted-foreground">{call.summary}</p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  {!readOnly && (activeRun.canRetry || activeRun.status === 'failed') ? (
                    <div className="border-t border-border pt-3">
                      <Button
                        agentResponsibility
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={retryMutation.isPending}
                        onClick={() => retryMutation.mutate()}
                      >
                        <RefreshCwIcon aria-hidden="true" className={cn('size-3.5', retryMutation.isPending && 'animate-spin')} />
                        <span>{zh ? '重试整理' : 'Retry trigger'}</span>
                      </Button>
                    </div>
                  ) : null}
                </article>
              ) : null}

              {tab === 'advice' && activeAdvice ? (
                <article className="space-y-3" data-testid="encounter-review-advice-detail">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <Badge variant="info">{zh ? `第 ${activeAdvice.revision} 版` : `v${activeAdvice.revision}`}</Badge>
                    <span>{formatClinicalDateTime(activeAdvice.recordedAt, locale)}</span>
                    <span>·</span>
                    <span>{formatAdvicePackLabel(activeAdvice.packId, zh)}</span>
                    {activeAdvice.guidance.generationMode === 'degraded' ? (
                      <Badge variant="warning">{zh ? '降级模式' : 'Degraded'}</Badge>
                    ) : null}
                  </div>
                  <h3 className="text-base font-semibold text-foreground">{activeAdvice.guidance.title}</h3>
                  <p className="leading-relaxed text-foreground">{activeAdvice.guidance.explanation}</p>
                  <p className="text-xs text-warning">{activeAdvice.guidance.limitation}</p>

                  {activeAdvice.guidance.changeReason ? (
                    <p className="rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                      {activeAdvice.guidance.previousVersion
                        ? (zh ? `较第 ${activeAdvice.guidance.previousVersion} 版变化原因：${activeAdvice.guidance.changeReason}` : `Change from v${activeAdvice.guidance.previousVersion}: ${activeAdvice.guidance.changeReason}`)
                        : (zh ? `版本说明：${activeAdvice.guidance.changeReason}` : `Version note: ${activeAdvice.guidance.changeReason}`)}
                    </p>
                  ) : null}

                  <section className="space-y-1.5">
                    <h4 className="text-xs font-semibold text-muted-foreground">{zh ? '当时支持证据' : 'Evidence snapshot'}</h4>
                    {(activeAdvice.complaint.facts?.length ? activeAdvice.complaint.facts : [activeAdvice.complaint]).map((fact, idx) => (
                      <p key={idx} className="text-xs text-foreground">
                        {zh ? `诊前第 ${fact.turn} 轮 · v${fact.version}　${fact.quote}` : `Previsit #${fact.turn} · v${fact.version}: ${fact.quote}`}
                      </p>
                    ))}
                    {activeAdvice.interview?.map(turn => (
                      <p key={turn.turnId} className="text-xs text-foreground">
                        <span className="font-medium text-muted-foreground">{turn.speaker === 'patient' ? (zh ? '患者：' : 'Patient: ') : (zh ? '医生：' : 'Doctor: ')}</span>
                        {turn.text}
                      </p>
                    ))}
                    {activeAdvice.evidence.length > 0 ? (
                      <ul className="space-y-1.5 pt-1">
                        {activeAdvice.evidence.map(fact => (
                          <li key={`${fact.factId}@${fact.version}`} className="rounded-md border border-border/70 bg-muted/20 px-2.5 py-1.5 text-xs">
                            <p className="text-foreground">
                              <span className="font-medium text-muted-foreground">{fact.sourceLabel ?? (fact.external ? '外院已采信资料' : '本院资料')}</span>
                              {' · '}{fact.label}{' · '}{fact.value}
                              {fact.method ? `（${fact.method}）` : ''}
                              <span className="ml-1 text-muted-foreground">v{fact.version}</span>
                            </p>
                            {fact.comparisonSummary ? (
                              <p className={cn('mt-0.5', fact.comparability === 'incomparable' ? 'text-warning' : 'text-info')}>
                                {fact.comparisonSummary}
                              </p>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-xs text-muted-foreground">{zh ? '当时尚无已采信的外院报告或本院已回报客观结果。' : 'No verified external or local objective results at this snapshot.'}</p>
                    )}
                  </section>

                  <section className="space-y-1.5">
                    <h4 className="text-xs font-semibold text-muted-foreground">{zh ? '本地指南溯源' : 'Local guideline references'}</h4>
                    {activeAdvice.guidance.guidelineRefs && activeAdvice.guidance.guidelineRefs.length > 0 ? (
                      <ul className="space-y-1.5">
                        {activeAdvice.guidance.guidelineRefs.map(ref => (
                          <li key={`${ref.sourceId}:${ref.clause}`} className="rounded-md border border-border/70 bg-muted/30 px-2.5 py-1.5 text-xs">
                            <p className="font-medium text-foreground">
                              {ref.title}（{ref.version}）· {ref.section} · {ref.clause}
                            </p>
                            {ref.quote ? <p className="mt-0.5 text-muted-foreground">{ref.quote}</p> : null}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-xs text-muted-foreground">{zh ? '本地指南条款' : 'Guideline clause'} · {activeAdvice.guidance.clause}</p>
                    )}
                  </section>

                  {activeAdvice.revision === latestAdviceRevision ? (
                    <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
                      <Button type="button" size="sm" variant="outline" className="gap-1.5" onClick={() => handleAskCurrentAdvice(activeAdvice)}>
                        <SparklesIcon aria-hidden="true" className="size-3.5 text-info" />
                        <span>{zh ? '为什么这样建议？' : 'Why this advice?'}</span>
                      </Button>
                      {askFailed ? (
                        <span role="status" className="text-xs text-warning">{zh ? '当前助手会话不可用，请先确认右侧助手已就绪。' : 'Assistant chat is unavailable right now.'}</span>
                      ) : null}
                    </div>
                  ) : (
                    <p className="border-t border-border pt-2 text-xs text-muted-foreground">
                      {zh ? '历史版本为只读快照，供回溯诊疗演变依据。' : 'Historical revision snapshot is read-only.'}
                    </p>
                  )}
                </article>
              ) : null}
            </div>
          </div>
        )}

        {/* Bottom prev/next & return footer */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-4 py-2">
          <div className="flex items-center gap-1.5">
            <Button type="button" size="xs" variant="outline" disabled={!goEarlier} onClick={goEarlier}>
              <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
              <span>{zh ? '更早' : 'Earlier'}</span>
            </Button>
            <Button type="button" size="xs" variant="outline" disabled={!goNewer} onClick={goNewer}>
              <span>{zh ? '更新' : 'Newer'}</span>
              <ArrowRightIcon aria-hidden="true" className="size-3.5" />
            </Button>
            {activeTotal > 0 && activeIndex >= 0 ? (
              <span className="ml-1 text-xs text-muted-foreground tabular-nums">
                {activeIndex + 1} / {activeTotal}
              </span>
            ) : null}
          </div>
          <Button type="button" size="sm" variant="secondary" onClick={closeReview}>
            {zh ? '返回工作台' : 'Back to workspace'}
          </Button>
        </div>
      </div>
    </SourceWindow>
  )
}
