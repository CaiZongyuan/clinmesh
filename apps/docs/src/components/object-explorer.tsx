import { useCallback, useMemo, useState } from 'react'
import { BrowserOnly, Link, useInRouterContext, useSearchParams } from '@rspress/core/runtime'
import { Background, Controls, MarkerType, ReactFlow, type Edge, type Node } from '@xyflow/react'
import type {
  ClinMeshBusinessObjectProjection,
  ClinMeshOntologyProjection,
  ObjectGraphEdge,
  ObjectGraphNode,
  ProjectedAction,
} from '@clinmesh/ontology/projection'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Input } from '@clinmesh/ui/components/input'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import ArrowRightIcon from 'kubai-icons-react/line/icons/arrow-right'
import ChevronRightIcon from 'kubai-icons-react/line/icons/chevron-right'
import ComponentIcon from 'kubai-icons-react/line/icons/component'
import DatabaseIcon from 'kubai-icons-react/line/icons/database'
import GitBranchIcon from 'kubai-icons-react/line/icons/git-branch'
import LayersIcon from 'kubai-icons-react/line/icons/layers'
import NetworkIcon from 'kubai-icons-react/line/icons/network'
import SearchIcon from 'kubai-icons-react/line/icons/search'
import ShieldCheckIcon from 'kubai-icons-react/line/icons/shield-check'
import SparklesIcon from 'kubai-icons-react/line/icons/sparkles'
import ZapIcon from 'kubai-icons-react/line/icons/zap'
import { SourceLink, type PortalBuildMeta } from './source-link.tsx'

type ContextFilter = 'all' | 'clinical-business' | 'simulation'
type GraphScope = 'ego' | 'full'

const CONTEXT_LABELS: Record<ClinMeshBusinessObjectProjection['context'], string> = {
  'clinical-business': '医院业务域',
  simulation: '仿真域',
  'shared-platform': '共享平台域',
}

const FHIR_OWNERSHIP_LABELS: Record<ClinMeshBusinessObjectProjection['fhirOwnership'], string> = {
  'fhir-native': 'FHIR R5 原生归属',
  'domain-projection': '领域表 + FHIR 投影',
  'domain-native': '领域原生（非 FHIR）',
}

const STATUS_LABELS: Record<ClinMeshBusinessObjectProjection['status'], string> = {
  implemented: '已实现',
  planned: '规划中',
  'needs-verification': '待核验',
}

function getRiskBadgeVariant(risk: 'read' | 'write' | 'high-risk-write'): 'info' | 'warning' | 'destructive' {
  if (risk === 'read') return 'info'
  if (risk === 'write') return 'warning'
  return 'destructive'
}

function PortalLink({
  to,
  className,
  children,
}: {
  to: string
  className?: string
  children: React.ReactNode
}): React.JSX.Element {
  const inRouter = typeof useInRouterContext === 'function' ? useInRouterContext() : false
  if (inRouter) {
    return (
      <Link className={className} to={to}>
        {children}
      </Link>
    )
  }
  return (
    <a className={className} href={to}>
      {children}
    </a>
  )
}

function findObjectByParam(
  objects: readonly ClinMeshBusinessObjectProjection[],
  rawParam: string | null,
): ClinMeshBusinessObjectProjection | undefined {
  if (rawParam === null || rawParam.trim() === '') return undefined
  const needle = rawParam.trim().toLowerCase()
  return objects.find(
    obj =>
      obj.id.toLowerCase() === needle
      || obj.name.toLowerCase() === needle
      || obj.alias.toLowerCase() === needle,
  )
}

function buildGraphLayout(
  allNodes: readonly ObjectGraphNode[],
  allEdges: readonly ObjectGraphEdge[],
  selectedId: string,
  graphScope: GraphScope,
): { flowNodes: Node[]; flowEdges: Edge[] } {
  const neighborIds = new Set<string>([selectedId])
  if (graphScope === 'ego') {
    for (const edge of allEdges) {
      if (edge.source === selectedId) neighborIds.add(edge.target)
      if (edge.target === selectedId) neighborIds.add(edge.source)
    }
  }

  const visibleNodes = graphScope === 'full'
    ? allNodes
    : allNodes.filter(node => neighborIds.has(node.id))
  const visibleIdSet = new Set(visibleNodes.map(n => n.id))
  const visibleEdges = allEdges.filter(edge => {
    if (!visibleIdSet.has(edge.source) || !visibleIdSet.has(edge.target)) return false
    if (graphScope === 'ego') {
      return edge.source === selectedId || edge.target === selectedId
    }
    return true
  })

  const positions = new Map<string, { x: number; y: number }>()
  if (graphScope === 'ego') {
    const others = visibleNodes.filter(n => n.id !== selectedId)
    const centerX = 360
    const centerY = Math.max(200, Math.ceil(others.length / 2) * 58)
    positions.set(selectedId, { x: centerX, y: centerY })
    const radiusX = others.length > 6 ? 320 : 280
    const radiusY = Math.max(170, others.length * 26)
    others.forEach((node, index) => {
      const angle = (2 * Math.PI * index) / Math.max(others.length, 1) - Math.PI / 2
      positions.set(node.id, {
        x: Math.round(centerX + Math.cos(angle) * radiusX),
        y: Math.round(centerY + Math.sin(angle) * radiusY),
      })
    })
  } else {
    const columns = 4
    visibleNodes.forEach((node, index) => {
      const col = index % columns
      const row = Math.floor(index / columns)
      positions.set(node.id, {
        x: 30 + col * 245,
        y: 30 + row * 125,
      })
    })
  }

  const flowNodes: Node[] = visibleNodes.map(node => {
    const isSelected = node.id === selectedId
    const pos = positions.get(node.id) ?? { x: 0, y: 0 }
    return {
      id: node.id,
      position: pos,
      data: {
        label: (
          <div className="min-w-[170px] text-left">
            <div className="flex items-center justify-between gap-1">
              <span className="text-xs font-semibold text-foreground">{node.name}</span>
              {node.fhirResourceType === undefined ? null : (
                <span className="rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                  {node.fhirResourceType}
                </span>
              )}
            </div>
            <div className="mt-0.5 truncate text-[11px] text-muted-foreground">{node.alias}</div>
            <div className="mt-1 flex items-center gap-2 text-[10px] text-muted-foreground">
              <span>{node.actionCount} 动作</span>
              <span>·</span>
              <span>{node.ruleCount} 规则</span>
            </div>
          </div>
        ),
      },
      style: {
        border: isSelected ? '2px solid var(--info)' : '1px solid var(--border)',
        borderRadius: '8px',
        background: isSelected ? 'var(--accent)' : 'var(--card)',
        padding: '8px 10px',
        width: 210,
      },
    }
  })

  const flowEdges: Edge[] = visibleEdges.map(edge => {
    const touchesSelected = edge.source === selectedId || edge.target === selectedId
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      label: edge.label,
      animated: touchesSelected && graphScope === 'ego',
      style: {
        stroke: touchesSelected ? 'var(--info)' : 'var(--border)',
        strokeWidth: touchesSelected ? 1.8 : 1.1,
      },
      labelStyle: { fontSize: 10, fill: 'var(--muted-foreground)' },
      markerEnd: {
        type: MarkerType.ArrowClosed,
        color: touchesSelected ? 'var(--info)' : 'var(--muted-foreground)',
      },
    }
  })

  return { flowNodes, flowEdges }
}

function ObjectRelationshipGraph({
  nodes,
  edges,
  selectedId,
  graphScope,
  onSelect,
}: {
  nodes: readonly ObjectGraphNode[]
  edges: readonly ObjectGraphEdge[]
  selectedId: string
  graphScope: GraphScope
  onSelect: (objectId: string) => void
}): React.JSX.Element {
  const { flowNodes, flowEdges } = useMemo(
    () => buildGraphLayout(nodes, edges, selectedId, graphScope),
    [edges, graphScope, nodes, selectedId],
  )

  return (
    <div className="h-[460px] w-full rounded-lg border border-border bg-background">
      <ReactFlow
        edges={flowEdges}
        fitView
        key={`${graphScope}:${selectedId}`}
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

function ObjectExplorerView({
  projection,
  meta,
  searchParams,
  setObjectParam,
}: {
  projection: ClinMeshOntologyProjection
  meta: PortalBuildMeta
  searchParams: URLSearchParams
  setObjectParam: (objectName: string) => void
}): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [contextFilter, setContextFilter] = useState<ContextFilter>('all')
  const [graphScope, setGraphScope] = useState<GraphScope>('ego')
  const [techTab, setTechTab] = useState('events')

  const defaultObject = projection.businessObjects[0]
  const paramObject = findObjectByParam(projection.businessObjects, searchParams.get('object'))
  const [localSelectedId, setLocalSelectedId] = useState<string>(paramObject?.id ?? defaultObject?.id ?? '')

  const activeSelectedId = paramObject?.id ?? localSelectedId

  const handleSelectObject = useCallback(
    (objectIdOrName: string) => {
      const target = findObjectByParam(projection.businessObjects, objectIdOrName)
      if (target === undefined) return
      setLocalSelectedId(target.id)
      setObjectParam(target.name)
    },
    [projection.businessObjects, setObjectParam],
  )

  const contextCounts = useMemo(() => {
    let clinical = 0
    let simulation = 0
    for (const obj of projection.businessObjects) {
      if (obj.context === 'clinical-business') clinical += 1
      else if (obj.context === 'simulation') simulation += 1
    }
    return { all: projection.businessObjects.length, clinical, simulation }
  }, [projection.businessObjects])

  const filteredObjects = useMemo(() => {
    const normalized = query.trim().toLowerCase()
    return projection.businessObjects.filter(obj => {
      if (contextFilter !== 'all' && obj.context !== contextFilter) return false
      if (normalized === '') return true
      const haystack = [
        obj.id,
        obj.name,
        obj.alias,
        obj.displayName,
        obj.description ?? '',
        obj.fhirResourceType ?? '',
        ...obj.tags,
      ]
        .join(' ')
        .toLowerCase()
      return haystack.includes(normalized)
    })
  }, [contextFilter, projection.businessObjects, query])

  const selected: ClinMeshBusinessObjectProjection | undefined = useMemo(() => {
    const direct = projection.businessObjects.find(obj => obj.id === activeSelectedId)
    if (direct !== undefined) return direct
    return filteredObjects[0] ?? projection.businessObjects[0]
  }, [activeSelectedId, filteredObjects, projection.businessObjects])

  const fixtureByOperationId = useMemo(() => {
    const map = new Map<string, string>()
    for (const fixture of projection.actionPlayground.fixtures) {
      if (!map.has(fixture.operationId)) {
        map.set(fixture.operationId, fixture.id)
      }
    }
    return map
  }, [projection.actionPlayground.fixtures])

  const resolveActionPlaygroundLink = (action: ProjectedAction): string => {
    if (action.operation !== undefined) {
      const fixtureId = fixtureByOperationId.get(action.operation.id)
      if (fixtureId !== undefined) {
        return `/ontology/actions?fixture=${encodeURIComponent(fixtureId)}`
      }
      return `/ontology/actions?operation=${encodeURIComponent(action.operation.id)}`
    }
    return '/ontology/actions'
  }

  return (
    <div className="clinmesh-portal-stage space-y-6">
      {/* Top toolbar: search, context filter & graph scope */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge>M1 业务对象中心视图</Badge>
              <Badge variant="outline">
                共 {projection.meta.counts.businessObjects} 个对象 · {projection.meta.counts.actions} 动作 · {projection.meta.counts.rules} 规则
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                onClick={() => { setGraphScope('ego') }}
                size="sm"
                type="button"
                variant={graphScope === 'ego' ? 'default' : 'outline'}
              >
                当前对象 1 跳关系
              </Button>
              <Button
                onClick={() => { setGraphScope('full') }}
                size="sm"
                type="button"
                variant={graphScope === 'full' ? 'default' : 'outline'}
              >
                全部 {projection.businessObjects.length} 对象全景图
              </Button>
            </div>
          </div>
          <CardDescription>
            支持 <code>?object=Encounter</code> URL 深链；默认仅展开当前选中对象及其 1 跳直接关联，避免大图堆叠，下方始终提供可键盘导航的对象列表。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative min-w-[240px] flex-1">
              <SearchIcon
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                aria-label="搜索业务对象"
                className="pl-8"
                onChange={event => { setQuery(event.target.value) }}
                placeholder="按中文名、英文名、ID、FHIR 资源或标签筛选…"
                type="search"
                value={query}
              />
            </div>
            <div aria-label="上下文域筛选" className="flex flex-wrap items-center gap-1.5" role="group">
              <Button
                onClick={() => { setContextFilter('all') }}
                size="sm"
                type="button"
                variant={contextFilter === 'all' ? 'default' : 'outline'}
              >
                全部（{contextCounts.all}）
              </Button>
              <Button
                onClick={() => { setContextFilter('clinical-business') }}
                size="sm"
                type="button"
                variant={contextFilter === 'clinical-business' ? 'default' : 'outline'}
              >
                医院业务域（{contextCounts.clinical}）
              </Button>
              <Button
                onClick={() => { setContextFilter('simulation') }}
                size="sm"
                type="button"
                variant={contextFilter === 'simulation' ? 'default' : 'outline'}
              >
                仿真域（{contextCounts.simulation}）
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Local / full React Flow relationship graph */}
      {selected === undefined ? null : (
        <BrowserOnly
          fallback={
            <div className="rounded-lg border border-border bg-muted/40 p-6 text-sm text-muted-foreground">
              正在加载业务对象关系图（下方提供完整可键盘导航的对象目录）…
            </div>
          }
        >
          {() => (
            <ObjectRelationshipGraph
              edges={projection.objectGraph.edges}
              graphScope={graphScope}
              nodes={projection.objectGraph.nodes}
              onSelect={handleSelectObject}
              selectedId={selected.id}
            />
          )}
        </BrowserOnly>
      )}

      {/* Accessible keyboard-navigable object selector list */}
      <Card>
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-1.5 text-sm">
              <NetworkIcon aria-hidden="true" className="size-4 text-info" />
              业务对象目录（图形文字等价视图 · 命中 {filteredObjects.length} / {projection.businessObjects.length}）
            </CardTitle>
            {query !== '' || contextFilter !== 'all' ? (
              <Button
                onClick={() => {
                  setQuery('')
                  setContextFilter('all')
                }}
                size="sm"
                type="button"
                variant="ghost"
              >
                清空筛选
              </Button>
            ) : null}
          </div>
        </CardHeader>
        <CardContent>
          {filteredObjects.length === 0 ? (
            <div className="rounded-md border border-border bg-muted/40 p-4 text-xs text-muted-foreground">
              当前筛选条件下暂无匹配的业务对象。门诊核心切片全部归属医院业务域，仿真运行与评测语义请参阅
              {' '}
              <PortalLink className="font-medium text-info underline" to="/docs/glossary-simulation">
                仿真与评测域词汇表
              </PortalLink>
              。
            </div>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {filteredObjects.map(obj => {
                const isSelected = selected?.id === obj.id
                return (
                  <button
                    aria-pressed={isSelected}
                    className={`rounded-lg border p-3 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
                      isSelected
                        ? 'border-info bg-accent/60'
                        : 'border-border bg-card hover:border-info/60 hover:bg-muted/40'
                    }`}
                    key={obj.id}
                    onClick={() => { handleSelectObject(obj.id) }}
                    type="button"
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate text-sm font-semibold text-foreground">{obj.name}</span>
                      {obj.fhirResourceType === undefined ? (
                        <Badge variant="outline">领域原生</Badge>
                      ) : (
                        <Badge variant="secondary">{obj.fhirResourceType}</Badge>
                      )}
                    </div>
                    <div className="mt-0.5 truncate text-xs text-muted-foreground">{obj.alias}</div>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                      <span className="font-mono">{obj.id}</span>
                      <span>·</span>
                      <span>{obj.actions.length} 动作</span>
                      <span>·</span>
                      <span>{obj.rules.length} 规则</span>
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Selected Business Object Progressive Disclosure Detail */}
      {selected === undefined ? null : (
        <section aria-label={`业务对象详情：${selected.name}`} className="space-y-5">
          {/* Header & lifecycle bar */}
          <Card>
            <CardHeader className="pb-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <CardTitle className="text-lg">
                      {selected.alias}
                      {' '}
                      <span className="font-mono text-base font-medium text-muted-foreground">
                        ({selected.name})
                      </span>
                    </CardTitle>
                    <Badge variant="outline">{selected.id}</Badge>
                    <Badge variant="secondary">{CONTEXT_LABELS[selected.context]}</Badge>
                    <Badge variant={selected.fhirOwnership === 'fhir-native' ? 'info' : 'outline'}>
                      {selected.fhirResourceType !== undefined
                        ? `FHIR R5 ${selected.fhirResourceType} · ${FHIR_OWNERSHIP_LABELS[selected.fhirOwnership]}`
                        : FHIR_OWNERSHIP_LABELS[selected.fhirOwnership]}
                    </Badge>
                    <Badge variant={selected.status === 'implemented' ? 'success' : 'warning'}>
                      {STATUS_LABELS[selected.status]}
                    </Badge>
                  </div>
                  {selected.description === undefined ? null : (
                    <CardDescription className="text-sm leading-relaxed text-foreground/85">
                      {selected.description}
                    </CardDescription>
                  )}
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              {/* Lifecycle transition strip */}
              {selected.lifecycle.length > 0 ? (
                <div className="space-y-1.5">
                  <div className="text-xs font-semibold text-foreground">生命周期状态流转（Lifecycle）</div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {selected.lifecycle.map((stage, idx) => (
                      <div className="inline-flex items-center gap-1.5" key={stage}>
                        <span className="rounded-md border border-border bg-muted/60 px-2.5 py-1 font-mono text-xs text-foreground">
                          {stage}
                        </span>
                        {idx < selected.lifecycle.length - 1 ? (
                          <ChevronRightIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Tags */}
              {selected.tags.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {selected.tags.map(tag => (
                    <Badge key={tag} variant="outline">#{tag}</Badge>
                  ))}
                </div>
              ) : null}

              {/* Locked commit SHA source anchors */}
              <div className="space-y-2 border-t border-border pt-3">
                <div className="text-xs font-semibold text-foreground">
                  权威文档、源码与合同测试锚点（锁定提交 <code>{meta.generatedAtRef}</code>）
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {selected.docRef === undefined ? null : (
                    <SourceLink
                      {...(selected.docRef.anchor !== undefined ? { anchor: selected.docRef.anchor } : {})}
                      label={selected.docRef.label ?? `合同文档: ${selected.docRef.path}`}
                      meta={meta}
                      path={selected.docRef.path}
                    />
                  )}
                  {selected.sourceRefs.map(ref => (
                    <SourceLink
                      {...(ref.anchor !== undefined ? { anchor: ref.anchor } : {})}
                      key={`${ref.path}:${ref.symbol ?? ref.anchor ?? ''}`}
                      label={ref.label ?? (ref.symbol !== undefined ? `${ref.path} (${ref.symbol})` : ref.path)}
                      meta={meta}
                      path={ref.path}
                    />
                  ))}
                  {selected.testRefs.map(testPath => (
                    <SourceLink
                      key={testPath}
                      label={`测试: ${testPath}`}
                      meta={meta}
                      path={testPath}
                    />
                  ))}
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Standard expanded section 1: Core Attributes, Value Objects, Invariants */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-1.5 text-sm">
                <LayersIcon aria-hidden="true" className="size-4 text-info" />
                核心属性、值对象与数据字典（{selected.attributes.length} 项属性）
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-border text-muted-foreground">
                      <th className="py-2 pr-3 font-medium">字段 / 中文名</th>
                      <th className="py-2 pr-3 font-medium">类型与约束</th>
                      <th className="py-2 font-medium">业务说明与值域 / 关联对象</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selected.attributes.map(attr => (
                      <tr className="border-b border-border/60 align-top" key={attr.name}>
                        <td className="py-2 pr-3">
                          <div className="font-mono font-medium text-foreground">{attr.name}</div>
                          <div className="text-muted-foreground">{attr.label}</div>
                        </td>
                        <td className="py-2 pr-3">
                          <div className="flex flex-wrap items-center gap-1">
                            <Badge variant="outline">{attr.type}</Badge>
                            {attr.required ? <Badge variant="secondary">必填</Badge> : null}
                            {attr.unique === true ? <Badge variant="info">唯一</Badge> : null}
                          </div>
                        </td>
                        <td className="space-y-1.5 py-2 text-foreground/90">
                          {attr.description === undefined ? null : <div>{attr.description}</div>}
                          {attr.targetObject === undefined ? null : (
                            <div>
                              指向对象：
                              <button
                                className="font-mono font-medium text-info hover:underline"
                                onClick={() => { handleSelectObject(attr.targetObject?.id ?? '') }}
                                type="button"
                              >
                                {attr.targetObject.displayName}
                              </button>
                            </div>
                          )}
                          {attr.enumValues !== undefined && attr.enumValues.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {attr.enumValues.map(val => (
                                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]" key={val}>
                                  {val}
                                </code>
                              ))}
                            </div>
                          ) : null}
                          {attr.dictionary === undefined ? null : (
                            <div className="rounded border border-border bg-muted/40 p-2">
                              <div className="font-medium text-foreground">
                                数据字典：{attr.dictionary.typeName}
                                {' '}
                                <code className="font-mono text-[11px] text-muted-foreground">
                                  ({attr.dictionary.dictionaryId}:{attr.dictionary.typeCode})
                                </code>
                              </div>
                              <div className="mt-1 flex flex-wrap gap-1">
                                {attr.dictionary.items.map(item => (
                                  <span
                                    className="rounded border border-border bg-background px-1.5 py-0.5 text-[11px]"
                                    key={item.code}
                                  >
                                    <code className="font-mono">{item.code}</code> {item.label}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {selected.valueObjects.length > 0 ? (
                <div className="space-y-2 border-t border-border pt-3">
                  <div className="text-xs font-semibold text-foreground">值对象（Value Objects）</div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {selected.valueObjects.map(vo => (
                      <div className="rounded-md border border-border bg-muted/30 p-3 text-xs" key={vo.name}>
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-foreground">{vo.alias} ({vo.name})</span>
                          {vo.immutable ? <Badge variant="outline">不可变</Badge> : null}
                        </div>
                        {vo.description === undefined ? null : (
                          <p className="mt-1 text-muted-foreground">{vo.description}</p>
                        )}
                        <div className="mt-2 flex flex-wrap gap-1">
                          {vo.attributes.map(va => (
                            <span className="rounded bg-background px-1.5 py-0.5 font-mono text-[11px]" key={va.name}>
                              {va.name}: {va.type}
                            </span>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {selected.entities.length > 0 ? (
                <div className="space-y-2 border-t border-border pt-3">
                  <div className="text-xs font-semibold text-foreground">聚合内子实体（Sub-Entities）</div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {selected.entities.map(ent => (
                      <div className="rounded-md border border-border bg-muted/30 p-3 text-xs" key={ent.name}>
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-foreground">{ent.alias} ({ent.name})</span>
                          <Badge variant="outline">{ent.cardinality}</Badge>
                        </div>
                        {ent.description === undefined ? null : (
                          <p className="mt-1 text-muted-foreground">{ent.description}</p>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {selected.invariants.length > 0 ? (
                <div className="space-y-2 border-t border-border pt-3">
                  <div className="text-xs font-semibold text-foreground">聚合不变量（Invariants）</div>
                  <div className="space-y-2">
                    {selected.invariants.map(inv => (
                      <div className="rounded-md border border-warning/40 bg-warning/5 p-2.5 text-xs" key={inv.name}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-foreground">{inv.name}</span>
                          <Badge variant="warning">{inv.enforcedAt}</Badge>
                        </div>
                        <div className="mt-1 font-mono text-[11px] text-muted-foreground">{inv.expression}</div>
                        <div className="mt-1 text-foreground/90">{inv.violationMessage}</div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </CardContent>
          </Card>

          {/* Standard expanded section 2: Associations */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-1.5 text-sm">
                <GitBranchIcon aria-hidden="true" className="size-4 text-info" />
                跨对象关联（{selected.associations.length} 条，点击邻接对象直接切换）
              </CardTitle>
            </CardHeader>
            <CardContent>
              {selected.associations.length === 0 ? (
                <p className="text-xs text-muted-foreground">该对象无直接声明的跨聚合关联。</p>
              ) : (
                <div className="grid gap-2 sm:grid-cols-2">
                  {selected.associations.map(assoc => {
                    const neighbor = assoc.direction === 'OUTGOING' ? assoc.targetObject : assoc.sourceObject
                    const directionLabel =
                      assoc.direction === 'SELF'
                        ? '自关联 ↺'
                        : assoc.direction === 'OUTGOING'
                          ? '出向引用 →'
                          : '入向引用 ←'
                    return (
                      <div
                        className="flex flex-col justify-between gap-2 rounded-md border border-border bg-muted/30 p-3 text-xs"
                        key={assoc.id}
                      >
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <Badge variant="outline">{directionLabel}</Badge>
                            <Badge variant="secondary">{assoc.cardinality}</Badge>
                          </div>
                          <div className="font-medium text-foreground">
                            {assoc.sourceRole} → {assoc.targetRole}
                            {' '}
                            <code className="font-mono text-[11px] text-muted-foreground">
                              ({assoc.referenceField})
                            </code>
                          </div>
                          {assoc.description === undefined ? null : (
                            <p className="text-muted-foreground">{assoc.description}</p>
                          )}
                        </div>
                        <div>
                          <Button
                            onClick={() => { handleSelectObject(neighbor.id) }}
                            size="sm"
                            type="button"
                            variant="outline"
                          >
                            切换至 {neighbor.displayName}
                            <ArrowRightIcon aria-hidden="true" className="ml-1 size-3.5" />
                          </Button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Standard expanded section 3: Business Actions (M2) merged with hisOperationCatalog */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-1.5 text-sm">
                <ZapIcon aria-hidden="true" className="size-4 text-info" />
                关联业务动作（M2 Business Actions · {selected.actions.length} 项，实时合并 Operation Catalog）
              </CardTitle>
            </CardHeader>
            <CardContent>
              {selected.actions.length === 0 ? (
                <p className="text-xs text-muted-foreground">该业务对象当前主要作为聚合引用或共享投影承载数据，无归属写/查动作。</p>
              ) : (
                <div className="space-y-3">
                  {selected.actions.map(action => (
                    <div className="rounded-lg border border-border bg-muted/20 p-3.5 text-xs" key={action.id}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-semibold text-foreground">{action.displayName}</span>
                          <Badge variant="outline">{action.behaviorType}</Badge>
                          {action.operation === undefined ? (
                            <Badge variant="secondary">内部系统动作</Badge>
                          ) : (
                            <>
                              <Badge variant={getRiskBadgeVariant(action.operation.risk)}>
                                {action.operation.risk}
                              </Badge>
                              <Badge variant="outline">{action.operation.mode}</Badge>
                            </>
                          )}
                        </div>
                        {action.operation === undefined ? null : (
                          <PortalLink
                            className="inline-flex items-center gap-1 font-medium text-info hover:underline"
                            to={resolveActionPlaygroundLink(action)}
                          >
                            在 ActionPlayground 中查看
                            <ArrowRightIcon aria-hidden="true" className="size-3.5" />
                          </PortalLink>
                        )}
                      </div>

                      {action.description === undefined ? null : (
                        <p className="mt-1.5 text-muted-foreground">{action.description}</p>
                      )}

                      {action.operation === undefined ? null : (
                        <div className="mt-2.5 grid gap-2 rounded-md border border-border bg-card p-2.5 sm:grid-cols-2">
                          <div className="space-y-1">
                            <div>
                              <span className="text-muted-foreground">Operation ID：</span>
                              <code className="font-mono font-medium text-foreground">{action.operation.id}</code>
                            </div>
                            <div>
                              <span className="text-muted-foreground">CLI 命令：</span>
                              <code className="font-mono text-info">{action.operation.cliCommand}</code>
                            </div>
                            <div>
                              <span className="text-muted-foreground">HTTP：</span>
                              <code className="font-mono text-foreground">
                                {action.operation.http.method} {action.operation.http.path}
                              </code>
                            </div>
                          </div>
                          <div className="space-y-1">
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="text-muted-foreground">允许岗位：</span>
                              {action.operation.roles.map(role => (
                                <Badge key={role} variant="secondary">{role}</Badge>
                              ))}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge variant="outline">
                                幂等键: {action.operation.requirements.idempotency}
                              </Badge>
                              <Badge variant="outline">
                                预期版本 CAS: {action.operation.requirements.expectedVersions ? '必需' : '可选'}
                              </Badge>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Standard expanded section 4 & 5: Business Rules (M3) & Practitioner Roles (M5) */}
          <div className="grid gap-5 lg:grid-cols-2">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="flex items-center gap-1.5 text-sm">
                  <ShieldCheckIcon aria-hidden="true" className="size-4 text-info" />
                  关联业务规则与门禁（M3 · {selected.rules.length} 条）
                </CardTitle>
              </CardHeader>
              <CardContent>
                {selected.rules.length === 0 ? (
                  <p className="text-xs text-muted-foreground">该对象无直接关联的跨对象 M3 规则。</p>
                ) : (
                  <div className="space-y-2.5">
                    {selected.rules.map(rule => (
                      <div className="rounded-md border border-border bg-muted/25 p-3 text-xs" key={rule.id}>
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="font-semibold text-foreground">{rule.name}</span>
                          <div className="flex flex-wrap gap-1">
                            <Badge variant="outline">{rule.id}</Badge>
                            <Badge variant="secondary">{rule.ruleType}</Badge>
                          </div>
                        </div>
                        {rule.errorCodes.length > 0 ? (
                          <div className="mt-1.5 flex flex-wrap gap-1">
                            {rule.errorCodes.map(code => (
                              <Badge key={code} variant="destructive">{code}</Badge>
                            ))}
                          </div>
                        ) : null}
                        <div className="mt-1.5 rounded bg-muted px-2 py-1 font-mono text-[11px] text-foreground">
                          {rule.expression}
                        </div>
                        {rule.violationMessage === undefined ? null : (
                          <p className="mt-1.5 text-muted-foreground">{rule.violationMessage}</p>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="flex items-center gap-1.5 text-sm">
                  <SparklesIcon aria-hidden="true" className="size-4 text-info" />
                  岗位与授权（M5 Practitioner Role &amp; Authorization Policy · {selected.authorizedRoles.length} 项）
                </CardTitle>
              </CardHeader>
              <CardContent>
                {selected.authorizedRoles.length === 0 ? (
                  <p className="text-xs text-muted-foreground">该对象未直接声明独立岗位策略，随所属就诊或聚合操作受控访问。</p>
                ) : (
                  <div className="space-y-2.5">
                    {selected.authorizedRoles.map(role => (
                      <div className="rounded-md border border-border bg-muted/25 p-3 text-xs" key={role.id}>
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="font-semibold text-foreground">{role.name}</span>
                          <div className="flex flex-wrap gap-1">
                            <Badge variant="info">{role.roleCode}</Badge>
                            <Badge variant="outline">范围: {role.dataScope}</Badge>
                          </div>
                        </div>
                        {role.abacCondition === undefined ? null : (
                          <div className="mt-1.5 rounded bg-muted px-2 py-1 font-mono text-[11px] text-foreground">
                            {role.abacCondition}
                          </div>
                        )}
                        {role.abacDimensions.length > 0 ? (
                          <div className="mt-1.5 flex flex-wrap gap-1">
                            {role.abacDimensions.map(dim => (
                              <Badge key={dim} variant="secondary">{dim}</Badge>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          {/* On-demand Technical Details (ME, M4 Automation, M7, MU, MM, MI) */}
          <details className="rounded-xl border border-border bg-card p-4">
            <summary className="cursor-pointer select-none text-sm font-semibold text-foreground hover:text-info">
              展开技术细节（业务事件 ME {selected.events.length} · 业务联动 M4 {selected.automations.length} · 查询 M7 {selected.queries.length} · 屏幕与 UI 组件 MU {selected.screens.length} · 存储映射 MM {selected.storageMappings.length} · 对外接口 MI {selected.interfaces.length}）
            </summary>
            <div className="mt-4">
              <Tabs onValueChange={value => { if (value !== null) setTechTab(value) }} value={techTab}>
                <TabsList className="flex-wrap">
                  <TabsTrigger value="events">业务事件 ME ({selected.events.length})</TabsTrigger>
                  <TabsTrigger value="automations">业务联动 M4 ({selected.automations.length})</TabsTrigger>
                  <TabsTrigger value="queries">查询 M7 ({selected.queries.length})</TabsTrigger>
                  <TabsTrigger value="screens">界面与组件 MU ({selected.screens.length})</TabsTrigger>
                  <TabsTrigger value="storage">存储映射 MM ({selected.storageMappings.length})</TabsTrigger>
                  <TabsTrigger value="interfaces">对外接口 MI ({selected.interfaces.length})</TabsTrigger>
                </TabsList>

                <TabsContent className="mt-3 space-y-2.5" value="events">
                  {selected.events.length === 0 ? (
                    <p className="text-xs text-muted-foreground">该对象暂无直接产出或订阅的领域事件。</p>
                  ) : (
                    selected.events.map(ev => (
                      <div className="rounded-md border border-border bg-muted/25 p-3 text-xs" key={ev.id}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-foreground">
                            {ev.name} — {ev.label}
                          </span>
                          <div className="flex flex-wrap gap-1">
                            {ev.relation === undefined ? null : <Badge variant="info">{ev.relation}</Badge>}
                            <Badge variant="outline">{ev.orderingSemantic}</Badge>
                            {ev.outboxKind === undefined ? null : (
                              <Badge variant="secondary">outbox: {ev.outboxKind}</Badge>
                            )}
                          </div>
                        </div>
                        {ev.description === undefined ? null : (
                          <p className="mt-1 text-muted-foreground">{ev.description}</p>
                        )}
                      </div>
                    ))
                  )}
                </TabsContent>

                <TabsContent className="mt-3 space-y-2.5" value="automations">
                  {selected.automations.length === 0 ? (
                    <p className="text-xs text-muted-foreground">该对象暂无关联的 M4 业务联动（Automation）。</p>
                  ) : (
                    selected.automations.map(auto => (
                      <div className="rounded-md border border-border bg-muted/25 p-3 text-xs" key={auto.id}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-foreground">{auto.name}</span>
                          <div className="flex flex-wrap gap-1">
                            <Badge variant="info">{auto.kindLabelZh} ({auto.kindLabelEn})</Badge>
                            <Badge variant="outline">{auto.id}</Badge>
                          </div>
                        </div>
                        {auto.description === undefined ? null : (
                          <p className="mt-1 text-muted-foreground">{auto.description}</p>
                        )}
                        <div className="mt-1.5 text-muted-foreground">
                          触发事件：<code className="font-mono text-foreground">{auto.triggerEventRef}</code>
                          {' · '}共 {auto.steps.length} 个联动步骤
                        </div>
                      </div>
                    ))
                  )}
                </TabsContent>

                <TabsContent className="mt-3 space-y-2.5" value="queries">
                  {selected.queries.length === 0 ? (
                    <p className="text-xs text-muted-foreground">该对象暂无直接绑定的 M7 只读查询视图。</p>
                  ) : (
                    selected.queries.map(qr => (
                      <div className="rounded-md border border-border bg-muted/25 p-3 text-xs" key={qr.id}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-foreground">{qr.name} ({qr.alias})</span>
                          <Badge variant="outline">{qr.queryType}</Badge>
                        </div>
                        {qr.description === undefined ? null : (
                          <p className="mt-1 text-muted-foreground">{qr.description}</p>
                        )}
                        <pre className="mt-2 overflow-x-auto rounded bg-muted p-2 font-mono text-[11px] text-foreground">
                          {qr.referenceSql.sql}
                        </pre>
                      </div>
                    ))
                  )}
                </TabsContent>

                <TabsContent className="mt-3 space-y-2.5" value="screens">
                  {selected.screens.length === 0 ? (
                    <p className="text-xs text-muted-foreground">该对象暂无直接绑定的工作台屏幕。</p>
                  ) : (
                    selected.screens.map(scr => (
                      <div className="rounded-md border border-border bg-muted/25 p-3 text-xs" key={scr.screenId}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <ComponentIcon aria-hidden="true" className="size-3.5 text-info" />
                            <span className="font-semibold text-foreground">{scr.name}</span>
                            {scr.route === undefined ? null : (
                              <code className="rounded bg-muted px-1.5 py-0.5 font-mono">{scr.route}</code>
                            )}
                          </div>
                          <PortalLink className="font-medium text-info hover:underline" to="/ui/">
                            前往真实 UI 组件画廊 →
                          </PortalLink>
                        </div>
                        {scr.uiComponents.length > 0 ? (
                          <div className="mt-2 flex flex-wrap items-center gap-2">
                            {scr.uiComponents.map(comp => (
                              <div className="inline-flex items-center gap-1.5" key={comp.componentName}>
                                <Badge variant="secondary">{comp.componentName}</Badge>
                                <SourceLink label={comp.sourcePath} meta={meta} path={comp.sourcePath} />
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ))
                  )}
                </TabsContent>

                <TabsContent className="mt-3 space-y-2.5" value="storage">
                  {selected.storageMappings.length === 0 ? (
                    <p className="text-xs text-muted-foreground">该对象暂无直接登记的 MM 存储映射。</p>
                  ) : (
                    selected.storageMappings.map(mapping => (
                      <div className="rounded-md border border-border bg-muted/25 p-3 text-xs" key={mapping.id}>
                        <div className="flex flex-wrap items-center gap-2">
                          <DatabaseIcon aria-hidden="true" className="size-3.5 text-info" />
                          <span className="font-semibold text-foreground">{mapping.objectName}</span>
                          <Badge variant="outline">{mapping.id}</Badge>
                        </div>
                        {mapping.mappingNote === undefined ? null : (
                          <p className="mt-1 text-muted-foreground">{mapping.mappingNote}</p>
                        )}
                        <div className="mt-2 space-y-1.5">
                          {mapping.tableMappings.map(tbl => (
                            <div className="rounded border border-border bg-card p-2" key={tbl.tableName}>
                              <div className="flex flex-wrap items-center gap-2">
                                <code className="font-mono font-semibold text-foreground">{tbl.tableName}</code>
                                <Badge variant="secondary">{tbl.tableRole}</Badge>
                                <span className="text-muted-foreground">PK: <code>{tbl.primaryKey}</code></span>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))
                  )}
                </TabsContent>

                <TabsContent className="mt-3 space-y-2.5" value="interfaces">
                  {selected.interfaces.length === 0 ? (
                    <p className="text-xs text-muted-foreground">该对象暂无直接关联的 MI 对外接口契约。</p>
                  ) : (
                    selected.interfaces.map(intf => (
                      <div className="rounded-md border border-border bg-muted/25 p-3 text-xs" key={intf.interfaceId}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-foreground">{intf.name}</span>
                          <div className="flex flex-wrap gap-1">
                            <Badge variant="info">{intf.direction}</Badge>
                            <Badge variant="outline">{intf.protocol} / {intf.format}</Badge>
                          </div>
                        </div>
                        {intf.businessPurpose === undefined ? null : (
                          <p className="mt-1 text-muted-foreground">{intf.businessPurpose}</p>
                        )}
                      </div>
                    ))
                  )}
                </TabsContent>
              </Tabs>
            </div>
          </details>
        </section>
      )}
    </div>
  )
}

function ObjectExplorerWithRouter({
  projection,
  meta,
}: {
  projection: ClinMeshOntologyProjection
  meta: PortalBuildMeta
}): React.JSX.Element {
  const [searchParams, setSearchParams] = useSearchParams()
  const setObjectParam = useCallback(
    (objectName: string) => {
      setSearchParams(
        prev => {
          const next = new URLSearchParams(prev)
          next.set('object', objectName)
          return next
        },
        { replace: true },
      )
    },
    [setSearchParams],
  )
  return (
    <ObjectExplorerView
      meta={meta}
      projection={projection}
      searchParams={searchParams}
      setObjectParam={setObjectParam}
    />
  )
}

function ObjectExplorerStandalone({
  projection,
  meta,
}: {
  projection: ClinMeshOntologyProjection
  meta: PortalBuildMeta
}): React.JSX.Element {
  const [searchParams, setSearchParams] = useState<URLSearchParams>(() =>
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : new URLSearchParams(),
  )
  const setObjectParam = useCallback((objectName: string) => {
    setSearchParams(prev => {
      const next = new URLSearchParams(prev)
      next.set('object', objectName)
      return next
    })
  }, [])
  return (
    <ObjectExplorerView
      meta={meta}
      projection={projection}
      searchParams={searchParams}
      setObjectParam={setObjectParam}
    />
  )
}

export function ObjectExplorer({
  projection,
  meta,
}: {
  projection: ClinMeshOntologyProjection
  meta: PortalBuildMeta
}): React.JSX.Element {
  const inRouter = typeof useInRouterContext === 'function' ? useInRouterContext() : false
  if (inRouter) {
    return <ObjectExplorerWithRouter meta={meta} projection={projection} />
  }
  return <ObjectExplorerStandalone meta={meta} projection={projection} />
}
