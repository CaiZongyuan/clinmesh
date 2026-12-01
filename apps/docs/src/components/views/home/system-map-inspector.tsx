import { useMemo } from 'react'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { ScrollArea } from '@clinmesh/ui/components/scroll-area'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import ArrowRightIcon from 'kubai-icons-react/line/icons/arrow-right'
import NetworkIcon from 'kubai-icons-react/line/icons/network'
import type {
  HomeFlowStep,
  HomeNavTreeItem,
  HomeObjectSummary,
  HomeRuleSummary,
  HomeServerPillar,
  HomeSystemBlock,
  HomeSystemEdge,
  HomeWorkflowSwimlane,
  SystemMapHomeProjection,
} from '../../../../scripts/extractors/extract-home.ts'
import {
  PORTAL_ROUTES,
  toActionPlaygroundUrl,
  toEntityHubUrl,
  toOntologyObjectUrl,
  toOperationUrl,
} from '../../../lib/portal-routes.ts'
import { PortalLink } from '../../portal/portal-link.tsx'
import { SourceLink, type PortalBuildMeta } from '../../source-link.tsx'
import { getRiskBadgeMeta, PortalDocLinkCard } from './portal-directory-drawer.tsx'
import type { SystemMapMode } from './system-map-canvas.tsx'

const QUICK_PORTAL_LINKS: readonly { readonly label: string; readonly to: string }[] = [
  { label: '分层架构剖面', to: PORTAL_ROUTES.architecture },
  { label: '三上下文词典', to: PORTAL_ROUTES.glossary },
  { label: '实体枢纽', to: PORTAL_ROUTES.entityHub },
  { label: 'Operation 目录', to: PORTAL_ROUTES.operations },
  { label: '评测轨迹', to: PORTAL_ROUTES.traces },
  { label: 'UI 组件台', to: PORTAL_ROUTES.designSystem },
  { label: '演进路线图', to: PORTAL_ROUTES.roadmap },
]

export interface SystemMapInspectorProps {
  readonly data: SystemMapHomeProjection
  readonly meta: PortalBuildMeta
  readonly mapMode: SystemMapMode
  readonly inspectorTab: string
  readonly selectedBlock: HomeSystemBlock | undefined
  readonly selectedPillar: HomeServerPillar | undefined
  readonly effectiveModuleId: string
  readonly upstreamEdges: readonly HomeSystemEdge[]
  readonly downstreamEdges: readonly HomeSystemEdge[]
  readonly activeLane: HomeWorkflowSwimlane | undefined
  readonly selectedStep: HomeFlowStep | undefined
  readonly onInspectorTabChange: (tab: string) => void
  readonly onSelectBlock: (blockId: string) => void
}

interface InspectorContext {
  readonly title: string
  readonly badge: string
  readonly statusBadge?: { readonly label: string; readonly variant: 'success' | 'warning' | 'secondary' | 'info' | 'destructive' }
  readonly summary: string
  readonly primaryDoc: string
  readonly extraDocs: readonly string[]
  readonly objects: readonly HomeObjectSummary[]
  readonly rules: readonly HomeRuleSummary[]
  readonly sources: readonly string[]
  readonly entityHubId?: string
  readonly stepOperation?: HomeFlowStep
}

export function SystemMapInspector({
  data,
  meta,
  mapMode,
  inspectorTab,
  selectedBlock,
  selectedPillar,
  effectiveModuleId,
  upstreamEdges,
  downstreamEdges,
  activeLane,
  selectedStep,
  onInspectorTabChange,
  onSelectBlock,
}: SystemMapInspectorProps): React.JSX.Element {
  const objectById = useMemo(
    () => new Map(data.objects.map(obj => [obj.id, obj])),
    [data.objects],
  )
  const ruleById = useMemo(
    () => new Map(data.rules.map(rule => [rule.id, rule])),
    [data.rules],
  )
  const navItemByUrl = useMemo(() => {
    const map = new Map<string, HomeNavTreeItem>()
    for (const group of data.navTree) {
      for (const item of group.items) {
        map.set(item.url, item)
      }
    }
    return map
  }, [data.navTree])

  const inspector: InspectorContext = useMemo(() => {
    if (mapMode === 'outpatient') {
      const lane = activeLane ?? data.workflow.swimlanes[0]
      const laneObjects = (lane?.relatedObjectIds ?? [])
        .map(id => objectById.get(id))
        .filter((item): item is HomeObjectSummary => item !== undefined)
      const laneRules = (lane?.relatedRuleIds ?? [])
        .map(id => ruleById.get(id))
        .filter((item): item is HomeRuleSummary => item !== undefined)

      if (selectedStep !== undefined) {
        const stepRule = selectedStep.ruleRef !== undefined ? ruleById.get(selectedStep.ruleRef) : undefined
        const stepRules =
          stepRule !== undefined && !laneRules.some(r => r.id === stepRule.id)
            ? [stepRule, ...laneRules]
            : laneRules
        const sources = [...new Set(stepRules.flatMap(rule => rule.sourcePaths))].slice(0, 4)
        return {
          title: selectedStep.name,
          badge:
            selectedStep.activityType === 'USER_TASK'
              ? (selectedStep.roleName ?? '岗位动作')
              : selectedStep.activityType === 'XOR_GATEWAY'
                ? '门禁 / 分流判定'
                : '系统自动联动',
          ...(selectedStep.risk !== undefined
            ? { statusBadge: getRiskBadgeMeta(selectedStep.risk) }
            : {}),
          summary:
            selectedStep.operationSummary
            ?? `门诊主链路节点（${selectedStep.id}），属于现场普通门诊端到端跨角色协作流。`,
          primaryDoc: PORTAL_ROUTES.workflows,
          extraDocs: [
            '/architecture/outpatient-workflows',
            PORTAL_ROUTES.ontology,
            PORTAL_ROUTES.ontologyActions,
            ...(selectedStep.operationId !== undefined ? [PORTAL_ROUTES.operations] : []),
          ],
          objects: laneObjects,
          rules: stepRules,
          sources,
          ...(selectedStep.operationId !== undefined
            ? { entityHubId: `op:${selectedStep.operationId}` }
            : {}),
          stepOperation: selectedStep,
        }
      }

      const laneSources = [...new Set(laneObjects.flatMap(obj => obj.sourcePaths))].slice(0, 4)
      return {
        title: lane?.roleName ?? '门诊泳道',
        badge: `岗位泳道 · ${lane?.stepIds.length ?? 0} 个节点`,
        summary: lane?.description ?? '现场普通门诊主链路岗位泳道，经持久业务事实与上下游交接。',
        primaryDoc: PORTAL_ROUTES.workflows,
        extraDocs: [
          '/architecture/outpatient-workflows',
          PORTAL_ROUTES.ontology,
          PORTAL_ROUTES.ontologyModels,
          '/docs/business',
        ],
        objects: laneObjects,
        rules: laneRules,
        sources: laneSources,
      }
    }

    if (selectedPillar !== undefined) {
      const objects = selectedPillar.relatedObjectIds
        .map(id => objectById.get(id))
        .filter((item): item is HomeObjectSummary => item !== undefined)
      const rules = selectedPillar.relatedRuleIds
        .map(id => ruleById.get(id))
        .filter((item): item is HomeRuleSummary => item !== undefined)
      return {
        title: selectedPillar.name,
        badge: selectedPillar.tag,
        statusBadge: { label: '已实现 · apps/server 子内核', variant: 'success' },
        summary: selectedPillar.summary,
        primaryDoc: selectedPillar.docRoute,
        extraDocs: selectedPillar.extraDocRoutes,
        objects,
        rules,
        sources: selectedPillar.sourcePaths,
        entityHubId: 'mod:apps/server',
      }
    }

    const block = selectedBlock ?? data.blocks[0]
    const objects = (block?.relatedObjectIds ?? [])
      .map(id => objectById.get(id))
      .filter((item): item is HomeObjectSummary => item !== undefined)
    const rules = (block?.relatedRuleIds ?? [])
      .map(id => ruleById.get(id))
      .filter((item): item is HomeRuleSummary => item !== undefined)
    return {
      title: block?.name ?? '',
      badge:
        block?.status === 'planned'
          ? '规划中（Planned）'
          : `${block?.layerId ?? ''} · ${block?.kind ?? ''}`,
      statusBadge:
        block?.status === 'planned'
          ? { label: '仅 ROADMAP 规划', variant: 'warning' }
          : { label: '已实现', variant: 'success' },
      summary: block?.summary ?? '',
      primaryDoc: block?.docRoute ?? PORTAL_ROUTES.architecture,
      extraDocs: block?.extraDocRoutes ?? [PORTAL_ROUTES.architecture],
      objects,
      rules,
      sources: block?.sourcePaths ?? [],
      ...(block?.entityHubId !== undefined ? { entityHubId: block.entityHubId } : {}),
    }
  }, [
    activeLane,
    data.blocks,
    data.workflow.swimlanes,
    mapMode,
    objectById,
    ruleById,
    selectedBlock,
    selectedPillar,
    selectedStep,
  ])

  const dedupedDocRoutes = useMemo(
    () =>
      [inspector.primaryDoc, ...inspector.extraDocs].filter(
        (url, idx, arr) => arr.indexOf(url) === idx,
      ),
    [inspector.extraDocs, inspector.primaryDoc],
  )

  return (
    <section
      aria-label={`检查器：${inspector.title}`}
      className="flex min-h-0 flex-1 flex-col"
      data-slot="system-map-inspector"
    >
      {/* Inspector Header */}
      <div className="border-b border-border px-4 py-3.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline">{inspector.badge}</Badge>
          {inspector.statusBadge !== undefined ? (
            <Badge variant={inspector.statusBadge.variant}>{inspector.statusBadge.label}</Badge>
          ) : null}
        </div>
        <h2 className="mt-2 text-base font-semibold text-foreground">{inspector.title}</h2>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{inspector.summary}</p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <PortalLink
            className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
            to={inspector.primaryDoc}
          >
            打开权威文档 / 探索器
            <ArrowRightIcon aria-hidden="true" className="size-3.5" />
          </PortalLink>
          {inspector.entityHubId !== undefined ? (
            <PortalLink
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
              to={toEntityHubUrl(inspector.entityHubId)}
            >
              <NetworkIcon aria-hidden="true" className="size-3.5" />
              实体反链
            </PortalLink>
          ) : null}
          {inspector.sources[0] !== undefined ? (
            <SourceLink label="看核心源码" meta={meta} path={inspector.sources[0]} />
          ) : null}
        </div>
      </div>

      {/* Inspector Tabs */}
      <Tabs
        className="flex min-h-0 flex-1 flex-col gap-0"
        onValueChange={val => {
          if (val !== null) onInspectorTabChange(val)
        }}
        value={inspectorTab}
      >
        <div className="border-b border-border px-4 py-2">
          <TabsList className="w-full">
            <TabsTrigger value="overview">文档与入口</TabsTrigger>
            <TabsTrigger value="domain">
              对象与规则 ({inspector.objects.length + inspector.rules.length})
            </TabsTrigger>
            <TabsTrigger value="deps">上下游与源码</TabsTrigger>
          </TabsList>
        </div>

        <ScrollArea className="min-h-0 flex-1">
          <TabsContent className="space-y-4 p-4" value="overview">
            {inspector.stepOperation !== undefined && inspector.stepOperation.operationId !== undefined ? (
              <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">Operation 契约元数据</span>
                  <PortalLink
                    className="text-[11px] font-medium text-info hover:underline"
                    to={toActionPlaygroundUrl({ operation: inspector.stepOperation.operationId })}
                  >
                    在动作演练场验证 →
                  </PortalLink>
                </div>
                <dl className="space-y-1.5 text-[11px]">
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">Operation ID</dt>
                    <dd>
                      <PortalLink
                        className="font-mono font-medium text-info hover:underline"
                        to={toOperationUrl(inspector.stepOperation.operationId)}
                      >
                        {inspector.stepOperation.operationId}
                      </PortalLink>
                    </dd>
                  </div>
                  {inspector.stepOperation.http !== undefined ? (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">HTTP</dt>
                      <dd className="font-mono text-foreground">{inspector.stepOperation.http}</dd>
                    </div>
                  ) : null}
                  {inspector.stepOperation.cliCommand !== undefined ? (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">CLI</dt>
                      <dd className="font-mono text-info">{inspector.stepOperation.cliCommand}</dd>
                    </div>
                  ) : null}
                  {inspector.stepOperation.handlerOwner !== undefined ? (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">Handler Owner</dt>
                      <dd className="font-mono text-foreground">
                        {inspector.stepOperation.handlerOwner}
                      </dd>
                    </div>
                  ) : null}
                </dl>
              </div>
            ) : null}

            <div className="space-y-2">
              <div className="text-xs font-semibold text-foreground">相关权威文档与交互入口</div>
              <div className="space-y-2">
                {dedupedDocRoutes.map(url => {
                  const navItem = navItemByUrl.get(url)
                  return (
                    <PortalDocLinkCard
                      badge={navItem?.kind === 'interactive' ? '交互探索' : navItem?.group}
                      key={url}
                      minutes={navItem?.readingMinutes}
                      title={navItem?.title ?? url}
                      to={url}
                    />
                  )
                })}
              </div>
            </div>

            {(effectiveModuleId === 'packages/contracts' || effectiveModuleId === 'apps/server')
            && mapMode === 'layers' ? (
              <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    Operation Catalog 归属分布（共 {data.metrics.operationCount} 项）
                  </span>
                  <PortalLink
                    className="text-[11px] font-medium text-info hover:underline"
                    to={PORTAL_ROUTES.operations}
                  >
                    完整目录 →
                  </PortalLink>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {data.handlerOwnerCounts.slice(0, 6).map(item => (
                    <div
                      className="flex items-center justify-between rounded border border-border/70 bg-card px-2 py-1 text-[11px]"
                      key={item.owner}
                    >
                      <span className="truncate font-mono text-muted-foreground">{item.owner}</span>
                      <span className="font-semibold tabular-nums text-foreground">
                        {item.count}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="space-y-2 border-t border-border/70 pt-3">
              <div className="text-[11px] font-medium text-muted-foreground">
                常用交互探索视图直达
              </div>
              <div className="flex flex-wrap gap-1.5">
                {QUICK_PORTAL_LINKS.map(item => (
                  <PortalLink
                    className="inline-flex items-center rounded-md border border-border bg-background px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:border-info hover:text-info"
                    key={item.to}
                    to={item.to}
                  >
                    {item.label}
                  </PortalLink>
                ))}
              </div>
            </div>
          </TabsContent>

          <TabsContent className="space-y-4 p-4" value="domain">
            {inspector.objects.length > 0 ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-foreground">
                    关联核心业务对象（M1）
                  </span>
                  <PortalLink
                    className="text-[11px] font-medium text-info hover:underline"
                    to={PORTAL_ROUTES.ontology}
                  >
                    在对象浏览器打开 →
                  </PortalLink>
                </div>
                <div className="space-y-2">
                  {inspector.objects.map(obj => (
                    <div
                      className="rounded-lg border border-border bg-muted/25 p-2.5 text-xs"
                      key={obj.id}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <PortalLink
                          className="font-semibold text-foreground hover:text-info hover:underline"
                          to={toOntologyObjectUrl(obj.id)}
                        >
                          {obj.alias}{' '}
                          <code className="font-mono text-[11px] font-normal text-muted-foreground">
                            {obj.name}
                          </code>
                        </PortalLink>
                        <div className="flex items-center gap-1">
                          <Badge variant="outline">{obj.fhirOwnership}</Badge>
                          <Badge variant="secondary">
                            {obj.actionCount} 动作 · {obj.ruleCount} 规则
                          </Badge>
                        </div>
                      </div>
                      <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
                        {obj.description}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <p className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                该区块偏向基础支撑或界面原语，不直接承载单一业务聚合根。
              </p>
            )}

            {inspector.rules.length > 0 ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-foreground">
                    受守卫的业务规则与门禁（M3）
                  </span>
                  <PortalLink
                    className="text-[11px] font-medium text-info hover:underline"
                    to={PORTAL_ROUTES.ontologyModels}
                  >
                    全部规则 →
                  </PortalLink>
                </div>
                <div className="space-y-2">
                  {inspector.rules.map(rule => (
                    <div
                      className="rounded-lg border border-border bg-card p-2.5 text-xs"
                      key={rule.id}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <span className="font-medium text-foreground">{rule.alias}</span>
                        {rule.docRoute !== undefined ? (
                          <PortalLink
                            className="text-[11px] text-info hover:underline"
                            to={rule.docRoute}
                          >
                            合同 →
                          </PortalLink>
                        ) : null}
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                        {rule.violationMessage}
                      </p>
                      {rule.errorCodes.length > 0 ? (
                        <div className="mt-1.5 flex flex-wrap gap-1">
                          {rule.errorCodes.map(code => (
                            <code
                              className="rounded bg-destructive/10 px-1.5 py-0.5 font-mono text-[10px] text-destructive"
                              key={code}
                            >
                              {code}
                            </code>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </TabsContent>

          <TabsContent className="space-y-4 p-4" value="deps">
            {mapMode === 'layers' ? (
              <>
                <div className="space-y-2">
                  <div className="text-xs font-semibold text-foreground">
                    直接依赖上游（{upstreamEdges.length}）
                  </div>
                  {upstreamEdges.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      无仓内上游依赖（基础契约或独立存储边界）。
                    </p>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {upstreamEdges.map(edge => (
                        <Button
                          aria-label={`跳转到上游依赖 ${edge.to}`}
                          key={`${edge.from}-${edge.to}-${edge.kind}`}
                          onClick={() => { onSelectBlock(edge.to) }}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          <span className="font-mono">{edge.to}</span>
                          <span className="text-muted-foreground">({edge.label})</span>
                        </Button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="space-y-2">
                  <div className="text-xs font-semibold text-foreground">
                    被哪些模块消费（{downstreamEdges.length}）
                  </div>
                  {downstreamEdges.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      最外层入口或尚未被其他仓内模块直接引用。
                    </p>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {downstreamEdges.map(edge => (
                        <Button
                          aria-label={`跳转到下游消费 ${edge.from}`}
                          key={`${edge.from}-${edge.to}-${edge.kind}`}
                          onClick={() => { onSelectBlock(edge.from) }}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          <span className="font-mono">{edge.from}</span>
                          <span className="text-muted-foreground">({edge.label})</span>
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="space-y-2.5">
                <div className="text-xs font-semibold text-foreground">当前泳道岗位授权边界</div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {activeLane?.description}
                </p>
                {activeLane?.abacCondition !== undefined ? (
                  <div className="rounded-md border border-border bg-muted/40 p-2 font-mono text-[11px] text-foreground">
                    {activeLane.abacCondition}
                  </div>
                ) : null}
                <div className="flex flex-wrap gap-2 pt-1 text-[11px]">
                  <PortalLink
                    className="font-medium text-info hover:underline"
                    to={PORTAL_ROUTES.ontologyModels}
                  >
                    查看 M5 岗位与授权模型 →
                  </PortalLink>
                  <PortalLink
                    className="font-medium text-info hover:underline"
                    to={PORTAL_ROUTES.traces}
                  >
                    查看 Agent 评测轨迹 →
                  </PortalLink>
                </div>
              </div>
            )}

            <div className="space-y-2">
              <div className="text-xs font-semibold text-foreground">
                真实源码锚点（锁定提交 {meta.generatedAtRef}）
              </div>
              <div className="flex flex-wrap gap-1.5">
                {inspector.sources.length > 0 ? (
                  inspector.sources.map(path => (
                    <SourceLink
                      key={path}
                      label={path.length > 34 ? `…/${path.split('/').slice(-2).join('/')}` : path}
                      meta={meta}
                      path={path}
                    />
                  ))
                ) : (
                  <SourceLink meta={meta} path="docs/ARCHITECTURE.md" />
                )}
              </div>
            </div>
          </TabsContent>
        </ScrollArea>
      </Tabs>
    </section>
  )
}
