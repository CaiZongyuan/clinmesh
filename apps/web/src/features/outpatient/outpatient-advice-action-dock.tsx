import { Button } from '@clinmesh/ui/components/button'
import { CircleHelpIcon, RefreshCwIcon, SparklesIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { AdviceStageNextAction } from './outpatient-advice-overview-model.ts'

function useElapsedSeconds(running: boolean): number {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    setSeconds(0)
    if (!running) return
    const startedAt = Date.now()
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - startedAt) / 1_000)), 1_000)
    return () => window.clearInterval(timer)
  }, [running])
  return seconds
}

export function OutpatientAdviceActionDock({
  zh,
  updating,
  assistantRunning = false,
  liveActivityLabel,
  canAskWhy,
  askFailed,
  nextAction,
  stageDraftLabel,
  onGenerateStageDrafts,
  onRetry,
  onAskWhy,
  onNextAction,
}: {
  readonly zh: boolean
  readonly updating: boolean
  readonly assistantRunning?: boolean | undefined
  readonly liveActivityLabel?: string | null | undefined
  readonly canAskWhy: boolean
  readonly askFailed: boolean
  readonly nextAction?: AdviceStageNextAction | undefined
  readonly stageDraftLabel?: string | undefined
  readonly onGenerateStageDrafts?: (() => void) | undefined
  readonly onRetry: () => void
  readonly onAskWhy: () => void
  readonly onNextAction?: ((action: AdviceStageNextAction) => void) | undefined
}): React.JSX.Element {
  const working = updating || assistantRunning
  const seconds = useElapsedSeconds(working)
  const why = zh ? '为什么这样建议' : 'Why this advice?'
  const refresh = zh ? '刷新建议' : 'Refresh advice'
  const showNext = Boolean(nextAction && onNextAction)
  const showDraft = Boolean(onGenerateStageDrafts && stageDraftLabel)

  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-t border-border bg-card px-3.5 py-2" data-testid="suggestions-action-dock">
      <div className="flex items-center gap-1.5">
        {working ? (
          <Button className="h-8 min-w-0 flex-1 text-xs" data-testid="advice-dock-working-btn" disabled size="sm" type="button" variant="outline">
            <span className="truncate tabular-nums">
              {liveActivityLabel || (updating
                ? (zh ? '正在生成诊疗建议' : 'Generating advice')
                : (zh ? '助手正在回复' : 'Assistant is replying'))}
              {seconds > 0 ? (zh ? ` · ${seconds} 秒` : ` · ${seconds}s`) : ''}
            </span>
          </Button>
        ) : (
          <>
            {showNext ? (
              <Button
                className="h-8 min-w-0 flex-1 text-[13px]"
                data-testid={`advice-next-action-${nextAction!.id}`}
                onClick={() => onNextAction!(nextAction!)}
                size="sm"
                type="button"
              >
                <span className="truncate">{nextAction!.label}</span>
              </Button>
            ) : null}
            {showDraft ? (
              <Button
                className="h-8 min-w-0 flex-1 text-[13px] text-info hover:text-info"
                data-testid="advice-dock-generate-stage-btn"
                onClick={onGenerateStageDrafts}
                size="sm"
                type="button"
                variant="outline"
              >
                <SparklesIcon aria-hidden="true" className="size-3.5" />
                <span className="truncate">{stageDraftLabel}</span>
              </Button>
            ) : null}
            {showNext || showDraft ? (
              <Button aria-label={why} className="size-8 text-muted-foreground" disabled={!canAskWhy} onClick={onAskWhy} size="icon-sm" title={why} type="button" variant="ghost">
                <CircleHelpIcon aria-hidden="true" />
              </Button>
            ) : (
              <Button className="h-8 min-w-0 flex-1 text-[13px]" disabled={!canAskWhy} onClick={onAskWhy} size="sm" type="button" variant="outline">
                {why}
              </Button>
            )}
            <Button aria-label={refresh} className="size-8 text-muted-foreground" data-testid="advice-dock-refresh-btn" onClick={onRetry} size="icon-sm" title={refresh} type="button" variant="ghost">
              <RefreshCwIcon aria-hidden="true" />
            </Button>
          </>
        )}
      </div>
      {askFailed ? (
        <p role="alert" className="m-0 text-xs text-destructive">
          {zh ? '对话窗口未就绪，请稍后再试' : 'Chat is not ready yet. Try again.'}
        </p>
      ) : null}
    </div>
  )
}
