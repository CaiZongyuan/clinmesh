import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from '@clinmesh/ui/components/accordion'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import ArrowRightIcon from 'kubai-icons-react/line/icons/arrow-right'
import ArrowUpRightIcon from 'kubai-icons-react/line/icons/arrow-up-right'
import ComponentIcon from 'kubai-icons-react/line/icons/component'
import DatabaseIcon from 'kubai-icons-react/line/icons/database'
import LayersIcon from 'kubai-icons-react/line/icons/layers'
import NetworkIcon from 'kubai-icons-react/line/icons/network'
import UserCheckIcon from 'kubai-icons-react/line/icons/user-check'
import type { BlueprintStage } from '../../../../scripts/extractors/extract-workflow.ts'
import {
  PORTAL_ROUTES,
  toEntityHubUrl,
  toOntologyObjectUrl,
} from '../../../lib/portal-routes.ts'
import { PortalLink } from '../../portal/portal-link.tsx'
import type { PortalBuildMeta } from '../../source-link.tsx'
import {
  FixtureCard,
  OperationContractCard,
  RuleGuardCard,
  SafeSourceLink,
} from './blueprint-cards.tsx'

export type InspectorTabValue = 'stack' | 'gates' | 'events' | 'fixtures'

export function StageSliceInspector({
  stage,
  stagesWithFixtures,
  activeTab,
  meta,
  onTabChange,
  onSelectStage,
}: {
  readonly stage: BlueprintStage
  readonly stagesWithFixtures: readonly BlueprintStage[]
  readonly activeTab: InspectorTabValue
  readonly meta: PortalBuildMeta
  readonly onTabChange: (tab: InspectorTabValue) => void
  readonly onSelectStage: (stageId: string) => void
}): React.JSX.Element {
  return (
    <section
      aria-label={`垂直切面详情：阶段 0${stage.index} ${stage.title}`}
      className="rounded-xl border border-info/40 bg-card p-4"
      role="region"
    >
      {/* Stage Slice Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="info">垂直切面 · 阶段 0{stage.index}</Badge>
            <h3 className="text-base font-semibold text-foreground">
              {stage.title} — {stage.shortSubtitle}
            </h3>
            {stage.milestone === 'encounter-completed' ? (
              <Badge variant="info">临床终点：Encounter completed</Badge>
            ) : stage.milestone === 'scenario-completed' ? (
              <Badge variant="success">仿真终点：Scenario Run completed</Badge>
            ) : null}
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">{stage.roleSummary}</p>
        </div>

        <SafeSourceLink
          anchor={stage.docAnchor.anchor}
          label={stage.docAnchor.label}
          meta={meta}
          path={stage.docAnchor.path}
        />
      </div>

      {/* Synchronized Core Business Objects Quick Jump Bar */}
      <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/25 px-3 py-2 text-xs">
        <span className="inline-flex items-center gap-1 font-semibold text-foreground">
          <DatabaseIcon aria-hidden="true" className="size-3.5 text-info" />
          本阶段核心业务对象（M1）：
        </span>
        {stage.objectTransitions.map(tr => (
          <div
            className="inline-flex flex-wrap items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-[11px]"
            key={`${tr.objectId}-${tr.label}`}
          >
            <PortalLink
              className="font-mono font-semibold text-info hover:underline"
              title={`在业务对象浏览器中查看 ${tr.objectAlias} (${tr.objectName})`}
              to={toOntologyObjectUrl(tr.objectId)}
            >
              {tr.label}
            </PortalLink>
            <span className="font-mono text-success">{tr.transition}</span>
            <PortalLink
              className="ml-0.5 inline-flex items-center text-muted-foreground hover:text-info"
              title={`在实体枢纽查看 ${tr.objectId} 反链`}
              to={toEntityHubUrl(`obj:${tr.objectId}`)}
            >
              <NetworkIcon aria-hidden="true" className="size-3" />
              <span className="sr-only">实体枢纽：{tr.objectId}</span>
            </PortalLink>
          </div>
        ))}
      </div>

      {/* 4-Tab Vertical Slice Anatomy */}
      <Tabs<InspectorTabValue>
        className="mt-3"
        onValueChange={val => {
          if (val !== null) onTabChange(val)
        }}
        value={activeTab}
      >
        <TabsList aria-label="服务蓝图垂直切面解剖标签">
          <TabsTrigger value="stack">端到端契约线（UI → API → 内核）</TabsTrigger>
          <TabsTrigger value="gates">
            拦截门禁与错误码 ({stage.rules.length})
          </TabsTrigger>
          <TabsTrigger value="events">
            领域事件与联动 ({stage.events.length + stage.automations.length})
          </TabsTrigger>
          <TabsTrigger value="fixtures">
            真实 Fixture 演练 ({stage.fixtures.length})
          </TabsTrigger>
        </TabsList>

        {/* Tab 1: End-to-End Contract Stack */}
        <TabsContent className="mt-3 grid gap-4 lg:grid-cols-2" value="stack">
          {/* Left: MU Workbench Screens & ABAC Roles */}
          <div className="space-y-3">
            <div className="rounded-lg border border-border bg-muted/25 p-3 text-xs">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                  <ComponentIcon aria-hidden="true" className="size-3.5 text-info" />
                  关联工作台界面与复用组件（MU）
                </span>
                <PortalLink
                  className="inline-flex items-center gap-0.5 text-[11px] font-medium text-info hover:underline"
                  to={PORTAL_ROUTES.designSystem}
                >
                  组件交互工作台
                  <ArrowUpRightIcon aria-hidden="true" className="size-3" />
                </PortalLink>
              </div>
              <Accordion
                defaultValue={stage.screens[0]?.screenId !== undefined ? [stage.screens[0].screenId] : []}
                key={stage.id}
                multiple
              >
                {stage.screens.map(scr => (
                  <AccordionItem key={scr.screenId} value={scr.screenId}>
                    <AccordionTrigger className="py-2 text-xs">
                      <span className="inline-flex items-center gap-2">
                        <span>{scr.name}</span>
                        {scr.route !== '' ? (
                          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-info">
                            {scr.route}
                          </code>
                        ) : null}
                      </span>
                    </AccordionTrigger>
                    <AccordionPanel className="space-y-2">
                      <p>{scr.description}</p>
                      {scr.uiComponents.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5">
                          {scr.uiComponents.map(comp => (
                            <div className="inline-flex items-center gap-1" key={comp.componentName}>
                              <Badge variant="secondary">{comp.componentName}</Badge>
                              <SafeSourceLink meta={meta} path={comp.sourcePath} />
                            </div>
                          ))}
                        </div>
                      ) : null}
                      {scr.sourceRefs.length > 0 ? (
                        <div className="flex flex-wrap gap-1 pt-1">
                          {scr.sourceRefs.map(ref => (
                            <SafeSourceLink
                              anchor={ref.anchor}
                              key={`${ref.path}#${ref.anchor ?? ''}`}
                              label={ref.label}
                              meta={meta}
                              path={ref.path}
                            />
                          ))}
                        </div>
                      ) : null}
                    </AccordionPanel>
                  </AccordionItem>
                ))}
              </Accordion>
            </div>

            <div className="rounded-lg border border-border bg-muted/25 p-3 text-xs">
              <div className="mb-2 flex items-center gap-1.5 font-semibold text-foreground">
                <UserCheckIcon aria-hidden="true" className="size-3.5 text-info" />
                岗位与授权 ABAC 边界（M5 Practitioner Role &amp; Authorization Policy）
              </div>
              <div className="space-y-2">
                {stage.roles.map(role => (
                  <div className="space-y-1.5 rounded-md border border-border bg-card p-2.5" key={role.id}>
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <span className="font-semibold text-foreground">{role.name}</span>
                      <div className="flex flex-wrap items-center gap-1">
                        <Badge variant="info">{role.roleCode}</Badge>
                        <Badge variant="outline">{role.dataScope}</Badge>
                      </div>
                    </div>
                    {role.abacCondition !== undefined ? (
                      <div className="overflow-x-auto rounded bg-muted px-2 py-1 font-mono text-[10.5px] text-foreground">
                        {role.abacCondition}
                      </div>
                    ) : null}
                    {role.abacDimensions.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {role.abacDimensions.map(dim => (
                          <Badge key={dim} variant="secondary">{dim}</Badge>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Right: M2 Operations & System Actions */}
          <div className="space-y-2.5">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <LayersIcon aria-hidden="true" className="size-3.5 text-info" />
              本阶段触发的受控 Operation 与内核动作（M2 · {stage.actions.length}）
            </div>
            {stage.actions.map(action => (
              <OperationContractCard action={action} key={action.id} meta={meta} />
            ))}
          </div>
        </TabsContent>

        {/* Tab 2: Gate Rules & Error Codes */}
        <TabsContent className="mt-3 grid gap-3 md:grid-cols-2" value="gates">
          {stage.rules.length === 0 ? (
            <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-4 text-xs text-muted-foreground md:col-span-2">
              <p>
                本阶段无额外跨对象阻断型 M3 规则，仅执行岗位 ABAC 鉴权与 M2 动作前置条件校验：
              </p>
              {stage.errorHighlights.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {stage.errorHighlights.map(item => (
                    <code className="rounded bg-card px-2 py-1 font-mono text-[11px] text-foreground" key={item}>
                      {item}
                    </code>
                  ))}
                </div>
              ) : null}
            </div>
          ) : (
            stage.rules.map(rule => (
              <RuleGuardCard key={rule.id} meta={meta} rule={rule} />
            ))
          )}
        </TabsContent>

        {/* Tab 3: Domain Events & Automations */}
        <TabsContent className="mt-3 grid gap-3 md:grid-cols-2" value="events">
          <div className="space-y-2">
            <div className="text-xs font-semibold text-foreground">事务内产出的领域事件（ME）</div>
            {stage.events.length === 0 ? (
              <p className="rounded-lg border border-border bg-muted/25 p-3 text-xs text-muted-foreground">
                本阶段为只读查询或准备阶段，不产出写入型领域事件。
              </p>
            ) : (
              stage.events.map(ev => (
                <div className="space-y-1.5 rounded-lg border border-border bg-muted/25 p-3 text-xs" key={ev.id}>
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <code className="font-mono font-semibold text-info">{ev.name}</code>
                    <div className="flex flex-wrap items-center gap-1">
                      <Badge variant="outline">{ev.id}</Badge>
                      <Badge variant="secondary">{ev.orderingSemantic}</Badge>
                      {ev.outboxKind !== undefined ? (
                        <Badge variant="info">outbox: {ev.outboxKind}</Badge>
                      ) : null}
                    </div>
                  </div>
                  <div className="font-medium text-foreground">{ev.label}</div>
                  <p className="leading-relaxed text-muted-foreground">{ev.description}</p>
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11px]">
                    <PortalLink
                      className="rounded border border-border bg-card px-2 py-0.5 font-medium text-info hover:border-info"
                      to={toOntologyObjectUrl(ev.sourceObjectId)}
                    >
                      源对象：{ev.sourceObjectName}
                    </PortalLink>
                    {ev.payloadFields.map(field => (
                      <code className="rounded bg-card px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground" key={field.name}>
                        {field.name}: {field.type}
                      </code>
                    ))}
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="space-y-2">
            <div className="text-xs font-semibold text-foreground">业务联动与 Outbox 编排（M4 Automation）</div>
            {stage.automations.length === 0 ? (
              <p className="rounded-lg border border-border bg-muted/25 p-3 text-xs text-muted-foreground">
                本阶段为同步 Command 事务完成，不触发异步 Outbox 自动编排。
              </p>
            ) : (
              stage.automations.map(auto => (
                <div className="space-y-2 rounded-lg border border-info/35 bg-info/5 p-3 text-xs" key={auto.id}>
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <span className="font-semibold text-foreground">{auto.name}</span>
                    <div className="flex flex-wrap items-center gap-1">
                      <Badge variant="info">{auto.kindLabelZh} ({auto.kindLabelEn})</Badge>
                      <Badge variant="outline">{auto.id}</Badge>
                    </div>
                  </div>
                  <p className="leading-relaxed text-muted-foreground">{auto.description}</p>
                  <div className="space-y-1">
                    {auto.steps.map(st => (
                      <div className="flex items-start gap-1.5 text-[11px]" key={st.stepId}>
                        <ArrowRightIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0 text-info" />
                        <code className="shrink-0 font-mono text-info">{st.refId}</code>
                        <span className="text-muted-foreground">{st.description}</span>
                      </div>
                    ))}
                  </div>
                  <div className="flex flex-wrap gap-1.5 pt-0.5 text-[11px]">
                    {auto.involvedObjects.map(obj => (
                      <PortalLink
                        className="rounded border border-border bg-card px-2 py-0.5 font-medium text-info hover:border-info"
                        key={obj.id}
                        to={toOntologyObjectUrl(obj.id)}
                      >
                        {obj.alias} ({obj.name})
                      </PortalLink>
                    ))}
                  </div>
                  {auto.sourceRefs.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {auto.sourceRefs.map(ref => (
                        <SafeSourceLink
                          anchor={ref.anchor}
                          key={`${ref.path}#${ref.anchor ?? ''}`}
                          label={ref.label}
                          meta={meta}
                          path={ref.path}
                        />
                      ))}
                    </div>
                  ) : null}
                </div>
              ))
            )}
          </div>
        </TabsContent>

        {/* Tab 4: Contract Fixtures */}
        <TabsContent className="mt-3 space-y-3" value="fixtures">
          {stage.fixtures.length === 0 ? (
            <div className="space-y-2.5 rounded-lg border border-border bg-muted/25 p-4 text-xs text-muted-foreground">
              <p>
                当前阶段暂无独立 ActionPlayground 演练 Fixture。可快速切换至含真实 HTTP 请求与回执契约样例的阶段，或直达动作演练场查看全部样例：
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {stagesWithFixtures.map(target => (
                  <Button
                    key={target.id}
                    onClick={() => { onSelectStage(target.id) }}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    阶段 0{target.index} · {target.title} ({target.fixtures.length})
                  </Button>
                ))}
                <PortalLink
                  className="inline-flex items-center gap-1 rounded-md border border-info/40 bg-info/10 px-2.5 py-1 text-[11px] font-medium text-info hover:border-info"
                  to={PORTAL_ROUTES.ontologyActions}
                >
                  打开全部 ActionPlayground 样例
                  <ArrowUpRightIcon aria-hidden="true" className="size-3" />
                </PortalLink>
              </div>
            </div>
          ) : (
            stage.fixtures.map(fix => (
              <FixtureCard fixture={fix} key={fix.id} meta={meta} />
            ))
          )}
        </TabsContent>
      </Tabs>
    </section>
  )
}
