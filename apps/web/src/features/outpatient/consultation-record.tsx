import { Popover, PopoverTrigger, PopoverContent } from '@clinmesh/ui/components/popover'
import type { ClinicalDocumentContent } from '@clinmesh/contracts/his'
import { formatClinicalTime, useClinicalNow } from '../../shell/clinical-date-time.ts'
import { Button } from '@clinmesh/ui/components/button'
import { CircleAlertIcon, PauseIcon, PlayIcon, RefreshCwIcon, SparklesIcon } from 'lucide-react'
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

  const timestamp = completed?.finishedAt ?? completed?.startedAt
  const stateLabel = status === 'running' ? (zh ? '后台整理中' : 'Updating drafts')
    : status === 'failed' ? (zh ? '整理未完成' : 'Draft update failed')
    : paused ? (zh ? '已暂停后台整理' : 'Auto-draft paused') : summary
  const toolbar: ReactNode = enabled ? (
    <div className="flex items-center gap-1 text-muted-foreground" data-agent-hidden="" data-testid="ambient-record-toolbar">
      {(timestamp || status !== 'idle') && <Popover>
        <PopoverTrigger render={<Button type="button" variant="ghost" size="xs" title={stateLabel} />}>
          {status === 'failed' ? <CircleAlertIcon className="text-warning" /> :
            <SparklesIcon className={status === 'running' ? 'animate-pulse text-info motion-reduce:animate-none' : 'text-info'} />}
          {timestamp ? <time aria-label={stateLabel} dateTime={timestamp}>
            {completed?.finishedAt ? (zh ? '整理更新 ' : 'Updated ') : (zh ? '整理开始 ' : 'Started ')}{formatClinicalTime(timestamp, zh ? 'zh-CN' : 'en-US', now)}
          </time> : <span className="sr-only">{stateLabel}</span>}
        </PopoverTrigger>
        <PopoverContent className="flex w-auto items-center gap-2 p-2 text-xs">
          {summary}
          <Button type="button" variant="ghost" size="xs" onClick={() => useEncounterReviewStore.getState().openReview({ caseId, tab: 'record-changes' })}>
            {zh ? '查看变化' : 'View changes'}
          </Button>
        </PopoverContent>
      </Popover>}
      {status === 'failed' && <Button agentResponsibility disabled={retryMutation.isPending} title={completed?.errorMessage}
        onClick={() => retryMutation.mutate()} size="xs" type="button" variant="ghost">
        <RefreshCwIcon aria-hidden="true" className={retryMutation.isPending ? 'size-3 animate-spin' : 'size-3'} />
        <span className="sr-only">{zh ? '重试整理' : 'Retry'}</span>
      </Button>}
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
    recordChanges,
    fieldSource,
    paused,
    status,
    pendingChangeCount: recordChanges.filter(entry => entry.status === 'pending-review').length,
  }
}
