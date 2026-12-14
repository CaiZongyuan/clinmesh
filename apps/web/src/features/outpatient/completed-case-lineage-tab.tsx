import type { ClinicalCatalog, DoctorCompletedCaseDetail } from '@clinmesh/contracts/his'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@clinmesh/ui/components/table'
import { cn } from '@clinmesh/ui/lib/utils'
import { CheckIcon, CopyIcon, DatabaseIcon, GitBranchIcon, MessageSquareTextIcon } from 'lucide-react'
import { useMemo, useState } from 'react'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { CompletedCaseTimeline } from './doctor-completed-timeline.tsx'
import {
  projectCompletedCaseSqlOnFhir,
  type LineageGraph,
  type LineageNode,
  type LineageTone,
  type SqlOnFhirViewName,
} from './completed-case-governance-model.ts'
import { formatCompletedDateTime } from './completed-case-visual-primitives.tsx'

export type LineageSubTab = 'dag' | 'assets' | 'audit'

const toneDotClass: Record<LineageTone, string> = {
  destructive: 'bg-destructive',
  info: 'bg-info',
  muted: 'bg-muted-foreground/50',
  success: 'bg-success',
  warning: 'bg-warning',
}

const toneTextClass: Record<LineageTone, string> = {
  destructive: 'text-destructive',
  info: 'text-info',
  muted: 'text-muted-foreground',
  success: 'text-success',
  warning: 'text-warning',
}

function collectConnectedNodeIds(graph: LineageGraph, startId: string): Set<string> {
  const connected = new Set<string>([startId])
  const walk = (direction: 'up' | 'down') => {
    const stack = [startId]
    while (stack.length > 0) {
      const current = stack.pop()!
      for (const edge of graph.edges) {
        const next = direction === 'up'
          ? (edge.to === current ? edge.from : undefined)
          : (edge.from === current ? edge.to : undefined)
        if (next !== undefined && !connected.has(next)) {
          connected.add(next)
          stack.push(next)
        }
      }
    }
  }
  walk('up')
  walk('down')
  return connected
}

export function CompletedCaseLineageTab({
  catalog,
  detail,
  graph,
  locale,
  onSubTabChange,
  subTab,
}: {
  catalog: ClinicalCatalog | undefined
  detail: DoctorCompletedCaseDetail
  graph: LineageGraph
  locale: WorkspaceLocale
  onSubTabChange: (next: LineageSubTab) => void
  subTab: LineageSubTab
}): React.JSX.Element {
  const messages = getWorkspaceMessages(locale)
  const zh = locale === 'zh-CN'
  const defaultNodeId = [...graph.nodes].reverse().find(node => node.type === 'Composition')?.id
    ?? graph.nodes.find(node => node.type === 'Encounter')?.id
    ?? graph.nodes[0]?.id
  const [selectedNodeId, setSelectedNodeId] = useState<string | undefined>(defaultNodeId)
  const [hoveredNodeId, setHoveredNodeId] = useState<string | undefined>(undefined)
  const [sqlViewName, setSqlViewName] = useState<SqlOnFhirViewName>('clinical_observations')
  const [copiedKey, setCopiedKey] = useState<string | undefined>(undefined)

  const resolvedSelectedId = selectedNodeId !== undefined && graph.nodeMap.has(selectedNodeId)
    ? selectedNodeId
    : defaultNodeId
  const selectedNode: LineageNode | undefined = resolvedSelectedId === undefined
    ? undefined
    : graph.nodeMap.get(resolvedSelectedId)

  const focusNodeId = hoveredNodeId ?? resolvedSelectedId
  const connectedIds = useMemo(
    () => (focusNodeId === undefined ? new Set<string>() : collectConnectedNodeIds(graph, focusNodeId)),
    [focusNodeId, graph],
  )

  const sqlProjection = useMemo(
    () => projectCompletedCaseSqlOnFhir(detail, sqlViewName, locale),
    [detail, locale, sqlViewName],
  )

  const copyText = (text: string, key: string) => {
    void navigator.clipboard?.writeText(text).catch(() => {})
    setCopiedKey(key)
    window.setTimeout(() => {
      setCopiedKey(current => (current === key ? undefined : current))
    }, 1_800)
  }

  const jumpToNode = (reference: string) => {
    if (graph.nodeMap.has(reference)) {
      setSelectedNodeId(reference)
      onSubTabChange('dag')
      return
    }
    copyText(reference, reference)
  }

  const upEdges = selectedNode === undefined ? [] : graph.edges.filter(edge => edge.to === selectedNode.id)
  const downEdges = selectedNode === undefined ? [] : graph.edges.filter(edge => edge.from === selectedNode.id)

  const columnHeaders: readonly { readonly code: string; readonly label: string }[] = zh
    ? [
        { code: 'Patient/Enc', label: 'L1 归档锚点' },
        { code: 'Comp/Prov', label: 'L2 采集与文书' },
        { code: 'Condition', label: 'L3 临床诊断' },
        { code: 'SR/DR/Obs', label: 'L4 医技闭环' },
        { code: 'MedReq', label: 'L5 治疗结案' },
      ]
    : [
        { code: 'Patient/Enc', label: 'L1 Anchor' },
        { code: 'Comp/Prov', label: 'L2 Record' },
        { code: 'Condition', label: 'L3 Diagnosis' },
        { code: 'SR/DR/Obs', label: 'L4 Diagnostics' },
        { code: 'MedReq', label: 'L5 Closure' },
      ]

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {/* Sub-View Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card px-3 py-2">
        <div className="max-w-full overflow-x-auto">
          <SegmentedControl<LineageSubTab>
            aria-label={zh ? '数据治理子视图' : 'Data governance views'}
            onValueChange={value => {
              if (value === 'dag' || value === 'assets' || value === 'audit') onSubTabChange(value)
            }}
            value={subTab}
          >
            <SegmentedControlItem value="dag">
              {zh ? `FHIR R5 实体血缘图 (${graph.nodes.length})` : `FHIR Lineage DAG (${graph.nodes.length})`}
            </SegmentedControlItem>
            <SegmentedControlItem value="assets">
              {zh ? '资产清单 & SQL on FHIR v2' : 'Assets & SQL on FHIR v2'}
            </SegmentedControlItem>
            <SegmentedControlItem value="audit">
              {zh ? '全链路审计轴 & 原始问诊' : 'Audit trail & consultation'}
            </SegmentedControlItem>
          </SegmentedControl>
        </div>
        <span className="font-mono text-[11px] text-muted-foreground">
          {zh ? '点击节点或引用可穿透上下游血缘' : 'Click any node or reference to trace lineage'}
        </span>
      </div>

      {/* Sub-View 1: Interactive 5-Column FHIR R5 Lineage DAG + Inspector */}
      {subTab === 'dag' ? (
        <div className="grid grid-cols-1 items-start gap-3 @min-[960px]/case-content:grid-cols-[minmax(0,1fr)_280px]">
          <div className="flex min-w-0 flex-col overflow-hidden rounded-lg border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/30 px-3 py-1.5 text-[11px] text-muted-foreground">
              <div className="flex flex-wrap items-center gap-3">
                <span className="inline-flex items-center gap-1.5">
                  <span aria-hidden="true" className="inline-block h-0.5 w-4 bg-info" />
                  <span>{zh ? '正向派生血缘' : 'Forward lineage'}</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span aria-hidden="true" className="inline-block h-0.5 w-4 border-t-2 border-dashed border-warning" />
                  <span>{zh ? '回报触发修订' : 'Triggered amendment'}</span>
                </span>
              </div>
              <span className="font-mono text-[10.5px]">
                {zh ? '可横向滚动查看完整 5 列路线' : 'Scroll horizontally for full 5-stage graph'}
              </span>
            </div>

            <div className="min-w-0 overflow-x-auto bg-[radial-gradient(color-mix(in_oklab,var(--border)_65%,transparent)_1px,transparent_1px)] bg-[length:16px_16px]">
              <div
                aria-label={zh ? 'FHIR R5 实体血缘拓扑图' : 'FHIR R5 entity lineage graph'}
                className="relative px-4 pt-3 pb-5"
                data-testid="completed-case-lineage-dag"
                role="region"
                style={{ height: `${graph.height}px`, width: `${graph.canvasWidth}px` }}
              >
                <div
                  className="relative z-10 grid grid-cols-5"
                  style={{ columnGap: '60px', width: `${graph.canvasWidth - 32}px` }}
                >
                  {columnHeaders.map(header => (
                    <div
                      className="flex items-center justify-between gap-1 rounded-md border bg-card px-2 py-1 text-[11px] font-semibold text-foreground"
                      key={header.label}
                    >
                      <span className="truncate">{header.label}</span>
                      <span className="shrink-0 font-mono text-[10px] font-normal text-muted-foreground">{header.code}</span>
                    </div>
                  ))}
                </div>

                <svg
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 z-10 size-full"
                  preserveAspectRatio="none"
                  viewBox={`0 0 ${graph.canvasWidth} ${graph.height}`}
                >
                  <defs>
                    <marker
                      id="cm-dag-arrow-active"
                      markerHeight="8"
                      markerUnits="userSpaceOnUse"
                      markerWidth="8"
                      orient="auto"
                      refX="7"
                      refY="4"
                      viewBox="0 0 8 8"
                    >
                      <path className="fill-info" d="M 0 1 L 7.5 4 L 0 7 Z" />
                    </marker>
                    <marker
                      id="cm-dag-arrow-feedback"
                      markerHeight="8"
                      markerUnits="userSpaceOnUse"
                      markerWidth="8"
                      orient="auto"
                      refX="7"
                      refY="4"
                      viewBox="0 0 8 8"
                    >
                      <path className="fill-warning" d="M 0 1 L 7.5 4 L 0 7 Z" />
                    </marker>
                    <marker
                      id="cm-dag-arrow-muted"
                      markerHeight="8"
                      markerUnits="userSpaceOnUse"
                      markerWidth="8"
                      orient="auto"
                      refX="7"
                      refY="4"
                      viewBox="0 0 8 8"
                    >
                      <path className="fill-muted-foreground/45" d="M 0 1 L 7.5 4 L 0 7 Z" />
                    </marker>
                  </defs>
                  {(() => {
                    const edgeLabelText = (raw: string): string => {
                      if (!zh) return raw
                      const map: Readonly<Record<string, string>> = {
                        attestedBy: '签章',
                        capture: '问诊采集',
                        concludedAs: '结案',
                        documents: '文书归档',
                        evaluatedBy: '检查评估',
                        extractedTo: '结构抽取',
                        informedBy: '报告依据',
                        informedRevision: '回报触发修订',
                        linked: '关联',
                        orderedFor: '开具医技',
                        replacedBy: '替代',
                        resultedIn: '产出报告',
                        revisionOf: '修订演进',
                        subject: '就诊主体',
                        supports: '诊断依据',
                        treats: '处方治疗',
                      }
                      return map[raw] ?? raw
                    }

                    const lowestBottom = graph.nodes.reduce((acc, node) => Math.max(acc, node.y + node.h), 0)
                    const renderedEdges = graph.edges.map((edge, idx) => {
                      const source = graph.nodeMap.get(edge.from)
                      const target = graph.nodeMap.get(edge.to)
                      if (source === undefined || target === undefined) return null
                      const active = connectedIds.has(edge.from) && connectedIds.has(edge.to)
                      const directToSelected = edge.from === focusNodeId || edge.to === focusNodeId
                      const isFeedback = source.col > target.col
                      const isSameCol = source.col === target.col
                      let pathData: string
                      let startX: number
                      let startY: number
                      let endX: number
                      let endY: number
                      let labelX: number
                      let labelY: number

                      if (isSameCol) {
                        startX = source.x + source.w / 2
                        startY = source.y + source.h
                        endX = target.x + target.w / 2
                        endY = target.y - 1
                        pathData = `M ${startX} ${startY} L ${endX} ${endY}`
                        labelX = startX
                        labelY = (startY + endY) / 2 - 2
                      } else if (isFeedback) {
                        // Exit right into the open empty gutter beside source's column (never crosses cards below source)
                        startX = source.x + source.w
                        startY = source.y + source.h * 0.72
                        const exitLaneX = source.x + source.w + 22
                        const entryLaneX = target.x + target.w + 22
                        endX = target.x + target.w + 1
                        endY = target.y + target.h * 0.76
                        const channelY = lowestBottom + 32
                        const r = 10
                        pathData = [
                          `M ${startX} ${startY}`,
                          `L ${exitLaneX - r} ${startY}`,
                          `Q ${exitLaneX} ${startY}, ${exitLaneX} ${startY + r}`,
                          `L ${exitLaneX} ${channelY - r}`,
                          `Q ${exitLaneX} ${channelY}, ${exitLaneX - r} ${channelY}`,
                          `L ${entryLaneX + r} ${channelY}`,
                          `Q ${entryLaneX} ${channelY}, ${entryLaneX} ${channelY - r}`,
                          `L ${entryLaneX} ${endY + r}`,
                          `Q ${entryLaneX} ${endY}, ${entryLaneX - r} ${endY}`,
                          `L ${endX} ${endY}`,
                        ].join(' ')
                        labelX = (exitLaneX + entryLaneX) / 2
                        labelY = channelY
                      } else if (target.col - source.col > 1) {
                        // Multi-column skip with guaranteed horizontal final entry stub
                        startX = source.x + source.w
                        startY = source.y + source.h * 0.28
                        endX = target.x - 1
                        endY = target.y + target.h * 0.28
                        const exitX = startX + 18
                        const entryX = endX - 24
                        const liftY = Math.min(startY, endY) - 22
                        const r = 8
                        pathData = [
                          `M ${startX} ${startY}`,
                          `L ${exitX - r} ${startY}`,
                          `Q ${exitX} ${startY}, ${exitX} ${startY - r}`,
                          `L ${exitX} ${liftY + r}`,
                          `Q ${exitX} ${liftY}, ${exitX + r} ${liftY}`,
                          `L ${entryX - r} ${liftY}`,
                          `Q ${entryX} ${liftY}, ${entryX} ${liftY + r}`,
                          `L ${entryX} ${endY - r}`,
                          `Q ${entryX} ${endY}, ${entryX + r} ${endY}`,
                          `L ${endX} ${endY}`,
                        ].join(' ')
                        labelX = (exitX + entryX) / 2
                        labelY = liftY
                      } else {
                        // Adjacent columns: orthogonal rounded trunk-and-branch with pure horizontal 26px entry stub
                        // Guarantees 0-degree perfectly horizontal & centered arrowheads regardless of vertical span
                        startX = source.x + source.w
                        startY = source.y + source.h / 2
                        endX = target.x - 1
                        endY = target.y + target.h / 2
                        const deltaY = endY - startY
                        if (Math.abs(deltaY) < 2) {
                          pathData = `M ${startX} ${startY} L ${endX} ${endY}`
                          labelX = (startX + endX) / 2
                          labelY = startY - 12
                        } else {
                          const busX = startX + 20
                          const r = Math.min(10, Math.abs(deltaY) / 2)
                          const dir = deltaY > 0 ? 1 : -1
                          pathData = [
                            `M ${startX} ${startY}`,
                            `L ${busX - r} ${startY}`,
                            `Q ${busX} ${startY}, ${busX} ${startY + dir * r}`,
                            `L ${busX} ${endY - dir * r}`,
                            `Q ${busX} ${endY}, ${busX + r} ${endY}`,
                            `L ${endX} ${endY}`,
                          ].join(' ')
                          labelX = (busX + endX) / 2
                          labelY = endY - 12
                        }
                      }

                      const markerUrl = isFeedback
                        ? (active ? 'url(#cm-dag-arrow-feedback)' : 'url(#cm-dag-arrow-muted)')
                        : active
                          ? 'url(#cm-dag-arrow-active)'
                          : 'url(#cm-dag-arrow-muted)'

                      return {
                        active,
                        directToSelected,
                        edge,
                        endX,
                        endY,
                        idx,
                        isFeedback,
                        label: edgeLabelText(edge.label),
                        labelX,
                        labelY,
                        markerUrl,
                        pathData,
                        startX,
                        startY,
                      }
                    }).filter((item): item is NonNullable<typeof item> => item !== null)

                    // Render muted paths first, active paths on top, and labels in crisp top layer
                    const ordered = [...renderedEdges].toSorted((left, right) => Number(left.active) - Number(right.active))
                    const labelItems = ordered.filter(item => item.directToSelected || (item.isFeedback && item.active))
                    return (
                      <>
                        {ordered.map(item => (
                          <g key={`path:${item.edge.from}:${item.edge.to}:${item.idx}`}>
                            <path
                              className={cn(
                                'fill-none transition-all duration-150',
                                item.isFeedback
                                  ? (item.active ? 'stroke-warning stroke-[2] opacity-100' : 'stroke-muted-foreground/35 stroke-[1.4] opacity-40')
                                  : item.active
                                    ? 'stroke-info stroke-[2] opacity-100'
                                    : 'stroke-muted-foreground/35 stroke-[1.4] opacity-40',
                              )}
                              d={item.pathData}
                              markerEnd={item.markerUrl}
                              strokeDasharray={item.isFeedback ? '5 3' : undefined}
                            />
                            {item.active ? (
                              <circle
                                className={item.isFeedback ? 'fill-warning' : 'fill-info'}
                                cx={item.startX}
                                cy={item.startY}
                                r="2.6"
                              />
                            ) : null}
                          </g>
                        ))}
                        {labelItems.map(item => {
                          const pillW = Math.max(42, item.label.length * 10.5 + 12)
                          return (
                            <g key={`lbl:${item.edge.from}:${item.edge.to}:${item.idx}`}>
                              <rect
                                className={cn(
                                  'fill-card stroke-[1]',
                                  item.isFeedback ? 'stroke-warning/60' : 'stroke-info/50',
                                )}
                                height="16"
                                rx="4"
                                width={pillW}
                                x={item.labelX - pillW / 2}
                                y={item.labelY - 8}
                              />
                              <text
                                className={cn(
                                  'text-[9.5px] font-medium',
                                  item.isFeedback ? 'fill-warning' : 'fill-info',
                                )}
                                dominantBaseline="central"
                                textAnchor="middle"
                                x={item.labelX}
                                y={item.labelY}
                              >
                                {item.label}
                              </text>
                            </g>
                          )
                        })}
                      </>
                    )
                  })()}
                </svg>

                {graph.nodes.map(node => {
                  const isSelected = node.id === resolvedSelectedId
                  const isConnected = connectedIds.has(node.id)
                  return (
                    <Button
                      aria-pressed={isSelected}
                      className={cn(
                        'absolute z-20 flex flex-col items-stretch justify-center gap-0.5 rounded-md border px-2.5 py-1.5 text-left font-normal transition-all',
                        isSelected
                          ? 'border-info bg-info/10 ring-2 ring-info/25 hover:bg-info/15'
                          : isConnected
                            ? 'border-info/45 bg-card hover:border-info'
                            : 'border-border bg-card opacity-45 hover:opacity-100',
                      )}
                      key={node.id}
                      onClick={() => setSelectedNodeId(node.id)}
                      onMouseEnter={() => setHoveredNodeId(node.id)}
                      onMouseLeave={() => setHoveredNodeId(undefined)}
                      style={{ height: `${node.h}px`, left: `${node.x}px`, top: `${node.y}px`, width: `${node.w}px` }}
                      type="button"
                      variant="ghost"
                    >
                      <span className="flex w-full items-center justify-between gap-1 font-mono text-[10px] font-semibold">
                        <span className={cn('truncate', toneTextClass[node.tone])}>{node.type}</span>
                        <span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', toneDotClass[node.tone])} />
                      </span>
                      <span className="w-full truncate text-xs font-semibold text-foreground">{node.title}</span>
                      <span className="w-full truncate font-mono text-[10.5px] text-muted-foreground">{node.sub}</span>
                    </Button>
                  )
                })}
              </div>
            </div>
          </div>

          {/* Right-Side Contextual Resource Inspector */}
          {selectedNode === undefined ? null : (
            <Card className="shadow-none" data-testid="lineage-node-inspector">
              <CardHeader className="flex flex-row items-start justify-between gap-2 border-b px-3 py-2.5">
                <div className="min-w-0">
                  <div className={cn('font-mono text-[10.5px] font-semibold', toneTextClass[selectedNode.tone])}>
                    {selectedNode.type}
                  </div>
                  <CardTitle className="truncate text-sm font-semibold">{selectedNode.title}</CardTitle>
                </div>
                <Button
                  onClick={() => copyText(selectedNode.id, `id:${selectedNode.id}`)}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  {copiedKey === `id:${selectedNode.id}` ? <CheckIcon aria-hidden="true" className="size-3" /> : <CopyIcon aria-hidden="true" className="size-3" />}
                  {zh ? '复制' : 'Copy'}
                </Button>
              </CardHeader>
              <CardContent className="flex flex-col gap-3 p-3">
                <div className="break-all rounded border bg-muted/40 px-2 py-1 font-mono text-[11px] text-foreground">
                  {selectedNode.id}
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium text-muted-foreground">
                    {zh ? `上游来源 (${upEdges.length})` : `Upstream (${upEdges.length})`}
                  </span>
                  {upEdges.length === 0 ? (
                    <span className="text-xs text-muted-foreground">{zh ? '根节点' : 'Root entity'}</span>
                  ) : (
                    <div className="flex flex-wrap gap-1">
                      {upEdges.map(edge => (
                        <Button
                          className="h-5 px-1.5 font-mono text-[10.5px]"
                          key={`up:${edge.from}:${edge.label}`}
                          onClick={() => setSelectedNodeId(edge.from)}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          ← {edge.from.split('/')[0]} ({edge.label})
                        </Button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium text-muted-foreground">
                    {zh ? `下游派生 (${downEdges.length})` : `Downstream (${downEdges.length})`}
                  </span>
                  {downEdges.length === 0 ? (
                    <span className="text-xs text-muted-foreground">{zh ? '终末归档节点' : 'Terminal node'}</span>
                  ) : (
                    <div className="flex flex-wrap gap-1">
                      {downEdges.map(edge => (
                        <Button
                          className="h-5 px-1.5 font-mono text-[10.5px]"
                          key={`down:${edge.to}:${edge.label}`}
                          onClick={() => setSelectedNodeId(edge.to)}
                          size="xs"
                          type="button"
                          variant="secondary"
                        >
                          {edge.label} → {edge.to.split('/')[0]}
                        </Button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      {zh ? '结构化元数据快照' : 'Structured metadata'}
                    </span>
                    <Button
                      onClick={() => copyText(JSON.stringify(selectedNode.meta, null, 2), `json:${selectedNode.id}`)}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      {copiedKey === `json:${selectedNode.id}` ? (zh ? '已复制' : 'Copied') : (zh ? '复制 JSON' : 'Copy JSON')}
                    </Button>
                  </div>
                  <pre className="max-h-56 overflow-auto rounded border bg-muted/40 p-2 font-mono text-[11px] leading-relaxed text-foreground">
                    {JSON.stringify(selectedNode.meta, null, 2)}
                  </pre>
                </div>
              </CardContent>
            </Card>
          )}
        </div>
      ) : null}

      {/* Sub-View 2: Discrete FHIR Asset Catalog & SQL on FHIR v2 Projection */}
      {subTab === 'assets' ? (
        <div className="flex min-w-0 flex-col gap-3">
          <Card className="shadow-none">
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2.5">
              <div className="flex flex-col gap-0.5">
                <CardTitle className="flex items-center gap-1.5 text-sm font-semibold">
                  <DatabaseIcon aria-hidden="true" className="size-4 text-info" />
                  <span>{zh ? 'SQL on FHIR v2 科研宽表实时投影' : 'SQL on FHIR v2 live analytical projection'}</span>
                </CardTitle>
                <span className="font-mono text-[11px] text-muted-foreground">
                  ViewDefinition: {sqlProjection.viewDefinitionId} · Resource: {sqlProjection.resource} · FHIR 5.0.0
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <SegmentedControl<SqlOnFhirViewName>
                  aria-label={zh ? 'SQL on FHIR 视图选择' : 'SQL on FHIR view selector'}
                  onValueChange={value => {
                    if (
                      value === 'clinical_observations'
                      || value === 'clinical_conditions'
                      || value === 'clinical_encounters'
                      || value === 'patient_demographics'
                    ) {
                      setSqlViewName(value)
                    }
                  }}
                  value={sqlViewName}
                >
                  <SegmentedControlItem value="clinical_observations">clinical_observations</SegmentedControlItem>
                  <SegmentedControlItem value="clinical_conditions">clinical_conditions</SegmentedControlItem>
                  <SegmentedControlItem value="clinical_encounters">clinical_encounters</SegmentedControlItem>
                  <SegmentedControlItem value="patient_demographics">patient_demographics</SegmentedControlItem>
                </SegmentedControl>
                <Button
                  onClick={() => copyText(JSON.stringify(sqlProjection, null, 2), `sql:${sqlViewName}`)}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  {copiedKey === `sql:${sqlViewName}` ? (zh ? '已复制' : 'Copied') : (zh ? '复制宽表 JSON' : 'Copy JSON')}
                </Button>
              </div>
            </CardHeader>
            <CardContent className="p-0">
              <div className="min-w-0 overflow-x-auto">
                <Table className="min-w-[46rem]">
                  <TableHeader>
                    <TableRow>
                      {sqlProjection.columns.map(col => (
                        <TableHead className="font-mono text-[11px]" key={col}>{col}</TableHead>
                      ))}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {sqlProjection.rows.length === 0 ? (
                      <TableRow>
                        <TableCell className="py-6 text-center text-xs text-muted-foreground" colSpan={sqlProjection.columns.length}>
                          {zh ? '本诊次该视图无投影记录行' : 'No projected rows for this view'}
                        </TableCell>
                      </TableRow>
                    ) : sqlProjection.rows.map((row, rowIndex) => (
                      <TableRow key={`${sqlViewName}:${rowIndex}`}>
                        {row.map((cell, cellIndex) => (
                          <TableCell className="font-mono text-[11.5px] whitespace-nowrap" key={`${rowIndex}:${cellIndex}`}>
                            {cell}
                          </TableCell>
                        ))}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>

          <Card className="shadow-none">
            <CardHeader className="flex flex-row items-center justify-between gap-2 border-b px-3.5 py-2.5">
              <CardTitle className="flex items-center gap-1.5 text-sm font-semibold">
                <GitBranchIcon aria-hidden="true" className="size-4 text-info" />
                <span>{zh ? `单病例 FHIR R5 离散实体清单（共 ${graph.nodes.length} 个）` : `Discrete FHIR R5 entities (${graph.nodes.length})`}</span>
              </CardTitle>
              <span className="text-xs text-muted-foreground">{zh ? '点击条目直达血缘图检查器' : 'Select an entity to inspect lineage'}</span>
            </CardHeader>
            <CardContent className="p-0">
              <div className="min-w-0 overflow-x-auto">
                <Table className="min-w-[38rem]">
                  <TableHeader>
                    <TableRow>
                      <TableHead>{zh ? '资源类型' : 'Resource type'}</TableHead>
                      <TableHead>FHIR Reference</TableHead>
                      <TableHead>{zh ? '业务摘要' : 'Summary'}</TableHead>
                      <TableHead>{zh ? '治理与编码态' : 'Governance'}</TableHead>
                      <TableHead>{zh ? '定位' : 'Inspect'}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {graph.nodes.map(node => (
                      <TableRow key={node.id}>
                        <TableCell><Badge className="font-mono text-[11px]" variant="outline">{node.type}</Badge></TableCell>
                        <TableCell className="font-mono text-xs">{node.id}</TableCell>
                        <TableCell className="font-medium">{node.title}</TableCell>
                        <TableCell className="font-mono text-xs text-muted-foreground">{node.sub}</TableCell>
                        <TableCell>
                          <Button
                            onClick={() => jumpToNode(node.id)}
                            size="xs"
                            type="button"
                            variant="ghost"
                          >
                            {zh ? '穿透血缘 →' : 'Trace →'}
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>
        </div>
      ) : null}

      {/* Sub-View 3: Filterable Audit Timeline & Raw Consultation Provenance */}
      {subTab === 'audit' ? (
        <div className="grid grid-cols-1 items-start gap-3 @min-[860px]/case-content:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
          <Card className="shadow-none">
            <CardContent className="p-3.5">
              <CompletedCaseTimeline
                catalog={catalog}
                detail={detail}
                locale={locale}
                onSelectReference={jumpToNode}
                showDomainFilters
              />
            </CardContent>
          </Card>

          <Card className="shadow-none">
            <CardHeader className="flex flex-row items-center justify-between gap-2 border-b px-3.5 py-2.5">
              <CardTitle className="flex items-center gap-1.5 text-sm font-semibold">
                <MessageSquareTextIcon aria-hidden="true" className="size-4 text-info" />
                <span>{messages.consultationRecord}</span>
              </CardTitle>
              <Badge variant="secondary">
                {zh ? `${detail.consultation?.turns.length ?? 0} 轮对话` : `${detail.consultation?.turns.length ?? 0} turns`}
              </Badge>
            </CardHeader>
            <CardContent className="p-3.5">
              {detail.consultation === undefined || detail.consultation.turns.length === 0 ? (
                <p className="text-xs text-muted-foreground">{messages.noConsultationHistory}</p>
              ) : (
                <ol className="flex flex-col gap-2.5">
                  {detail.consultation.turns.map((turn, index) => (
                    <li
                      className={cn(
                        'min-w-0 rounded-md border px-3 py-2',
                        turn.speaker === 'doctor'
                          ? 'border-l-[3px] border-l-info bg-muted/25'
                          : 'border-l-[3px] border-l-border bg-card',
                      )}
                      key={turn.id}
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                        <span className="font-semibold text-foreground">
                          #{index + 1} {turn.speaker === 'doctor' ? messages.doctorQuestion : detail.patient.name}
                        </span>
                        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                          {formatCompletedDateTime(turn.recordedAt, locale)}
                        </span>
                      </div>
                      <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
                        {turn.messageText}
                      </p>
                    </li>
                  ))}
                </ol>
              )}
            </CardContent>
          </Card>
        </div>
      ) : null}
    </div>
  )
}
