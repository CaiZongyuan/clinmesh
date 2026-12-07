import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { GitBranchIcon } from 'lucide-react'
import { useState } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

export interface LineageNodeItem {
  readonly id: string
  readonly label: string
  readonly stage: 'upstream' | 'current' | 'downstream'
  readonly subtitle: string
}

export interface AssetLineageSvgProps {
  readonly locale: WorkspaceLocale
  readonly datasetKey: string
  readonly datasetTitle: string
  readonly nature: string
  readonly upstream: readonly string[]
  readonly downstream: readonly string[]
}

function formatLineageLabel(raw: string, zh: boolean): { readonly title: string; readonly sub: string } {
  const clean = raw.trim()
  if (clean.includes('nhanes')) {
    return { title: zh ? 'CDC NHANES 公开队列源' : 'CDC NHANES Public Survey', sub: clean }
  }
  if (clean.includes('uci')) {
    return { title: zh ? 'UCI 心脏病公开数据' : 'UCI Heart Open Dataset', sub: clean }
  }
  if (clean.includes('his') || clean.includes('fhir')) {
    return { title: zh ? '本院 HIS / FHIR 临床主库' : 'Hospital HIS / FHIR Store', sub: clean }
  }
  if (clean.includes('research') || clean.includes('study')) {
    return { title: zh ? '科研课题与双层质控工作台' : 'Research Studies & QC', sub: clean }
  }
  if (clean.includes('export') || clean.includes('record')) {
    return { title: zh ? '脱敏导出与跨 Epoch 归档' : 'De-identified Exports', sub: clean }
  }
  if (clean.includes('explorer') || clean.includes('analytics')) {
    return { title: zh ? '多引擎数据探索与 Table 1' : 'Explorer & Table 1', sub: clean }
  }
  return { title: clean, sub: zh ? '受控数据资产节点' : 'Governed Asset Node' }
}

/**
 * Databricks Unity Catalog–inspired SVG Data Lineage DAG.
 * Uses only semantic CSS variables (no hardcoded hex colors).
 */
export function AssetLineageSvg({
  locale,
  datasetKey,
  datasetTitle,
  nature,
  upstream,
  downstream,
}: AssetLineageSvgProps): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const effectiveUpstream = upstream.length > 0
    ? upstream
    : [nature === 'observed' ? 'open-dataset-ingestion-recipe' : 'his-fhir-clinical-projection']
  const effectiveDownstream = downstream.length > 0
    ? downstream
    : ['analytics-explorer-table1', 'research-study-protocol', 'deidentified-export-bundle']

  const nodes: LineageNodeItem[] = [
    ...effectiveUpstream.slice(0, 4).map((raw, idx) => {
      const info = formatLineageLabel(raw, zh)
      return { id: `up-${idx}`, label: info.title, stage: 'upstream' as const, subtitle: info.sub }
    }),
    {
      id: 'current',
      label: datasetTitle,
      stage: 'current',
      subtitle: datasetKey,
    },
    ...effectiveDownstream.slice(0, 4).map((raw, idx) => {
      const info = formatLineageLabel(raw, zh)
      return { id: `down-${idx}`, label: info.title, stage: 'downstream' as const, subtitle: info.sub }
    }),
  ]

  const [selectedId, setSelectedId] = useState<string>('current')
  const selectedNode = nodes.find(n => n.id === selectedId) ?? nodes.find(n => n.id === 'current')!

  const upNodes = nodes.filter(n => n.stage === 'upstream')
  const downNodes = nodes.filter(n => n.stage === 'downstream')
  const maxRows = Math.max(upNodes.length, downNodes.length, 1)
  const svgHeight = Math.max(176, maxRows * 68 + 24)
  const centerY = svgHeight / 2

  const yForIndex = (idx: number, count: number): number => {
    if (count === 1) return centerY
    const pad = 42
    const span = svgHeight - pad * 2
    return pad + (idx / (count - 1)) * span
  }

  const nodeW = 200
  const nodeH = 44
  const colX = { upstream: 20, current: 300, downstream: 580 }

  return (
    <div className="flex flex-col gap-3" data-testid="asset-lineage-graph">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <GitBranchIcon aria-hidden="true" className="size-3.5 text-info" />
          <span>{zh ? '端到端数据血缘图谱（上游采集 → 当前资产 → 下游研究与导出）' : 'End-to-End Asset Lineage Graph'}</span>
        </div>
        <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
          <span>{zh ? `上游 ${upNodes.length} 项` : `${upNodes.length} upstream`}</span>
          <span>·</span>
          <span>{zh ? `下游 ${downNodes.length} 项` : `${downNodes.length} downstream`}</span>
        </div>
      </div>

      <div className="overflow-x-auto rounded-lg border border-border bg-muted/20 p-3">
        <svg
          aria-label={zh ? `${datasetTitle} 数据血缘关系图` : `${datasetTitle} data lineage graph`}
          className="h-auto min-w-[680px] w-full"
          role="img"
          viewBox={`0 0 800 ${svgHeight}`}
        >
          <defs>
            <marker
              id="lineage-arrow"
              markerHeight="7"
              markerWidth="7"
              orient="auto"
              refX="6"
              refY="3.5"
            >
              <polygon fill="var(--muted-foreground)" points="0 0, 7 3.5, 0 7" />
            </marker>
          </defs>

          {/* Column Headers */}
          <text fill="var(--muted-foreground)" fontSize="10" fontWeight="600" x={colX.upstream + 4} y={14}>
            {zh ? '上游数据源 / 配方' : 'UPSTREAM SOURCES'}
          </text>
          <text fill="var(--primary)" fontSize="10" fontWeight="600" x={colX.current + 4} y={14}>
            {zh ? '当前受控数据资产' : 'SELECTED ASSET'}
          </text>
          <text fill="var(--muted-foreground)" fontSize="10" fontWeight="600" x={colX.downstream + 4} y={14}>
            {zh ? '下游课题 / 探索 / 导出' : 'DOWNSTREAM CONSUMERS'}
          </text>

          {/* Upstream -> Current Bezier Paths */}
          {upNodes.map((node, idx) => {
            const sy = yForIndex(idx, upNodes.length)
            const sx = colX.upstream + nodeW
            const tx = colX.current - 4
            const mx = (sx + tx) / 2
            return (
              <path
                d={`M ${sx} ${sy} C ${mx} ${sy}, ${mx} ${centerY}, ${tx} ${centerY}`}
                fill="none"
                key={`edge-${node.id}`}
                markerEnd="url(#lineage-arrow)"
                stroke="var(--border)"
                strokeWidth="1.75"
              />
            )
          })}

          {/* Current -> Downstream Bezier Paths */}
          {downNodes.map((node, idx) => {
            const ty = yForIndex(idx, downNodes.length)
            const sx = colX.current + nodeW
            const tx = colX.downstream - 4
            const mx = (sx + tx) / 2
            return (
              <path
                d={`M ${sx} ${centerY} C ${mx} ${centerY}, ${mx} ${ty}, ${tx} ${ty}`}
                fill="none"
                key={`edge-${node.id}`}
                markerEnd="url(#lineage-arrow)"
                stroke="var(--primary)"
                strokeOpacity="0.55"
                strokeWidth="1.75"
              />
            )
          })}

          {/* Upstream Nodes */}
          {upNodes.map((node, idx) => {
            const cy = yForIndex(idx, upNodes.length)
            const active = node.id === selectedId
            return (
              <g
                className="cursor-pointer"
                key={node.id}
                onClick={() => setSelectedId(node.id)}
              >
                <rect
                  fill="var(--card)"
                  height={nodeH}
                  rx="8"
                  stroke={active ? 'var(--primary)' : 'var(--border)'}
                  strokeWidth={active ? '2' : '1'}
                  width={nodeW}
                  x={colX.upstream}
                  y={cy - nodeH / 2}
                />
                <text fill="var(--foreground)" fontSize="11" fontWeight="600" x={colX.upstream + 12} y={cy - 4}>
                  {node.label.length > 20 ? `${node.label.slice(0, 19)}…` : node.label}
                </text>
                <text fill="var(--muted-foreground)" fontSize="9.5" x={colX.upstream + 12} y={cy + 12}>
                  {node.subtitle.length > 26 ? `${node.subtitle.slice(0, 25)}…` : node.subtitle}
                </text>
              </g>
            )
          })}

          {/* Center Current Asset Node */}
          <g className="cursor-pointer" onClick={() => setSelectedId('current')}>
            <rect
              fill="var(--card)"
              height={nodeH + 10}
              rx="10"
              stroke="var(--primary)"
              strokeWidth="2.2"
              width={nodeW}
              x={colX.current}
              y={centerY - (nodeH + 10) / 2}
            />
            <rect
              fill="var(--primary)"
              height={nodeH + 10}
              rx="2"
              width="5"
              x={colX.current}
              y={centerY - (nodeH + 10) / 2}
            />
            <text fill="var(--foreground)" fontSize="11.5" fontWeight="700" x={colX.current + 14} y={centerY - 4}>
              {datasetTitle.length > 18 ? `${datasetTitle.slice(0, 17)}…` : datasetTitle}
            </text>
            <text fill="var(--muted-foreground)" fontSize="9.5" x={colX.current + 14} y={centerY + 13}>
              {datasetKey.length > 25 ? `${datasetKey.slice(0, 24)}…` : datasetKey}
            </text>
          </g>

          {/* Downstream Nodes */}
          {downNodes.map((node, idx) => {
            const cy = yForIndex(idx, downNodes.length)
            const active = node.id === selectedId
            return (
              <g
                className="cursor-pointer"
                key={node.id}
                onClick={() => setSelectedId(node.id)}
              >
                <rect
                  fill="var(--card)"
                  height={nodeH}
                  rx="8"
                  stroke={active ? 'var(--primary)' : 'var(--border)'}
                  strokeWidth={active ? '2' : '1'}
                  width={nodeW}
                  x={colX.downstream}
                  y={cy - nodeH / 2}
                />
                <text fill="var(--foreground)" fontSize="11" fontWeight="600" x={colX.downstream + 12} y={cy - 4}>
                  {node.label.length > 20 ? `${node.label.slice(0, 19)}…` : node.label}
                </text>
                <text fill="var(--muted-foreground)" fontSize="9.5" x={colX.downstream + 12} y={cy + 12}>
                  {node.subtitle.length > 26 ? `${node.subtitle.slice(0, 25)}…` : node.subtitle}
                </text>
              </g>
            )
          })}
        </svg>
      </div>

      {/* Interactive Node Detail Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={selectedNode.stage === 'current' ? 'default' : 'outline'}>
            {selectedNode.stage === 'upstream'
              ? (zh ? '上游来源' : 'Upstream')
              : selectedNode.stage === 'current'
                ? (zh ? '当前资产' : 'Current Asset')
                : (zh ? '下游消费' : 'Downstream')}
          </Badge>
          <span className="font-medium text-foreground">{selectedNode.label}</span>
          <span className="font-mono text-[11px] text-muted-foreground">{selectedNode.subtitle}</span>
        </div>
        <div className="flex flex-wrap gap-1">
          {nodes.map(node => (
            <Button
              key={node.id}
              onClick={() => setSelectedId(node.id)}
              size="xs"
              type="button"
              variant={node.id === selectedId ? 'secondary' : 'ghost'}
            >
              {node.label.slice(0, 10)}
            </Button>
          ))}
        </div>
      </div>
    </div>
  )
}
