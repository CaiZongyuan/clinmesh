import { useMemo } from 'react'
import type {
  ClinMeshBusinessObjectProjection,
  ProjectedAction,
} from '@clinmesh/ontology/projection'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import { Separator } from '@clinmesh/ui/components/separator'
import ArrowRightIcon from 'kubai-icons-react/line/icons/arrow-right'
import ArrowUpRightIcon from 'kubai-icons-react/line/icons/arrow-up-right'
import CheckCircle2Icon from 'kubai-icons-react/line/icons/circle-check'
import CircleDotIcon from 'kubai-icons-react/line/icons/circle-dot'
import FileCode2Icon from 'kubai-icons-react/line/icons/file-code'
import LockIcon from 'kubai-icons-react/line/icons/lock'
import NetworkIcon from 'kubai-icons-react/line/icons/network'
import PlayIcon from 'kubai-icons-react/line/icons/play'
import RadioIcon from 'kubai-icons-react/line/icons/radio'
import ShieldAlertIcon from 'kubai-icons-react/line/icons/shield-alert'
import ShieldCheckIcon from 'kubai-icons-react/line/icons/shield-check'
import TerminalIcon from 'kubai-icons-react/line/icons/terminal'
import UserCheckIcon from 'kubai-icons-react/line/icons/user-check'
import WorkflowIcon from 'kubai-icons-react/line/icons/workflow'
import ZapIcon from 'kubai-icons-react/line/icons/zap'
import { toEntityHubUrl, toOperationUrl } from '../../../lib/portal-routes.ts'
import { PortalLink } from '../../portal/portal-link.tsx'
import { SourceLink, type PortalBuildMeta } from '../../source-link.tsx'
import {
  BEHAVIOR_TYPE_LABELS,
  ORIGIN_LABELS,
  RISK_LABELS,
  RULE_TYPE_LABELS,
  getBehaviorBadgeVariant,
  getRiskBadgeVariant,
  resolveActionPlaygroundHref,
  type DerivedStateMachine,
  type OntologyLookup,
  type SelectionTarget,
  type StateMachineEdge,
  type StateMachineNode,
} from './model-helpers.ts'

export interface TransitionInspectorProps {
  readonly obj: ClinMeshBusinessObjectProjection
  readonly machine: DerivedStateMachine
  readonly lookup: OntologyLookup
  readonly meta: PortalBuildMeta
  readonly selection: SelectionTarget
  readonly selectedState: StateMachineNode | undefined
  readonly selectedEdge: StateMachineEdge | undefined
  readonly onSelectTarget: (next: SelectionTarget) => void
  readonly onSelectObject: (idOrName: string) => void
}

export function TransitionInspector({
  obj,
  machine,
  lookup,
  meta,
  selection,
  selectedState,
  selectedEdge,
  onSelectTarget,
  onSelectObject,
}: TransitionInspectorProps): React.JSX.Element {
  const selectedAction: ProjectedAction | undefined =
    selectedEdge?.actionId !== undefined
      ? lookup.actionById.get(selectedEdge.actionId)
      : undefined

  const outgoingFromState = useMemo(
    () => (selectedState !== undefined ? machine.edges.filter(e => e.from === selectedState.id) : []),
    [machine.edges, selectedState],
  )
  const incomingToState = useMemo(
    () => (selectedState !== undefined ? machine.edges.filter(e => e.to === selectedState.id) : []),
    [machine.edges, selectedState],
  )

  const queryActions = useMemo(
    () => obj.actions.filter(a => a.behaviorType === 'QUERY'),
    [obj.actions],
  )

  const rolesForAction = selectedAction !== undefined ? lookup.getRolesForAction(selectedAction) : []
  const permissionsForAction =
    selectedAction !== undefined ? lookup.getPermissionsForAction(selectedAction) : []
  const rulesForAction = selectedAction !== undefined ? lookup.getRulesForAction(selectedAction) : []
  const eventsForAction =
    selectedAction !== undefined ? lookup.getEventsForAction(selectedAction) : []
  const primaryFixture =
    selectedAction !== undefined ? lookup.getPrimaryFixtureForAction(selectedAction) : undefined

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[310px_minmax(0,1fr)]">
      {/* Left Navigation Column: All Transitions & States */}
      <Card size="sm">
        <CardHeader className="border-b border-border/60 pb-2">
          <CardTitle className="text-xs font-semibold">状态与转换清单（点击联动画布）</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 pt-3 text-xs">
          <div className="space-y-1">
            <div className="text-[11px] font-medium text-muted-foreground">
              转换边（{machine.edges.length}）
            </div>
            <div className="space-y-1">
              {machine.edges.map(edge => {
                const isActive = selection.kind === 'edge' && selection.edgeId === edge.id
                const fromLabel = edge.from === '__START__' ? '起始' : edge.from
                return (
                  <button
                    aria-label={`选择转换边：${edge.label}（${fromLabel} → ${edge.to}）`}
                    aria-pressed={isActive}
                    className={`w-full cursor-pointer rounded-md border px-2.5 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
                      isActive
                        ? 'border-info bg-info/10 text-foreground'
                        : 'border-border bg-background hover:border-info/50'
                    }`}
                    key={edge.id}
                    onClick={() => { onSelectTarget({ kind: 'edge', edgeId: edge.id }) }}
                    type="button"
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="truncate font-semibold text-foreground">{edge.label}</span>
                      <Badge
                        variant={
                          edge.origin === 'own-command'
                            ? 'info'
                            : edge.origin === 'cross-object'
                              ? 'success'
                              : 'outline'
                        }
                      >
                        {edge.origin === 'own-command'
                          ? '命令'
                          : edge.origin === 'own-handler'
                            ? '事件'
                            : edge.origin === 'cross-object'
                              ? '跨对象'
                              : '序贯'}
                      </Badge>
                    </div>
                    <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                      {edge.from === '__START__' ? '● 起始' : edge.from} → {edge.to}
                    </div>
                  </button>
                )
              })}
            </div>
          </div>

          <Separator />

          <div className="space-y-1">
            <div className="text-[11px] font-medium text-muted-foreground">
              状态节点（{machine.nodes.length}）
            </div>
            <div className="flex flex-wrap gap-1">
              {machine.nodes.map(node => {
                const isActive = selection.kind === 'state' && selection.stateId === node.id
                return (
                  <button
                    aria-label={`选择状态节点：${node.label}（${node.zhHint}）`}
                    aria-pressed={isActive}
                    className={`cursor-pointer rounded-md border px-2 py-1 font-mono text-[11px] transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
                      isActive
                        ? 'border-info bg-info/15 font-semibold text-info'
                        : 'border-border bg-muted/40 text-foreground hover:border-info/50'
                    }`}
                    key={node.id}
                    onClick={() => { onSelectTarget({ kind: 'state', stateId: node.id }) }}
                    type="button"
                  >
                    {node.label}
                  </button>
                )
              })}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Right Deep Contract Panel */}
      <Card
        aria-label={
          selectedEdge !== undefined
            ? `转换边契约透视：${selectedEdge.label}`
            : selectedState !== undefined
              ? `状态节点视角：${selectedState.label}`
              : `${obj.name} 契约详情`
        }
        role="region"
        size="sm"
      >
        {selectedEdge !== undefined ? (
          <>
            <CardHeader className="border-b border-border/60">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="info">转换边契约透视</Badge>
                  <Badge variant="outline">{ORIGIN_LABELS[selectedEdge.origin]}</Badge>
                  {selectedAction?.operation !== undefined ? (
                    <Badge variant={getRiskBadgeVariant(selectedAction.operation.risk)}>
                      {RISK_LABELS[selectedAction.operation.risk]}
                    </Badge>
                  ) : null}
                </div>
                <div className="flex items-center gap-1.5 font-mono text-xs">
                  <span className="rounded bg-muted px-2 py-0.5 text-foreground">
                    {selectedEdge.from === '__START__' ? '● START' : selectedEdge.from}
                  </span>
                  <ArrowRightIcon aria-hidden="true" className="size-3.5 text-info" />
                  <span className="rounded bg-info/15 px-2 py-0.5 font-semibold text-info">
                    {selectedEdge.to}
                  </span>
                </div>
              </div>
              <CardTitle className="mt-1 text-base">
                {selectedAction !== undefined
                  ? `${selectedAction.alias}（${selectedAction.name}）`
                  : selectedEdge.label}
              </CardTitle>
              <CardDescription className="text-xs">
                {selectedEdge.note ?? selectedAction?.description ?? '该状态转换由门诊业务本体投影生成。'}
              </CardDescription>
            </CardHeader>

            <CardContent className="space-y-4 pt-4 text-xs">
              {selectedAction === undefined ? (
                <div className="rounded-lg border border-dashed border-border bg-muted/30 p-4 text-muted-foreground">
                  该边为本体声明的生命周期序贯阶段（{selectedEdge.from} → {selectedEdge.to}），未直接绑定单一独立 M2 动作，通常由外部通道回执、工作台交互或上游协同任务推进。
                </div>
              ) : (
                <>
                  {/* Cross-object action shortcut */}
                  {selectedAction.ownerObjectId !== obj.id ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-success/40 bg-success/5 px-3 py-2">
                      <span className="text-foreground">
                        该转换由关联对象{' '}
                        <strong className="font-mono">
                          {lookup.objectById.get(selectedAction.ownerObjectId)?.displayName
                            ?? selectedAction.ownerObjectId}
                        </strong>{' '}
                        的动作 <code className="font-mono">{selectedAction.id}</code> 驱动。
                      </span>
                      <Button
                        aria-label={`切换到归属对象 ${lookup.objectById.get(selectedAction.ownerObjectId)?.name ?? selectedAction.ownerObjectId}`}
                        onClick={() => { onSelectObject(selectedAction.ownerObjectId) }}
                        size="xs"
                        type="button"
                        variant="outline"
                      >
                        切换到归属对象 →
                      </Button>
                    </div>
                  ) : null}

                  {/* 4-Card Contract Breakdown: M5 Roles, M3 Rules, ME Events, Operation & Source */}
                  <div className="grid gap-3 md:grid-cols-2">
                    {/* 1. M5 Authorized Roles & Permissions */}
                    <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
                      <div className="flex items-center gap-1.5 font-semibold text-foreground">
                        <UserCheckIcon aria-hidden="true" className="size-3.5 text-success" />
                        <span>授权岗位与权限（M5）</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {rolesForAction.length === 0 ? (
                          <Badge variant="outline">受控系统上下文 / 内核自动执行</Badge>
                        ) : (
                          rolesForAction.map(role => (
                            <div
                              className="w-full rounded border border-border/70 bg-background p-2"
                              key={role.id}
                            >
                              <div className="flex items-center justify-between gap-1">
                                <span className="font-semibold text-foreground">{role.name}</span>
                                <Badge variant="secondary">{role.roleCode}</Badge>
                              </div>
                              <div className="mt-1 text-[11px] text-muted-foreground">
                                数据范围：{role.dataScope}
                              </div>
                              {role.abacCondition !== undefined ? (
                                <div className="mt-1 font-mono text-[10px] break-all text-info">
                                  {role.abacCondition}
                                </div>
                              ) : null}
                            </div>
                          ))
                        )}
                      </div>
                      {permissionsForAction.map(perm => (
                        <div
                          className="rounded bg-background/80 px-2 py-1 font-mono text-[10px] text-muted-foreground"
                          key={perm.id}
                        >
                          <LockIcon aria-hidden="true" className="mr-1 inline size-3" />
                          {perm.code} · {perm.name}
                        </div>
                      ))}
                    </div>

                    {/* 2. M3 Rule Gates & Preconditions */}
                    <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
                      <div className="flex items-center gap-1.5 font-semibold text-foreground">
                        <ShieldCheckIcon aria-hidden="true" className="size-3.5 text-warning" />
                        <span>门禁规则与前置条件（M3）</span>
                      </div>
                      {rulesForAction.length === 0 && selectedAction.preconditions.length === 0 ? (
                        <p className="text-muted-foreground">
                          该动作无额外 M3 阻断规则（遵循聚合不变量与权限校验）。
                        </p>
                      ) : (
                        <div className="space-y-2">
                          {selectedAction.preconditions.map(pre => (
                            <div
                              className="rounded border border-warning/40 bg-warning/5 p-2"
                              key={pre.name}
                            >
                              <div className="font-mono text-[10px] font-semibold text-foreground">
                                {pre.expression}
                              </div>
                              <div className="mt-0.5 text-[11px] text-muted-foreground">
                                {pre.violationMessage}
                              </div>
                            </div>
                          ))}
                          {rulesForAction.map(rule => (
                            <div
                              className="rounded border border-warning/40 bg-background p-2"
                              key={rule.id}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-1">
                                <span className="font-semibold text-foreground">
                                  {rule.alias || rule.name}
                                </span>
                                <div className="flex items-center gap-1">
                                  <Badge variant="warning">{RULE_TYPE_LABELS[rule.ruleType]}</Badge>
                                  <PortalLink
                                    className="inline-flex items-center gap-0.5 font-mono text-[10px] text-info hover:underline"
                                    title={`在实体枢纽查看规则 ${rule.id}`}
                                    to={toEntityHubUrl(`rule:${rule.id}`)}
                                  >
                                    {rule.id}
                                    <ArrowUpRightIcon aria-hidden="true" className="size-2.5" />
                                  </PortalLink>
                                </div>
                              </div>
                              <div className="mt-1 font-mono text-[10px] break-all text-muted-foreground">
                                {rule.expression}
                              </div>
                              {rule.violationMessage !== undefined ? (
                                <div className="mt-1 text-[11px] text-warning">
                                  {rule.violationMessage}
                                </div>
                              ) : null}
                              {rule.errorCodes.length > 0 ? (
                                <div className="mt-1 flex flex-wrap gap-1">
                                  {rule.errorCodes.map(code => (
                                    <Badge key={code} variant="destructive">
                                      {code}
                                    </Badge>
                                  ))}
                                </div>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* 3. StateChanges & ME Domain Events */}
                    <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
                      <div className="flex items-center gap-1.5 font-semibold text-foreground">
                        <RadioIcon aria-hidden="true" className="size-3.5 text-info" />
                        <span>字段变更与触发事件（StateChanges + ME）</span>
                      </div>
                      {selectedAction.stateChanges.length > 0 ? (
                        <div className="space-y-1">
                          {selectedAction.stateChanges.map(sc => (
                            <div
                              className="flex items-center justify-between gap-2 rounded bg-background px-2 py-1 font-mono text-[11px]"
                              key={`${sc.targetField}:${sc.expression}`}
                            >
                              <span className="text-foreground">{sc.targetField}</span>
                              <span className="text-success">
                                {sc.changeType} → {sc.expression}
                              </span>
                            </div>
                          ))}
                        </div>
                      ) : null}
                      {eventsForAction.length === 0 ? (
                        <p className="text-muted-foreground">不产出独立领域事件。</p>
                      ) : (
                        eventsForAction.map(ev => (
                          <div
                            className="rounded border border-info/30 bg-info/5 p-2"
                            key={ev.id}
                          >
                            <div className="font-mono font-semibold text-info">{ev.name}</div>
                            <div className="text-foreground">{ev.label}</div>
                            <div className="mt-1 text-[10px] text-muted-foreground">
                              顺序语义：{ev.orderingSemantic} · 载荷字段 {ev.payload.length} 项
                            </div>
                          </div>
                        ))
                      )}
                    </div>

                    {/* 4. Operation Contract, Cross-Portal Links & Source Provenance */}
                    <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
                      <div className="flex items-center gap-1.5 font-semibold text-foreground">
                        <FileCode2Icon aria-hidden="true" className="size-3.5 text-info" />
                        <span>Operation 契约与实现源码</span>
                      </div>
                      {selectedAction.operation !== undefined ? (
                        <div className="space-y-2 rounded border border-border/70 bg-background p-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-1 font-mono text-[11px]">
                            <PortalLink
                              className="inline-flex items-center gap-1 font-semibold text-info hover:underline"
                              title={`查看 Operation ${selectedAction.operation.id} 完整参考`}
                              to={toOperationUrl(selectedAction.operation.id)}
                            >
                              {selectedAction.operation.id}
                              <ArrowUpRightIcon aria-hidden="true" className="size-3" />
                            </PortalLink>
                            <Badge variant="outline">v{selectedAction.operation.version}</Badge>
                          </div>
                          <div className="font-mono text-[11px] text-foreground/90">
                            {selectedAction.operation.http.method} {selectedAction.operation.http.path}
                          </div>
                          <div className="flex items-center gap-1 font-mono text-[11px] text-info">
                            <TerminalIcon aria-hidden="true" className="size-3 shrink-0" />
                            <span className="break-all">{selectedAction.operation.cliCommand}</span>
                          </div>
                          <div className="flex flex-wrap gap-1 pt-0.5">
                            <Badge variant="outline">
                              幂等：{selectedAction.operation.requirements.idempotency}
                            </Badge>
                            {selectedAction.operation.requirements.expectedVersions ? (
                              <Badge variant="outline">乐观锁 CAS</Badge>
                            ) : null}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
                            <PortalLink
                              className="inline-flex items-center gap-1 rounded border border-info/30 bg-info/5 px-2 py-1 text-[11px] font-medium text-info transition-colors hover:bg-info/15"
                              to={toOperationUrl(selectedAction.operation.id)}
                            >
                              Operation 参考
                              <ArrowUpRightIcon aria-hidden="true" className="size-3" />
                            </PortalLink>
                            <PortalLink
                              className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:border-info hover:text-info"
                              to={resolveActionPlaygroundHref(selectedAction, lookup)}
                            >
                              <PlayIcon aria-hidden="true" className="size-3" />
                              {primaryFixture !== undefined ? '演练场样例' : '动作演练场'}
                            </PortalLink>
                            <PortalLink
                              className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:border-info hover:text-info"
                              to={toEntityHubUrl(`op:${selectedAction.operation.id}`)}
                            >
                              <NetworkIcon aria-hidden="true" className="size-3" />
                              实体枢纽
                            </PortalLink>
                          </div>
                        </div>
                      ) : (
                        <div className="space-y-2 rounded border border-border/70 bg-background p-2.5">
                          <p className="text-muted-foreground">
                            内部事件处理器（无对外 HTTP/CLI 入口）。
                          </p>
                          <PortalLink
                            className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:border-info hover:text-info"
                            to={toEntityHubUrl(`act:${selectedAction.id}`)}
                          >
                            <NetworkIcon aria-hidden="true" className="size-3" />
                            在实体枢纽查看动作反链
                          </PortalLink>
                        </div>
                      )}
                      <div className="flex flex-col gap-1.5 pt-1">
                        {selectedAction.sourceRefs.map(ref => (
                          <SourceLink
                            {...(ref.anchor !== undefined ? { anchor: ref.anchor } : {})}
                            {...(ref.label !== undefined ? { label: ref.label } : {})}
                            key={`${ref.path}:${ref.symbol ?? ref.anchor ?? ''}`}
                            meta={meta}
                            path={ref.path}
                          />
                        ))}
                        {selectedAction.testRefs.map(tp => (
                          <SourceLink key={tp} label={`测试：${tp}`} meta={meta} path={tp} />
                        ))}
                      </div>
                    </div>
                  </div>
                </>
              )}
            </CardContent>
          </>
        ) : selectedState !== undefined ? (
          <>
            <CardHeader className="border-b border-border/60">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="info">状态节点视角</Badge>
                <Badge
                  variant={
                    selectedState.kind === 'exception'
                      ? 'destructive'
                      : selectedState.kind === 'terminal'
                        ? 'success'
                        : 'secondary'
                  }
                >
                  {selectedState.kind === 'initial'
                    ? '初始态'
                    : selectedState.kind === 'terminal'
                      ? '终态'
                      : selectedState.kind === 'exception'
                        ? '异常/中止态'
                        : selectedState.kind === 'branch'
                          ? '分支态'
                          : '中间流转态'}
                </Badge>
              </div>
              <CardTitle className="mt-1 flex items-center gap-2 text-base">
                <CircleDotIcon aria-hidden="true" className="size-4 text-info" />
                <span className="font-mono">{selectedState.label}</span>
                <span className="text-sm font-normal text-muted-foreground">
                  · {selectedState.zhHint}
                </span>
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4 pt-4 text-xs">
              {/* Triggerable Outgoing Actions */}
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 font-semibold text-foreground">
                  <ZapIcon aria-hidden="true" className="size-3.5 text-success" />
                  <span>可从此状态触发的动作与流转（{outgoingFromState.length}）</span>
                </div>
                {outgoingFromState.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border bg-muted/25 p-3 text-muted-foreground">
                    该状态为终止/收敛态，不再主动发起正向状态跃迁（仅允许审计读取或约定纠错流程）。
                  </div>
                ) : (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {outgoingFromState.map(edge => {
                      const act =
                        edge.actionId !== undefined ? lookup.actionById.get(edge.actionId) : undefined
                      return (
                        <button
                          aria-label={`查看触发动作契约：${edge.label}（转换到 ${edge.to}）`}
                          className="cursor-pointer rounded-lg border border-border bg-card p-3 text-left transition-colors hover:border-info focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                          key={edge.id}
                          onClick={() => { onSelectTarget({ kind: 'edge', edgeId: edge.id }) }}
                          type="button"
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="font-semibold text-foreground">{edge.label}</span>
                            <Badge variant="outline">→ {edge.to}</Badge>
                          </div>
                          {act !== undefined ? (
                            <div className="mt-1.5 flex flex-wrap gap-1">
                              <Badge variant={getBehaviorBadgeVariant(act.behaviorType)}>
                                {BEHAVIOR_TYPE_LABELS[act.behaviorType]}
                              </Badge>
                              {act.stateChanges.map(sc => (
                                <code
                                  className="rounded bg-success/10 px-1.5 py-0.5 font-mono text-[10px] text-success"
                                  key={`${sc.targetField}:${sc.expression}`}
                                >
                                  {sc.targetField}={sc.expression}
                                </code>
                              ))}
                            </div>
                          ) : null}
                          <div className="mt-1.5 text-[11px] font-medium text-info">
                            点击查看岗位/规则/事件/源码 →
                          </div>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>

              {/* Incoming transitions */}
              {incomingToState.length > 0 ? (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1.5 font-semibold text-foreground">
                    <CheckCircle2Icon aria-hidden="true" className="size-3.5 text-info" />
                    <span>进入此状态的上游转换（{incomingToState.length}）</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {incomingToState.map(edge => (
                      <Button
                        key={edge.id}
                        onClick={() => { onSelectTarget({ kind: 'edge', edgeId: edge.id }) }}
                        size="xs"
                        type="button"
                        variant="outline"
                      >
                        <span>
                          {edge.from === '__START__' ? '● 起始' : edge.from} → {edge.label}
                        </span>
                      </Button>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Relevant Invariants & Read Queries */}
              <div className="grid gap-3 md:grid-cols-2">
                <div className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3">
                  <div className="flex items-center gap-1.5 font-semibold text-foreground">
                    <ShieldAlertIcon aria-hidden="true" className="size-3.5 text-warning" />
                    <span>聚合不变量守护（{obj.invariants.length}）</span>
                  </div>
                  {obj.invariants.length === 0 ? (
                    <p className="text-muted-foreground">该聚合未声明额外不变量条目。</p>
                  ) : (
                    obj.invariants.map(inv => (
                      <div className="space-y-0.5 text-[11px]" key={inv.name}>
                        <div className="font-mono font-medium text-foreground">{inv.name}</div>
                        <div className="text-muted-foreground">{inv.violationMessage}</div>
                      </div>
                    ))
                  )}
                </div>

                <div className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3">
                  <div className="flex items-center gap-1.5 font-semibold text-foreground">
                    <WorkflowIcon aria-hidden="true" className="size-3.5 text-info" />
                    <span>配套只读查询（M2 QUERY · {queryActions.length}）</span>
                  </div>
                  {queryActions.length === 0 ? (
                    <p className="text-muted-foreground">通过只读 FHIR R5 API 查询当前状态。</p>
                  ) : (
                    queryActions.map(q => (
                      <div className="flex items-center justify-between gap-2 text-[11px]" key={q.id}>
                        <span className="font-medium text-foreground">{q.alias}</span>
                        {q.operation !== undefined ? (
                          <PortalLink
                            className="inline-flex items-center gap-0.5 font-mono text-info hover:underline"
                            to={toOperationUrl(q.operation.id)}
                          >
                            {q.operation.id}
                            <ArrowUpRightIcon aria-hidden="true" className="size-3" />
                          </PortalLink>
                        ) : (
                          <code className="font-mono text-muted-foreground">{q.id}</code>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </CardContent>
          </>
        ) : null}
      </Card>
    </div>
  )
}
