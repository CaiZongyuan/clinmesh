import type {
  AmbientSuggestedAction,
  AmbientTriggerMeta,
} from '@clinmesh/contracts/agent-sessions'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  ArrowRightIcon,
  BookOpenIcon,
  FileTextIcon,
  MessagesSquareIcon,
  RadioIcon,
  SparklesIcon,
} from 'lucide-react'

export function AmbientTimelineBanner({
  meta,
  zh,
}: {
  meta: AmbientTriggerMeta
  zh: boolean
}): React.JSX.Element {
  return (
    <div
      className="flex items-center gap-2 rounded-lg border border-info/25 bg-info/5 px-2.5 py-1.5 text-[0.75rem] text-muted-foreground"
      data-testid="assistant-ambient-trigger"
      role="status"
    >
      <RadioIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
      <Badge className="shrink-0 px-1.5 py-0 text-[0.625rem]" variant="info">
        {zh ? `自动同步 · 第 ${meta.roundNumber} 轮` : `Auto-sync · Round ${meta.roundNumber}`}
      </Badge>
      <span className="min-w-0 flex-1 truncate text-foreground/80" title={meta.previewText}>
        {meta.previewText}
      </span>
    </div>
  )
}

export function AmbientSuggestionChips({
  actions,
  disabled = false,
  onSelect,
  variant = 'card',
  zh,
}: {
  actions: readonly AmbientSuggestedAction[]
  disabled?: boolean | undefined
  onSelect: (action: AmbientSuggestedAction) => void
  variant?: 'card' | 'dock' | undefined
  zh: boolean
}): React.JSX.Element | null {
  if (actions.length === 0) return null

  return (
    <div
      aria-label={zh ? '临床助手推荐下一步操作' : 'Recommended next clinical actions'}
      className={variant === 'dock'
        ? 'flex flex-col gap-1.5'
        : 'flex flex-col gap-1.5 rounded-xl border border-border/70 bg-muted/25 p-2.5'}
      data-testid="assistant-ambient-suggestions"
    >
      <div className="flex items-center justify-between gap-2 text-[0.6875rem] font-medium text-muted-foreground">
        <span>{zh ? '推荐下一步操作' : 'Suggested next actions'}</span>
        {variant === 'dock' ? (
          <span className="text-[10.5px] font-normal text-muted-foreground/80">
            {zh ? '常驻停靠 · 随时直达' : 'Always pinned'}
          </span>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {actions.map((action) => {
          if (action.kind === 'ask-patient') {
            return (
              <Button
                className="h-auto max-w-full justify-start gap-1.5 rounded-lg border-info/35 bg-info/5 px-2.5 py-1.5 text-left text-xs font-normal text-foreground hover:bg-info/15"
                data-ambient-action-kind="ask-patient"
                data-testid={`ambient-action-${action.id}`}
                disabled={disabled}
                key={action.id}
                onClick={() => onSelect(action)}
                size="xs"
                title={action.reason ? `${action.question}（${action.reason}）` : action.question}
                type="button"
                variant="outline"
              >
                <MessagesSquareIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                <span className="truncate">{action.label}</span>
              </Button>
            )
          }
          if (action.kind === 'assistant-action') {
            return (
              <Button
                className="h-auto max-w-full justify-start gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-xs font-normal"
                data-ambient-action-kind="assistant-action"
                data-testid={`ambient-action-${action.id}`}
                disabled={disabled}
                key={action.id}
                onClick={() => onSelect(action)}
                size="xs"
                title={action.prompt}
                type="button"
                variant="outline"
              >
                <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
                <span className="truncate">{action.label}</span>
                {action.requiresConfirmationHint ? (
                  <Badge className="ml-0.5 shrink-0 px-1 py-0 text-[0.6rem]" variant="secondary">
                    {zh ? '需确认' : 'Confirm'}
                  </Badge>
                ) : null}
              </Button>
            )
          }
          if (action.target === 'guidelines') {
            return (
              <Button
                className="h-auto max-w-full justify-start gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-xs font-normal text-muted-foreground hover:text-foreground"
                data-ambient-action-kind="inspect-record"
                data-testid={`ambient-action-${action.id}`}
                key={action.id}
                onClick={() => onSelect(action)}
                size="xs"
                type="button"
                variant="ghost"
              >
                <BookOpenIcon aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="truncate">{action.label}</span>
              </Button>
            )
          }
          return (
            <Button
              className="h-auto max-w-full justify-start gap-1.5 rounded-lg border-info/40 bg-info/10 px-2.5 py-1.5 text-left text-xs font-medium text-info hover:bg-info/15 hover:text-info"
              data-ambient-action-kind="inspect-record"
              data-testid={`ambient-action-${action.id}`}
              key={action.id}
              onClick={() => onSelect(action)}
              size="xs"
              type="button"
              variant="outline"
            >
              <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="truncate">{action.label}</span>
              <ArrowRightIcon aria-hidden="true" className="size-3 shrink-0" />
            </Button>
          )
        })}
      </div>
    </div>
  )
}
