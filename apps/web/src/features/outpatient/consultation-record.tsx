import type { ClinicalDocumentContent } from '@clinmesh/contracts/his'
import { formatClinicalTime } from '../../shell/clinical-date-time.ts'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { PauseIcon, PlayIcon, RefreshCwIcon, SparklesIcon } from 'lucide-react'
import { useRef, type ReactNode } from 'react'
import { CLINICAL_DOCUMENT_TO_NOTE_FIELD } from '../clinical-proposal/index.ts'
import {
  useEncounterReviewQuery,
  useEncounterReviewStore,
  usePauseAmbientTrigger,
  useRetryAmbientTrigger,
} from './encounter-review-store.ts'
import { captureEditableFocusSnapshot, type FocusRestoreSnapshot } from './source-window.tsx'

type DocumentField = keyof ClinicalDocumentContent

/**
 * 真实后台 Ambient 病历整理控制条与字段级「回看依据」直达入口：
 * 完全由后端 L4 `AmbientTriggerService` 与 L3 `clinical-proposal` 驱动，零前端正则投影。
 * 诊疗回顾主入口已收拢至页面头部，不再在病历标题行重复放置「病历变化」按钮，同时保留字段直达与暂停/恢复控制。
 */
export function useAmbientRecordControls(caseId: string, options: {
  enabled: boolean
  zh: boolean
}) {
  const { enabled, zh } = options
  const reviewQuery = useEncounterReviewQuery(caseId, enabled)
  const pauseMutation = usePauseAmbientTrigger(caseId)
  const retryMutation = useRetryAmbientTrigger(caseId)
  const openReview = useEncounterReviewStore(state => state.openReview)
  const restoreSnapshotRef = useRef<FocusRestoreSnapshot | undefined>(undefined)

  const captureFocusBeforeClick = () => {
    restoreSnapshotRef.current = captureEditableFocusSnapshot()
  }

  const consumeFocusSnapshot = (): FocusRestoreSnapshot | undefined => {
    const captured = restoreSnapshotRef.current
    restoreSnapshotRef.current = undefined
    return captured
  }

  const review = reviewQuery.data
  const paused = review?.paused ?? false
  const status = review?.activeTriggerStatus ?? 'idle'
  const completed = review?.agentWorkLog.find(run => run.source === 'ambient-trigger')
  const count = new Set(completed?.affectedFields).size
  const summary = zh ? `已整理 ${count} 个字段，查看变化` : `${count} fields updated, review changes`
  const recordChanges = review?.recordChanges ?? []

  const toolbar: ReactNode = enabled ? (
    <div className="flex items-center gap-1 text-muted-foreground" data-agent-hidden="" data-testid="ambient-record-toolbar">
      {status === 'running' ? (
        <Badge className="gap-1.5" variant="info" role="status">
          <SparklesIcon aria-hidden="true" className="size-3 animate-pulse motion-reduce:animate-none" />
          <span>{zh ? '后台整理中…' : 'Updating drafts…'}</span>
        </Badge>
      ) : status === 'failed' ? (
        <div className="inline-flex items-center gap-0.5" role="status">
          <span className="text-warning" title={completed?.errorMessage}>{zh ? '整理未完成' : 'Draft update failed'}</span>
          <Button
            agentResponsibility
            disabled={retryMutation.isPending}
            onClick={() => retryMutation.mutate()}
            size="xs"
            type="button"
            variant="outline"
          >
            <RefreshCwIcon aria-hidden="true" className={retryMutation.isPending ? 'size-3 animate-spin' : 'size-3'} />
            <span className="sr-only">{zh ? '重试整理' : 'Retry'}</span>
          </Button>
        </div>
      ) : paused ? (
        <Badge variant="outline" role="status">{zh ? '已暂停后台整理' : 'Auto-draft paused'}</Badge>
      ) : completed?.finishedAt && (completed.status === 'completed' || completed.status === 'needs-review') ? (
        <Button size="xs" variant="ghost" type="button" aria-label={summary} title={summary}
          onClick={() => openReview({ caseId, tab: 'record-changes' })}>
          <time dateTime={completed.finishedAt}>{formatClinicalTime(completed.finishedAt, zh ? 'zh-CN' : 'en-US')}</time>
        </Button>
      ) : null}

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
    </div>
  ) : null

  function fieldSource(field: DocumentField, label: string): ReactNode {
    if (!enabled) return null
    const noteField = CLINICAL_DOCUMENT_TO_NOTE_FIELD[field]
    const matches = recordChanges.filter(entry => entry.field === field || entry.field === noteField)
    if (matches.length === 0) return null
    const hasPending = matches.some(entry => entry.status === 'pending-review')
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs" data-agent-hidden="">
        <Button
          className="h-auto rounded-md bg-info/5 px-1.5 py-0.5 text-left text-xs text-info hover:bg-info/10"
          onMouseDown={captureFocusBeforeClick}
          onPointerDown={captureFocusBeforeClick}
          onClick={() => openReview({
            caseId,
            tab: 'record-changes',
            focusField: field,
            restoreTarget: consumeFocusSnapshot(),
          })}
          size="xs"
          type="button"
          variant="link"
        >
          {hasPending
            ? (zh ? `回看依据 · ${label}（待核对）` : `Review source · ${label} (pending)`)
            : (zh ? `回看依据 · ${label}（${matches.length}）` : `Review source · ${label} (${matches.length})`)}
        </Button>
      </div>
    )
  }

  return {
    toolbar,
    fieldSource,
    paused,
    status,
    pendingChangeCount: recordChanges.filter(entry => entry.status === 'pending-review').length,
  }
}
