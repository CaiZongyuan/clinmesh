import { Button } from '@clinmesh/ui/components/button'
import {
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  MessagesSquareIcon,
  RefreshCwIcon,
  SparklesIcon,
  TriangleAlertIcon,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import type { AdviceStageNextAction } from './outpatient-advice-overview-model.ts'

export function OutpatientAdviceActionDock({
  zh,
  updating,
  refreshError,
  workingPhrases,
  canAskWhy,
  askFailed,
  nextActions,
  onRetry,
  onAskWhy,
  onNextAction,
}: {
  readonly zh: boolean
  readonly updating: boolean
  readonly refreshError: boolean
  readonly workingPhrases: readonly string[]
  readonly canAskWhy: boolean
  readonly askFailed: boolean
  readonly nextActions: readonly AdviceStageNextAction[]
  readonly onRetry?: (() => void) | undefined
  readonly onAskWhy: () => void
  readonly onNextAction?: ((action: AdviceStageNextAction) => void) | undefined
}): React.JSX.Element {
  const [collapsed, setCollapsed] = useState(false)
  const [phraseIndex, setPhraseIndex] = useState(0)

  useEffect(() => {
    setPhraseIndex(0)
    if (!updating || workingPhrases.length <= 1 || typeof window === 'undefined') return
    const timer = window.setInterval(() => {
      setPhraseIndex(prev => (prev + 1) % workingPhrases.length)
    }, 2_600)
    return () => window.clearInterval(timer)
  }, [updating, workingPhrases])

  const workingLabel = workingPhrases[phraseIndex % Math.max(1, workingPhrases.length)]
    ?? (zh ? '正在核对最新就诊事实与建议…' : 'Checking latest clinical facts…')
  const primaryAction = nextActions[0]

  return (
    <div
      className="cm-suggestions-dock flex shrink-0 flex-col gap-2 border-t border-border bg-card px-3 py-2"
      data-dock-collapsed={collapsed ? 'true' : 'false'}
      data-testid="suggestions-action-dock"
    >
      {collapsed ? (
        <div className="flex items-center gap-1.5">
          {updating ? (
            <Button
              className="cm-agent-action-btn relative h-8 min-w-0 flex-1 justify-center gap-1.5 overflow-hidden text-xs font-medium"
              data-testid="advice-dock-working-btn"
              data-working="true"
              disabled
              size="sm"
              type="button"
              variant="outline"
            >
              <span aria-hidden="true" className="cm-agent-working-bars shrink-0">
                <span className="cm-agent-working-bar" />
                <span className="cm-agent-working-bar" />
                <span className="cm-agent-working-bar" />
              </span>
              <span className="truncate">{workingLabel}</span>
            </Button>
          ) : refreshError && onRetry ? (
            <Button
              className="h-8 min-w-0 flex-1 justify-center gap-1.5 border-warning/50 bg-warning/10 px-2.5 text-xs font-medium text-warning hover:bg-warning/15 hover:text-warning"
              data-testid="advice-dock-retry-btn"
              onClick={onRetry}
              size="sm"
              type="button"
              variant="outline"
            >
              <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="truncate">{zh ? '更新未完成 · 点击重试' : 'Update failed · Retry'}</span>
            </Button>
          ) : primaryAction && onNextAction ? (
            <Button
              className="h-8 min-w-0 flex-1 justify-center gap-1.5 border-info/40 bg-info/10 px-2.5 text-xs font-medium text-info hover:bg-info/15 hover:text-info"
              data-testid={`advice-next-action-${primaryAction.id}`}
              onClick={() => onNextAction(primaryAction)}
              size="sm"
              type="button"
              variant="outline"
            >
              <span className="truncate">{primaryAction.label}</span>
              <ArrowRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
            </Button>
          ) : (
            <Button
              className="h-8 min-w-0 flex-1 justify-between px-2.5 text-xs text-info"
              disabled={!canAskWhy}
              onClick={onAskWhy}
              size="sm"
              type="button"
              variant="outline"
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="truncate">{zh ? '为什么这样建议' : 'Why this advice?'}</span>
              </span>
              <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
            </Button>
          )}
          <Button
            aria-expanded={false}
            className="h-8 shrink-0 gap-1 px-2 text-xs text-muted-foreground"
            data-testid="suggestions-dock-toggle"
            onClick={() => setCollapsed(false)}
            size="xs"
            type="button"
            variant="ghost"
          >
            <span>{zh ? '展开操作台' : 'Expand'}</span>
            <ChevronUpIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      ) : (
        <>
          <div className="flex items-center gap-1.5">
            {updating ? (
              <Button
                className="cm-agent-action-btn relative h-8.5 min-w-0 flex-1 justify-center gap-2 overflow-hidden text-xs font-medium"
                data-testid="advice-dock-working-btn"
                data-working="true"
                disabled
                size="sm"
                type="button"
                variant="outline"
              >
                <span aria-hidden="true" className="cm-agent-working-bars shrink-0">
                  <span className="cm-agent-working-bar" />
                  <span className="cm-agent-working-bar" />
                  <span className="cm-agent-working-bar" />
                </span>
                <span className="truncate">{workingLabel}</span>
              </Button>
            ) : refreshError && onRetry ? (
              <Button
                className="h-8.5 min-w-0 flex-1 justify-center gap-1.5 border-warning/50 bg-warning/10 px-3 text-[13px] font-medium text-warning hover:bg-warning/15 hover:text-warning"
                data-testid="advice-dock-retry-btn"
                onClick={onRetry}
                size="sm"
                type="button"
                variant="outline"
              >
                <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="truncate">{zh ? '更新未完成 · 点击重试' : 'Update failed · Retry'}</span>
              </Button>
            ) : (
              <>
                <Button
                  className="cm-agent-action-btn h-8.5 min-w-0 flex-1 justify-between px-3 text-[13px] font-medium text-info hover:border-info/40 hover:bg-info/10 hover:text-info"
                  data-working="false"
                  disabled={!canAskWhy}
                  onClick={onAskWhy}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                    <span className="truncate">{zh ? '为什么这样建议' : 'Why this advice?'}</span>
                  </span>
                  <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                </Button>
                {onRetry ? (
                  <Button
                    aria-label={zh ? '刷新建议' : 'Refresh advice'}
                    className="size-8.5 shrink-0 p-0 text-muted-foreground hover:text-foreground"
                    data-testid="advice-dock-refresh-btn"
                    onClick={onRetry}
                    size="icon-sm"
                    title={zh ? '手动刷新诊疗建议' : 'Refresh clinical advice'}
                    type="button"
                    variant="outline"
                  >
                    <RefreshCwIcon aria-hidden="true" className="size-3.5" />
                  </Button>
                ) : null}
              </>
            )}
            <Button
              aria-expanded={true}
              className="h-8.5 shrink-0 gap-0.5 px-2 text-xs text-muted-foreground"
              data-testid="suggestions-dock-toggle"
              onClick={() => setCollapsed(true)}
              size="xs"
              title={zh ? '收起底部操作台以获得更大阅读区' : 'Collapse action dock'}
              type="button"
              variant="ghost"
            >
              <span>{zh ? '收起' : 'Hide'}</span>
              <ChevronDownIcon aria-hidden="true" className="size-3.5" />
            </Button>
          </div>

          {nextActions.length > 0 && onNextAction ? (
            <div className="flex flex-col gap-1.5" data-testid="advice-next-actions">
              <span className="text-[11px] font-medium text-muted-foreground">
                {zh ? '推荐下一步操作' : 'Suggested next steps'}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {nextActions.map(action => (
                  <Button
                    className={
                      action.kind === 'primary'
                        ? 'h-auto max-w-full justify-start gap-1.5 rounded-lg border-info/35 bg-info/10 px-2.5 py-1.5 text-left text-xs font-medium text-info hover:bg-info/15 hover:text-info'
                        : 'h-auto max-w-full justify-start gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-xs font-normal text-foreground'
                    }
                    data-testid={`advice-next-action-${action.id}`}
                    key={action.id}
                    onClick={() => onNextAction(action)}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    {action.target === 'consultation' ? (
                      <MessagesSquareIcon aria-hidden="true" className="size-3 shrink-0" />
                    ) : null}
                    <span className="truncate">{action.label}</span>
                    {action.kind === 'primary' ? (
                      <ArrowRightIcon aria-hidden="true" className="size-3 shrink-0" />
                    ) : null}
                  </Button>
                ))}
              </div>
            </div>
          ) : null}

          {askFailed ? (
            <p role="alert" className="m-0 text-xs text-destructive">
              {zh ? '对话窗口未就绪，请稍后再试' : 'Chat is not ready yet. Try again.'}
            </p>
          ) : null}
        </>
      )}
    </div>
  )
}
