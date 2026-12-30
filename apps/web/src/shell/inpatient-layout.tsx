import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@clinmesh/ui/components/dropdown-menu'
import { CopyIcon, InfoIcon } from 'lucide-react'
import { shortInpatientNumber } from './inpatient-number.tsx'
import { WorkspaceHeaderPatient, WorkspaceTabs, type WorkspaceTabItem } from './workspace-card-layout.tsx'
import type { WorkspaceLocale } from './workspace-i18n.ts'

/** 七岗位共用一行患者上下文：身份后接本岗位主业字段，右侧放最要紧的一项；窄 DTO 只传入实际可读的事实。 */
export function InpatientPatientHeader({ leading, name, identity, status, statusTitle, statusVariant = 'outline', location, fields, trailing, children }: {
  leading?: ReactNode
  name: string
  identity?: ReactNode
  status?: ReactNode
  statusTitle?: string | undefined
  statusVariant?: 'default' | 'secondary' | 'destructive' | 'success' | 'warning' | 'info' | 'outline'
  location?: ReactNode
  fields?: ReactNode
  trailing?: ReactNode
  children?: ReactNode
}) {
  return <><WorkspaceHeaderPatient>{name}</WorkspaceHeaderPatient><div className="clinmesh-inpatient-head">
    <div className="clinmesh-inpatient-head-main">{leading}<h2>{name}</h2>{identity ? <span className="text-sm text-muted-foreground">{identity}</span> : null}
      {status ? <Badge title={statusTitle} variant={statusVariant}>{status}</Badge> : null}{location ? <span className="text-sm text-muted-foreground">{location}</span> : null}
      {fields ? <div className="clinmesh-inpatient-head-fields">{fields}</div> : null}
      {trailing ? <div className="clinmesh-inpatient-head-trailing">{trailing}</div> : null}
    </div>
    {children}
  </div></>
}

export type InpatientInfoItem = { label: string; value: string; copy?: boolean }

/** 姓名行放不下的字段收在这里，每行都是菜单项以便键盘和读屏逐行到达；编号点一下复制全文。 */
export function InpatientInfoMenu({ locale, items }: { locale: WorkspaceLocale; items: readonly InpatientInfoItem[] }) {
  const zh = locale === 'zh-CN'
  const [copied, setCopied] = useState<{ label: string; ok: boolean }>()
  if (items.length === 0) return null
  return <DropdownMenu onOpenChange={open => { if (!open) setCopied(undefined) }}>
    <DropdownMenuTrigger render={<Button aria-label={zh ? '住院信息' : 'Admission details'} size="icon-xs" type="button" variant="ghost" />}><InfoIcon aria-hidden="true" /></DropdownMenuTrigger>
    <DropdownMenuContent align="start" className="clinmesh-inpatient-info w-auto min-w-60">
      {items.map(item => item.copy
        ? <DropdownMenuItem key={item.label} closeOnClick={false} aria-label={`${zh ? '复制' : 'Copy '}${item.label} ${item.value}`} onClick={async () => {
          try { await navigator.clipboard.writeText(item.value); setCopied({ label: item.label, ok: true }) } catch { setCopied({ label: item.label, ok: false }) }
        }}><span className="text-muted-foreground">{item.label}</span><span className="font-mono" title={item.value}>{shortInpatientNumber(item.value)}</span><CopyIcon aria-hidden="true" className="size-3.5" />
          {copied?.label === item.label ? <span className="text-xs text-muted-foreground" role={copied.ok ? 'status' : 'alert'}>{copied.ok ? zh ? '已复制' : 'Copied' : zh ? '复制失败' : 'Copy failed'}</span> : null}</DropdownMenuItem>
        : <DropdownMenuItem key={item.label} closeOnClick={false}><span className="text-muted-foreground">{item.label}</span><span>{item.value}</span></DropdownMenuItem>)}
    </DropdownMenuContent>
  </DropdownMenu>
}

export function InpatientTabs(props: { id: string; items: readonly WorkspaceTabItem[]; value: string; onValueChange(value: string): void; locale: WorkspaceLocale; children: ReactNode }) {
  return <WorkspaceTabs {...props} items={props.items.map(({ group: _group, ...item }) => item)} />
}

/** 环节首行紧接平铺页签，表单与清单不再嵌套另一张卡。 */
export function InpatientStageCard({ title, turn, owners, children }: { title: ReactNode; turn: ReactNode; owners?: ReactNode; children: ReactNode }) {
  const isMine = typeof turn === 'string' && (turn.startsWith('轮到你') || turn.startsWith('Your turn'))
  return <section className="clinmesh-inpatient-stage"><h2 aria-hidden="true" className="sr-only">{title}</h2>
    {turn || owners ? <div className="clinmesh-inpatient-turn"><p data-turn-mine={isMine || undefined}>{turn}<span data-slot="inpatient-turn-extra" /></p>{owners}</div> : null}
    <div className="clinmesh-inpatient-stage-body">{children}</div>
  </section>
}

export function InpatientQueueGroup({ title, count, children }: { title: string; count: number | null; children: ReactNode }) {
  return <section aria-label={title} className="clinmesh-inpatient-queue-group"><h3><span>{title}</span>{count === null ? null : <span className="tabular-nums">{count}</span>}</h3>{children}</section>
}

/** 药嘱、执行和检查共用名称、元数据、状态与操作的位置。 */
export function InpatientItemRow({ title, badge, metadata, actions, complete, children }: {
  title: ReactNode; badge?: ReactNode; metadata?: ReactNode; actions?: ReactNode; complete?: boolean; children?: ReactNode
}) {
  const previous = useRef(complete)
  const [recent, setRecent] = useState(false)
  useEffect(() => {
    const justCompleted = complete && !previous.current
    previous.current = complete
    if (!justCompleted) return
    setRecent(true)
    const timeout = setTimeout(() => setRecent(false), 1200)
    return () => clearTimeout(timeout)
  }, [complete])
  return <article className="clinmesh-inpatient-item" data-complete={recent || undefined}>
    <div className="clinmesh-inpatient-item-info"><div className="clinmesh-inpatient-item-title">{title}{badge}</div>
      {metadata ? <div className="clinmesh-inpatient-item-meta">{metadata}</div> : null}</div>
    {actions ? <div className="clinmesh-inpatient-item-actions">{actions}</div> : null}
    {children ? <div className="clinmesh-inpatient-item-details">{children}</div> : null}
  </article>
}
