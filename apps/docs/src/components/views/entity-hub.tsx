import { useCallback, useEffect, useMemo, useState } from 'react'
import { Badge } from '@clinmesh/ui/components/badge'
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@clinmesh/ui/components/breadcrumb'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import ArrowLeftIcon from 'kubai-icons-react/line/icons/arrow-left'
import ArrowUpRightIcon from 'kubai-icons-react/line/icons/arrow-up-right'
import BookOpenIcon from 'kubai-icons-react/line/icons/book-open'
import CompassIcon from 'kubai-icons-react/line/icons/compass'
import Link2Icon from 'kubai-icons-react/line/icons/link'
import {
  type CompactEntityHubProjection,
  type EntityHubProjection,
  type HubEntityKind,
  type HubEntityRecord,
  type HubRelationEdge,
  type HubRelationKind,
} from '../../../scripts/extractors/extract-entities.ts'
import { decodeEntityHub, resolveHubEntityPortalLabel } from '../../lib/entity-hub.ts'
import { readClientQueryParam, writeClientQueryParam } from '../../lib/portal-routes.ts'
import { PortalLink } from '../portal/portal-link.tsx'
import { PortalShell } from '../portal/portal-shell.tsx'
import { SourceLink, type PortalBuildMeta } from '../source-link.tsx'
import { OneHopEgoMiniGraph } from './entity-hub/ego-mini-graph.tsx'
import { EntitySidebarTree } from './entity-hub/entity-sidebar-tree.tsx'
import {
  EntityIcon,
  EntityKindBadge,
  EntityMetadataDetails,
  HUB_ENTITY_KIND_META,
  RiskBadge,
  hasEntityMetadataDetails,
  resolveEntityParam,
  useEntityHubGraph,
} from './entity-hub/hub-meta.tsx'
import { RelationGroupList } from './entity-hub/relation-group-list.tsx'

export type {
  EntityHubProjection,
  HubEntityKind,
  HubEntityRecord,
  HubRelationEdge,
  HubRelationKind,
}

const STARTER_HUBS = [
  { id: 'obj:AGG-ENCOUNTER', label: 'Encounter（门诊就诊）' },
  { id: 'term:command', label: 'Command（受控命令）' },
  { id: 'op:encounter.complete', label: 'encounter.complete' },
  { id: 'rule:RULE-COMPLETION-SEVEN-GATES', label: '七项完诊门禁' },
  { id: 'mod:apps/server', label: 'apps/server' },
  { id: 'doc:architecture-outpatient-workflows', label: '门诊业务流程' },
] as const

export interface EntityHubViewProps {
  readonly data: CompactEntityHubProjection
  readonly meta: PortalBuildMeta
}

export function EntityHubView({ data: projection, meta }: EntityHubViewProps): React.JSX.Element {
  const data = useMemo(() => decodeEntityHub(projection), [projection])
  const graph = useEntityHubGraph(data)
  const initialId = data.featuredHubIds[0] ?? data.entities[0]?.id ?? ''
  const [history, setHistory] = useState<readonly string[]>(() => (initialId !== '' ? [initialId] : []))
  const [activeTab, setActiveTab] = useState<'both' | 'out' | 'in'>('both')

  // Client-only `?entity=<id>` deep-link hydration and popstate sync (strictly SSR-safe)
  useEffect(() => {
    const syncFromUrl = (): void => {
      const matched = resolveEntityParam(data, readClientQueryParam('entity'))
      if (matched === undefined) return
      setHistory(prev => {
        if (prev[prev.length - 1] === matched.id) return prev
        return [matched.id]
      })
    }
    syncFromUrl()
    window.addEventListener('popstate', syncFromUrl)
    return () => {
      window.removeEventListener('popstate', syncFromUrl)
    }
  }, [data])

  const currentId = history[history.length - 1] ?? initialId
  const current = graph.entityById.get(currentId) ?? data.entities[0]

  const navigateTo = useCallback(
    (nextId: string) => {
      if (!graph.entityById.has(nextId)) return
      setHistory(prev => {
        if (prev[prev.length - 1] === nextId) return prev
        // Cap breadcrumb trail to 8 hops so navigation history stays compact and scannable
        const trimmed = prev.length >= 8 ? prev.slice(prev.length - 7) : prev
        return [...trimmed, nextId]
      })
      writeClientQueryParam('entity', nextId)
    },
    [graph.entityById],
  )

  const jumpToHistoryIndex = useCallback((index: number) => {
    setHistory(prev => {
      const next = prev.slice(0, index + 1)
      const targetId = next[next.length - 1]
      if (targetId !== undefined) writeClientQueryParam('entity', targetId)
      return next
    })
  }, [])

  const goBack = useCallback(() => {
    setHistory(prev => {
      if (prev.length <= 1) return prev
      const next = prev.slice(0, -1)
      const targetId = next[next.length - 1]
      if (targetId !== undefined) writeClientQueryParam('entity', targetId)
      return next
    })
  }, [])

  const neighbors = useMemo(
    () => (current !== undefined ? graph.getNeighbors(current.id) : []),
    [current, graph],
  )
  const outgoing = useMemo(() => neighbors.filter(item => item.direction === 'out'), [neighbors])
  const incoming = useMemo(() => neighbors.filter(item => item.direction === 'in'), [neighbors])

  const availableStarters = useMemo(
    () => STARTER_HUBS.filter(hub => graph.entityById.has(hub.id)),
    [graph.entityById],
  )

  return (
    <PortalShell
      allowExpand
      meta={meta}
      sourceLabel="统一实体索引"
      sourcePath="GLOSSARY-MAP.md"
      viewId="entity-hub"
    >
      {current === undefined ? (
        <p className="rounded-xl border border-border bg-card p-6 text-sm text-muted-foreground">
          暂无可展示的实体投影数据。
        </p>
      ) : (
        <div className="flex flex-col gap-4">
          {/* Top Wiki Breadcrumb Trail + Landmark Starters */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-2.5">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Button
                aria-label="返回上一个探索实体"
                disabled={history.length <= 1}
                onClick={goBack}
                size="xs"
                type="button"
                variant="outline"
              >
                <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
                <span>回退</span>
              </Button>
              <Breadcrumb className="min-w-0 flex-1 overflow-x-auto">
                <BreadcrumbList className="flex-nowrap whitespace-nowrap text-xs">
                  {history.map((id, idx) => {
                    const ent = graph.entityById.get(id)
                    if (ent === undefined) return null
                    const isLast = idx === history.length - 1
                    return (
                      <BreadcrumbItem key={`${id}:${idx}`}>
                        {idx > 0 ? <BreadcrumbSeparator /> : null}
                        {isLast ? (
                          <BreadcrumbPage className="inline-flex items-center gap-1 font-semibold">
                            <EntityIcon className="size-3 text-info" kind={ent.kind} />
                            <span>{ent.title}</span>
                          </BreadcrumbPage>
                        ) : (
                          <BreadcrumbLink
                            className="inline-flex cursor-pointer items-center gap-1"
                            href={`?entity=${encodeURIComponent(ent.id)}`}
                            onClick={event => {
                              event.preventDefault()
                              jumpToHistoryIndex(idx)
                            }}
                          >
                            <span>{ent.title}</span>
                          </BreadcrumbLink>
                        )}
                      </BreadcrumbItem>
                    )
                  })}
                </BreadcrumbList>
              </Breadcrumb>
            </div>

            {availableStarters.length > 0 ? (
              <div aria-label="快捷核心实体入口" className="flex flex-wrap items-center gap-1.5" role="group">
                <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                  <CompassIcon aria-hidden="true" className="size-3" />
                  起点：
                </span>
                {availableStarters.map(hub => (
                  <button
                    aria-label={`切换到核心实体：${hub.label}`}
                    aria-pressed={current.id === hub.id}
                    className={
                      current.id === hub.id
                        ? 'cursor-pointer rounded-md border border-info bg-info/15 px-2 py-0.5 text-[11px] font-medium text-info'
                        : 'cursor-pointer rounded-md border border-border bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground hover:border-info/50 hover:text-foreground'
                    }
                    key={hub.id}
                    onClick={() => navigateTo(hub.id)}
                    type="button"
                  >
                    {hub.label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          {/* Three-Zone Wiki Layout: Left Tree + Center Article + Right Mini-Graph & Infobox */}
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-[276px_minmax(0,1fr)_336px]">
            <EntitySidebarTree
              currentId={current.id}
              entities={data.entities}
              graph={graph}
              onSelectEntity={navigateTo}
              totalEntities={data.stats.totalEntities}
            />

            {/* Center Main Entity Hub Article */}
            <div className="flex min-w-0 flex-col gap-4">
              <Card
                aria-label={`实体详情：${current.title}`}
                data-entity-id={current.id}
                role="region"
              >
                <CardHeader className={hasEntityMetadataDetails(current) ? 'border-b border-border pb-4' : 'pb-4'}>
                  <div className="flex flex-wrap items-center gap-2">
                    <EntityKindBadge kind={current.kind} />
                    <Badge variant="outline">{HUB_ENTITY_KIND_META[current.kind].layerLabel}</Badge>
                    {current.risk !== undefined ? <RiskBadge risk={current.risk} /> : null}
                    {current.status === 'planned' ? <Badge variant="secondary">规划中</Badge> : null}
                    <code className="ml-auto rounded bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground">
                      {current.id}
                    </code>
                  </div>
                  <h2 className="mt-2 text-2xl font-bold tracking-tight text-foreground">{current.title}</h2>
                  {current.subtitle !== undefined ? (
                    <p className="font-mono text-xs text-muted-foreground">{current.subtitle}</p>
                  ) : null}
                  <p className="mt-3 text-sm leading-7 text-foreground/90">{current.summary}</p>

                  {/* Primary Official View Links & Commit-Pinned Source Link */}
                  <div className="mt-3 flex min-w-0 flex-wrap items-center gap-2 [&>a]:max-w-full">
                    <PortalLink
                      className="inline-flex items-center gap-1 rounded-md border border-info/50 bg-info/10 px-2.5 py-1 text-xs font-medium text-info transition-colors hover:bg-info/20"
                      to={current.portalRoute}
                    >
                      <span>{resolveHubEntityPortalLabel(current)}</span>
                      <ArrowUpRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
                    </PortalLink>

                    {current.detail?.curatedDocRoute !== undefined ? (
                      <PortalLink
                        className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
                        to={current.detail.curatedDocRoute}
                      >
                        <BookOpenIcon aria-hidden="true" className="size-3.5 shrink-0" />
                        <span>阅读精选全文</span>
                        <ArrowUpRightIcon aria-hidden="true" className="size-3 shrink-0 opacity-70" />
                      </PortalLink>
                    ) : null}

                    {current.detail?.moduleDocRoute !== undefined ? (
                      <PortalLink
                        className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
                        to={current.detail.moduleDocRoute}
                      >
                        <BookOpenIcon aria-hidden="true" className="size-3.5 shrink-0" />
                        <span>架构合同文档</span>
                        <ArrowUpRightIcon aria-hidden="true" className="size-3 shrink-0 opacity-70" />
                      </PortalLink>
                    ) : null}

                    {current.sourcePath !== undefined ? (
                      <SourceLink
                        {...(current.sourceAnchor !== undefined ? { anchor: current.sourceAnchor } : {})}
                        meta={meta}
                        path={current.sourcePath}
                      />
                    ) : null}
                  </div>
                </CardHeader>

                {hasEntityMetadataDetails(current) ? (
                  <CardContent className="pt-4">
                    <EntityMetadataDetails entity={current} />
                  </CardContent>
                ) : null}
              </Card>

              {/* Grouped Outlinks & Backlinks Tabs */}
              <Card>
                <CardHeader className="pb-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <CardTitle className="flex items-center gap-1.5 text-sm font-semibold">
                      <Link2Icon aria-hidden="true" className="size-4 text-info" />
                      双向语义链接（出链与反链）
                    </CardTitle>
                    <span className="text-xs text-muted-foreground">
                      点击任意关联实体即在页内切换中心枢纽
                    </span>
                  </div>
                </CardHeader>
                <CardContent>
                  <Tabs
                    onValueChange={val => {
                      if (val === 'both' || val === 'out' || val === 'in') setActiveTab(val)
                    }}
                    value={activeTab}
                  >
                    <TabsList className="mb-4">
                      <TabsTrigger value="both">全部关系 ({outgoing.length + incoming.length})</TabsTrigger>
                      <TabsTrigger value="out">出链 · 指向谁 ({outgoing.length})</TabsTrigger>
                      <TabsTrigger value="in">反链 · 被谁引用 ({incoming.length})</TabsTrigger>
                    </TabsList>

                    <TabsContent className="flex flex-col gap-5" value="both">
                      <div>
                        <div className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          <span>出链（本实体依赖或指向）</span>
                          <span className="h-px flex-1 bg-border" />
                          <span className="font-mono">{outgoing.length}</span>
                        </div>
                        <RelationGroupList
                          direction="out"
                          items={outgoing}
                          key={`${current.id}:both-out`}
                          onNavigate={navigateTo}
                        />
                      </div>
                      <div>
                        <div className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          <span>反链（仓库中引用了本实体的来源）</span>
                          <span className="h-px flex-1 bg-border" />
                          <span className="font-mono">{incoming.length}</span>
                        </div>
                        <RelationGroupList
                          direction="in"
                          items={incoming}
                          key={`${current.id}:both-in`}
                          onNavigate={navigateTo}
                        />
                      </div>
                    </TabsContent>

                    <TabsContent value="out">
                      <RelationGroupList
                        direction="out"
                        items={outgoing}
                        key={`${current.id}:only-out`}
                        onNavigate={navigateTo}
                      />
                    </TabsContent>

                    <TabsContent value="in">
                      <RelationGroupList
                        direction="in"
                        items={incoming}
                        key={`${current.id}:only-in`}
                        onNavigate={navigateTo}
                      />
                    </TabsContent>
                  </Tabs>
                </CardContent>
              </Card>
            </div>

            {/* Right Sticky One-Hop SVG Mini-Graph + Infobox */}
            <aside className="flex flex-col gap-4 xl:sticky xl:top-20 xl:h-fit">
              <OneHopEgoMiniGraph
                center={current}
                incoming={incoming}
                onSelectEntity={navigateTo}
                outgoing={outgoing}
              />

              <Card size="sm">
                <CardHeader className="border-b border-border pb-2.5">
                  <CardTitle className="text-xs font-semibold">实体信息框（Infobox）</CardTitle>
                </CardHeader>
                <CardContent className="pt-3 text-xs">
                  <dl className="grid grid-cols-[84px_minmax(0,1fr)] gap-y-2.5">
                    <dt className="text-muted-foreground">稳定 ID</dt>
                    <dd className="break-all font-mono text-[11px] text-foreground">{current.id}</dd>

                    <dt className="text-muted-foreground">实体类型</dt>
                    <dd className="text-foreground">
                      {HUB_ENTITY_KIND_META[current.kind].label}（
                      <code className="font-mono">{HUB_ENTITY_KIND_META[current.kind].prefix}</code>）
                    </dd>

                    <dt className="text-muted-foreground">架构层级</dt>
                    <dd className="text-foreground">{HUB_ENTITY_KIND_META[current.kind].layerLabel}</dd>

                    {current.domain !== undefined ? (
                      <>
                        <dt className="text-muted-foreground">所属域</dt>
                        <dd className="font-mono text-[11px] text-foreground">{current.domain}</dd>
                      </>
                    ) : null}

                    {current.detail?.fhirResourceType !== undefined ? (
                      <>
                        <dt className="text-muted-foreground">FHIR 资源</dt>
                        <dd className="font-mono text-[11px] text-info">{current.detail.fhirResourceType}</dd>
                      </>
                    ) : null}

                    {current.detail?.adrDate !== undefined ? (
                      <>
                        <dt className="text-muted-foreground">决策日期</dt>
                        <dd className="font-mono text-[11px] text-foreground">{current.detail.adrDate}</dd>
                      </>
                    ) : null}

                    <dt className="text-muted-foreground">图谱连通度</dt>
                    <dd className="flex items-center gap-2 font-mono text-[11px]">
                      <span className="text-info">出链 {outgoing.length}</span>
                      <span className="text-muted-foreground">/</span>
                      <span className="text-success">反链 {incoming.length}</span>
                    </dd>

                    <dt className="text-muted-foreground">探索深度</dt>
                    <dd className="font-mono text-[11px] text-foreground">第 {history.length} 跳</dd>
                  </dl>
                </CardContent>
              </Card>
            </aside>
          </div>
        </div>
      )}
    </PortalShell>
  )
}
