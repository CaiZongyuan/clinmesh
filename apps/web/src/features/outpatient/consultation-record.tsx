import { Popover, PopoverTrigger, PopoverContent } from '@clinmesh/ui/components/popover'
import type { AmbientTriggerRun, AmbientTurnProgress } from '@clinmesh/contracts/encounter-review'
import type { ClinicalDocumentContent } from '@clinmesh/contracts/his'
import { formatClinicalTime, useClinicalNow } from '../../shell/clinical-date-time.ts'
import { Button } from '@clinmesh/ui/components/button'
import { CircleAlertIcon, ClockIcon, PauseIcon, PlayIcon, RefreshCwIcon, SparklesIcon } from 'lucide-react'
import { type ReactNode } from 'react'
import { CLINICAL_DOCUMENT_TO_NOTE_FIELD } from '../clinical-proposal/index.ts'
import {
  useEncounterReviewQuery,
  useEncounterReviewStore,
  usePauseAmbientTrigger,
  useRetryAmbientTrigger,
} from './encounter-review-store.ts'

type DocumentField = keyof ClinicalDocumentContent

function stageLabel(stage: AmbientTriggerRun['stage'], zh: boolean): string {
  switch (stage) {
    case 'collecting-facts':
      return zh ? '正在提取问诊信息' : 'Extracting facts'
    case 'drafting':
      return zh ? '正在生成病历草稿' : 'Drafting note'
    case 'proposing':
      return zh ? '正在写入待审建议' : 'Submitting proposals'
    default:
      return zh ? '后台整理中' : 'Updating drafts'
  }
}

function formatTurnProgress(progress: AmbientTurnProgress | undefined, zh: boolean): string {
  if (!progress || progress.total === 0) return ''
  return zh
    ? `已提取 ${progress.completed}/${progress.total} 轮`
    : `${progress.completed}/${progress.total} turns`
}

function isRecoverableRun(
  status: 'idle' | 'running' | 'deferred' | 'failed',
  latestRun: AmbientTriggerRun | undefined,
  turnProgress: AmbientTurnProgress | undefined,
): boolean {
  if (status === 'running') return false
  if (status === 'failed' || status === 'deferred') return true
  if (latestRun?.outcome && [
    'all-rejected',
    'partial-applied',
    'proposal-failed',
    'timeout',
    'invalid-output',
    'service-stopped',
    'deferred-doctor-edit',
    'deferred-signoff-preview',
    'failed',
  ].includes(latestRun.outcome)) {
    return true
  }
  if (turnProgress && (turnProgress.failed > 0 || turnProgress.pending > 0)) return true
  return false
}

export function useAmbientRecordControls(caseId: string, options: {
  enabled: boolean
  zh: boolean
}) {
  const now = useClinicalNow()
  const { enabled, zh } = options
  const reviewQuery = useEncounterReviewQuery(caseId, enabled)
  const pauseMutation = usePauseAmbientTrigger(caseId)
  const retryMutation = useRetryAmbientTrigger(caseId)
  const review = reviewQuery.data
  const paused = review?.paused ?? false
  const status = review?.activeTriggerStatus ?? 'idle'
  const latestAmbient = review?.agentWorkLog.find(run => run.source === 'ambient-trigger')
  const turnProgress = review?.turnProgress ?? latestAmbient?.turnProgress
  const hasGaps = Boolean(turnProgress && (turnProgress.failed > 0 || turnProgress.pending > 0))
  const count = new Set(latestAmbient?.affectedFields).size
  const recordChanges = review?.recordChanges ?? []
  const timestamp = latestAmbient?.finishedAt ?? latestAmbient?.startedAt
  const showRetry = !reviewQuery.isError && isRecoverableRun(status, latestAmbient, turnProgress)

  const progressText = formatTurnProgress(turnProgress, zh)
  const isCleanResult = (status === 'idle')
    && !hasGaps
    && latestAmbient?.outcome !== 'all-rejected'
    && latestAmbient?.outcome !== 'proposal-failed'
    && latestAmbient?.outcome !== 'no-changes'
    && latestAmbient?.outcome !== 'partial-applied'
    && !latestAmbient?.coverage?.truncated

  const summary = reviewQuery.isError
    ? (zh ? '读取后台整理状态失败，请重新加载' : 'Failed to load draft status')
    : status === 'running'
      ? `${stageLabel(latestAmbient?.stage, zh)}${progressText ? `（${progressText}）` : ''}`
      : status === 'failed'
        ? (latestAmbient?.summary || (zh ? '后台整理未完成，原始问答已保存，可点击重试' : 'Draft update failed'))
        : status === 'deferred'
          ? (latestAmbient?.summary || (zh ? '已暂缓后台病历写入，可点击重试整理' : 'Draft update deferred'))
          : isCleanResult && latestAmbient
            ? (zh ? `已整理 ${count} 个字段` : `${count} fields updated`)
            : latestAmbient?.summary || (zh ? '核对完毕，无新增病历字段建议' : 'No new draft suggestions')

  const stateLabel = reviewQuery.isError
    ? (zh ? '状态读取失败' : 'Status load failed')
    : status === 'running'
      ? stageLabel(latestAmbient?.stage, zh)
      : status === 'failed'
        ? (zh ? '整理未完成' : 'Draft update failed')
        : status === 'deferred'
          ? (zh ? '已暂缓写入' : 'Draft deferred')
          : paused
            ? (zh ? '已暂停后台整理' : 'Auto-draft paused')
            : hasGaps
              ? (zh ? '存在待补齐轮次' : 'Pending turns')
              : latestAmbient?.outcome === 'partial-applied'
                ? (zh ? '部分建议未写入' : 'Partially updated')
                : (zh ? `已整理 ${count} 个字段` : `${count} fields updated`)

  const mutationErrorMessage = retryMutation.isError
    ? (zh ? '重试整理失败，请稍后重试' : 'Retry failed')
    : pauseMutation.isError
      ? (zh ? '切换暂停状态失败，请稍后重试' : 'Pause toggle failed')
      : null

  const toolbar: ReactNode = enabled ? (
    <div className="flex flex-wrap items-center gap-1 text-muted-foreground" data-agent-hidden="" data-testid="ambient-record-toolbar">
      {reviewQuery.isError ? (
        <div className="flex items-center gap-1 text-xs text-destructive" role="alert" data-testid="ambient-query-error">
          <CircleAlertIcon aria-hidden="true" className="size-3.5" />
          <span>{zh ? '状态读取失败' : 'Status error'}</span>
          <Button
            agentResponsibility
            disabled={reviewQuery.isFetching}
            onClick={() => { void reviewQuery.refetch() }}
            size="xs"
            type="button"
            variant="ghost"
          >
            {zh ? '重新加载' : 'Reload'}
          </Button>
        </div>
      ) : (
        <>
          {(timestamp || status !== 'idle' || hasGaps) && (
            <Popover>
              <PopoverTrigger render={<Button type="button" variant="ghost" size="xs" title={stateLabel} />}>
                {status === 'failed' ? (
                  <CircleAlertIcon aria-hidden="true" className="text-warning" />
                ) : status === 'deferred' ? (
                  <ClockIcon aria-hidden="true" className="text-warning" />
                ) : (
                  <SparklesIcon aria-hidden="true" className={status === 'running' ? 'animate-pulse text-info motion-reduce:animate-none' : 'text-info'} />
                )}
                {timestamp ? (
                  <time aria-label={stateLabel} dateTime={timestamp}>
                    {latestAmbient?.finishedAt ? (zh ? '整理更新 ' : 'Updated ') : (zh ? '整理开始 ' : 'Started ')}
                    {formatClinicalTime(timestamp, zh ? 'zh-CN' : 'en-US', now)}
                  </time>
                ) : (
                  <span className="sr-only">{stateLabel}</span>
                )}
              </PopoverTrigger>
              <PopoverContent className="flex max-w-xs flex-col items-start gap-2 p-2.5 text-xs">
                <p className="text-foreground">{summary}</p>
                {progressText && status !== 'running' && !summary.includes(progressText) ? (
                  <p className="text-muted-foreground">{zh ? `问诊抽取进度：${progressText}` : `Extraction: ${progressText}`}</p>
                ) : null}
                {latestAmbient?.coverage?.note ? (
                  <p className="text-warning">{latestAmbient.coverage.note}</p>
                ) : null}
                {showRetry && turnProgress?.failedTurnIds?.length ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {turnProgress.failedTurnIds.map((turnId, position) => (
                      <Button
                        agentResponsibility
                        disabled={retryMutation.isPending}
                        key={turnId}
                        onClick={() => retryMutation.mutate(turnId)}
                        size="xs"
                        type="button"
                        variant="outline"
                      >
                        {zh ? `重试第 ${turnProgress.failedTurnIndices?.[position]} 轮` : `Retry turn ${turnProgress.failedTurnIndices?.[position]}`}
                      </Button>
                    ))}
                  </div>
                ) : null}
                <div className="flex items-center gap-1.5">
                  <Button type="button" variant="ghost" size="xs" onClick={() => useEncounterReviewStore.getState().openReview({ caseId, tab: 'record-changes' })}>
                    {zh ? '查看变化' : 'View changes'}
                  </Button>
                  {showRetry ? (
                    <Button
                      agentResponsibility
                      disabled={retryMutation.isPending}
                      onClick={() => retryMutation.mutate(undefined)}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      {zh ? '重试整理' : 'Retry'}
                    </Button>
                  ) : null}
                </div>
              </PopoverContent>
            </Popover>
          )}
          {showRetry && (
            <Button
              agentResponsibility
              aria-label={zh ? '重试整理' : 'Retry'}
              data-testid="ambient-retry-btn"
              disabled={retryMutation.isPending}
              onClick={() => retryMutation.mutate(undefined)}
              size="xs"
              title={summary}
              type="button"
              variant="ghost"
            >
              <RefreshCwIcon aria-hidden="true" className={retryMutation.isPending ? 'size-3 animate-spin' : 'size-3'} />
              <span className="sr-only">{zh ? '重试整理' : 'Retry'}</span>
            </Button>
          )}
        </>
      )}
      <Button
        agentResponsibility
        aria-label={paused ? (zh ? '恢复整理' : 'Resume drafts') : (zh ? '暂停整理' : 'Pause drafts')}
        aria-pressed={paused}
        className="gap-1 text-info"
        disabled={pauseMutation.isPending}
        onClick={() => pauseMutation.mutate(!paused)}
        size="xs"
        type="button"
        variant="ghost"
      >
        {paused ? <PlayIcon aria-hidden="true" className="size-3.5" /> : <PauseIcon aria-hidden="true" className="size-3.5" />}
      </Button>
      {mutationErrorMessage ? (
        <span className="text-xs text-destructive" role="alert" data-testid="ambient-mutation-error">
          {mutationErrorMessage}
        </span>
      ) : null}
    </div>
  ) : null

  function fieldSource(field: DocumentField, label: string, draftId?: string): ReactNode {
    if (!enabled) return null
    const noteField = CLINICAL_DOCUMENT_TO_NOTE_FIELD[field]
    const fieldChanges = recordChanges.filter(entry => entry.field === field || entry.field === noteField)
    // 指定了草稿就只认该草稿的来源，找不到时留空，避免把其他草稿的原话当成它的依据。
    const source = draftId
      ? recordChanges.find(entry => entry.draftId === draftId)
      : fieldChanges.find(entry => entry.status === 'pending-review') ?? fieldChanges[0]
    const text = source?.sourceQuote ?? source?.rationale
    return text ? <span data-agent-hidden="" aria-label={label} className="text-xs text-muted-foreground">{text}</span> : null
  }

  return {
    toolbar,
    recordChanges,
    fieldSource,
    paused,
    status,
    turnProgress,
    pendingChangeCount: recordChanges.filter(entry => entry.status === 'pending-review').length,
  }
}
