import { useMemo, useState } from 'react'
import { Link, useInRouterContext } from '@rspress/core/runtime'
import type {
  ClinMeshBusinessObjectProjection,
  ClinMeshOntologyProjection,
  ProjectedAction,
} from '@clinmesh/ontology/projection'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Input } from '@clinmesh/ui/components/input'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import ArrowRightIcon from 'kubai-icons-react/line/icons/arrow-right'
import ComponentIcon from 'kubai-icons-react/line/icons/component'
import DatabaseIcon from 'kubai-icons-react/line/icons/database'
import GlobeIcon from 'kubai-icons-react/line/icons/globe'
import SearchIcon from 'kubai-icons-react/line/icons/search'
import ShieldCheckIcon from 'kubai-icons-react/line/icons/shield-check'
import SparklesIcon from 'kubai-icons-react/line/icons/sparkles'
import TableIcon from 'kubai-icons-react/line/icons/table'
import WorkflowIcon from 'kubai-icons-react/line/icons/workflow'
import ZapIcon from 'kubai-icons-react/line/icons/zap'
import { SourceLink, type PortalBuildMeta } from './source-link.tsx'

type ModelTabKey = 'M3' | 'ME' | 'M4' | 'M5' | 'M7' | 'MU' | 'MM' | 'MI'

const BINDING_STATUS_LABELS: Record<'implemented' | 'planned' | 'needs-verification', string> = {
  implemented: '已实现',
  planned: '规划中',
  'needs-verification': '待核验',
}

function getBindingStatusVariant(
  status: 'implemented' | 'planned' | 'needs-verification' | undefined,
): 'success' | 'warning' | 'outline' {
  if (status === 'implemented') return 'success'
  if (status === 'planned' || status === 'needs-verification') return 'warning'
  return 'outline'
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

function matchesFilter(needle: string, fields: readonly (string | undefined)[]): boolean {
  if (needle === '') return true
  const combined = fields
    .filter((item): item is string => item !== undefined && item !== '')
    .join(' ')
    .toLowerCase()
  return combined.includes(needle)
}

export function OntologyModelsExplorer({
  projection,
  meta,
}: {
  projection: ClinMeshOntologyProjection
  meta: PortalBuildMeta
}): React.JSX.Element {
  const [activeTab, setActiveTab] = useState<ModelTabKey>('M3')
  const [keyword, setKeyword] = useState('')
  const needle = keyword.trim().toLowerCase()

  const objectById = useMemo(
    () => new Map<string, ClinMeshBusinessObjectProjection>(projection.businessObjects.map(o => [o.id, o])),
    [projection.businessObjects],
  )
  const actionById = useMemo(
    () => new Map<string, ProjectedAction>(projection.models.M2.actions.map(a => [a.id, a])),
    [projection.models.M2.actions],
  )
  const fixtureByOperationId = useMemo(() => {
    const map = new Map<string, string>()
    for (const fix of projection.actionPlayground.fixtures) {
      if (!map.has(fix.operationId)) map.set(fix.operationId, fix.id)
    }
    return map
  }, [projection.actionPlayground.fixtures])

  const resolveObjectLink = (objIdOrName: string): { label: string; to: string } => {
    const found = objectById.get(objIdOrName)
      ?? projection.businessObjects.find(o => o.name === objIdOrName || o.alias === objIdOrName)
    if (found !== undefined) {
      return {
        label: found.displayName,
        to: `/ontology/?object=${encodeURIComponent(found.name)}`,
      }
    }
    return { label: objIdOrName, to: '/ontology/' }
  }

  const resolveActionLink = (actionId: string): { label: string; to: string } => {
    const action = actionById.get(actionId)
    if (action?.operation !== undefined) {
      const fixId = fixtureByOperationId.get(action.operation.id)
      return {
        label: `${action.displayName} (${action.operation.id})`,
        to: fixId !== undefined
          ? `/ontology/actions?fixture=${encodeURIComponent(fixId)}`
          : `/ontology/actions?operation=${encodeURIComponent(action.operation.id)}`,
      }
    }
    return { label: action?.displayName ?? actionId, to: '/ontology/actions' }
  }

  const filteredRules = useMemo(
    () =>
      projection.models.M3.rules.filter(rule =>
        matchesFilter(needle, [
          rule.id,
          rule.name,
          rule.alias,
          rule.ruleType,
          rule.scope,
          rule.description,
          rule.expression,
          rule.violationMessage,
          ...rule.errorCodes,
          ...rule.referencedObjectIds,
        ]),
      ),
    [needle, projection.models.M3.rules],
  )

  const filteredEvents = useMemo(
    () =>
      projection.models.ME.events.filter(ev =>
        matchesFilter(needle, [
          ev.id,
          ev.name,
          ev.label,
          ev.description,
          ev.sourceObjectId,
          ev.producerBehaviorRef,
          ev.outboxKind,
          ev.orderingSemantic,
        ]),
      ),
    [needle, projection.models.ME.events],
  )

  const filteredAutomations = useMemo(
    () =>
      projection.models.M4.automations.filter(auto =>
        matchesFilter(needle, [
          auto.id,
          auto.name,
          auto.kindLabelZh,
          auto.kindLabelEn,
          auto.description,
          auto.triggerEventRef,
          auto.triggerBehaviorRef,
          ...auto.involvedObjectIds,
        ]),
      ),
    [needle, projection.models.M4.automations],
  )

  const filteredRoles = useMemo(
    () =>
      projection.models.M5.roles.filter(role =>
        matchesFilter(needle, [
          role.id,
          role.name,
          role.roleCode,
          role.kindLabelZh,
          role.kindLabelEn,
          role.dataScope,
          role.abacCondition,
          role.description,
          ...role.abacDimensions,
          ...role.allowedActionIds,
        ]),
      ),
    [needle, projection.models.M5.roles],
  )

  const filteredPermissions = useMemo(
    () =>
      projection.models.M5.permissions.filter(perm =>
        matchesFilter(needle, [
          perm.id,
          perm.name,
          perm.code,
          perm.targetAggregate,
          perm.abacCondition,
          ...perm.allowedBehaviors,
        ]),
      ),
    [needle, projection.models.M5.permissions],
  )

  const filteredQueries = useMemo(
    () =>
      projection.models.M7.queries.filter(qr =>
        matchesFilter(needle, [
          qr.id,
          qr.name,
          qr.alias,
          qr.queryType,
          qr.behaviorRef,
          qr.description,
          qr.primarySource.aggregateRef,
          qr.referenceSql.sql,
        ]),
      ),
    [needle, projection.models.M7.queries],
  )

  const filteredScreens = useMemo(
    () =>
      projection.models.MU.screens.filter(scr =>
        matchesFilter(needle, [
          scr.screenId,
          scr.name,
          scr.screenType,
          scr.route,
          scr.description,
          ...scr.roleRefs,
          ...scr.uiComponents.map(c => `${c.componentName} ${c.sourcePath}`),
        ]),
      ),
    [needle, projection.models.MU.screens],
  )

  const filteredMappings = useMemo(
    () =>
      projection.models.MM.mappings.filter(mp =>
        matchesFilter(needle, [
          mp.id,
          mp.objectRef,
          mp.objectName,
          mp.mappingNote,
          ...mp.tableMappings.map(t => `${t.tableName} ${t.tableRole} ${t.primaryKey}`),
        ]),
      ),
    [needle, projection.models.MM.mappings],
  )

  const filteredInterfaces = useMemo(
    () =>
      projection.models.MI.interfaces.filter(intf =>
        matchesFilter(needle, [
          intf.interfaceId,
          intf.name,
          intf.direction,
          intf.interfaceCategory,
          intf.protocol,
          intf.providerSystem,
          intf.consumerSystem,
          intf.businessPurpose,
          intf.contractNote,
          intf.relatedEntityRef,
          intf.relatedBehaviorRef,
        ]),
      ),
    [needle, projection.models.MI.interfaces],
  )

  return (
    <div className="clinmesh-portal-stage space-y-6">
      {/* 11-Model cross-entry navigation & search bar */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge>11 模型全量投影索引</Badge>
              <Badge variant="outline">
                域：{projection.meta.domain} · v{projection.meta.version}
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <PortalLink className="inline-flex items-center gap-1 font-medium text-info hover:underline" to="/ontology/">
                M1 对象浏览器（{projection.meta.counts.businessObjects}）
                <ArrowRightIcon aria-hidden="true" className="size-3" />
              </PortalLink>
              <PortalLink className="inline-flex items-center gap-1 font-medium text-info hover:underline" to="/ontology/actions">
                M2 动作演练场（{projection.meta.counts.actions}）
                <ArrowRightIcon aria-hidden="true" className="size-3" />
              </PortalLink>
              <PortalLink className="inline-flex items-center gap-1 font-medium text-info hover:underline" to="/workflows/">
                M6 协作流（{projection.meta.counts.workflows}）
                <ArrowRightIcon aria-hidden="true" className="size-3" />
              </PortalLink>
              <PortalLink className="inline-flex items-center gap-1 font-medium text-info hover:underline" to="/ui/">
                真实 UI 画廊
                <ArrowRightIcon aria-hidden="true" className="size-3" />
              </PortalLink>
            </div>
          </div>
          <CardDescription>
            在下方切换浏览 M3 业务规则、ME 业务事件、M4 业务联动（Automation）、M5 岗位与授权（Practitioner Role &amp; Authorization Policy）、M7 查询、MU 界面、MM 存储与 FHIR 映射以及 MI 对外接口。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[240px] flex-1">
              <SearchIcon
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                aria-label="筛选本体模型条目"
                className="pl-8"
                onChange={event => { setKeyword(event.target.value) }}
                placeholder="按 ID、名称、错误码、岗位码、表名或协议过滤当前标签页条目…"
                type="search"
                value={keyword}
              />
            </div>
            {keyword !== '' ? (
              <Button onClick={() => { setKeyword('') }} size="sm" type="button" variant="ghost">
                清空筛选
              </Button>
            ) : null}
          </div>
        </CardContent>
      </Card>

      {/* Main 8-tab model browser */}
      <Tabs onValueChange={value => { if (value !== null) setActiveTab(value as ModelTabKey) }} value={activeTab}>
        <TabsList className="h-auto flex-wrap gap-1 p-1">
          <TabsTrigger value="M3">M3 业务规则 ({filteredRules.length})</TabsTrigger>
          <TabsTrigger value="ME">ME 业务事件 ({filteredEvents.length})</TabsTrigger>
          <TabsTrigger value="M4">M4 业务联动 ({filteredAutomations.length})</TabsTrigger>
          <TabsTrigger value="M5">M5 岗位与授权 ({filteredRoles.length})</TabsTrigger>
          <TabsTrigger value="M7">M7 查询与报表 ({filteredQueries.length})</TabsTrigger>
          <TabsTrigger value="MU">MU 界面与组件 ({filteredScreens.length})</TabsTrigger>
          <TabsTrigger value="MM">MM 存储与 FHIR 映射 ({filteredMappings.length})</TabsTrigger>
          <TabsTrigger value="MI">MI 对外接口 ({filteredInterfaces.length})</TabsTrigger>
        </TabsList>

        {/* M3 Business Rules */}
        <TabsContent className="mt-4 space-y-4" value="M3">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-1.5 text-sm">
                <ShieldCheckIcon aria-hidden="true" className="size-4 text-info" />
                M3 {projection.models.M3.vocabulary.displayLabelZh}（{projection.models.M3.vocabulary.displayLabelEn}）
              </CardTitle>
              <CardDescription>{projection.models.M3.vocabulary.descriptionZh}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {filteredRules.length === 0 ? (
                <p className="text-xs text-muted-foreground">未找到匹配的业务规则。</p>
              ) : (
                filteredRules.map(rule => (
                  <details className="rounded-lg border border-border bg-muted/20 p-3 text-xs" key={rule.id}>
                    <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-foreground">{rule.name}</span>
                        <Badge variant="outline">{rule.id}</Badge>
                        <Badge variant="secondary">{rule.ruleType}</Badge>
                        {rule.bindingStatus === undefined ? null : (
                          <Badge variant={getBindingStatusVariant(rule.bindingStatus)}>
                            {BINDING_STATUS_LABELS[rule.bindingStatus]}
                          </Badge>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {rule.errorCodes.map(code => (
                          <Badge key={code} variant="destructive">{code}</Badge>
                        ))}
                      </div>
                    </summary>
                    <div className="mt-3 space-y-2 border-t border-border pt-2.5">
                      {rule.description === undefined ? null : (
                        <p className="text-muted-foreground">{rule.description}</p>
                      )}
                      <div className="rounded bg-muted px-2.5 py-1.5 font-mono text-[11px] text-foreground">
                        {rule.expression}
                      </div>
                      {rule.violationMessage === undefined ? null : (
                        <div className="text-foreground/90">
                          <span className="font-medium text-destructive">违例提示：</span>
                          {rule.violationMessage}
                        </div>
                      )}
                      {rule.referencedObjectIds.length > 0 ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-muted-foreground">关联业务对象：</span>
                          {rule.referencedObjectIds.map(oid => {
                            const link = resolveObjectLink(oid)
                            return (
                              <PortalLink
                                className="rounded border border-border bg-card px-2 py-0.5 font-medium text-info hover:border-info"
                                key={oid}
                                to={link.to}
                              >
                                {link.label}
                              </PortalLink>
                            )
                          })}
                        </div>
                      ) : null}
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        {rule.docRef === undefined ? null : (
                          <SourceLink
                            {...(rule.docRef.anchor !== undefined ? { anchor: rule.docRef.anchor } : {})}
                            label={rule.docRef.label ?? rule.docRef.path}
                            meta={meta}
                            path={rule.docRef.path}
                          />
                        )}
                        {rule.sourceRefs.map(ref => (
                          <SourceLink key={ref.path} label={ref.label ?? ref.path} meta={meta} path={ref.path} />
                        ))}
                        {rule.testRefs.map(tp => (
                          <SourceLink key={tp} label={`测试: ${tp}`} meta={meta} path={tp} />
                        ))}
                      </div>
                    </div>
                  </details>
                ))
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ME Business Events */}
        <TabsContent className="mt-4 space-y-4" value="ME">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-1.5 text-sm">
                <ZapIcon aria-hidden="true" className="size-4 text-info" />
                ME {projection.models.ME.vocabulary.displayLabelZh}（{projection.models.ME.vocabulary.displayLabelEn}）
              </CardTitle>
              <CardDescription>{projection.models.ME.vocabulary.descriptionZh}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {filteredEvents.length === 0 ? (
                <p className="text-xs text-muted-foreground">未找到匹配的业务事件。</p>
              ) : (
                filteredEvents.map(ev => {
                  const sourceObj = resolveObjectLink(ev.sourceObjectId)
                  const producerAct = resolveActionLink(ev.producerBehaviorRef)
                  return (
                    <details className="rounded-lg border border-border bg-muted/20 p-3 text-xs" key={ev.id}>
                      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono font-semibold text-foreground">{ev.name}</span>
                          <span className="text-muted-foreground">— {ev.label}</span>
                          <Badge variant="outline">{ev.id}</Badge>
                          <Badge variant="secondary">{ev.orderingSemantic}</Badge>
                          {ev.outboxKind === undefined ? null : (
                            <Badge variant="info">outbox: {ev.outboxKind}</Badge>
                          )}
                        </div>
                        {ev.bindingStatus === undefined ? null : (
                          <Badge variant={getBindingStatusVariant(ev.bindingStatus)}>
                            {BINDING_STATUS_LABELS[ev.bindingStatus]}
                          </Badge>
                        )}
                      </summary>
                      <div className="mt-3 space-y-2 border-t border-border pt-2.5">
                        {ev.description === undefined ? null : (
                          <p className="text-muted-foreground">{ev.description}</p>
                        )}
                        <div className="flex flex-wrap items-center gap-3">
                          <span>
                            来源对象：
                            <PortalLink className="font-medium text-info hover:underline" to={sourceObj.to}>
                              {sourceObj.label}
                            </PortalLink>
                          </span>
                          <span>
                            产出动作：
                            <PortalLink className="font-medium text-info hover:underline" to={producerAct.to}>
                              {producerAct.label}
                            </PortalLink>
                          </span>
                        </div>
                        {ev.payload.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5">
                            {ev.payload.map(field => (
                              <span className="rounded border border-border bg-card px-2 py-0.5 font-mono text-[11px]" key={field.name}>
                                {field.name}: {field.type}
                                {field.label !== undefined ? ` (${field.label})` : ''}
                              </span>
                            ))}
                          </div>
                        ) : null}
                        {ev.subscribers.length > 0 ? (
                          <div className="space-y-1">
                            <div className="font-medium text-foreground">订阅者（{ev.subscribers.length}）：</div>
                            {ev.subscribers.map(sub => (
                              <div className="rounded border border-border bg-card p-2" key={`${sub.subscriberRef}:${sub.deliveryMode}`}>
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <Badge variant="outline">{sub.deliveryMode}</Badge>
                                  <code className="font-mono text-foreground">{sub.subscriberRef}</code>
                                </div>
                                {sub.description === undefined ? null : (
                                  <p className="mt-1 text-muted-foreground">{sub.description}</p>
                                )}
                              </div>
                            ))}
                          </div>
                        ) : null}
                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          {ev.docRef === undefined ? null : (
                            <SourceLink
                              {...(ev.docRef.anchor !== undefined ? { anchor: ev.docRef.anchor } : {})}
                              label={ev.docRef.label ?? ev.docRef.path}
                              meta={meta}
                              path={ev.docRef.path}
                            />
                          )}
                          {ev.sourceRefs.map(ref => (
                            <SourceLink key={ref.path} label={ref.label ?? ref.path} meta={meta} path={ref.path} />
                          ))}
                        </div>
                      </div>
                    </details>
                  )
                })
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* M4 Business Automations (strictly Automation / 业务联动) */}
        <TabsContent className="mt-4 space-y-4" value="M4">
          <Card>
            <CardHeader className="pb-2">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle className="flex items-center gap-1.5 text-sm">
                  <WorkflowIcon aria-hidden="true" className="size-4 text-info" />
                  M4 业务联动（Automation）
                </CardTitle>
                <Badge variant="info">事件与持久 Outbox 驱动编排</Badge>
              </div>
              <CardDescription>
                {projection.models.M4.vocabulary.descriptionZh}（对外统一称为「业务联动 / Automation」，与仿真域实验运行严格区分。）
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {filteredAutomations.length === 0 ? (
                <p className="text-xs text-muted-foreground">未找到匹配的业务联动条目。</p>
              ) : (
                filteredAutomations.map(auto => (
                  <details className="rounded-lg border border-border bg-muted/20 p-3.5 text-xs" key={auto.id} open>
                    <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="info">{auto.kindLabelZh} ({auto.kindLabelEn})</Badge>
                        <span className="font-semibold text-foreground">{auto.name}</span>
                        <Badge variant="outline">{auto.id}</Badge>
                      </div>
                      {auto.bindingStatus === undefined ? null : (
                        <Badge variant={getBindingStatusVariant(auto.bindingStatus)}>
                          {BINDING_STATUS_LABELS[auto.bindingStatus]}
                        </Badge>
                      )}
                    </summary>
                    <div className="mt-3 space-y-2.5 border-t border-border pt-2.5">
                      {auto.description === undefined ? null : (
                        <p className="text-foreground/90">{auto.description}</p>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-muted-foreground">触发事件：</span>
                        <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
                          {auto.triggerEventRef}
                        </code>
                        {auto.triggerBehaviorRef === undefined ? null : (
                          <>
                            <span className="text-muted-foreground">· 触发动作：</span>
                            <PortalLink
                              className="font-medium text-info hover:underline"
                              to={resolveActionLink(auto.triggerBehaviorRef).to}
                            >
                              {resolveActionLink(auto.triggerBehaviorRef).label}
                            </PortalLink>
                          </>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-muted-foreground">涉及业务对象：</span>
                        {auto.involvedObjectIds.map(oid => {
                          const link = resolveObjectLink(oid)
                          return (
                            <PortalLink
                              className="rounded border border-border bg-card px-2 py-0.5 font-medium text-info hover:border-info"
                              key={oid}
                              to={link.to}
                            >
                              {link.label}
                            </PortalLink>
                          )
                        })}
                      </div>
                      {auto.steps.length > 0 ? (
                        <ol className="space-y-1.5">
                          {auto.steps.map(step => (
                            <li className="rounded border border-border bg-card p-2" key={`${auto.id}:${step.stepOrder}:${step.refId}`}>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant="secondary">步骤 {step.stepOrder}</Badge>
                                <Badge variant="outline">{step.stepType}</Badge>
                                <code className="font-mono text-foreground">{step.refId}</code>
                              </div>
                              {step.description === undefined ? null : (
                                <p className="mt-1 text-muted-foreground">{step.description}</p>
                              )}
                            </li>
                          ))}
                        </ol>
                      ) : null}
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        {auto.docRef === undefined ? null : (
                          <SourceLink
                            {...(auto.docRef.anchor !== undefined ? { anchor: auto.docRef.anchor } : {})}
                            label={auto.docRef.label ?? auto.docRef.path}
                            meta={meta}
                            path={auto.docRef.path}
                          />
                        )}
                        {auto.sourceRefs.map(ref => (
                          <SourceLink key={ref.path} label={ref.label ?? ref.path} meta={meta} path={ref.path} />
                        ))}
                        {auto.testRefs.map(tp => (
                          <SourceLink key={tp} label={`测试: ${tp}`} meta={meta} path={tp} />
                        ))}
                      </div>
                    </div>
                  </details>
                ))
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* M5 Practitioner Role & Authorization Policy */}
        <TabsContent className="mt-4 space-y-4" value="M5">
          <Card>
            <CardHeader className="pb-2">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle className="flex items-center gap-1.5 text-sm">
                  <SparklesIcon aria-hidden="true" className="size-4 text-info" />
                  M5 岗位与授权（Practitioner Role &amp; Authorization Policy）
                </CardTitle>
                <Badge variant="info">
                  {filteredRoles.length} 岗位 · {filteredPermissions.length} 权限策略
                </Badge>
              </div>
              <CardDescription>{projection.models.M5.vocabulary.descriptionZh}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {filteredRoles.length === 0 ? (
                <p className="text-xs text-muted-foreground">未找到匹配的岗位与授权策略。</p>
              ) : (
                <div className="space-y-3">
                  {filteredRoles.map(role => (
                    <details className="rounded-lg border border-border bg-muted/20 p-3 text-xs" key={role.id} open>
                      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="info">{role.kindLabelZh}</Badge>
                          <span className="font-semibold text-foreground">{role.name}</span>
                          <Badge variant="secondary">{role.roleCode}</Badge>
                          <Badge variant="outline">数据域: {role.dataScope}</Badge>
                        </div>
                        {role.bindingStatus === undefined ? null : (
                          <Badge variant={getBindingStatusVariant(role.bindingStatus)}>
                            {BINDING_STATUS_LABELS[role.bindingStatus]}
                          </Badge>
                        )}
                      </summary>
                      <div className="mt-3 space-y-2 border-t border-border pt-2.5">
                        {role.description === undefined ? null : (
                          <p className="text-muted-foreground">{role.description}</p>
                        )}
                        {role.abacCondition === undefined ? null : (
                          <div className="rounded bg-muted px-2.5 py-1.5 font-mono text-[11px] text-foreground">
                            ABAC: {role.abacCondition}
                          </div>
                        )}
                        {role.abacDimensions.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1">
                            <span className="text-muted-foreground">ABAC 维度：</span>
                            {role.abacDimensions.map(dim => (
                              <Badge key={dim} variant="outline">{dim}</Badge>
                            ))}
                          </div>
                        ) : null}
                        {role.allowedActionIds.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-muted-foreground">授权业务动作（{role.allowedActionIds.length}）：</span>
                            {role.allowedActionIds.map(aid => {
                              const actLink = resolveActionLink(aid)
                              return (
                                <PortalLink
                                  className="rounded border border-border bg-card px-2 py-0.5 font-mono text-[11px] text-info hover:border-info"
                                  key={aid}
                                  to={actLink.to}
                                >
                                  {actLink.label}
                                </PortalLink>
                              )
                            })}
                          </div>
                        ) : null}
                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          {role.sourceRefs.map(ref => (
                            <SourceLink key={ref.path} label={ref.label ?? ref.path} meta={meta} path={ref.path} />
                          ))}
                          {role.testRefs.map(tp => (
                            <SourceLink key={tp} label={`测试: ${tp}`} meta={meta} path={tp} />
                          ))}
                        </div>
                      </div>
                    </details>
                  ))}
                </div>
              )}

              {/* Permission matrix */}
              {filteredPermissions.length > 0 ? (
                <details className="rounded-lg border border-border bg-card p-3 text-xs">
                  <summary className="cursor-pointer font-semibold text-foreground hover:text-info">
                    展开细粒度权限目录（{filteredPermissions.length} 项 Permissions）
                  </summary>
                  <div className="mt-2.5 overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-border text-muted-foreground">
                          <th className="py-1.5 pr-3 font-medium">权限码 / 名称</th>
                          <th className="py-1.5 pr-3 font-medium">目标对象</th>
                          <th className="py-1.5 font-medium">ABAC 条件</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredPermissions.map(perm => {
                          const targetLink = resolveObjectLink(perm.targetAggregate)
                          return (
                            <tr className="border-b border-border/50 align-top" key={perm.id}>
                              <td className="py-1.5 pr-3">
                                <div className="font-mono font-medium text-foreground">{perm.code}</div>
                                <div className="text-muted-foreground">{perm.name}</div>
                              </td>
                              <td className="py-1.5 pr-3">
                                <PortalLink className="font-medium text-info hover:underline" to={targetLink.to}>
                                  {targetLink.label}
                                </PortalLink>
                              </td>
                              <td className="py-1.5 font-mono text-[11px] text-muted-foreground">
                                {perm.abacCondition ?? '—'}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                </details>
              ) : null}
            </CardContent>
          </Card>
        </TabsContent>

        {/* M7 Queries & Read Views */}
        <TabsContent className="mt-4 space-y-4" value="M7">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-1.5 text-sm">
                <TableIcon aria-hidden="true" className="size-4 text-info" />
                M7 {projection.models.M7.vocabulary.displayLabelZh}（{projection.models.M7.vocabulary.displayLabelEn}）
              </CardTitle>
              <CardDescription>{projection.models.M7.vocabulary.descriptionZh}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {filteredQueries.length === 0 ? (
                <p className="text-xs text-muted-foreground">未找到匹配的只读查询与报表视图。</p>
              ) : (
                filteredQueries.map(qr => {
                  const primaryObj = resolveObjectLink(qr.primarySource.aggregateRef)
                  const boundAct = resolveActionLink(qr.behaviorRef)
                  return (
                    <details className="rounded-lg border border-border bg-muted/20 p-3 text-xs" key={qr.id}>
                      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-foreground">{qr.name}</span>
                          <Badge variant="outline">{qr.id}</Badge>
                          <Badge variant="secondary">{qr.queryType}</Badge>
                        </div>
                        <span className="font-mono text-[11px] text-muted-foreground">{qr.behaviorRef}</span>
                      </summary>
                      <div className="mt-3 space-y-2 border-t border-border pt-2.5">
                        {qr.description === undefined ? null : (
                          <p className="text-muted-foreground">{qr.description}</p>
                        )}
                        <div className="flex flex-wrap items-center gap-3">
                          <span>
                            主查询对象：
                            <PortalLink className="font-medium text-info hover:underline" to={primaryObj.to}>
                              {primaryObj.label}
                            </PortalLink>
                          </span>
                          <span>
                            绑定动作：
                            <PortalLink className="font-medium text-info hover:underline" to={boundAct.to}>
                              {boundAct.label}
                            </PortalLink>
                          </span>
                        </div>
                        {qr.resultColumns.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5">
                            {qr.resultColumns.map(col => (
                              <span className="rounded border border-border bg-card px-2 py-0.5 font-mono text-[11px]" key={col.name}>
                                {col.name}: {col.dataType} ({col.label})
                              </span>
                            ))}
                          </div>
                        ) : null}
                        <pre className="overflow-x-auto rounded bg-muted p-2.5 font-mono text-[11px] text-foreground">
                          {qr.referenceSql.sql}
                        </pre>
                      </div>
                    </details>
                  )
                })
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* MU Workspace Screens & Real UI Components */}
        <TabsContent className="mt-4 space-y-4" value="MU">
          <Card>
            <CardHeader className="pb-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle className="flex items-center gap-1.5 text-sm">
                  <ComponentIcon aria-hidden="true" className="size-4 text-info" />
                  MU {projection.models.MU.vocabulary.displayLabelZh}（{projection.models.MU.vocabulary.displayLabelEn}）
                </CardTitle>
                <PortalLink className="inline-flex items-center gap-1 text-xs font-medium text-info hover:underline" to="/ui/">
                  打开真实 UI 组件画廊
                  <ArrowRightIcon aria-hidden="true" className="size-3.5" />
                </PortalLink>
              </div>
              <CardDescription>{projection.models.MU.vocabulary.descriptionZh}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {filteredScreens.length === 0 ? (
                <p className="text-xs text-muted-foreground">未找到匹配的工作台屏幕。</p>
              ) : (
                filteredScreens.map(scr => (
                  <details className="rounded-lg border border-border bg-muted/20 p-3 text-xs" key={scr.screenId} open>
                    <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-foreground">{scr.name}</span>
                        <Badge variant="outline">{scr.screenId}</Badge>
                        <Badge variant="secondary">{scr.screenType}</Badge>
                        {scr.route === undefined ? null : (
                          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">{scr.route}</code>
                        )}
                      </div>
                      {scr.bindingStatus === undefined ? null : (
                        <Badge variant={getBindingStatusVariant(scr.bindingStatus)}>
                          {BINDING_STATUS_LABELS[scr.bindingStatus]}
                        </Badge>
                      )}
                    </summary>
                    <div className="mt-3 space-y-2 border-t border-border pt-2.5">
                      {scr.description === undefined ? null : (
                        <p className="text-muted-foreground">{scr.description}</p>
                      )}
                      {scr.uiComponents.length > 0 ? (
                        <div className="space-y-1.5">
                          <div className="font-medium text-foreground">真实绑定 UI 组件：</div>
                          <div className="flex flex-wrap items-center gap-2">
                            {scr.uiComponents.map(comp => (
                              <div className="inline-flex items-center gap-1.5" key={comp.componentName}>
                                <PortalLink
                                  className="rounded border border-info/50 bg-info/10 px-2 py-0.5 font-mono font-medium text-info hover:underline"
                                  to="/ui/"
                                >
                                  {comp.componentName}
                                </PortalLink>
                                <SourceLink label={comp.sourcePath} meta={meta} path={comp.sourcePath} />
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : null}
                      <div className="text-muted-foreground">
                        受控元素：{scr.elements.length} 项 · 交互事件链：{scr.events.length} 条
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        {scr.sourceRefs.map(ref => (
                          <SourceLink key={ref.path} label={ref.label ?? ref.path} meta={meta} path={ref.path} />
                        ))}
                        {scr.testRefs.map(tp => (
                          <SourceLink key={tp} label={`测试: ${tp}`} meta={meta} path={tp} />
                        ))}
                      </div>
                    </div>
                  </details>
                ))
              )}

              {projection.models.MU.crossCuttingUi.length > 0 ? (
                <div className="space-y-2 border-t border-border pt-3 text-xs">
                  <div className="font-semibold text-foreground">
                    全局界面守卫与横切交互（{projection.models.MU.crossCuttingUi.length} 项）
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {projection.models.MU.crossCuttingUi.map(cc => (
                      <div className="rounded-md border border-border bg-card p-2.5" key={cc.id}>
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-foreground">{cc.name}</span>
                          <Badge variant="outline">{cc.type}</Badge>
                        </div>
                        {cc.description === undefined ? null : (
                          <p className="mt-1 text-muted-foreground">{cc.description}</p>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </CardContent>
          </Card>
        </TabsContent>

        {/* MM Storage & FHIR Ownership Mapping */}
        <TabsContent className="mt-4 space-y-4" value="MM">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-1.5 text-sm">
                <DatabaseIcon aria-hidden="true" className="size-4 text-info" />
                MM {projection.models.MM.vocabulary.displayLabelZh}（{projection.models.MM.vocabulary.displayLabelEn}）
              </CardTitle>
              <CardDescription>{projection.models.MM.vocabulary.descriptionZh}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {filteredMappings.length === 0 ? (
                <p className="text-xs text-muted-foreground">未找到匹配的存储映射条目。</p>
              ) : (
                filteredMappings.map(mp => {
                  const objLink = resolveObjectLink(mp.objectRef)
                  const objInfo = objectById.get(mp.objectRef)
                  return (
                    <details className="rounded-lg border border-border bg-muted/20 p-3 text-xs" key={mp.id}>
                      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-foreground">{mp.objectName}</span>
                          <Badge variant="outline">{mp.id}</Badge>
                          {objInfo?.fhirResourceType !== undefined ? (
                            <Badge variant="info">FHIR R5 {objInfo.fhirResourceType}</Badge>
                          ) : (
                            <Badge variant="secondary">SQLite 领域表</Badge>
                          )}
                        </div>
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {mp.tableMappings.map(t => t.tableName).join(', ')}
                        </span>
                      </summary>
                      <div className="mt-3 space-y-2 border-t border-border pt-2.5">
                        {mp.mappingNote === undefined ? null : (
                          <p className="text-muted-foreground">{mp.mappingNote}</p>
                        )}
                        <div>
                          归属业务对象：
                          <PortalLink className="font-medium text-info hover:underline" to={objLink.to}>
                            {objLink.label}
                          </PortalLink>
                        </div>
                        <div className="space-y-2">
                          {mp.tableMappings.map(tbl => (
                            <div className="rounded border border-border bg-card p-2.5" key={tbl.tableName}>
                              <div className="flex flex-wrap items-center gap-2">
                                <code className="font-mono font-semibold text-foreground">{tbl.tableName}</code>
                                <Badge variant="secondary">{tbl.tableRole}</Badge>
                                <span className="text-muted-foreground">
                                  PK: <code className="font-mono">{tbl.primaryKey}</code>
                                </span>
                              </div>
                              {tbl.columnMappings.length > 0 ? (
                                <div className="mt-2 flex flex-wrap gap-1.5">
                                  {tbl.columnMappings.map(col => (
                                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]" key={`${tbl.tableName}:${col.column}`}>
                                      {col.attributeRef} → {col.column} ({col.columnType})
                                    </span>
                                  ))}
                                </div>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      </div>
                    </details>
                  )
                })
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* MI External Contract & Interface Surface */}
        <TabsContent className="mt-4 space-y-4" value="MI">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-1.5 text-sm">
                <GlobeIcon aria-hidden="true" className="size-4 text-info" />
                MI {projection.models.MI.vocabulary.displayLabelZh}（{projection.models.MI.vocabulary.displayLabelEn}）
              </CardTitle>
              <CardDescription>{projection.models.MI.vocabulary.descriptionZh}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {filteredInterfaces.length === 0 ? (
                <p className="text-xs text-muted-foreground">未找到匹配的对外契约接口。</p>
              ) : (
                filteredInterfaces.map(intf => (
                  <details className="rounded-lg border border-border bg-muted/20 p-3 text-xs" key={intf.interfaceId}>
                    <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-foreground">{intf.name}</span>
                        <Badge variant="outline">{intf.interfaceId}</Badge>
                        <Badge variant={intf.direction === 'PROVIDED' ? 'info' : 'warning'}>
                          {intf.direction}
                        </Badge>
                        <Badge variant="secondary">{intf.protocol} / {intf.format}</Badge>
                      </div>
                      {intf.idempotency === undefined ? null : (
                        <Badge variant="outline">{intf.idempotency}</Badge>
                      )}
                    </summary>
                    <div className="mt-3 space-y-2 border-t border-border pt-2.5">
                      {intf.businessPurpose === undefined ? null : (
                        <p className="text-foreground/90">{intf.businessPurpose}</p>
                      )}
                      {intf.contractNote === undefined ? null : (
                        <p className="text-muted-foreground">{intf.contractNote}</p>
                      )}
                      <div className="flex flex-wrap items-center gap-3 text-muted-foreground">
                        {intf.authMethod === undefined ? null : (
                          <span>鉴权：<code className="font-mono text-foreground">{intf.authMethod}</code></span>
                        )}
                        {intf.timeoutMs === undefined ? null : (
                          <span>超时：<code className="font-mono text-foreground">{intf.timeoutMs} ms</code></span>
                        )}
                        {intf.relatedEntityRef === undefined ? null : (
                          <span>
                            关联对象：
                            <PortalLink
                              className="font-medium text-info hover:underline"
                              to={resolveObjectLink(intf.relatedEntityRef).to}
                            >
                              {resolveObjectLink(intf.relatedEntityRef).label}
                            </PortalLink>
                          </span>
                        )}
                        {intf.relatedBehaviorRef === undefined ? null : (
                          <span>
                            关联动作：
                            <PortalLink
                              className="font-medium text-info hover:underline"
                              to={resolveActionLink(intf.relatedBehaviorRef).to}
                            >
                              {resolveActionLink(intf.relatedBehaviorRef).label}
                            </PortalLink>
                          </span>
                        )}
                      </div>
                      {intf.returnRules.length > 0 ? (
                        <div className="space-y-1">
                          <div className="font-medium text-foreground">返回码与异常处理规则：</div>
                          {intf.returnRules.map(rr => (
                            <div className="rounded border border-border bg-card p-2" key={`${intf.interfaceId}:${rr.code}`}>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant="destructive">{rr.code}</Badge>
                                {rr.httpStatus === undefined ? null : (
                                  <Badge variant="outline">HTTP {rr.httpStatus}</Badge>
                                )}
                                <span className="font-medium text-foreground">{rr.scenario}</span>
                              </div>
                              <p className="mt-1 text-muted-foreground">{rr.message}</p>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </details>
                ))
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  )
}
