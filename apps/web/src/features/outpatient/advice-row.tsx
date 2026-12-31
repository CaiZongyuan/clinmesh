import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { CheckIcon, ChevronRightIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import type { AdviceRowKey } from './outpatient-advice-overview-model.ts'

export const ADVICE_ADD_BUTTON_CLASS = 'h-6 border-info/35 bg-info/10 px-2 text-xs text-info hover:bg-info/15 hover:text-info'
export const ADVICE_LINK_BUTTON_CLASS = 'h-6 px-1 text-xs text-info'

export interface AdviceUpdatedMark {
  readonly label: string
  readonly fading: boolean
}

export function UpdatedBadge({ mark }: { readonly mark: AdviceUpdatedMark | undefined }): React.JSX.Element | null {
  if (!mark) return null
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-info transition-opacity duration-300 motion-reduce:transition-none',
        mark.fading ? 'opacity-0' : 'opacity-100',
      )}
      data-updated-badge=""
      data-updated-fading={mark.fading ? '' : undefined}
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-info" />
      {mark.label}
    </span>
  )
}

/** 右栏的一行：标题始终可见，展开时只写状态，收起时写一行摘要。 */
export function AdviceRow({ rowKey, title, status, summary, lead, open, updated, action, onInteract, onToggle, children }: {
  readonly rowKey: AdviceRowKey
  readonly title: string
  readonly status: string
  readonly summary: string
  /** 收起和展开都必须可见的内容，如过敏。 */
  readonly lead?: ReactNode
  readonly open: boolean
  readonly updated?: AdviceUpdatedMark | undefined
  readonly action?: ReactNode
  readonly onInteract?: (() => void) | undefined
  readonly onToggle: () => void
  readonly children: ReactNode
}): React.JSX.Element {
  const bodyId = `advice-row-body-${rowKey}`
  return (
    <section
      className="border-t border-border px-3.5"
      data-testid={`advice-row-${rowKey}`}
      data-updated={updated ? '' : undefined}
    >
      <div className="flex min-h-10 items-center gap-3">
        <h3 className="m-0 min-w-0 flex-1">
          <Button
            aria-controls={open ? bodyId : undefined}
            aria-expanded={open}
            className="h-10 w-full min-w-0 justify-start gap-1.5 rounded-sm px-0 text-left hover:bg-transparent aria-expanded:bg-transparent dark:hover:bg-transparent"
            data-testid={`advice-row-toggle-${rowKey}`}
            onClick={onToggle}
            type="button"
            variant="ghost"
          >
            <span className="shrink-0 text-sm font-semibold text-foreground">{title}</span>
            <ChevronRightIcon
              aria-hidden="true"
              className={cn('size-3.5 text-muted-foreground transition-transform motion-reduce:transition-none', open && 'rotate-90')}
            />
            <span className="min-w-0 truncate text-[12.5px] font-normal text-muted-foreground">
              {lead}{lead && (open ? status : summary) ? ' · ' : null}{open ? status : summary}
            </span>
            <UpdatedBadge mark={updated} />
          </Button>
        </h3>
        {open ? action : null}
      </div>
      {open ? (
        <div
          className="flex flex-col pb-3 text-[13px] leading-relaxed text-foreground/90"
          id={bodyId}
          onClickCapture={updated ? onInteract : undefined}
        >
          {children}
        </div>
      ) : null}
    </section>
  )
}

/** 行内条目：名称在左，状态和操作在右并与第一行对齐。 */
export function AdviceItem({ title, aside, children, testId, status }: {
  readonly title: ReactNode
  readonly aside?: ReactNode
  readonly children?: ReactNode
  readonly testId?: string | undefined
  readonly status?: string | undefined
}): React.JSX.Element {
  return (
    <article className="py-1 first:pt-0" data-draft-status={status} data-testid={testId}>
      <div className="flex min-h-6 items-start gap-3">
        <div className="min-w-0 flex-1 text-[13.5px] leading-6 break-words text-foreground">{title}</div>
        {aside ? <div className="flex min-h-6 shrink-0 items-center gap-1 text-xs text-muted-foreground">{aside}</div> : null}
      </div>
      {children ? <div className="flex flex-col gap-0.5 text-[12.5px] leading-[1.55] text-muted-foreground">{children}</div> : null}
    </article>
  )
}

export function AdviceDone({ children }: { readonly children: ReactNode }): React.JSX.Element {
  return (
    <span className="inline-flex items-center gap-1 text-success">
      <CheckIcon aria-hidden="true" className="size-3" />
      {children}
    </span>
  )
}

export function AdviceCode({ code }: { readonly code: string | undefined }): React.JSX.Element | null {
  return code ? <span className="ml-1 font-mono text-xs text-muted-foreground">{code}</span> : null
}

export function AdviceEvidence({ rationale, missingEvidence, zh, testIdPrefix }: {
  readonly rationale?: string | undefined
  readonly missingEvidence?: string | undefined
  readonly zh: boolean
  readonly testIdPrefix?: string | undefined
}): React.JSX.Element {
  return (
    <>
      {rationale ? <p className="m-0 break-words" data-testid={testIdPrefix ? `${testIdPrefix}-rationale` : undefined}>{rationale}</p> : null}
      {missingEvidence ? (
        <p className="m-0 break-words" data-testid={testIdPrefix ? `${testIdPrefix}-missing-evidence` : undefined}>
          <span className="text-warning">{zh ? '还缺：' : 'Missing: '}</span>{missingEvidence}
        </p>
      ) : null}
    </>
  )
}
