import { Accordion, AccordionItem, AccordionPanel, AccordionTrigger } from '@clinmesh/ui/components/accordion'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import AlertTriangleIcon from 'kubai-icons-react/line/icons/triangle-alert'
import ArrowDownIcon from 'kubai-icons-react/line/icons/arrow-down'
import ArrowUpIcon from 'kubai-icons-react/line/icons/arrow-up'
import BookOpenIcon from 'kubai-icons-react/line/icons/book-open'
import CheckCircle2Icon from 'kubai-icons-react/line/icons/circle-check'
import CpuIcon from 'kubai-icons-react/line/icons/cpu'
import EyeIcon from 'kubai-icons-react/line/icons/eye'
import FolderTreeIcon from 'kubai-icons-react/line/icons/folders'
import NetworkIcon from 'kubai-icons-react/line/icons/network'
import type {
  ArchitectureBoundaryRule,
  ArchitectureLayerDef,
  ArchitectureModuleNode,
} from '../../../../scripts/extractors/extract-architecture.ts'
import { PORTAL_ROUTES, toEntityHubUrl } from '../../../lib/portal-routes.ts'
import { PortalLink } from '../../portal/portal-link.tsx'
import { SourceLink, type PortalBuildMeta } from '../../source-link.tsx'
import {
  formatLoc,
  formatNumber,
  type BlueprintEdge,
  type BlueprintNode,
} from './blueprint-topology.ts'

export interface ArchitectureInspectorSidebarProps {
  readonly selectedNode: BlueprintNode
  readonly selectedLayer: ArchitectureLayerDef | undefined
  readonly selectedModule: ArchitectureModuleNode | undefined
  readonly visibleEdges: readonly BlueprintEdge[]
  readonly handlerOwnerCounts: readonly { readonly owner: string; readonly count: number }[]
  readonly boundaryRules: readonly ArchitectureBoundaryRule[]
  readonly highlightedRuleId: string | null
  readonly onSelectNode: (nodeId: string) => void
  readonly onToggleHighlightRule: (ruleId: string) => void
  readonly meta: PortalBuildMeta
}

export function ArchitectureInspectorSidebar({
  selectedNode,
  selectedLayer,
  selectedModule,
  visibleEdges,
  handlerOwnerCounts,
  boundaryRules,
  highlightedRuleId,
  onSelectNode,
  onToggleHighlightRule,
  meta,
}: ArchitectureInspectorSidebarProps): React.JSX.Element {
  const upstreamEdges = visibleEdges.filter(edge => edge.from === selectedNode.id)
  const downstreamEdges = visibleEdges.filter(edge => edge.to === selectedNode.id)
  const showHandlerOwners =
    (selectedNode.moduleRef === 'apps/server' || selectedNode.moduleRef === 'packages/contracts')
    && handlerOwnerCounts.length > 0
  const passedRules = boundaryRules.filter(rule => rule.passed).length
  const totalViolations = boundaryRules.reduce((sum, rule) => sum + rule.violations.length, 0)
  const allRulesPassed = passedRules === boundaryRules.length

  return (
    <div className="space-y-4 lg:col-span-4">
      {/* Selected Node Inspector */}
      <section aria-label={`架构节点详情：${selectedNode.title}`}>
        <Card>
          <CardHeader className="pb-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {selectedNode.status === 'planned' ? (
                <Badge className="border-dashed border-warning/60" variant="warning">
                  规划中 · Planned
                </Badge>
              ) : (
                <Badge variant="success">已实现 · Implemented</Badge>
              )}
              {selectedLayer !== undefined ? (
                <Badge variant="outline">
                  {selectedLayer.id} · {selectedLayer.title}
                </Badge>
              ) : null}
            </div>
            <CardTitle className="mt-1 font-mono text-sm">{selectedNode.title}</CardTitle>
            <CardDescription className="text-xs leading-relaxed">{selectedNode.summary}</CardDescription>
          </CardHeader>

          <CardContent className="space-y-3 text-xs">
            {/* Real source & export stats */}
            {selectedModule !== undefined && selectedModule.sourceFiles > 0 ? (
              <div className="grid grid-cols-4 gap-1.5 rounded-lg border border-border bg-muted/30 p-2 text-center">
                <div>
                  <div className="text-[10px] text-muted-foreground">源码文件</div>
                  <div className="font-mono text-xs font-semibold tabular-nums text-foreground">
                    {formatNumber(selectedModule.sourceFiles)}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-muted-foreground">测试文件</div>
                  <div className="font-mono text-xs font-semibold tabular-nums text-foreground">
                    {formatNumber(selectedModule.testFiles)}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-muted-foreground">代码量</div>
                  <div className="font-mono text-xs font-semibold tabular-nums text-foreground">
                    {formatLoc(selectedModule.totalLines)}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-muted-foreground">导出子路径</div>
                  <div className="font-mono text-xs font-semibold tabular-nums text-foreground">
                    {formatNumber(selectedModule.exportCount)}
                  </div>
                </div>
              </div>
            ) : null}

            {/* Upstream / Downstream jump chips */}
            <div className="space-y-2">
              <div>
                <div className="mb-1 inline-flex items-center gap-1 font-semibold text-info">
                  <ArrowDownIcon aria-hidden="true" className="size-3" />
                  依赖上游（{upstreamEdges.length}）
                </div>
                <div className="flex flex-wrap gap-1">
                  {upstreamEdges.length === 0 ? (
                    <span className="text-[11px] text-muted-foreground">无下层依赖（最底层基础或独立边界）</span>
                  ) : (
                    upstreamEdges.map(edge => (
                      <button
                        aria-label={`跳转到上游依赖 ${edge.to}`}
                        className="cursor-pointer rounded border border-info/30 bg-info/8 px-2 py-0.5 font-mono text-[11px] text-foreground transition-colors hover:border-info"
                        key={`${edge.from}->${edge.to}`}
                        onClick={() => { onSelectNode(edge.to) }}
                        type="button"
                      >
                        {edge.to} · <span className="text-muted-foreground">{edge.label}</span>
                      </button>
                    ))
                  )}
                </div>
              </div>

              <div>
                <div className="mb-1 inline-flex items-center gap-1 font-semibold text-success">
                  <ArrowUpIcon aria-hidden="true" className="size-3" />
                  被上层消费（{downstreamEdges.length}）
                </div>
                <div className="flex flex-wrap gap-1">
                  {downstreamEdges.length === 0 ? (
                    <span className="text-[11px] text-muted-foreground">顶层入口，无其他模块反向依赖</span>
                  ) : (
                    downstreamEdges.map(edge => (
                      <button
                        aria-label={`跳转到下游消费方 ${edge.from}`}
                        className="cursor-pointer rounded border border-success/30 bg-success/8 px-2 py-0.5 font-mono text-[11px] text-foreground transition-colors hover:border-success"
                        key={`${edge.from}->${edge.to}`}
                        onClick={() => { onSelectNode(edge.from) }}
                        type="button"
                      >
                        {edge.from} · <span className="text-muted-foreground">{edge.label}</span>
                      </button>
                    ))
                  )}
                </div>
              </div>
            </div>

            {/* Real src/ directory inventory */}
            {selectedModule !== undefined && selectedModule.subdirs.length > 0 ? (
              <div className="space-y-1.5 border-t border-border/70 pt-2.5">
                <div className="inline-flex items-center gap-1 font-semibold text-foreground">
                  <FolderTreeIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                  源码目录统计（{selectedModule.subdirs.length}）
                </div>
                <div className="space-y-1">
                  {selectedModule.subdirs.map(sub => (
                    <div
                      className="flex items-center justify-between gap-2 rounded border border-border/60 bg-muted/25 px-2 py-1"
                      key={sub.path}
                    >
                      <span className="truncate font-mono text-[11px] text-foreground">{sub.path}</span>
                      <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                        {sub.sourceFiles} 源码
                        {sub.testFiles > 0 ? ` · ${sub.testFiles} 测试` : ''}
                        {sub.totalLines > 0 ? ` · ${formatLoc(sub.totalLines)}` : ''}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {/* Live handlerOwner distribution */}
            {showHandlerOwners ? (
              <div className="space-y-1.5 border-t border-border/70 pt-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1 font-semibold text-foreground">
                    <CpuIcon aria-hidden="true" className="size-3.5 text-info" />
                    handlerOwner 归属分布（{handlerOwnerCounts.length} 服务）
                  </span>
                  <PortalLink
                    className="text-[11px] font-medium text-info hover:underline"
                    to={PORTAL_ROUTES.operations}
                  >
                    Operation 目录
                  </PortalLink>
                </div>
                <div className="grid grid-cols-2 gap-1">
                  {handlerOwnerCounts.map(item => (
                    <div
                      className="flex items-center justify-between gap-1 rounded border border-border/60 bg-muted/25 px-2 py-1"
                      key={item.owner}
                    >
                      <span className="truncate font-mono text-[10px] text-muted-foreground" title={item.owner}>
                        {item.owner}
                      </span>
                      <span className="shrink-0 font-mono text-[11px] font-semibold tabular-nums text-foreground">
                        {item.count}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {/* Provenance, contract doc & Entity Hub links */}
            <div className="flex flex-wrap items-center gap-2 border-t border-border/70 pt-2.5">
              <SourceLink meta={meta} path={selectedNode.sourcePath} />
              {selectedNode.docRoute !== undefined ? (
                <PortalLink
                  className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 text-xs font-medium text-info transition-colors hover:border-info"
                  to={selectedNode.docRoute}
                >
                  <BookOpenIcon aria-hidden="true" className="size-3" />
                  架构合同
                </PortalLink>
              ) : null}
              {selectedModule !== undefined ? (
                <PortalLink
                  className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
                  title={`在实体枢纽查看 ${selectedModule.id} 的跨文档反链`}
                  to={toEntityHubUrl(`mod:${selectedModule.id}`)}
                >
                  <NetworkIcon aria-hidden="true" className="size-3" />
                  实体枢纽反链
                </PortalLink>
              ) : null}
            </div>
          </CardContent>
        </Card>
      </section>

      {/* 6 Live Architecture Boundary Guardrails */}
      <section aria-label="架构依赖方向护栏实时静态校验">
        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="text-sm">架构依赖方向护栏（实时静态校验）</CardTitle>
              <Badge variant={allRulesPassed ? 'success' : 'destructive'}>
                {allRulesPassed ? `${passedRules}/${boundaryRules.length} 全绿` : `${totalViolations} 违规`}
              </Badge>
            </div>
            <CardDescription className="text-xs">
              对照 <code className="font-mono">packages/AGENTS.md</code> 与{' '}
              <code className="font-mono">verify-package-boundaries.ts</code> 逐条扫描真实源码。
            </CardDescription>
          </CardHeader>
          <CardContent className="p-3 pt-1">
            <Accordion defaultValue={boundaryRules[0] !== undefined ? [boundaryRules[0].id] : []}>
              {boundaryRules.map(rule => {
                const isHighlighted = highlightedRuleId === rule.id
                return (
                  <AccordionItem key={rule.id} value={rule.id}>
                    <AccordionTrigger className="px-3 py-2 text-xs">
                      <span className="flex flex-col items-start gap-0.5">
                        <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                          {rule.passed ? (
                            <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0 text-success" />
                          ) : (
                            <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
                          )}
                          <span>{rule.title}</span>
                        </span>
                        <span className="font-mono text-[10px] text-muted-foreground">
                          {rule.shortRule} · 扫描 {formatNumber(rule.scannedFiles)} 项 · {rule.violations.length} 违规
                        </span>
                      </span>
                    </AccordionTrigger>
                    <AccordionPanel className="space-y-2 px-3 pb-3">
                      <p className="text-xs leading-relaxed text-foreground/90">{rule.description}</p>
                      <div className="rounded bg-muted/50 px-2 py-1 font-mono text-[10px] text-muted-foreground">
                        检查范围：{rule.scopeLabel}
                      </div>
                      {rule.violations.length > 0 ? (
                        <div className="space-y-1 rounded border border-destructive/40 bg-destructive/10 p-2 font-mono text-[10px] text-destructive">
                          {rule.violations.map(item => (
                            <div key={item}>{item}</div>
                          ))}
                        </div>
                      ) : null}
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                        <Button
                          aria-label={`${isHighlighted ? '取消高亮' : '高亮'}护栏：${rule.title}`}
                          aria-pressed={isHighlighted}
                          onClick={() => { onToggleHighlightRule(rule.id) }}
                          size="xs"
                          type="button"
                          variant={isHighlighted ? 'default' : 'outline'}
                        >
                          <EyeIcon aria-hidden="true" className="size-3" />
                          {isHighlighted ? '取消剖面高亮' : '在剖面高亮涉及包'}
                        </Button>
                        <div className="flex flex-wrap gap-1">
                          {rule.sourcePaths.map(sourcePath => (
                            <SourceLink
                              key={sourcePath}
                              label={sourcePath.split('/').at(-1) ?? sourcePath}
                              meta={meta}
                              path={sourcePath}
                            />
                          ))}
                        </div>
                      </div>
                    </AccordionPanel>
                  </AccordionItem>
                )
              })}
            </Accordion>
          </CardContent>
        </Card>
      </section>
    </div>
  )
}
