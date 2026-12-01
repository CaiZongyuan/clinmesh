import { Badge } from '@clinmesh/ui/components/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import BookOpenIcon from 'kubai-icons-react/line/icons/book-open'
import CheckCircle2Icon from 'kubai-icons-react/line/icons/circle-check'
import GitCommitHorizontalIcon from 'kubai-icons-react/line/icons/git-commit'
import HistoryIcon from 'kubai-icons-react/line/icons/history'
import LayersIcon from 'kubai-icons-react/line/icons/layers'
import NetworkIcon from 'kubai-icons-react/line/icons/network'
import type {
  RoadmapImplementedMilestone,
  RoadmapPlannedTrack,
  RoadmapProductBaseline,
} from '../../../../scripts/extractors/extract-roadmap.ts'
import {
  toDecisionUrl,
  toEntityHubUrl,
} from '../../../lib/portal-routes.ts'
import { PortalLink } from '../../portal/portal-link.tsx'
import { SourceLink, type PortalBuildMeta } from '../../source-link.tsx'
import {
  ADR_CATEGORY_LABELS,
  IssueLinkPill,
  PlannedDisclaimer,
  StatusBadge,
  THEME_LABELS,
} from './roadmap-helpers.tsx'

export type SelectedRoadmapSubject =
  | { readonly kind: 'milestone'; readonly item: RoadmapImplementedMilestone }
  | { readonly kind: 'planned'; readonly item: RoadmapPlannedTrack }

export type RoadmapInspectorTab = 'overview' | 'boundaries' | 'links'

export interface RoadmapInspectorProps {
  readonly subject: SelectedRoadmapSubject
  readonly activeTab: RoadmapInspectorTab
  readonly onTabChange: (tab: RoadmapInspectorTab) => void
  readonly milestoneById: ReadonlyMap<string, RoadmapImplementedMilestone>
  readonly roadmapBoundaries: readonly string[]
  readonly productBaseline: RoadmapProductBaseline
  readonly meta: PortalBuildMeta
}

export function RoadmapInspector({
  subject,
  activeTab,
  onTabChange,
  milestoneById,
  roadmapBoundaries,
  productBaseline,
  meta,
}: RoadmapInspectorProps): React.JSX.Element {
  return (
    <Card
      aria-label={
        subject.kind === 'milestone'
          ? `已落地决策检查器：${subject.item.title}`
          : `规划方向检查器：${subject.item.title}`
      }
      className="border border-border shadow-none"
      role="region"
    >
      <CardHeader className="border-b border-border/70 bg-muted/25 pb-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {subject.kind === 'milestone' ? (
                <>
                  <StatusBadge status="implemented" />
                  <Badge className="font-mono text-[11px]" variant="outline">
                    <GitCommitHorizontalIcon aria-hidden={true} className="mr-1 size-3" />
                    {subject.item.date}
                  </Badge>
                  <Badge variant="secondary">
                    {ADR_CATEGORY_LABELS[subject.item.category]}
                  </Badge>
                  <Badge variant="outline">{THEME_LABELS[subject.item.theme]}</Badge>
                  {subject.item.isKeyMilestone ? (
                    <Badge variant="success">关键里程碑</Badge>
                  ) : null}
                </>
              ) : (
                <>
                  <StatusBadge status="planned" />
                  <Badge variant="outline">{THEME_LABELS[subject.item.theme]}</Badge>
                  <Badge variant="secondary">
                    {subject.item.horizon === 'next' ? '近期轨道 Next' : '远期轨道 Later'}
                  </Badge>
                </>
              )}
            </div>
            <CardTitle className="text-base">{subject.item.title}</CardTitle>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {subject.item.issues.map(num => (
              <IssueLinkPill issueNumber={num} key={num} />
            ))}

            {subject.kind === 'milestone' ? (
              <>
                <PortalLink
                  className="inline-flex items-center gap-1 rounded border border-info/40 bg-info/10 px-2 py-0.5 text-xs font-medium text-info transition-colors hover:bg-info/18"
                  to={toDecisionUrl(subject.item.id)}
                >
                  <HistoryIcon aria-hidden={true} className="size-3.5 shrink-0" />
                  <span>在决策时间线查看</span>
                </PortalLink>
                <PortalLink
                  className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
                  to={toEntityHubUrl(`adr:${subject.item.id}`)}
                >
                  <NetworkIcon aria-hidden={true} className="size-3.5 shrink-0 text-info" />
                  <span>实体枢纽反链</span>
                </PortalLink>
                {subject.item.portalRoute !== undefined ? (
                  <PortalLink
                    className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
                    to={subject.item.portalRoute}
                  >
                    <BookOpenIcon aria-hidden={true} className="size-3.5 shrink-0 text-info" />
                    <span>阅读精选全文页</span>
                  </PortalLink>
                ) : null}
                <SourceLink label="查看 ADR 源码" meta={meta} path={subject.item.path} />
              </>
            ) : (
              <SourceLink label="查看 ROADMAP.md" meta={meta} path="docs/ROADMAP.md" />
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="pt-4">
        <Tabs
          onValueChange={val => {
            if (val === 'overview' || val === 'boundaries' || val === 'links') {
              onTabChange(val)
            }
          }}
          value={activeTab}
        >
          <TabsList>
            <TabsTrigger value="overview">
              {subject.kind === 'milestone' ? '决策要点与背景' : '规划目标与基线'}
            </TabsTrigger>
            <TabsTrigger value="boundaries">范围与治理边界</TabsTrigger>
            <TabsTrigger value="links">关联入口与源码</TabsTrigger>
          </TabsList>

          <TabsContent className="mt-3 space-y-3" value="overview">
            {subject.kind === 'milestone' ? (
              <div className="space-y-3">
                <p className="text-sm leading-relaxed text-foreground">
                  {subject.item.excerpt}
                </p>

                {subject.item.highlights.length > 0 ? (
                  <ul className="grid gap-2 md:grid-cols-2">
                    {subject.item.highlights.map(point => (
                      <li
                        className="flex items-start gap-2 rounded-lg border border-border bg-muted/35 p-2.5 text-xs text-foreground"
                        key={point}
                      >
                        <CheckCircle2Icon
                          aria-hidden={true}
                          className="mt-0.5 size-3.5 shrink-0 text-success"
                        />
                        <span>{point}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}

                {subject.item.problemSummary !== undefined || subject.item.consequencesSummary !== undefined ? (
                  <div className="grid gap-3 md:grid-cols-2">
                    {subject.item.problemSummary !== undefined ? (
                      <div className="rounded-lg border border-border bg-card p-3 text-xs">
                        <div className="mb-1 font-semibold text-foreground">问题背景</div>
                        <p className="leading-relaxed text-muted-foreground">
                          {subject.item.problemSummary}
                        </p>
                      </div>
                    ) : null}
                    {subject.item.consequencesSummary !== undefined ? (
                      <div className="rounded-lg border border-border bg-card p-3 text-xs">
                        <div className="mb-1 font-semibold text-foreground">落地后果与约束</div>
                        <p className="leading-relaxed text-muted-foreground">
                          {subject.item.consequencesSummary}
                        </p>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {subject.item.modules.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="font-medium text-muted-foreground">涉及代码模块：</span>
                    {subject.item.modules.map(mod => (
                      <span
                        className="rounded border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                        key={mod}
                      >
                        {mod}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="space-y-3">
                <PlannedDisclaimer trackingLabel={subject.item.trackingLabel} />
                <p className="text-sm leading-relaxed text-foreground">
                  {subject.item.summary}
                </p>

                {productBaseline.capabilities.length > 0 ? (
                  <div className="rounded-lg border border-border bg-muted/25 p-3">
                    <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <LayersIcon aria-hidden={true} className="size-3.5 text-success" />
                      <span>当前主干已实现基线（PRODUCT.md · {productBaseline.capabilities.length} 条临床业务线）</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {productBaseline.capabilities.map(cap => (
                        <span
                          className="inline-flex items-center gap-1 rounded-md border border-success/30 bg-success/8 px-2 py-0.5 text-[11px] text-foreground"
                          key={cap.line}
                          title={`${cap.roles}：${cap.summary}`}
                        >
                          <CheckCircle2Icon aria-hidden={true} className="size-3 text-success" />
                          <span>{cap.line}</span>
                        </span>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            )}
          </TabsContent>

          <TabsContent className="mt-3 space-y-3" value="boundaries">
            {subject.kind === 'planned' ? (
              <div className="grid gap-4 md:grid-cols-2">
                <div className="space-y-1.5">
                  <div className="text-xs font-semibold text-foreground">当前规划方向范围约束</div>
                  <ul className="space-y-1.5 text-xs text-muted-foreground">
                    {subject.item.scopeBoundaries.map(item => (
                      <li className="flex items-start gap-2" key={item}>
                        <span aria-hidden={true} className="mt-1.5 size-1.5 shrink-0 rounded-full bg-warning" />
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="space-y-1.5">
                  <div className="text-xs font-semibold text-foreground">
                    ROADMAP.md 仓库治理红线
                  </div>
                  <ul className="space-y-1.5 text-xs text-muted-foreground">
                    {roadmapBoundaries.map(rule => (
                      <li className="flex items-start gap-2" key={rule}>
                        <span aria-hidden={true} className="mt-1.5 size-1.5 shrink-0 rounded-full bg-info" />
                        <span>{rule}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            ) : (
              <div className="space-y-2 text-xs text-muted-foreground">
                <p>
                  该决策已实施合入主干并归档于{' '}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-foreground">
                    {subject.item.path}
                  </code>
                  ，属于主干基线左侧的已验证事实，与右侧{' '}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-foreground">
                    docs/ROADMAP.md
                  </code>{' '}
                  规划轨道严格隔离。
                </p>
                <p>
                  如需审阅完整四段式决策链（Problem / Decision / Alternatives / Consequences）与跨 ADR 引用关系，可直接跳转到架构决策时间线或实体枢纽。
                </p>
              </div>
            )}
          </TabsContent>

          <TabsContent className="mt-3 space-y-3" value="links">
            {subject.kind === 'milestone' ? (
              <div className="flex flex-wrap items-center gap-2">
                <PortalLink
                  className="inline-flex items-center gap-1 rounded border border-info/40 bg-info/10 px-2.5 py-1 text-xs font-medium text-info transition-colors hover:bg-info/18"
                  to={toDecisionUrl(subject.item.id)}
                >
                  <HistoryIcon aria-hidden={true} className="size-3.5" />
                  <span>决策时间线深链</span>
                </PortalLink>
                <PortalLink
                  className="inline-flex items-center gap-1 rounded border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
                  to={toEntityHubUrl(`adr:${subject.item.id}`)}
                >
                  <NetworkIcon aria-hidden={true} className="size-3.5 text-info" />
                  <span>实体枢纽（adr:{subject.item.id}）</span>
                </PortalLink>
                {subject.item.portalRoute !== undefined ? (
                  <PortalLink
                    className="inline-flex items-center gap-1 rounded border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
                    to={subject.item.portalRoute}
                  >
                    <BookOpenIcon aria-hidden={true} className="size-3.5 text-info" />
                    <span>精选全文文档页</span>
                  </PortalLink>
                ) : null}
                <SourceLink label={subject.item.path} meta={meta} path={subject.item.path} />
                <SourceLink label="docs/decisions/README.md" meta={meta} path="docs/decisions/README.md" />
                {subject.item.issues.map(num => (
                  <IssueLinkPill issueNumber={num} key={`link-issue-${num}`} />
                ))}
              </div>
            ) : (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <SourceLink label="演进路线图原文（docs/ROADMAP.md）" meta={meta} path="docs/ROADMAP.md" />
                  <PortalLink
                    className="inline-flex items-center gap-1 rounded border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
                    to="/docs/overview"
                  >
                    <BookOpenIcon aria-hidden={true} className="size-3.5 text-info" />
                    <span>当前主干产品基线（PRODUCT.md）</span>
                  </PortalLink>
                  {subject.item.issues.map(num => (
                    <IssueLinkPill issueNumber={num} key={`planned-issue-${num}`} />
                  ))}
                </div>

                {subject.item.relatedAdrIds.length > 0 ? (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-semibold text-muted-foreground">
                      关联已落地基线 ADR（站内直达）
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {subject.item.relatedAdrIds.map(adrId => {
                        const adr = milestoneById.get(adrId)
                        return (
                          <div className="flex flex-wrap items-center gap-1.5" key={adrId}>
                            <PortalLink
                              className="inline-flex items-center gap-1 rounded border border-info/40 bg-info/10 px-2 py-0.5 text-xs font-medium text-info transition-colors hover:bg-info/18"
                              to={toDecisionUrl(adrId)}
                            >
                              <HistoryIcon aria-hidden={true} className="size-3" />
                              <span>{adr?.title ?? adrId}</span>
                            </PortalLink>
                            <PortalLink
                              className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:border-info hover:text-info"
                              to={toEntityHubUrl(`adr:${adrId}`)}
                            >
                              <NetworkIcon aria-hidden={true} className="size-3 text-info" />
                              <span>实体反链</span>
                            </PortalLink>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                ) : null}

                {subject.item.docs.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {subject.item.docs.map(doc => (
                      <SourceLink
                        key={`${doc.path}#${doc.anchor ?? ''}`}
                        label={doc.label}
                        meta={meta}
                        path={doc.path}
                        {...(doc.anchor !== undefined ? { anchor: doc.anchor } : {})}
                      />
                    ))}
                  </div>
                ) : null}
              </div>
            )}
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  )
}
