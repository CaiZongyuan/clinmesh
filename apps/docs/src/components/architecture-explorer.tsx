import { useMemo, useState } from 'react'
import { BrowserOnly, Link } from '@rspress/core/runtime'
import { Background, Controls, MarkerType, ReactFlow, type Edge, type Node } from '@xyflow/react'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { SourceLink, type PortalBuildMeta } from './source-link.tsx'

export interface ArchitectureModuleNode {
  readonly id: string
  readonly name: string
  readonly kind: 'app' | 'package' | 'store' | 'external' | 'planned'
  readonly layer: 'client' | 'server' | 'shared' | 'data' | 'planned'
  readonly status: 'implemented' | 'planned'
  readonly summary: string
  readonly packagePath?: string
  readonly docRoute?: string
  readonly dependencies: readonly string[]
  readonly handlerOwners?: readonly string[]
  readonly operationCount?: number
}

export interface ArchitectureProjection {
  readonly modules: readonly ArchitectureModuleNode[]
  readonly edges: readonly {
    readonly from: string
    readonly to: string
    readonly label: string
    readonly status: 'implemented' | 'planned'
  }[]
  readonly handlerOwnerCounts: readonly {
    readonly owner: string
    readonly count: number
  }[]
}

const LAYER_X: Record<ArchitectureModuleNode['layer'], number> = {
  client: 40,
  shared: 320,
  server: 600,
  data: 880,
  planned: 320,
}

const KIND_LABELS: Record<ArchitectureModuleNode['kind'], string> = {
  app: '应用入口',
  package: '共享包',
  store: '存储与参考库',
  external: '仿真外围 / 协议',
  planned: '路线图规划',
}

function ArchitectureGraph({
  modules,
  edges,
  selectedId,
  onSelect,
}: {
  modules: readonly ArchitectureModuleNode[]
  edges: ArchitectureProjection['edges']
  selectedId: string
  onSelect: (id: string) => void
}): React.JSX.Element {
  const { flowNodes, flowEdges } = useMemo(() => {
    const laneCounters = new Map<ArchitectureModuleNode['layer'], number>()
    const nodes: Node[] = modules.map(mod => {
      const rowIndex = laneCounters.get(mod.layer) ?? 0
      laneCounters.set(mod.layer, rowIndex + 1)
      const isSelected = mod.id === selectedId
      const x = mod.layer === 'planned' ? 40 + rowIndex * 240 : LAYER_X[mod.layer]
      const y = mod.layer === 'planned' ? 470 : 30 + rowIndex * 105
      return {
        id: mod.id,
        position: { x, y },
        data: {
          label: (
            <div className="min-w-[180px] text-left">
              <div className="flex items-center justify-between gap-1">
                <span className="text-xs font-semibold text-foreground">{mod.name}</span>
                <span className="rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
                  {mod.status === 'planned' ? '规划中' : KIND_LABELS[mod.kind]}
                </span>
              </div>
              <div className="mt-1 line-clamp-2 text-[11px] text-muted-foreground">{mod.summary}</div>
            </div>
          ),
        },
        style: {
          border: isSelected
            ? '2px solid var(--info)'
            : mod.status === 'planned'
              ? '1px dashed var(--warning)'
              : '1px solid var(--border)',
          borderRadius: '8px',
          background: 'var(--card)',
          padding: '8px 10px',
          width: 220,
        },
      }
    })

    const visibleIds = new Set(modules.map(m => m.id))
    const rfEdges: Edge[] = edges
      .filter(edge => visibleIds.has(edge.from) && visibleIds.has(edge.to))
      .map((edge, idx) => ({
        id: `arch-e-${idx}-${edge.from}-${edge.to}`,
        source: edge.from,
        target: edge.to,
        label: edge.label,
        animated: edge.status === 'planned',
        style: {
          stroke: edge.status === 'planned' ? 'var(--warning)' : 'var(--info)',
          strokeDasharray: edge.status === 'planned' ? '5 4' : undefined,
        },
        labelStyle: { fontSize: 10, fill: 'var(--muted-foreground)' },
        markerEnd: { type: MarkerType.ArrowClosed, color: edge.status === 'planned' ? 'var(--warning)' : 'var(--info)' },
      }))

    return { flowNodes: nodes, flowEdges: rfEdges }
  }, [edges, modules, selectedId])

  return (
    <div className="h-[560px] w-full rounded-lg border border-border bg-background">
      <ReactFlow
        edges={flowEdges}
        fitView
        nodes={flowNodes}
        onNodeClick={(_event, node) => { onSelect(node.id) }}
        proOptions={{ hideAttribution: true }}
      >
        <Background gap={18} size={1} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  )
}

export function ArchitectureExplorer({
  projection,
  meta,
}: {
  projection: ArchitectureProjection
  meta: PortalBuildMeta
}): React.JSX.Element {
  const [viewMode, setViewMode] = useState<'implemented' | 'all'>('implemented')
  const visibleModules = useMemo(
    () => (viewMode === 'implemented' ? projection.modules.filter(m => m.status === 'implemented') : projection.modules),
    [projection.modules, viewMode],
  )
  const [selectedId, setSelectedId] = useState<string>(visibleModules[0]?.id ?? 'apps/server')
  const selected = visibleModules.find(m => m.id === selectedId) ?? visibleModules[0]

  return (
    <div className="clinmesh-portal-stage space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge>C4 Context + Container / 模块视图</Badge>
            <Badge variant="outline">派生自真实 workspace package.json 与 Operation Catalog</Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            默认仅显示当前分支已实现的模块与依赖边；可切换叠加路线图规划节点（虚线标注，与现状严格区分）。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            onClick={() => { setViewMode('implemented') }}
            size="sm"
            type="button"
            variant={viewMode === 'implemented' ? 'default' : 'outline'}
          >
            仅当前已实现
          </Button>
          <Button
            onClick={() => { setViewMode('all') }}
            size="sm"
            type="button"
            variant={viewMode === 'all' ? 'default' : 'outline'}
          >
            叠加路线图（Planned）
          </Button>
        </div>
      </div>

      <BrowserOnly fallback={<div className="rounded-lg border border-border bg-muted/40 p-6 text-sm text-muted-foreground">正在加载交互式架构图（下方提供完整可访问模块表）…</div>}>
        {() => (
          <ArchitectureGraph
            edges={projection.edges}
            modules={visibleModules}
            onSelect={setSelectedId}
            selectedId={selected?.id ?? ''}
          />
        )}
      </BrowserOnly>

      {selected === undefined ? null : (
        <Card>
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle className="text-base">{selected.name}</CardTitle>
                <Badge variant={selected.status === 'planned' ? 'outline' : 'secondary'}>
                  {selected.status === 'planned' ? '规划中（Planned）' : '已实现'}
                </Badge>
                <Badge variant="outline">{KIND_LABELS[selected.kind]}</Badge>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {selected.docRoute === undefined ? null : (
                  <Link className="text-xs font-medium text-info underline" to={selected.docRoute}>阅读合同文档</Link>
                )}
                {selected.packagePath === undefined ? null : (
                  <SourceLink meta={meta} path={selected.packagePath} />
                )}
              </div>
            </div>
            <CardDescription>{selected.summary}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <div>
              <div className="text-xs font-semibold text-foreground">直接依赖（派生自包清单 / 架构拓扑）</div>
              {selected.dependencies.length === 0 ? (
                <p className="mt-1 text-xs text-muted-foreground">无仓内上游包依赖（基础层或独立边界）</p>
              ) : (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {selected.dependencies.map(dep => (
                    <Button
                      key={dep}
                      onClick={() => {
                        const match = visibleModules.find(m => m.id === dep || m.name === dep)
                        if (match !== undefined) setSelectedId(match.id)
                      }}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      {dep}
                    </Button>
                  ))}
                </div>
              )}
            </div>
            <div>
              <div className="text-xs font-semibold text-foreground">业务处理归属（Handler Owners）</div>
              {selected.handlerOwners !== undefined && selected.handlerOwners.length > 0 ? (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {selected.handlerOwners.map(owner => (
                    <Badge key={owner} variant="secondary">{owner}</Badge>
                  ))}
                </div>
              ) : (
                <p className="mt-1 text-xs text-muted-foreground">
                  {selected.operationCount !== undefined
                    ? `共声明 ${selected.operationCount} 个权威 Operation 契约`
                    : '该节点不直接承载服务端业务 Handler'}
                </p>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Accessible text-equivalent module table */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">架构模块目录（图形文字等价视图，支持键盘切换）</CardTitle>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-border text-muted-foreground">
                <th className="py-2 pr-3 font-medium">模块</th>
                <th className="py-2 pr-3 font-medium">分类</th>
                <th className="py-2 pr-3 font-medium">状态</th>
                <th className="py-2 pr-3 font-medium">职责</th>
                <th className="py-2 font-medium">源码</th>
              </tr>
            </thead>
            <tbody>
              {visibleModules.map(mod => (
                <tr
                  className={`border-b border-border/60 ${selected?.id === mod.id ? 'bg-accent/40' : ''}`}
                  key={mod.id}
                >
                  <td className="py-2 pr-3">
                    <button
                      className="font-mono font-medium text-info hover:underline"
                      onClick={() => { setSelectedId(mod.id) }}
                      type="button"
                    >
                      {mod.name}
                    </button>
                  </td>
                  <td className="py-2 pr-3 text-muted-foreground">{KIND_LABELS[mod.kind]}</td>
                  <td className="py-2 pr-3">
                    <Badge variant={mod.status === 'planned' ? 'outline' : 'secondary'}>
                      {mod.status === 'planned' ? 'Planned' : '已实现'}
                    </Badge>
                  </td>
                  <td className="py-2 pr-3 text-foreground">{mod.summary}</td>
                  <td className="py-2">
                    {mod.packagePath === undefined ? <span className="text-muted-foreground">—</span> : <SourceLink label="查看" meta={meta} path={mod.packagePath} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </CardContent>
      </Card>

      {/* Handler Owner breakdown */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">后端 Operation Catalog 归属统计（自动派生自 packages/contracts/src/his-operations.ts）</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
            {projection.handlerOwnerCounts.map(item => (
              <div className="rounded-md border border-border bg-muted/40 px-3 py-2" key={item.owner}>
                <div className="truncate font-mono text-xs text-muted-foreground">{item.owner}</div>
                <div className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">{item.count}</div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
