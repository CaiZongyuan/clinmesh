import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { SegmentedControl, SegmentedControlItem } from '@clinmesh/ui/components/segmented-control'
import AlertTriangleIcon from 'kubai-icons-react/line/icons/triangle-alert'
import LayersIcon from 'kubai-icons-react/line/icons/layers'
import ShieldCheckIcon from 'kubai-icons-react/line/icons/shield-check'
import SparklesIcon from 'kubai-icons-react/line/icons/sparkles'
import type { ArchitectureLayeredProjection } from '../../../scripts/extractors/extract-architecture.ts'
import { PORTAL_ROUTES, readClientQueryParam } from '../../lib/portal-routes.ts'
import { PortalLink } from '../portal/portal-link.tsx'
import { PortalShell } from '../portal/portal-shell.tsx'
import type { PortalBuildMeta } from '../source-link.tsx'
import {
  BLUEPRINT_EDGES,
  buildBlueprintNodes,
  formatNumber,
} from './architecture/blueprint-topology.ts'
import { ArchitectureInspectorSidebar } from './architecture/inspector-sidebar.tsx'

export type { ArchitectureLayeredProjection }

interface MeasuredLine {
  readonly key: string
  readonly from: string
  readonly to: string
  readonly label: string
  readonly kind: 'workspace' | 'runtime' | 'planned'
  readonly d: string
}

export function ArchitectureLayeredView({
  data,
  meta,
}: {
  readonly data: ArchitectureLayeredProjection
  readonly meta: PortalBuildMeta
}): React.JSX.Element {
  const [selectedNodeId, setSelectedNodeId] = useState<string>('packages/contracts')
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null)
  const [highlightedRuleId, setHighlightedRuleId] = useState<string | null>(null)
  const [edgeMode, setEdgeMode] = useState<'focus' | 'all'>('focus')
  const [showPlanned, setShowPlanned] = useState(false)
  const [lines, setLines] = useState<readonly MeasuredLine[]>([])
  const [svgSize, setSvgSize] = useState<{ readonly w: number; readonly h: number }>({ w: 0, h: 0 })

  const containerRef = useRef<HTMLDivElement | null>(null)
  const nodeRefs = useRef<Map<string, HTMLButtonElement>>(new Map())

  const allNodes = useMemo(() => buildBlueprintNodes(data), [data])

  // Honor ?module= / ?node= deep links after hydration (SSR-safe)
  useEffect(() => {
    const queryTarget = readClientQueryParam('module') ?? readClientQueryParam('node')
    if (queryTarget === null || queryTarget === '') return
    const matched = allNodes.find(node => node.id === queryTarget)
      ?? allNodes.find(node => node.moduleRef === queryTarget)
    if (matched === undefined) return
    if (matched.status === 'planned') setShowPlanned(true)
    setSelectedNodeId(matched.id)
  }, [allNodes])

  const visibleNodes = useMemo(
    () => (showPlanned ? allNodes : allNodes.filter(node => node.status === 'implemented')),
    [allNodes, showPlanned],
  )
  const visibleNodeIds = useMemo(() => new Set(visibleNodes.map(node => node.id)), [visibleNodes])

  const visibleEdges = useMemo(
    () =>
      BLUEPRINT_EDGES.filter(
        edge =>
          (showPlanned || edge.kind !== 'planned')
          && visibleNodeIds.has(edge.from)
          && visibleNodeIds.has(edge.to),
      ),
    [showPlanned, visibleNodeIds],
  )

  const selectedNode = useMemo(
    () => visibleNodes.find(node => node.id === selectedNodeId) ?? visibleNodes[0],
    [selectedNodeId, visibleNodes],
  )
  const activeSelectedId = selectedNode?.id ?? 'packages/contracts'
  const focusId = hoveredNodeId ?? activeSelectedId

  const highlightedRule = useMemo(
    () => data.boundaryRules.find(rule => rule.id === highlightedRuleId) ?? null,
    [data.boundaryRules, highlightedRuleId],
  )

  const focusUpstreamIds = useMemo(
    () => new Set(visibleEdges.filter(edge => edge.from === focusId).map(edge => edge.to)),
    [focusId, visibleEdges],
  )
  const focusDownstreamIds = useMemo(
    () => new Set(visibleEdges.filter(edge => edge.to === focusId).map(edge => edge.from)),
    [focusId, visibleEdges],
  )

  const recomputeLines = useCallback(() => {
    const container = containerRef.current
    if (container === null) return
    const rect = container.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return

    const nextLines: MeasuredLine[] = []
    for (const edge of visibleEdges) {
      const fromEl = nodeRefs.current.get(edge.from)
      const toEl = nodeRefs.current.get(edge.to)
      if (fromEl === undefined || toEl === undefined) continue

      const fr = fromEl.getBoundingClientRect()
      const tr = toEl.getBoundingClientRect()
      const fx = fr.left - rect.left + fr.width / 2
      const fyCenter = fr.top - rect.top + fr.height / 2
      const tx = tr.left - rect.left + tr.width / 2
      const tyCenter = tr.top - rect.top + tr.height / 2

      const sameRow = Math.abs(fyCenter - tyCenter) < 28
      let d = ''

      if (sameRow) {
        const yBot1 = fr.bottom - rect.top
        const yBot2 = tr.bottom - rect.top
        const dip = 16
        d = `M ${fx} ${yBot1} C ${fx} ${yBot1 + dip}, ${tx} ${yBot2 + dip}, ${tx} ${yBot2}`
      } else {
        const downward = tyCenter > fyCenter
        const y1 = downward ? fr.bottom - rect.top : fr.top - rect.top
        const y2 = downward ? tr.top - rect.top : tr.bottom - rect.top
        const dy = Math.max(24, Math.abs(y2 - y1) * 0.45)
        const cy1 = downward ? y1 + dy : y1 - dy
        const cy2 = downward ? y2 - dy : y2 + dy
        d = `M ${fx} ${y1} C ${fx} ${cy1}, ${tx} ${cy2}, ${tx} ${y2}`
      }

      nextLines.push({
        key: `${edge.from}->${edge.to}`,
        from: edge.from,
        to: edge.to,
        label: edge.label,
        kind: edge.kind,
        d,
      })
    }

    setSvgSize({ w: Math.ceil(rect.width), h: Math.ceil(rect.height) })
    setLines(nextLines)
  }, [visibleEdges])

  useEffect(() => {
    recomputeLines()
    const container = containerRef.current
    if (container === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      recomputeLines()
    })
    observer.observe(container)
    return () => { observer.disconnect() }
  }, [recomputeLines, showPlanned])

  const selectedModule = useMemo(
    () => (selectedNode !== undefined ? data.modules.find(mod => mod.id === selectedNode.moduleRef) : undefined),
    [data.modules, selectedNode],
  )
  const selectedLayer = useMemo(
    () => (selectedNode !== undefined ? data.layers.find(layer => layer.id === selectedNode.layerId) : undefined),
    [data.layers, selectedNode],
  )

  const passedRules = data.boundaryRules.filter(rule => rule.passed).length
  const totalViolations = data.boundaryRules.reduce((sum, rule) => sum + rule.violations.length, 0)
  const allRulesPassed = passedRules === data.boundaryRules.length

  const handleSelectNode = useCallback((nodeId: string) => {
    setHighlightedRuleId(null)
    setSelectedNodeId(nodeId)
  }, [])

  const handleHidePlanned = useCallback(() => {
    setShowPlanned(false)
    setSelectedNodeId(prev => {
      const target = allNodes.find(node => node.id === prev)
      return target?.status === 'planned' ? 'packages/contracts' : prev
    })
  }, [allNodes])

  return (
    <PortalShell
      actions={
        <>
          <PortalLink
            className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
            to={PORTAL_ROUTES.commandMechanism}
          >
            受控 Command 机制
          </PortalLink>
          <PortalLink
            className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
            to={PORTAL_ROUTES.operations}
          >
            Operation 目录
          </PortalLink>
        </>
      }
      allowExpand
      meta={meta}
      sourceLabel="docs/ARCHITECTURE.md"
      sourcePath="docs/ARCHITECTURE.md"
      viewId="architecture-layered"
    >
      {/* Top Governance & View Controls Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={allRulesPassed ? 'success' : 'destructive'}>
              {allRulesPassed ? (
                <ShieldCheckIcon aria-hidden="true" className="size-3.5" />
              ) : (
                <AlertTriangleIcon aria-hidden="true" className="size-3.5" />
              )}
              {passedRules}/{data.boundaryRules.length} 条架构依赖护栏通过 · {totalViolations} 违规
            </Badge>
            <Badge variant="outline">{data.stats.workspaceCount} 工作区包</Badge>
            <Badge variant="outline">{formatNumber(data.stats.totalSourceFiles)} 源码文件</Badge>
            <Badge variant="outline">{data.stats.operationCount} 项 Operations</Badge>
            <Badge variant="outline">
              FHIR R5 {data.stats.fhirVersion}（{data.stats.fhirResourceCount} 资源）
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            默认仅显示当前分支已实现分层；悬停或点击剖面任意模块即时点亮跨层依赖穿越线（蓝 = 依赖上游，绿 = 被上层消费，虚线黄 = Planned 叠加）。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            aria-label="穿越线显示模式"
            onValueChange={value => {
              if (value === 'focus' || value === 'all') setEdgeMode(value)
            }}
            value={edgeMode}
          >
            <SegmentedControlItem value="focus">聚焦选中链路</SegmentedControlItem>
            <SegmentedControlItem value="all">显示全部穿越线</SegmentedControlItem>
          </SegmentedControl>

          <div aria-label="架构范围切换" className="inline-flex items-center gap-1.5" role="group">
            <Button
              aria-pressed={!showPlanned}
              onClick={handleHidePlanned}
              size="sm"
              type="button"
              variant={!showPlanned ? 'default' : 'outline'}
            >
              仅当前已实现
            </Button>
            <Button
              aria-pressed={showPlanned}
              onClick={() => { setShowPlanned(true) }}
              size="sm"
              type="button"
              variant={showPlanned ? 'default' : 'outline'}
            >
              <SparklesIcon aria-hidden="true" className="size-3.5" />
              叠加路线图（Planned）
            </Button>
          </div>
        </div>
      </div>

      {/* Main 2-Column Layout: Left 5-Layer Cross-Section + Right Inspector & Boundary Rules */}
      <div className="grid gap-4 lg:grid-cols-12">
        <div className="lg:col-span-8">
          <div className="rounded-xl border border-border bg-card p-4 shadow-xs">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                <LayersIcon aria-hidden="true" className="size-4 text-info" />
                ClinMesh 五层建筑剖面图（自上而下抽象分层）
              </div>
              <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
                <span className="inline-flex items-center gap-1">
                  <span className="inline-block h-2 w-4 rounded-xs bg-info" />
                  当前节点依赖（上游）
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="inline-block h-2 w-4 rounded-xs bg-success" />
                  消费当前节点（下游）
                </span>
                {showPlanned ? (
                  <span className="inline-flex items-center gap-1 text-warning">
                    <span className="inline-block h-0.5 w-4 border-t-2 border-dashed border-warning" />
                    规划边界（Planned）
                  </span>
                ) : null}
              </div>
            </div>

            {highlightedRule !== null ? (
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-success/40 bg-success/10 px-3 py-2 text-xs">
                <span className="text-foreground">
                  <strong>正在高亮护栏覆盖范围：</strong>
                  {highlightedRule.title}（{highlightedRule.shortRule}）
                </span>
                <Button
                  onClick={() => { setHighlightedRuleId(null) }}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  清除规则高亮
                </Button>
              </div>
            ) : null}

            <div className="relative space-y-3" ref={containerRef}>
              {/* Dynamic SVG Dependency Crossing Lines Overlay */}
              {svgSize.w > 0 && svgSize.h > 0 ? (
                <svg
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 z-10 overflow-visible"
                  height={svgSize.h}
                  width={svgSize.w}
                >
                  <defs>
                    <marker id="arch-layered-arrow-info" markerHeight="6" markerWidth="6" orient="auto" refX="5" refY="3">
                      <path d="M 0 0 L 6 3 L 0 6 z" fill="var(--info)" />
                    </marker>
                    <marker id="arch-layered-arrow-success" markerHeight="6" markerWidth="6" orient="auto" refX="5" refY="3">
                      <path d="M 0 0 L 6 3 L 0 6 z" fill="var(--success)" />
                    </marker>
                    <marker id="arch-layered-arrow-warning" markerHeight="6" markerWidth="6" orient="auto" refX="5" refY="3">
                      <path d="M 0 0 L 6 3 L 0 6 z" fill="var(--warning)" />
                    </marker>
                    <marker id="arch-layered-arrow-muted" markerHeight="5" markerWidth="5" orient="auto" refX="4" refY="2.5">
                      <path d="M 0 0 L 5 2.5 L 0 5 z" fill="var(--border)" />
                    </marker>
                  </defs>

                  {/* Background non-active edges (only in 'all' mode) */}
                  {edgeMode === 'all'
                    ? lines.map(line => {
                        if (line.from === focusId || line.to === focusId) return null
                        return (
                          <path
                            d={line.d}
                            fill="none"
                            key={line.key}
                            markerEnd="url(#arch-layered-arrow-muted)"
                            opacity={0.32}
                            stroke={line.kind === 'planned' ? 'var(--warning)' : 'var(--border)'}
                            strokeDasharray={line.kind === 'planned' ? '4 4' : undefined}
                            strokeWidth={1.1}
                          />
                        )
                      })
                    : null}

                  {/* Active focused crossing lines on top */}
                  {lines.map(line => {
                    const isOutgoing = line.from === focusId
                    const isIncoming = line.to === focusId
                    if (!isOutgoing && !isIncoming) return null
                    const stroke =
                      line.kind === 'planned'
                        ? 'var(--warning)'
                        : isOutgoing
                          ? 'var(--info)'
                          : 'var(--success)'
                    const marker =
                      line.kind === 'planned'
                        ? 'url(#arch-layered-arrow-warning)'
                        : isOutgoing
                          ? 'url(#arch-layered-arrow-info)'
                          : 'url(#arch-layered-arrow-success)'
                    return (
                      <path
                        d={line.d}
                        fill="none"
                        key={`active-${line.key}`}
                        markerEnd={marker}
                        opacity={0.92}
                        stroke={stroke}
                        strokeDasharray={line.kind === 'planned' ? '5 4' : undefined}
                        strokeWidth={2.2}
                      />
                    )
                  })}
                </svg>
              ) : null}

              {/* 5 Stacked Architectural Strata */}
              {data.layers.map(layer => {
                const layerNodes = visibleNodes.filter(node => node.layerId === layer.id)
                return (
                  <div
                    aria-label={`${layer.id} ${layer.title}`}
                    className="relative grid grid-cols-1 gap-2.5 rounded-xl border border-border/80 bg-muted/25 p-3 pb-4 sm:grid-cols-[132px_1fr]"
                    key={layer.id}
                    role="group"
                  >
                    <div className="flex flex-col justify-center border-b border-border/60 pb-2 sm:border-r sm:border-b-0 sm:pr-2.5 sm:pb-0">
                      <div className="flex items-center gap-1.5">
                        <span className="rounded bg-primary/10 px-1.5 py-0.5 font-mono text-[11px] font-bold text-foreground">
                          {layer.id}
                        </span>
                        <span className="text-xs font-semibold text-foreground">{layer.title}</span>
                      </div>
                      <p className="mt-1 text-[11px] leading-snug text-muted-foreground">{layer.subtitle}</p>
                    </div>

                    <div className="relative z-20 grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-4">
                      {layerNodes.map(node => {
                        const isSelected = node.id === activeSelectedId
                        const isFocus = node.id === focusId
                        const isUp = focusUpstreamIds.has(node.id)
                        const isDown = focusDownstreamIds.has(node.id)
                        const inRule =
                          highlightedRule !== null
                          && (highlightedRule.governedModules.includes(node.id)
                            || highlightedRule.governedModules.includes(node.moduleRef))
                        const dimmed =
                          highlightedRule !== null
                            ? !inRule
                            : !isFocus && !isUp && !isDown

                        return (
                          <button
                            aria-pressed={isSelected}
                            className={`group flex min-w-0 cursor-pointer flex-col justify-between rounded-lg border px-2.5 py-2 text-left transition-all ${
                              node.status === 'planned'
                                ? 'border-dashed border-warning/70 bg-warning/8'
                                : 'bg-card'
                            } ${
                              isSelected
                                ? 'border-info ring-2 ring-info/30'
                                : inRule
                                  ? 'border-success ring-2 ring-success/25'
                                  : isUp
                                    ? 'border-info/70 bg-info/6'
                                    : isDown
                                      ? 'border-success/70 bg-success/6'
                                      : 'border-border hover:border-info/60'
                            } ${dimmed ? 'opacity-45 hover:opacity-100' : 'opacity-100'}`}
                            data-arch-node={node.id}
                            key={node.id}
                            onClick={() => { handleSelectNode(node.id) }}
                            onMouseEnter={() => { setHoveredNodeId(node.id) }}
                            onMouseLeave={() => { setHoveredNodeId(null) }}
                            ref={el => {
                              if (el !== null) nodeRefs.current.set(node.id, el)
                              else nodeRefs.current.delete(node.id)
                            }}
                            type="button"
                          >
                            <div className="flex items-center justify-between gap-1">
                              <span
                                className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                  node.status === 'planned'
                                    ? 'bg-warning/20 text-warning'
                                    : isUp
                                      ? 'bg-info/15 text-info'
                                      : isDown
                                        ? 'bg-success/15 text-success'
                                        : 'bg-muted text-muted-foreground'
                                }`}
                              >
                                {isUp ? '上游依赖' : isDown ? '下游消费' : node.badge}
                              </span>
                            </div>
                            <span className="mt-1.5 break-all font-mono text-[11px] font-semibold leading-tight text-foreground">
                              {node.title}
                            </span>
                            <span className="mt-1 line-clamp-2 text-[10px] leading-snug text-muted-foreground">
                              {node.subtitle}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </div>

        {selectedNode !== undefined ? (
          <ArchitectureInspectorSidebar
            boundaryRules={data.boundaryRules}
            handlerOwnerCounts={data.handlerOwnerCounts}
            highlightedRuleId={highlightedRuleId}
            meta={meta}
            onSelectNode={handleSelectNode}
            onToggleHighlightRule={ruleId => {
              setHighlightedRuleId(prev => (prev === ruleId ? null : ruleId))
            }}
            selectedLayer={selectedLayer}
            selectedModule={selectedModule}
            selectedNode={selectedNode}
            visibleEdges={visibleEdges}
          />
        ) : null}
      </div>
    </PortalShell>
  )
}
