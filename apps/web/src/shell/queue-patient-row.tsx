import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import type { ReactNode } from 'react'

export function QueuePatientRow({ selectionId, label, name, demographics, status, secondary, description, number, selected, compact = false, onSelect }: {
  selectionId: string
  label: string
  name: string
  demographics?: ReactNode
  status?: ReactNode
  secondary?: ReactNode
  description?: ReactNode
  number?: ReactNode
  selected: boolean
  compact?: boolean
  onSelect: () => void
}) {
  return <div data-queue-patient-row="" aria-current={selected || undefined}
    className={cn('flex min-w-0 flex-col rounded-md border bg-card',
      compact ? 'gap-0.5 px-1.5 py-1 text-xs' : 'gap-1 px-1.5 py-1.5 text-sm',
      selected ? 'border-info/55 bg-accent [&_span.font-semibold]:text-accent-foreground' : 'border-border hover:border-foreground/20')}>
    <Button aria-label={label} data-agent-selection={selectionId} onClick={onSelect} type="button" variant="ghost"
      className={cn('h-auto w-full flex-col items-stretch justify-center rounded-sm p-0 text-left whitespace-normal hover:bg-transparent! dark:hover:bg-transparent!',
        compact ? 'min-h-0 gap-0.5 leading-tight' : 'min-h-8 gap-1')}>
      <span className={cn('flex min-w-0 flex-wrap items-center', compact ? 'gap-x-1 gap-y-0.5' : 'gap-x-1.5 gap-y-1')}>
        <span className={cn('min-w-0 break-words font-semibold', compact && 'text-sm leading-snug')}>{name}</span>
        {demographics === undefined ? null : <span className="text-xs font-normal text-muted-foreground">{demographics}</span>}
        {status === undefined ? null : <span className="ml-auto max-w-full shrink-0">{status}</span>}
      </span>
      {secondary === undefined ? null : <span className={cn('flex min-w-0 flex-wrap items-center font-normal text-muted-foreground', compact ? 'gap-x-1 gap-y-0.5 text-xs leading-snug' : 'gap-x-1.5 gap-y-1 text-xs')}>{secondary}</span>}
      {description === undefined ? null : <span className={cn('min-w-0 font-normal text-muted-foreground wrap-anywhere', compact ? 'text-xs leading-snug' : 'text-xs')}>{description}</span>}
    </Button>
    {number === undefined ? null : <div className="min-w-0 text-xs text-muted-foreground">{number}</div>}
  </div>
}
