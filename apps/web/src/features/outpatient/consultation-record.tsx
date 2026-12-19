import type { ClinicalDocumentContent } from '@clinmesh/contracts/his'
import { formatClinicalTime, useClinicalNow } from '../../shell/clinical-date-time.ts'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { PauseIcon, PlayIcon, RefreshCwIcon, SparklesIcon } from 'lucide-react'
import { type ReactNode } from 'react'
import { CLINICAL_DOCUMENT_TO_NOTE_FIELD } from '../clinical-proposal/index.ts'
import {
  useEncounterReviewQuery,
  useEncounterReviewStore,
  usePauseAmbientTrigger,
  useRetryAmbientTrigger,
} from './encounter-review-store.ts'

type DocumentField = keyof ClinicalDocumentContent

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
  const completed = review?.agentWorkLog.find(run => run.source === 'ambient-trigger')
  const count = new Set(completed?.affectedFields).size
  const summary = zh ? `已整理 ${count} 个字段` : `${count} fields updated`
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
        <>
        <time aria-label={summary} title={summary} dateTime={completed.finishedAt}>
          {formatClinicalTime(completed.finishedAt, zh ? 'zh-CN' : 'en-US', now)} {summary}
        </time>
        <Button type="button" variant="ghost" size="xs" onClick={() => useEncounterReviewStore.getState().openReview({ caseId, tab: "record-changes" })}>
          {zh ? "查看变化" : "View changes"}
        </Button>
        </>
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
    const source = recordChanges.find(entry => entry.field === field || entry.field === noteField)
    const text = source?.sourceQuote ?? source?.rationale
    return text ? <span data-agent-hidden="" aria-label={label} className="text-xs text-muted-foreground">{text}</span> : null
  }

  return {
    toolbar,
    fieldSource,
    paused,
    status,
    pendingChangeCount: recordChanges.filter(entry => entry.status === 'pending-review').length,
  }
}
