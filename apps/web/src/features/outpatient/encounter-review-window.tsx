import type {
  AmbientTriggerRun,
  EncounterReviewFieldChange,
  EncounterReviewTimelineEntry,
} from '@clinmesh/contracts/encounter-review'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BotIcon,
  CircleAlertIcon,
  ClockIcon,
  FileDiffIcon,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { formatClinicalDateTime } from '../../shell/clinical-date-time.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { formatToolDisplayName } from '../assistant/index.ts'
import {
  useEncounterReviewQuery,
  useEncounterReviewStore,
  type EncounterReviewTab,
} from './encounter-review-store.ts'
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
  menstrualHistory: ['月经史', 'Menstrual history'],
  obstetricHistory: ['孕产史', 'Obstetric history'],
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
  if (ref.startsWith('DiagnosticReport/')) return zh ? '本院检查报告' : 'Hospital report'
  if (ref.startsWith('Encounter/')) return zh ? '本次门诊就诊记录' : 'Current encounter record'
  if (ref.startsWith('Previsit')) return zh ? '诊前预问诊记录' : 'Pre-visit intake'
  return zh ? '本次就诊关联依据' : 'Linked visit evidence'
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
    case 'unknown':
      return { label: zh ? '未知' : 'Unknown', variant: 'outline' }
    case 'manual':
      return { label: zh ? '医生手写' : 'Clinician edit', variant: 'secondary' }
  }
}

function sourceKindLabel(sourceKind: EncounterReviewFieldChange['sourceKind'], zh: boolean): string {
  const map: Record<EncounterReviewFieldChange['sourceKind'], [string, string]> = {
    unknown: ['未知', 'Unknown'],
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
    case 'deferred':
      return { label: zh ? '已暂缓' : 'Deferred', variant: 'warning' }
    case 'completed':
      return { label: zh ? '已完成' : 'Completed', variant: 'success' }
    case 'superseded':
      return { label: zh ? '已替代' : 'Superseded', variant: 'outline' }
    case 'failed':
      return { label: zh ? '失败' : 'Failed', variant: 'destructive' }
  }
}

function candidateReasonLabel(reason: string, zh: boolean): string {
  const map: Readonly<Record<string, [string, string]>> = {
    submitted: ['已提交待审', 'Submitted'],
    unchanged: ['与当前内容一致', 'Unchanged'],
    'quote-mismatch': ['原话未逐字匹配', 'Quote mismatch'],
    'reference-mismatch': ['来源编号不匹配', 'Reference mismatch'],
    'ambiguous-source': ['命中多个来源未消歧', 'Ambiguous source'],
    'allergy-namespace-mismatch': ['过敏史来源命名空间不符', 'Allergy namespace mismatch'],
    'exam-lane-required': ['查体须来自口述查体专道', 'Exam lane required'],
    'exam-segment-missing': ['口述查体片段缺失', 'Exam segment missing'],
    'reproductive-quote-required': ['缺少明确月经或孕产原话', 'Explicit quote required'],
    'batch-not-merged': ['部分内容未能并入', 'Not merged'],
    'source-not-patient': ['来源不是患者本人的情况', 'Not about the patient'],
    'deferred-doctor-edit': ['医生编辑暂缓写入', 'Deferred for edit'],
    'deferred-signoff-preview': ['签批预演暂缓写入', 'Deferred for signoff'],
    'proposal-failed': ['待签批写入失败', 'Proposal failed'],
  }
  const pair = map[reason]
  return pair ? (zh ? pair[0] : pair[1]) : reason
}

export function EncounterReviewWindow({
  caseId,
  patientName,
  locale,
}: {
  caseId: string
  patientName: string
  locale: WorkspaceLocale
}): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const open = useEncounterReviewStore(state => state.open && state.caseId === caseId)
  const tab = useEncounterReviewStore(state => state.tab)
  const restoreTarget = useEncounterReviewStore(state => state.restoreTarget)
  const setTab = useEncounterReviewStore(state => state.setTab)
  const closeReview = useEncounterReviewStore(state => state.closeReview)
  const reviewQuery = useEncounterReviewQuery(caseId, open)

  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>('all')
  const [selectedTimelineId, setSelectedTimelineId] = useState<string | null>(null)
  const [selectedChangeId, setSelectedChangeId] = useState<string | null>(null)
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [selectedAdviceRev, setSelectedAdviceRev] = useState<number | null>(null)

  const data = reviewQuery.data
  const filteredTimeline = useMemo(
    () => (data?.timeline ?? []).filter(entry => timelineMatchesFilter(entry, timelineFilter)),
    [data?.timeline, timelineFilter],
  )
  const recordChanges = data?.recordChanges ?? []
  const adviceHistory = data?.adviceHistory ?? []
  const unknown = zh ? '未知' : 'Unknown'
  const agentWorkLog = [
    ...(data?.agentWorkLog ?? []),
    ...(data?.adviceRuns ?? []).map((run, index) => ({
      runId: `advice:${run.startedAt}:${index}`,
      source: 'advice' as const,
      triggerLabel: `${zh ? '诊疗建议' : 'Advice'} · ${run.trigger}`,
      startedAt: run.startedAt,
      status: run.status,
      summary: run.revision === undefined
        ? undefined
        : adviceHistory.find(item => item.revision === run.revision)?.guidance.title ?? unknown,
      inputFactVersion: run.factVersion,
      errorMessage: run.failureReason,
      affectedFields: [],
      toolCalls: [],
    })),
  ].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
  const latestAdviceRevision = adviceHistory[0]?.revision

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
      label: zh ? '助手工作记录' : 'Agent log',
      badge: data?.activeTriggerStatus === 'running'
        ? (zh ? '运行中' : 'Running')
        : data?.activeTriggerStatus === 'failed'
          ? (zh ? '异常' : 'Error')
          : data?.activeTriggerStatus === 'deferred'
            ? (zh ? '暂缓' : 'Deferred')
            : agentWorkLog.length > 0 ? String(agentWorkLog.length) : undefined,
      badgeVariant: data?.activeTriggerStatus === 'failed'
        ? 'destructive'
        : data?.activeTriggerStatus === 'running'
          ? 'info'
          : data?.activeTriggerStatus === 'deferred'
            ? 'warning'
            : 'secondary',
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
                    <p className="py-6 text-center text-xs text-muted-foreground">{timelineFilter === 'all' ? unknown : zh ? '当前筛选下暂无事件' : 'No timeline events'}</p>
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
                  <p className="py-6 text-center text-xs text-muted-foreground">{unknown}</p>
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
                  <p className="py-6 text-center text-xs text-muted-foreground">{unknown}</p>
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
                              <span>
                                {run.source === 'advice'
                                  ? null
                                  : run.affectedFields.length > 0
                                    ? (zh ? `影响 ${run.affectedFields.length} 项` : `${run.affectedFields.length} fields`)
                                    : run.status === 'failed'
                                      ? (zh ? '未完成' : 'Failed')
                                      : run.status === 'deferred'
                                        ? (zh ? '暂缓写入' : 'Deferred')
                                        : run.status === 'superseded'
                                          ? (zh ? '已替代' : 'Superseded')
                                          : run.status === 'running'
                                            ? (zh ? '执行中' : 'Running')
                                            : (zh ? '无新增改动' : 'No changes')}
                              </span>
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
                  <p className="py-6 text-center text-xs text-muted-foreground">{unknown}</p>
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

                  {activeRun.source !== 'assistant-chat' && <p className="text-xs text-muted-foreground">
                    {zh ? '输入事实版本' : 'Fact version'} · {activeRun.inputFactVersion ?? unknown}
                  </p>}
                  {'turnProgress' in activeRun && activeRun.turnProgress && activeRun.turnProgress.total > 0 ? (
                    <p className="text-xs text-muted-foreground">
                      {zh
                        ? `问诊抽取进度：已提取 ${activeRun.turnProgress.completed}/${activeRun.turnProgress.total} 轮${activeRun.turnProgress.failed > 0 ? `，失败 ${activeRun.turnProgress.failed} 轮` : ''}${activeRun.turnProgress.pending > 0 ? `，待核对 ${activeRun.turnProgress.pending} 轮` : ''}`
                        : `Extraction progress: ${activeRun.turnProgress.completed}/${activeRun.turnProgress.total} turns`}
                    </p>
                  ) : null}
                  {'coverage' in activeRun && activeRun.coverage?.note ? (
                    <p className="rounded-md bg-warning/10 px-3 py-1.5 text-xs text-warning">
                      {activeRun.coverage.note}
                    </p>
                  ) : null}
                  {activeRun.summary && <p className="leading-relaxed text-foreground">{activeRun.summary}</p>}
                  {'candidateOutcomes' in activeRun && activeRun.candidateOutcomes && activeRun.candidateOutcomes.length > 0 ? (
                    <div className="space-y-1">
                      <h4 className="text-xs font-medium text-muted-foreground">{zh ? '候选字段处理结果' : 'Candidate outcomes'}</h4>
                      <ul className="space-y-1 text-xs">
                        {activeRun.candidateOutcomes.map((item, idx) => (
                          <li key={`${item.field}-${idx}`} className="flex items-center justify-between gap-2 rounded border border-border/70 px-2.5 py-1">
                            <span>{formatClinicalFieldLabel(item.field, zh)}</span>
                            <Badge variant={item.status === 'submitted' ? 'success' : item.status === 'deferred' ? 'warning' : item.status === 'filtered' ? 'destructive' : 'outline'}>
                              {candidateReasonLabel(item.reason, zh)}
                            </Badge>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {activeRun.source === 'ambient-trigger' && activeRun.output?.proposals.map((item, index) => (
                    <section key={index} className="space-y-1 rounded-lg border p-3">
                      <h4 className="font-medium">{formatClinicalFieldLabel(item.field, zh)}</h4>
                      <p>{item.value}</p>
                      <p className="text-xs text-muted-foreground">{item.rationale} · “{item.sourceQuote}”</p>
                    </section>
                  ))}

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

                  {activeRun.source !== 'advice' && <div className="space-y-1.5">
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
                  </div>}
                </article>
              ) : null}

              {tab === 'advice' && activeAdvice ? (
                <article className="space-y-3" data-testid="encounter-review-advice-detail">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <Badge variant="info">{zh ? `第 ${activeAdvice.revision} 版` : `v${activeAdvice.revision}`}</Badge>
                    <span>{formatClinicalDateTime(activeAdvice.recordedAt, locale)}</span>
                    <span>·</span>
                    <span>{activeAdvice.packId ? [activeAdvice.packId, activeAdvice.packVersion].join(' · ') : (zh ? '通用建议' : 'General advice')}</span>
                    {activeAdvice.guidance.generationMode === 'degraded' ? (
                      <Badge variant="warning">{zh ? '降级模式' : 'Degraded'}</Badge>
                    ) : null}
                  </div>
                  <h3 className="text-base font-semibold text-foreground">{activeAdvice.general?.judgment ?? activeAdvice.guidance.title}</h3>
                  {activeAdvice.general ? <>
                    {activeAdvice.general.questions.map(question => <p key={question}>{question}</p>)}
                    {activeAdvice.general.missing.map(item => <p className="text-xs text-warning" key={item}>{item}</p>)}
                  </> : <>
                    <p className="leading-relaxed text-foreground">{activeAdvice.guidance.explanation}</p>
                    <p className="text-xs text-warning">{activeAdvice.guidance.limitation}</p>
                  </>}
                  {activeAdvice.candidates?.map(item => <section key={item.id}>
                    <p>{item.label}</p>
                    <p className="text-xs text-muted-foreground">{item.source}</p>
                  </section>)}

                  {activeAdvice.guidance.changeReason ? (
                    <p className="rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                      {activeAdvice.guidance.previousVersion
                        ? (zh ? `较第 ${activeAdvice.guidance.previousVersion} 版变化原因：${activeAdvice.guidance.changeReason}` : `Change from v${activeAdvice.guidance.previousVersion}: ${activeAdvice.guidance.changeReason}`)
                        : (zh ? `版本说明：${activeAdvice.guidance.changeReason}` : `Version note: ${activeAdvice.guidance.changeReason}`)}
                    </p>
                  ) : null}

                  <section className="space-y-1.5">
                    <h4 className="text-xs font-semibold text-muted-foreground">{zh ? '当时支持证据' : 'Evidence snapshot'}</h4>
                    {activeAdvice.complaint && (activeAdvice.complaint.facts?.length ? activeAdvice.complaint.facts : [activeAdvice.complaint]).map((fact, idx) => (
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

                  {activeAdvice.revision !== latestAdviceRevision && (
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
