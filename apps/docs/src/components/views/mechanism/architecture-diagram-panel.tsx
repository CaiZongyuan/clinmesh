import { useState, type CSSProperties, type KeyboardEvent } from 'react'
import CheckCircle2Icon from 'kubai-icons-react/line/icons/circle-check'
import XCircleIcon from 'kubai-icons-react/line/icons/circle-x'
import { Badge } from '@clinmesh/ui/components/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Separator } from '@clinmesh/ui/components/separator'
import type {
  MechanismArchFilterTag,
  MechanismConceptModule,
  MechanismSourceAnchor,
} from '../../../../scripts/extractors/extract-mechanisms.ts'
import { PortalLink } from '../../portal/portal-link.tsx'
import { SourceLink, type PortalBuildMeta } from '../../source-link.tsx'

type ArchFilter = 'all' | MechanismArchFilterTag

function handleNodeKeyDown(event: KeyboardEvent<SVGGElement>, onActivate: () => void): void {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    onActivate()
  }
}

function InteractiveArchitectureSvg({
  modules,
  selectedId,
  filter,
  onSelect,
}: {
  readonly modules: readonly MechanismConceptModule[]
  readonly selectedId: string
  readonly filter: ArchFilter
  readonly onSelect: (id: string) => void
}): React.JSX.Element {
  const moduleById = new Map(modules.map(item => [item.id, item]))

  const isHighlighted = (compId: string): boolean => {
    if (filter === 'all') return true
    const comp = moduleById.get(compId)
    return comp?.filterTags.includes(filter) ?? false
  }

  const boxStyle = (compId: string, accent: string): CSSProperties => {
    const selected = compId === selectedId
    const matched = isHighlighted(compId)
    return {
      fill: selected ? `color-mix(in oklch, ${accent} 16%, var(--card))` : 'var(--card)',
      stroke: selected ? accent : 'var(--border)',
      strokeWidth: selected ? 2.4 : 1.2,
      opacity: matched ? 1 : 0.35,
      transition: 'all 180ms ease',
    }
  }

  const nodeLabel = (compId: string, fallback: string): string =>
    `检视模块：${moduleById.get(compId)?.name ?? fallback}`

  return (
    <svg
      aria-label="受控 Command 概念架构分层图"
      className="h-auto w-full select-none"
      role="img"
      viewBox="0 0 760 410"
    >
      <defs>
        <marker id="mech-arch-arrow" markerHeight="7" markerWidth="7" orient="auto" refX="6" refY="3.5">
          <path d="M0,0.5 L6.5,3.5 L0,6.5 Z" fill="var(--muted-foreground)" />
        </marker>
        <marker id="mech-arch-arrow-info" markerHeight="7" markerWidth="7" orient="auto" refX="6" refY="3.5">
          <path d="M0,0.5 L6.5,3.5 L0,6.5 Z" fill="var(--info)" />
        </marker>
      </defs>

      {/* Column background bands */}
      <rect fill="var(--muted)" fillOpacity="0.32" height="382" rx="12" width="168" x="12" y="14" />
      <text fill="var(--muted-foreground)" fontSize="10.5" fontWeight="600" x="26" y="34">1. 调用面与入口守卫</text>

      <rect fill="var(--muted)" fillOpacity="0.32" height="382" rx="12" width="194" x="194" y="14" />
      <text fill="var(--muted-foreground)" fontSize="10.5" fontWeight="600" x="208" y="34">2. 原子命令执行内核</text>

      <rect fill="var(--muted)" fillOpacity="0.32" height="382" rx="12" width="194" x="402" y="14" />
      <text fill="var(--muted-foreground)" fontSize="10.5" fontWeight="600" x="416" y="34">3. SQLite 原子持久层</text>

      <rect fill="var(--muted)" fillOpacity="0.32" height="382" rx="12" width="140" x="610" y="14" />
      <text fill="var(--muted-foreground)" fontSize="10.5" fontWeight="600" x="622" y="34">4. 异步与恢复面</text>

      {/* Node 1: Client */}
      <g
        aria-label={nodeLabel('comp-client', 'Web 工作台 / Agent CLI / 临床助手')}
        aria-pressed={selectedId === 'comp-client'}
        className="cursor-pointer focus:outline-none"
        onClick={() => { onSelect('comp-client') }}
        onKeyDown={event => { handleNodeKeyDown(event, () => { onSelect('comp-client') }) }}
        role="button"
        tabIndex={0}
      >
        <rect height="110" rx="10" style={boxStyle('comp-client', 'var(--info)')} width="144" x="24" y="52" />
        <text fill="var(--foreground)" fontSize="12" fontWeight="600" x="34" y="76">Web / CLI / 助手</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="34" y="96">• Idempotency-Key</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="34" y="112">• expectedVersions</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="34" y="128">• sessionStorage 私稿</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="34" y="144">• commitToken 预览</text>
      </g>

      {/* Node 2: HTTP + Identity */}
      <g
        aria-label={nodeLabel('comp-http-id', 'HTTP 入口与 IdentityService')}
        aria-pressed={selectedId === 'comp-http-id'}
        className="cursor-pointer focus:outline-none"
        onClick={() => { onSelect('comp-http-id') }}
        onKeyDown={event => { handleNodeKeyDown(event, () => { onSelect('comp-http-id') }) }}
        role="button"
        tabIndex={0}
      >
        <rect height="142" rx="10" style={boxStyle('comp-http-id', 'var(--warning)')} width="144" x="24" y="214" />
        <text fill="var(--foreground)" fontSize="12" fontWeight="600" x="34" y="238">HTTP &amp; Identity</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="34" y="258">• X-Correlation-Id</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="34" y="274">• assertTrustedMutation</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="34" y="290">• Zod 契约校验</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="34" y="306">• resolveRequestActor</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="34" y="322">• Better Auth / Grant</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="34" y="338">• apiErrorResponse</text>
      </g>

      {/* Edge Client -> HTTP */}
      <line markerEnd="url(#mech-arch-arrow-info)" stroke="var(--info)" strokeWidth="1.8" x1="96" x2="96" y1="162" y2="212" />

      {/* Node 3: CommandExecutor */}
      <g
        aria-label={nodeLabel('comp-executor', 'CommandExecutor 原子内核')}
        aria-pressed={selectedId === 'comp-executor'}
        className="cursor-pointer focus:outline-none"
        onClick={() => { onSelect('comp-executor') }}
        onKeyDown={event => { handleNodeKeyDown(event, () => { onSelect('comp-executor') }) }}
        role="button"
        tabIndex={0}
      >
        <rect height="292" rx="10" style={boxStyle('comp-executor', 'var(--success)')} width="170" x="206" y="64" />
        <text fill="var(--foreground)" fontSize="12" fontWeight="700" x="218" y="88">CommandExecutor</text>
        <text fill="var(--success)" fontSize="10" fontWeight="600" x="218" y="106">BEGIN IMMEDIATE 单写者</text>
        <line stroke="var(--border)" strokeWidth="1" x1="216" x2="366" y1="116" y2="116" />
        <text fill="var(--foreground)" fontSize="10" x="218" y="136">1. commandRequestHash</text>
        <text fill="var(--foreground)" fontSize="10" x="218" y="156">2. command_receipt 查重</text>
        <text fill="var(--foreground)" fontSize="10" x="218" y="176">3. assertActive + authorize</text>
        <text fill="var(--foreground)" fontSize="10" x="218" y="196">4. #checkExpectedVersions</text>
        <text fill="var(--foreground)" fontSize="10" x="218" y="216">5. INSERT executing 回执</text>
        <text fill="var(--foreground)" fontSize="10" x="218" y="236">6. handler(CommandTx)</text>
        <text fill="var(--foreground)" fontSize="10" x="218" y="256">7. #appendAudit / Trace</text>
        <text fill="var(--foreground)" fontSize="10" x="218" y="276">8. completed → COMMIT</text>
        <line stroke="var(--border)" strokeDasharray="3 3" strokeWidth="1" x1="216" x2="366" y1="292" y2="292" />
        <text fill="var(--destructive)" fontSize="9.8" fontWeight="600" x="218" y="312">异常 → ROLLBACK</text>
        <text fill="var(--destructive)" fontSize="9.6" x="218" y="328">+ 独立失败审计短事务</text>
        <text fill="var(--muted-foreground)" fontSize="9.3" x="218" y="344">（仅留 requestHash）</text>
      </g>

      {/* Edge HTTP -> Executor */}
      <path d="M168,282 L188,282 L188,210 L204,210" fill="none" markerEnd="url(#mech-arch-arrow-info)" stroke="var(--info)" strokeWidth="1.8" />

      {/* Node 4: FHIR + Domain */}
      <g
        aria-label={nodeLabel('comp-fhir-domain', '领域聚合与 FHIR Resource Store')}
        aria-pressed={selectedId === 'comp-fhir-domain'}
        className="cursor-pointer focus:outline-none"
        onClick={() => { onSelect('comp-fhir-domain') }}
        onKeyDown={event => { handleNodeKeyDown(event, () => { onSelect('comp-fhir-domain') }) }}
        role="button"
        tabIndex={0}
      >
        <rect height="134" rx="10" style={boxStyle('comp-fhir-domain', 'var(--success)')} width="170" x="414" y="54" />
        <text fill="var(--foreground)" fontSize="12" fontWeight="600" x="426" y="76">FHIR &amp; 领域聚合表</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="426" y="96">• fhir_resource (current)</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="426" y="112">• fhir_history (不可变)</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="426" y="128">• fhir_sp_string (写时索引)</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="426" y="144">• Payment / Inventory 等</text>
        <text fill="var(--success)" fontSize="9.5" x="426" y="168">复合键 (workspace_id, epoch)</text>
      </g>

      {/* Node 5: Receipt + Audit + Trace */}
      <g
        aria-label={nodeLabel('comp-receipt-audit', '回执、线性审计链与 Action Trace')}
        aria-pressed={selectedId === 'comp-receipt-audit'}
        className="cursor-pointer focus:outline-none"
        onClick={() => { onSelect('comp-receipt-audit') }}
        onKeyDown={event => { handleNodeKeyDown(event, () => { onSelect('comp-receipt-audit') }) }}
        role="button"
        tabIndex={0}
      >
        <rect height="154" rx="10" style={boxStyle('comp-receipt-audit', 'var(--warning)')} width="170" x="414" y="212" />
        <text fill="var(--foreground)" fontSize="12" fontWeight="600" x="426" y="234">回执 · 审计 · Trace</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="426" y="254">• command_receipt</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="426" y="270">• command_effect</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="426" y="286">• audit_head (CAS 哈希头)</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="426" y="302">• audit_log + AuditEvent</text>
        <text fill="var(--muted-foreground)" fontSize="9.8" x="426" y="318">• action_trace (虚拟时钟)</text>
        <text fill="var(--warning)" fontSize="9.5" x="426" y="346">同事务强一致提交</text>
      </g>

      {/* Edges Executor -> Storage */}
      <line markerEnd="url(#mech-arch-arrow)" stroke="var(--muted-foreground)" strokeWidth="1.6" x1="376" x2="412" y1="145" y2="125" />
      <line markerEnd="url(#mech-arch-arrow)" stroke="var(--muted-foreground)" strokeWidth="1.6" x1="376" x2="412" y1="265" y2="280" />

      {/* Node 6: Outbox & Recovery */}
      <g
        aria-label={nodeLabel('comp-outbox-recovery', 'OutboxDispatcher 与恢复端点')}
        aria-pressed={selectedId === 'comp-outbox-recovery'}
        className="cursor-pointer focus:outline-none"
        onClick={() => { onSelect('comp-outbox-recovery') }}
        onKeyDown={event => { handleNodeKeyDown(event, () => { onSelect('comp-outbox-recovery') }) }}
        role="button"
        tabIndex={0}
      >
        <rect height="292" rx="10" style={boxStyle('comp-outbox-recovery', 'var(--info)')} width="120" x="620" y="64" />
        <text fill="var(--foreground)" fontSize="11.5" fontWeight="600" x="630" y="88">Outbox &amp; 恢复</text>
        <line stroke="var(--border)" strokeWidth="1" x1="630" x2="730" y1="100" y2="100" />
        <text fill="var(--info)" fontSize="9.8" fontWeight="600" x="630" y="120">异步派发</text>
        <text fill="var(--muted-foreground)" fontSize="9.3" x="630" y="136">outbox_event</text>
        <text fill="var(--muted-foreground)" fontSize="9.3" x="630" y="151">lease_version</text>
        <text fill="var(--muted-foreground)" fontSize="9.3" x="630" y="166">Epoch 重验</text>
        <text fill="var(--destructive)" fontSize="9.3" x="630" y="182">ambiguous 停重领</text>
        <line stroke="var(--border)" strokeDasharray="3 3" strokeWidth="1" x1="630" x2="730" y1="204" y2="204" />
        <text fill="var(--warning)" fontSize="9.8" fontWeight="600" x="630" y="226">回执/对账恢复</text>
        <text fill="var(--muted-foreground)" fontSize="9.3" x="630" y="244">/command-receipts</text>
        <text fill="var(--muted-foreground)" fontSize="9.3" x="630" y="260">同 Actor + 同岗位</text>
        <text fill="var(--muted-foreground)" fontSize="9.3" x="630" y="278">payment.recover</text>
        <text fill="var(--muted-foreground)" fontSize="9.3" x="630" y="294">v1 → v2 收敛</text>
      </g>

      {/* Edge Storage -> Outbox */}
      <line markerEnd="url(#mech-arch-arrow-info)" stroke="var(--info)" strokeDasharray="4 3" strokeWidth="1.6" x1="584" x2="618" y1="138" y2="138" />
      <line markerEnd="url(#mech-arch-arrow-info)" stroke="var(--warning)" strokeDasharray="4 3" strokeWidth="1.6" x1="584" x2="618" y1="268" y2="268" />
    </svg>
  )
}

export function ArchitectureDiagramPanel({
  modules,
  anchorById,
  meta,
}: {
  readonly modules: readonly MechanismConceptModule[]
  readonly anchorById: ReadonlyMap<string, MechanismSourceAnchor>
  readonly meta: PortalBuildMeta
}): React.JSX.Element {
  const [selectedCompId, setSelectedCompId] = useState<string>('comp-executor')
  const [archFilter, setArchFilter] = useState<ArchFilter>('all')

  const selectedComp = modules.find(item => item.id === selectedCompId) ?? modules[0]

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
      <Card>
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="text-sm">四层受控写入架构（点击模块检视边界）</CardTitle>
              <CardDescription className="text-xs">按关注路径过滤高亮，快速看清各模块拥有权与隔离面</CardDescription>
            </div>
            <SegmentedControl
              aria-label="按机制路径高亮架构模块"
              onValueChange={val => {
                if (val === 'all' || val === 'main' || val === 'audit' || val === 'outbox' || val === 'recovery') {
                  setArchFilter(val)
                }
              }}
              value={archFilter}
            >
              <SegmentedControlItem value="all">全部</SegmentedControlItem>
              <SegmentedControlItem value="main">主写入链</SegmentedControlItem>
              <SegmentedControlItem value="audit">审计投影</SegmentedControlItem>
              <SegmentedControlItem value="outbox">Outbox</SegmentedControlItem>
              <SegmentedControlItem value="recovery">恢复路径</SegmentedControlItem>
            </SegmentedControl>
          </div>
        </CardHeader>
        <CardContent>
          <div className="rounded-lg border border-border bg-background p-2">
            <InteractiveArchitectureSvg
              filter={archFilter}
              modules={modules}
              onSelect={setSelectedCompId}
              selectedId={selectedComp?.id ?? ''}
            />
          </div>
        </CardContent>
      </Card>

      {selectedComp === undefined ? null : (
        <Card aria-label={`架构模块边界说明：${selectedComp.name}`} role="region">
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="text-base">{selectedComp.name}</CardTitle>
              <Badge variant="info">边界说明书</Badge>
            </div>
            <CardDescription className="font-mono text-xs">{selectedComp.subtitle}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div>
              <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-success">
                <CheckCircle2Icon aria-hidden="true" className="size-3.5" />
                <span>拥有什么（核心职责）</span>
              </div>
              <ul className="space-y-1.5 text-xs leading-relaxed text-foreground">
                {selectedComp.owns.map(item => (
                  <li className="rounded-md border border-border bg-muted/30 px-2.5 py-1.5" key={item}>{item}</li>
                ))}
              </ul>
            </div>

            <div>
              <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-destructive">
                <XCircleIcon aria-hidden="true" className="size-3.5" />
                <span>严禁做什么（硬红线）</span>
              </div>
              <ul className="space-y-1.5 text-xs leading-relaxed text-foreground">
                {selectedComp.forbids.map(item => (
                  <li className="rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5" key={item}>{item}</li>
                ))}
              </ul>
            </div>

            <Separator />

            <div className="space-y-2 text-xs">
              <div className="text-muted-foreground">
                <span className="font-semibold text-foreground">文档依据：</span>
                <PortalLink className="text-info underline-offset-2 hover:underline" to={selectedComp.docRoute}>
                  {selectedComp.docCitation}
                </PortalLink>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {selectedComp.codeAnchorIds.map(id => {
                  const anchor = anchorById.get(id)
                  if (anchor === undefined) return null
                  return (
                    <SourceLink
                      anchor={`L${anchor.lineNumber}`}
                      key={anchor.id}
                      label={`${anchor.path.split('/').pop() ?? anchor.path}#L${anchor.lineNumber}`}
                      meta={meta}
                      path={anchor.path}
                    />
                  )
                })}
              </div>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  )
}
