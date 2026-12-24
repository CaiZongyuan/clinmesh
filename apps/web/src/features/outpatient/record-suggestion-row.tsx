import { Button } from '@clinmesh/ui/components/button'
import { Textarea } from '@clinmesh/ui/components/textarea'
import { cn } from '@clinmesh/ui/lib/utils'
import { CheckIcon, CircleAlertIcon, PencilIcon, XIcon, type LucideIcon } from 'lucide-react'
import { createContext, useContext, useEffect, useState, type ReactNode, type Dispatch, type SetStateAction } from 'react'
import { SourceLink } from './source-window.tsx'

export const RecordEditing = createContext<Dispatch<SetStateAction<number>> | undefined>(undefined)

export type Decision = {
  state: 'suggestion' | 'conflict' | 'review'
  icon: LucideIcon
  chip: string
  source: ReactNode
  changed?: boolean | undefined
  original?: string | undefined
  proposed: string
  acceptLabel?: string | undefined
  editLabel?: string
  reason?: string | undefined
  validate?(text: string): string | undefined
  accept(text?: string): void
  dismiss(): void
  edit?(): void
  defer?: boolean
  dismissReason?: string | undefined
  editValue?: string
}

// 差异只用于显示，按 Unicode 码点保留相同的前后缀。
function Difference({ original = '', proposed }: Pick<Decision, 'original' | 'proposed'>) {
  const old = Array.from(original)
  const next = Array.from(proposed)
  let start = 0
  let end = 0
  const limit = Math.min(old.length, next.length)
  while (start < limit && old[start] === next[start]) start++
  while (end < limit - start && old.at(-1 - end) === next.at(-1 - end)) end++
  return <>{old.slice(0, start).join('')}
    {start + end < old.length && <del className="text-muted-foreground">{old.slice(start, old.length - end).join('')}</del>}
    {start + end < next.length && <ins className="rounded-sm bg-info/15 text-foreground no-underline">{next.slice(start, next.length - end).join('')}</ins>}
    {old.slice(old.length - end).join('')}</>
}

function Actions({ decision: d, zh, disabled, path }: {
  decision: Decision; zh: boolean; disabled: boolean; path?: string | undefined
}) {
  const [edit, setEdit] = useState<string>()
  const track = useContext(RecordEditing)
  const editing = edit !== undefined
  useEffect(() => {
    if (!editing || !track) return
    track(count => count + 1)
    return () => track(count => count - 1)
  }, [editing, track])
  const conflict = d.state === 'conflict'
  const reason = edit === undefined ? d.reason : !edit.trim() ? (zh ? '内容不能为空' : 'Empty content') : d.validate?.(edit)
  const actions = [
    { Icon: CheckIcon, name: edit !== undefined ? (zh ? '保存修改' : 'Save') : d.acceptLabel ?? (zh ? '采纳' : 'Adopt'),
      hint: reason, click: () => d.accept(edit) },
    { Icon: PencilIcon, name: zh ? '修改' : 'Edit', click: d.edit ?? (() => setEdit(edit ?? d.editValue ?? d.proposed)) },
    { Icon: XIcon, hint: editing ? undefined : d.dismissReason, name: edit !== undefined ? (zh ? '取消修改' : 'Cancel') : d.defer ? (zh ? '稍后核对' : 'Defer')
      : conflict ? (zh ? '保留' : 'Keep') : (zh ? '忽略' : 'Ignore'),
      click: edit === undefined ? d.dismiss : () => setEdit(undefined) },
  ]
  return <>
    <div className="flex items-center gap-1 self-start" data-record-suggestion-actions="" data-testid={path && 'draft-field-actions-' + path}>
      <SourceLink title={zh ? '来源' : 'Source'} zh={zh} label={<span className="inline-flex items-center gap-1 whitespace-nowrap">
        <d.icon aria-hidden="true" className="size-3" />{d.chip}
        {d.changed && <CircleAlertIcon aria-label={zh ? '来源已变化' : 'Source changed'} className="size-3 text-warning" />}
      </span>}>{d.source}</SourceLink>
      {actions.map(({ Icon, name, hint, click }) => <span key={name} className="group/tip relative" title={hint ?? name}>
        <Button agentResponsibility type="button" variant="ghost" size="xs" className={cn('size-6 p-0', Icon === CheckIcon && 'text-info')}
          aria-label={name} disabled={disabled || !!hint} onClick={click}><Icon aria-hidden="true" /></Button>
        <span aria-hidden="true" className="pointer-events-none absolute end-0 bottom-full z-20 hidden w-max max-w-56 rounded bg-foreground px-2 py-1 text-xs text-background group-hover/tip:block group-focus-within/tip:block">{hint ?? name}</span>
      </span>)}
    </div>
    {edit !== undefined && <Textarea autoFocus className="col-span-full" aria-label={d.editLabel ?? (zh ? '修改建议' : 'Edit suggestion')}
      disabled={disabled} value={edit} onChange={event => setEdit(event.currentTarget.value)} />}
  </>
}

// 保留同一输入节点，异步提案到达时不丢失医生的光标和选区。
export function RecordSuggestionRow({ decision, zh, disabled, children, path, identity }: {
  decision?: Decision | undefined; zh: boolean; disabled: boolean; children?: ReactNode
  path?: string | undefined; identity?: string | undefined
}) {
  return <div data-record-decision={decision?.state} tabIndex={decision ? -1 : undefined}
    className={cn('grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-x-2', decision &&
      'my-0.5 scroll-mt-16 border-s-2 ps-2 hover:bg-muted/40 focus-visible:outline-info',
      decision && (decision.state === 'suggestion' ? 'border-info' : 'border-warning'))}>
    <div className="relative min-w-0">
      <div className={decision && 'peer absolute inset-0 opacity-0 focus-within:static focus-within:opacity-100'}>{children}</div>
      {decision && <div data-record-suggestion-strip="" data-testid={path && 'draft-suggestion-strip-' + path}
        className="text-sm leading-6 whitespace-pre-wrap wrap-anywhere">
        <Difference original={decision.original} proposed={decision.proposed} />
      </div>}
    </div>
    {decision && <Actions key={identity} decision={decision} zh={zh} disabled={disabled} path={path} />}
  </div>
}
