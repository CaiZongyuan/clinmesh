import { useCallback, useMemo, useState } from 'react'
import { BrowserOnly, Link, useInRouterContext } from '@rspress/core/runtime'
import type {
  ClinMeshBusinessObjectProjection,
  ClinMeshOntologyProjection,
  ProjectedAction,
  ProjectedAutomation,
  ProjectedRule,
  ProjectedWorkflowEdge,
  ProjectedWorkflowStep,
  ProjectedWorkflowSwimlane,
} from '@clinmesh/ontology/projection'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Card, CardContent, CardHeader, CardTitle } from '@clinmesh/ui/components/card'
import AlertTriangleIcon from 'kubai-icons-react/line/icons/triangle-alert'
import ArrowLeftIcon from 'kubai-icons-react/line/icons/arrow-left'
import ArrowRightIcon from 'kubai-icons-react/line/icons/arrow-right'
import CheckCircle2Icon from 'kubai-icons-react/line/icons/circle-check'
import ChevronRightIcon from 'kubai-icons-react/line/icons/chevron-right'
import ComponentIcon from 'kubai-icons-react/line/icons/component'
import GitBranchIcon from 'kubai-icons-react/line/icons/git-branch'
import InfoIcon from 'kubai-icons-react/line/icons/info'
import LayersIcon from 'kubai-icons-react/line/icons/layers'
import RotateCcwIcon from 'kubai-icons-react/line/icons/rotate-ccw'
import ShieldAlertIcon from 'kubai-icons-react/line/icons/shield-alert'
import ShieldCheckIcon from 'kubai-icons-react/line/icons/shield-check'
import SparklesIcon from 'kubai-icons-react/line/icons/sparkles'
import ZapIcon from 'kubai-icons-react/line/icons/zap'
import { MermaidDiagram } from './mermaid-diagram.tsx'
import { SourceLink, type PortalBuildMeta } from './source-link.tsx'

const ACTIVITY_TYPE_LABELS: Record<ProjectedWorkflowStep['activityType'], string> = {
  START: '流程起点',
  END: '流程终点',
  USER_TASK: '岗位操作',
  APPROVAL_TASK: '审批任务',
  SYSTEM_TASK: '系统任务',
  BEHAVIOR_CALL: '动作调用',
  SCENARIO_CALL: '业务联动',
  SUB_FLOW_CALL: '子流程',
  XOR_GATEWAY: '条件/门禁网关',
  GATEWAY: '网关',
  AND_JOIN: '并行汇聚',
  EVENT_WAIT: '事件等待',
}

const EDGE_KIND_LABELS: Record<ProjectedWorkflowEdge['kind'], string> = {
  normal: '主链路推进',
  'gate-blocked': '门禁阻断分支',
  exception: '异常冲突分支',
  recovery: '受控恢复分支',
}

function getEdgeBadgeVariant(kind: ProjectedWorkflowEdge['kind']): 'secondary' | 'warning' | 'destructive' | 'info' {
  switch (kind) {
    case 'normal':
      return 'secondary'
    case 'gate-blocked':
      return 'warning'
    case 'exception':
      return 'destructive'
    case 'recovery':
      return 'info'
  }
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

function resolveEncounterPhase(stepId: string): string {
  switch (stepId) {
    case 'ACT-START':
    case 'ACT-REG-START':
    case 'GW-REG-CONFLICT':
    case 'ACT-REG-REFRESH-QUEUE':
      return 'planned'
    case 'ACT-REG-AUTO-MATERIALIZE':
      return 'arrived'
    case 'ACT-TRIAGE-RECORD':
      return 'triaged'
    case 'ACT-DOC-COMPLETE-ENCOUNTER':
    case 'GW-POST-COMPLETE-DISPENSE':
    case 'ACT-CASHIER-COLLECT-RX':
    case 'ACT-PHARM-REVIEW-DISPENSE':
    case 'ACT-AUTO-SCENARIO-CONVERGE':
    case 'ACT-END-ENCOUNTER-COMPLETED':
    case 'ACT-END-SCENARIO-CONVERGED':
      return 'completed'
    default:
      return 'in-progress'
  }
}

function resolveScenarioRunStatus(stepId: string): 'active' | 'completed' {
  return stepId === 'ACT-END-SCENARIO-CONVERGED' ? 'completed' : 'active'
}

function sanitizeMermaidId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, '_')
}

function sanitizeMermaidLabel(raw: string): string {
  return raw.replace(/["<>]/g, '').replace(/\s+/g, ' ').trim()
}

function buildWorkflowMermaid(
  steps: readonly ProjectedWorkflowStep[],
  edges: readonly ProjectedWorkflowEdge[],
): string {
  const lines: string[] = ['flowchart TD']
  for (const step of steps) {
    const id = sanitizeMermaidId(step.id)
    const label = sanitizeMermaidLabel(step.name)
    if (step.activityType === 'XOR_GATEWAY' || step.activityType === 'GATEWAY') {
      lines.push(`  ${id}{"${label}"}`)
    } else if (step.activityType === 'START' || step.activityType === 'END') {
      lines.push(`  ${id}(["${label}"])`)
    } else {
      lines.push(`  ${id}["${label}"]`)
    }
  }
  for (const edge of edges) {
    const src = sanitizeMermaidId(edge.source)
    const tgt = sanitizeMermaidId(edge.target)
    const label = edge.label !== undefined ? sanitizeMermaidLabel(edge.label) : undefined
    if (edge.kind === 'normal') {
      lines.push(label !== undefined ? `  ${src} -->|"${label}"| ${tgt}` : `  ${src} --> ${tgt}`)
    } else {
      const branchTag = label ?? EDGE_KIND_LABELS[edge.kind]
      lines.push(`  ${src} -.->|"${branchTag}"| ${tgt}`)
    }
  }
  return lines.join('\n')
}

interface DisplaySwimlane {
  readonly id: string
  readonly roleCode: string
  readonly roleName: string
  readonly abacCondition?: string | undefined
  readonly abacDimensions: readonly string[]
  readonly steps: readonly ProjectedWorkflowStep[]
}

export function WorkflowViewer({
  projection,
  meta,
}: {
  projection: ClinMeshOntologyProjection
  meta: PortalBuildMeta
}): React.JSX.Element {
  const workflow = projection.workflows[0]
  const steps = useMemo(() => workflow?.steps ?? [], [workflow?.steps])
  const edges = useMemo(() => workflow?.edges ?? [], [workflow?.edges])

  const stepById = useMemo(
    () => new Map<string, ProjectedWorkflowStep>(steps.map(s => [s.id, s])),
    [steps],
  )
  const swimlaneByRoleId = useMemo(
    () => new Map<string, ProjectedWorkflowSwimlane>((workflow?.swimlanes ?? []).map(sw => [sw.roleId, sw])),
    [workflow?.swimlanes],
  )
  const objectById = useMemo(
    () => new Map<string, ClinMeshBusinessObjectProjection>(projection.businessObjects.map(o => [o.id, o])),
    [projection.businessObjects],
  )
  const actionById = useMemo(
    () => new Map<string, ProjectedAction>(projection.models.M2.actions.map(a => [a.id, a])),
    [projection.models.M2.actions],
  )
  const ruleById = useMemo(
    () => new Map<string, ProjectedRule>(projection.models.M3.rules.map(r => [r.id, r])),
    [projection.models.M3.rules],
  )
  const automationById = useMemo(
    () => new Map<string, ProjectedAutomation>(projection.models.M4.automations.map(a => [a.id, a])),
    [projection.models.M4.automations],
  )
  const fixtureByOperationId = useMemo(() => {
    const map = new Map<string, string>()
    for (const fix of projection.actionPlayground.fixtures) {
      if (!map.has(fix.operationId)) map.set(fix.operationId, fix.id)
    }
    return map
  }, [projection.actionPlayground.fixtures])

  const outgoingByStepId = useMemo(() => {
    const map = new Map<string, ProjectedWorkflowEdge[]>()
    for (const edge of edges) {
      const bucket = map.get(edge.source) ?? []
      bucket.push(edge)
      map.set(edge.source, bucket)
    }
    return map
  }, [edges])

  // Compute deterministic happy-path sequence by following isDefault edges from start
  const defaultMainPath = useMemo(() => {
    const startStep = steps.find(s => s.activityType === 'START') ?? steps[0]
    if (startStep === undefined) return [] as string[]
    const path: string[] = [startStep.id]
    const seen = new Set<string>([startStep.id])
    let cursor = startStep.id
    for (let guard = 0; guard < steps.length + 5; guard += 1) {
      const outgoing = outgoingByStepId.get(cursor) ?? []
      const nextEdge = outgoing.find(e => e.isDefault) ?? outgoing[0]
      if (nextEdge === undefined || seen.has(nextEdge.target)) break
      path.push(nextEdge.target)
      seen.add(nextEdge.target)
      cursor = nextEdge.target
    }
    return path
  }, [outgoingByStepId, steps])

  const initialStepId = defaultMainPath[0] ?? steps[0]?.id ?? ''
  const [history, setHistory] = useState<string[]>(initialStepId !== '' ? [initialStepId] : [])
  const [activeBranchEdgeId, setActiveBranchEdgeId] = useState<string | undefined>(undefined)
  const [showMermaid, setShowMermaid] = useState(false)

  const currentStepId = history[history.length - 1] ?? initialStepId
  const currentStep = stepById.get(currentStepId)
  const visitedSet = useMemo(() => new Set(history.slice(0, -1)), [history])

  const currentOutgoingEdges = useMemo(
    () => outgoingByStepId.get(currentStepId) ?? [],
    [currentStepId, outgoingByStepId],
  )
  const defaultNextEdge = useMemo(
    () => currentOutgoingEdges.find(e => e.isDefault) ?? currentOutgoingEdges[0],
    [currentOutgoingEdges],
  )

  // Key exception / gate-blocked / recovery branch edges for direct inspection & simulation
  const drillBranches = useMemo(() => {
    return edges.filter(
      edge =>
        (edge.kind === 'gate-blocked' || edge.kind === 'exception' || edge.kind === 'recovery')
        && !edge.isDefault,
    )
  }, [edges])

  const branchTargetIds = useMemo(
    () => new Set(drillBranches.map(b => b.target)),
    [drillBranches],
  )

  const activeBranchEdge = useMemo(
    () => (activeBranchEdgeId === undefined ? undefined : edges.find(e => e.id === activeBranchEdgeId)),
    [activeBranchEdgeId, edges],
  )

  const handleNext = useCallback(() => {
    if (defaultNextEdge === undefined) return
    setActiveBranchEdgeId(defaultNextEdge.kind === 'normal' ? undefined : defaultNextEdge.id)
    setHistory(prev => [...prev, defaultNextEdge.target])
  }, [defaultNextEdge])

  const handlePrev = useCallback(() => {
    setActiveBranchEdgeId(undefined)
    setHistory(prev => (prev.length > 1 ? prev.slice(0, -1) : prev))
  }, [])

  const handleReset = useCallback(() => {
    setActiveBranchEdgeId(undefined)
    setHistory(initialStepId !== '' ? [initialStepId] : [])
  }, [initialStepId])

  const handleSelectStep = useCallback((stepId: string) => {
    setActiveBranchEdgeId(undefined)
    setHistory(prev => (prev[prev.length - 1] === stepId ? prev : [...prev, stepId]))
  }, [])

  const handleInspectBranch = useCallback((edge: ProjectedWorkflowEdge) => {
    setActiveBranchEdgeId(edge.id)
    setHistory(prev => {
      const next = [...prev]
      if (next[next.length - 1] !== edge.source) {
        next.push(edge.source)
      }
      next.push(edge.target)
      return next
    })
  }, [])

  // Organize all steps cleanly into cross-role swimlanes (including LIS automation & system gateways)
  const displaySwimlanes: DisplaySwimlane[] = useMemo(() => {
    if (workflow === undefined) return []
    const assigned = new Set<string>()
    const lanes: DisplaySwimlane[] = workflow.swimlanes.map(lane => {
      const laneSteps = steps.filter(step => {
        if (step.roleRef === lane.roleId) return true
        if (lane.roleCode === 'lis-system' && step.roleRef === undefined && step.id.includes('LIS')) {
          return true
        }
        return false
      })
      for (const s of laneSteps) assigned.add(s.id)
      return {
        id: lane.roleId,
        roleCode: lane.roleCode,
        roleName: lane.roleName,
        abacCondition: lane.abacCondition,
        abacDimensions: lane.abacDimensions,
        steps: laneSteps,
      }
    })
    const orchestrationSteps = steps.filter(step => !assigned.has(step.id))
    if (orchestrationSteps.length > 0) {
      lanes.push({
        id: 'LANE-SYSTEM-ORCHESTRATION',
        roleCode: 'workflow-kernel',
        roleName: '系统编排、门禁网关与终态节点',
        abacCondition: '共享 Command 事务与持久 Outbox 编排内核',
        abacDimensions: ['workspace-epoch-isolation', 'atomic-transaction'],
        steps: orchestrationSteps,
      })
    }
    return lanes
  }, [steps, workflow])

  const encounterObject = useMemo(
    () =>
      projection.businessObjects.find(
        obj => obj.id === workflow?.primaryAggregate || obj.name === 'Encounter',
      ),
    [projection.businessObjects, workflow?.primaryAggregate],
  )
  const encounterLifecycle = encounterObject?.lifecycle ?? ['planned', 'arrived', 'triaged', 'in-progress', 'completed']
  const currentEncounterPhase = resolveEncounterPhase(currentStepId)
  const currentPhaseIndex = encounterLifecycle.indexOf(currentEncounterPhase)
  const currentScenarioStatus = resolveScenarioRunStatus(currentStepId)

  const currentSwimlane = currentStep?.roleRef !== undefined
    ? swimlaneByRoleId.get(currentStep.roleRef)
    : currentStep?.id.includes('LIS')
      ? workflow?.swimlanes.find(sw => sw.roleCode === 'lis-system')
      : undefined
  const currentAction = currentStep?.behaviorRef !== undefined
    ? actionById.get(currentStep.behaviorRef)
    : undefined
  const currentRule = currentStep?.ruleRef !== undefined
    ? ruleById.get(currentStep.ruleRef)
    : activeBranchEdge?.ruleRef !== undefined
      ? ruleById.get(activeBranchEdge.ruleRef)
      : undefined
  const currentAutomation = currentStep?.automationRef !== undefined
    ? automationById.get(currentStep.automationRef)
    : undefined

  const relatedObjects = useMemo(() => {
    const ids = new Set<string>()
    if (currentAction !== undefined && currentAction.ownerObjectId !== '') {
      ids.add(currentAction.ownerObjectId)
    }
    if (currentRule !== undefined) {
      for (const oid of currentRule.referencedObjectIds) ids.add(oid)
    }
    if (currentAutomation !== undefined) {
      for (const oid of currentAutomation.involvedObjectIds) ids.add(oid)
    }
    if (ids.size === 0 && workflow !== undefined) {
      ids.add(workflow.primaryAggregate)
    }
    return [...ids]
      .map(id => objectById.get(id))
      .filter((obj): obj is ClinMeshBusinessObjectProjection => obj !== undefined)
  }, [currentAction, currentAutomation, currentRule, objectById, workflow])

  const mermaidChart = useMemo(() => buildWorkflowMermaid(steps, edges), [edges, steps])

  if (workflow === undefined) {
    return (
      <div className="clinmesh-portal-stage">
        <Alert>
          <AlertTitle>未加载门诊工作流投影</AlertTitle>
          <AlertDescription>请检查 docs/ontology/outpatient/m6-flow-model.yaml 投影输出。</AlertDescription>
        </Alert>
      </div>
    )
  }

  const mainPathPosition = defaultMainPath.indexOf(currentStepId)

  return (
    <div className="clinmesh-portal-stage space-y-6">
      {/* Explicit Outpatient Business Boundary Notice */}
      <Alert className="border-info/50 bg-info/10">
        <InfoIcon aria-hidden="true" className="size-4 text-info" />
        <AlertTitle>业务范围与收敛边界（现场普通门诊）</AlertTitle>
        <AlertDescription className="space-y-1">
          <p>
            本流程仅覆盖<strong>现场普通门诊</strong>（不含预约 <code>Appointment</code> 与号源时段 <code>Slot</code>），基于真实 M6 协作流 <code>{workflow.id}</code> 投影。
          </p>
          <p>
            请严格区分两个终态：临床责任在七项完诊门禁通过后以 <strong><code>Encounter completed</code></strong> 结束；而仿真轮次仅在药房发药及已取消检查的原路退款责任全部归零后方收敛为 <strong><code>Scenario Run completed</code></strong>。
          </p>
        </AlertDescription>
      </Alert>

      {/* Stepper Controller + Encounter Lifecycle / Scenario Run Sync */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <Badge>M6 跨角色协作流</Badge>
                <Badge variant="outline">
                  {workflow.swimlanes.length} 岗位泳道 · {steps.length} 节点 · {drillBranches.length} 条门禁/异常/恢复分支
                </Badge>
              </div>
              <CardTitle className="text-base">{workflow.name}</CardTitle>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                disabled={history.length <= 1}
                onClick={handlePrev}
                size="sm"
                type="button"
                variant="outline"
              >
                <ArrowLeftIcon aria-hidden="true" className="mr-1 size-3.5" />
                上一步
              </Button>
              <Button
                disabled={defaultNextEdge === undefined}
                onClick={handleNext}
                size="sm"
                type="button"
              >
                下一步
                <ArrowRightIcon aria-hidden="true" className="ml-1 size-3.5" />
              </Button>
              <Button
                onClick={handleReset}
                size="sm"
                type="button"
                variant="secondary"
              >
                <RotateCcwIcon aria-hidden="true" className="mr-1 size-3.5" />
                重置
              </Button>
            </div>
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          {/* Encounter Lifecycle & Scenario Run synchronized indicator */}
          <div className="grid gap-3 rounded-lg border border-border bg-muted/30 p-3 lg:grid-cols-[1fr_auto]">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-semibold text-foreground">Encounter 生命周期联动：</span>
                <span className="text-muted-foreground">
                  {mainPathPosition >= 0
                    ? `主链路第 ${mainPathPosition + 1} / ${defaultMainPath.length} 步`
                    : `当前处于分支步（已走 ${history.length} 步）`}
                </span>
              </div>
              <div aria-label="Encounter 生命周期阶段" className="flex flex-wrap items-center gap-1.5">
                {encounterLifecycle.map((stage, idx) => {
                  const isActive = stage === currentEncounterPhase
                  const isDone = currentPhaseIndex > idx
                  return (
                    <div className="inline-flex items-center gap-1.5" key={stage}>
                      <span
                        className={`rounded-md border px-2 py-0.5 font-mono text-xs transition-colors ${
                          isActive
                            ? 'border-info bg-info/15 font-semibold text-info'
                            : isDone
                              ? 'border-success/50 bg-success/10 text-success'
                              : 'border-border bg-card text-muted-foreground'
                        }`}
                      >
                        {stage}
                      </span>
                      {idx < encounterLifecycle.length - 1 ? (
                        <ChevronRightIcon aria-hidden="true" className="size-3 text-muted-foreground" />
                      ) : null}
                    </div>
                  )
                })}
              </div>
            </div>

            <div className="flex flex-col justify-center gap-1 border-t border-border pt-2 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-4">
              <span className="text-[11px] font-medium text-muted-foreground">仿真轮次收敛状态</span>
              <Badge variant={currentScenarioStatus === 'completed' ? 'success' : 'secondary'}>
                Scenario Run: {currentScenarioStatus}
              </Badge>
            </div>
          </div>

          {/* Direct Exception / Gate-Blocked / Recovery Branch Drill Switcher */}
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <ShieldAlertIcon aria-hidden="true" className="size-3.5 text-warning" />
              异常 / 门禁阻断 / 未知支付恢复分支演练（点击直达分支）
            </div>
            <div className="flex flex-wrap gap-2">
              {drillBranches.map(branch => {
                const isSelectedBranch = activeBranchEdgeId === branch.id
                return (
                  <Button
                    aria-pressed={isSelectedBranch}
                    key={branch.id}
                    onClick={() => { handleInspectBranch(branch) }}
                    size="sm"
                    type="button"
                    variant={isSelectedBranch ? 'default' : 'outline'}
                  >
                    <span className="mr-1.5 font-mono text-[10px] opacity-80">[{EDGE_KIND_LABELS[branch.kind]}]</span>
                    {branch.label ?? `${branch.source} → ${branch.target}`}
                  </Button>
                )
              })}
            </div>
          </div>

          {activeBranchEdge === undefined ? null : (
            <Alert className="border-warning/50 bg-warning/10">
              <AlertTriangleIcon aria-hidden="true" className="size-4 text-warning" />
              <AlertTitle className="flex flex-wrap items-center gap-2">
                <span>当前分支演练：{activeBranchEdge.label ?? EDGE_KIND_LABELS[activeBranchEdge.kind]}</span>
                <Badge variant={getEdgeBadgeVariant(activeBranchEdge.kind)}>
                  {EDGE_KIND_LABELS[activeBranchEdge.kind]}
                </Badge>
              </AlertTitle>
              <AlertDescription className="space-y-1 text-xs">
                <div>
                  路径：<code>{activeBranchEdge.source}</code> → <code>{activeBranchEdge.target}</code>
                  {activeBranchEdge.condition === undefined ? null : (
                    <>
                      {' · '}触发条件：<code>{activeBranchEdge.condition}</code>
                    </>
                  )}
                </div>
              </AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>

      {/* Live Step Inspector */}
      {currentStep === undefined ? null : (
        <Card aria-live="polite">
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="info">{currentStep.id}</Badge>
                  <Badge variant="outline">{ACTIVITY_TYPE_LABELS[currentStep.activityType]}</Badge>
                  {currentStep.roleName !== undefined ? (
                    <Badge variant="secondary">
                      {currentStep.roleName} ({currentStep.roleCode})
                    </Badge>
                  ) : currentStep.id.includes('LIS') ? (
                    <Badge variant="secondary">LIS 受控系统执行岗位 (lis-system)</Badge>
                  ) : null}
                </div>
                <CardTitle className="text-base">{currentStep.name}</CardTitle>
              </div>
              {currentOutgoingEdges.length > 1 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {currentOutgoingEdges.map(edge => (
                    <Button
                      key={edge.id}
                      onClick={() => { handleInspectBranch(edge) }}
                      size="sm"
                      type="button"
                      variant={edge.isDefault ? 'default' : 'outline'}
                    >
                      {edge.label ?? `转至 ${edge.target}`}
                    </Button>
                  ))}
                </div>
              ) : null}
            </div>
          </CardHeader>

          <CardContent className="grid gap-4 text-xs lg:grid-cols-2">
            {/* Role & ABAC authorization + Operation */}
            <div className="space-y-3">
              <div className="rounded-md border border-border bg-muted/25 p-3">
                <div className="mb-1.5 flex items-center gap-1.5 font-semibold text-foreground">
                  <SparklesIcon aria-hidden="true" className="size-3.5 text-info" />
                  岗位与 ABAC 授权条件（M5）
                </div>
                {currentSwimlane === undefined ? (
                  <p className="text-muted-foreground">系统编排 / 条件网关节点，沿用当前事务上下文与 Workspace / Epoch 隔离边界。</p>
                ) : (
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">{currentSwimlane.roleName}</span>
                      <Badge variant="info">{currentSwimlane.roleCode}</Badge>
                    </div>
                    {currentSwimlane.abacCondition === undefined ? null : (
                      <div className="rounded bg-muted px-2 py-1 font-mono text-[11px] text-foreground">
                        {currentSwimlane.abacCondition}
                      </div>
                    )}
                    {currentSwimlane.abacDimensions.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {currentSwimlane.abacDimensions.map(dim => (
                          <Badge key={dim} variant="outline">{dim}</Badge>
                        ))}
                      </div>
                    ) : null}
                  </div>
                )}
              </div>

              <div className="rounded-md border border-border bg-muted/25 p-3">
                <div className="mb-1.5 flex items-center gap-1.5 font-semibold text-foreground">
                  <ZapIcon aria-hidden="true" className="size-3.5 text-info" />
                  关联业务动作（M2）与自动化联动（M4）
                </div>
                {currentStep.operation !== undefined ? (
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <code className="font-mono font-semibold text-foreground">{currentStep.operation.id}</code>
                      <Badge variant={getRiskBadgeVariant(currentStep.operation.risk)}>
                        {currentStep.operation.risk}
                      </Badge>
                      <Badge variant="outline">{currentStep.operation.mode}</Badge>
                    </div>
                    <div>
                      <span className="text-muted-foreground">CLI：</span>
                      <code className="font-mono text-info">{currentStep.operation.cliCommand}</code>
                    </div>
                    <div>
                      <span className="text-muted-foreground">HTTP：</span>
                      <code className="font-mono text-foreground">
                        {currentStep.operation.http.method} {currentStep.operation.http.path}
                      </code>
                    </div>
                    <div>
                      <PortalLink
                        className="inline-flex items-center gap-1 font-medium text-info hover:underline"
                        to={
                          fixtureByOperationId.has(currentStep.operation.id)
                            ? `/ontology/actions?fixture=${encodeURIComponent(fixtureByOperationId.get(currentStep.operation.id) ?? '')}`
                            : `/ontology/actions?operation=${encodeURIComponent(currentStep.operation.id)}`
                        }
                      >
                        在 ActionPlayground 中演练此操作
                        <ArrowRightIcon aria-hidden="true" className="size-3" />
                      </PortalLink>
                    </div>
                  </div>
                ) : currentAutomation !== undefined ? (
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="info">{currentAutomation.kindLabelZh} ({currentAutomation.kindLabelEn})</Badge>
                      <span className="font-semibold text-foreground">{currentAutomation.name}</span>
                    </div>
                    {currentAutomation.description === undefined ? null : (
                      <p className="text-muted-foreground">{currentAutomation.description}</p>
                    )}
                    <div className="text-muted-foreground">
                      触发事件：<code className="font-mono text-foreground">{currentAutomation.triggerEventRef}</code>
                    </div>
                  </div>
                ) : (
                  <p className="text-muted-foreground">流程分流网关或终态收敛节点，无独立外部写接口。</p>
                )}
              </div>
            </div>

            {/* Triggered Gate Rule + Related Objects + Real UI Components */}
            <div className="space-y-3">
              <div className="rounded-md border border-border bg-muted/25 p-3">
                <div className="mb-1.5 flex items-center gap-1.5 font-semibold text-foreground">
                  <ShieldCheckIcon aria-hidden="true" className="size-3.5 text-info" />
                  触发门禁与业务规则（M3）
                </div>
                {currentRule === undefined ? (
                  <p className="text-muted-foreground">本步骤无额外阻断性 M3 门禁规则。</p>
                ) : (
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <span className="font-semibold text-foreground">{currentRule.name}</span>
                      <Badge variant="outline">{currentRule.id}</Badge>
                    </div>
                    {currentRule.errorCodes.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {currentRule.errorCodes.map(code => (
                          <Badge key={code} variant="destructive">{code}</Badge>
                        ))}
                      </div>
                    ) : null}
                    <div className="rounded bg-muted px-2 py-1 font-mono text-[11px] text-foreground">
                      {currentRule.expression}
                    </div>
                    {currentRule.violationMessage === undefined ? null : (
                      <p className="text-muted-foreground">{currentRule.violationMessage}</p>
                    )}
                  </div>
                )}
              </div>

              <div className="rounded-md border border-border bg-muted/25 p-3">
                <div className="mb-1.5 flex items-center gap-1.5 font-semibold text-foreground">
                  <LayersIcon aria-hidden="true" className="size-3.5 text-info" />
                  关联业务对象（M1）与真实 UI 组件（MU）
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {relatedObjects.map(obj => (
                    <PortalLink
                      className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 font-medium text-info hover:border-info"
                      key={obj.id}
                      to={`/ontology/?object=${encodeURIComponent(obj.name)}`}
                    >
                      {obj.alias} ({obj.name})
                    </PortalLink>
                  ))}
                </div>

                {currentStep.uiComponents.length > 0 ? (
                  <div className="mt-2.5 space-y-1.5 border-t border-border pt-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1 font-medium text-foreground">
                        <ComponentIcon aria-hidden="true" className="size-3.5 text-info" />
                        真实复用临床 UI 组件：
                      </span>
                      <PortalLink className="font-medium text-info hover:underline" to="/ui/">
                        前往 UI 画廊交互预览 →
                      </PortalLink>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {currentStep.uiComponents.map(comp => (
                        <div className="inline-flex items-center gap-1" key={comp.componentName}>
                          <Badge variant="secondary">{comp.componentName}</Badge>
                          <SourceLink label={comp.sourcePath} meta={meta} path={comp.sourcePath} />
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Cross-role Swimlane Matrix */}
      <Card>
        <CardHeader className="pb-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-1.5 text-sm">
              <GitBranchIcon aria-hidden="true" className="size-4 text-info" />
              跨角色泳道视图（点击任意节点跳转检查，绿色表示已完成路径）
            </CardTitle>
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                <span className="size-2.5 rounded-sm border border-info bg-accent" />
                当前步
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="size-2.5 rounded-sm border border-success/60 bg-success/15" />
                已走过
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="size-2.5 rounded-sm border border-warning/60 bg-warning/15" />
                异常/门禁/恢复节点
              </span>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {displaySwimlanes.map(lane => (
            <div className="rounded-lg border border-border bg-muted/20 p-3" key={lane.id}>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-foreground">{lane.roleName}</span>
                  <Badge variant="outline">{lane.roleCode}</Badge>
                </div>
                <span className="text-[11px] text-muted-foreground">{lane.steps.length} 个步骤</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {lane.steps.map(step => {
                  const isCurrent = step.id === currentStepId
                  const isVisited = visitedSet.has(step.id)
                  const isBranchNode = branchTargetIds.has(step.id)
                  return (
                    <button
                      aria-current={isCurrent ? 'step' : undefined}
                      className={`flex max-w-xs flex-col items-start gap-1 rounded-md border px-3 py-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
                        isCurrent
                          ? 'border-info bg-accent/70 ring-1 ring-info'
                          : isVisited
                            ? 'border-success/50 bg-success/10 hover:border-info'
                            : isBranchNode
                              ? 'border-warning/60 bg-warning/10 hover:border-info'
                              : 'border-border bg-card hover:border-info/60'
                      }`}
                      key={step.id}
                      onClick={() => { handleSelectStep(step.id) }}
                      type="button"
                    >
                      <div className="flex w-full items-center justify-between gap-1.5">
                        <span className="font-mono text-[10px] text-muted-foreground">{step.id}</span>
                        <div className="flex items-center gap-1">
                          {isVisited ? (
                            <CheckCircle2Icon aria-hidden="true" className="size-3 text-success" />
                          ) : null}
                          {isBranchNode ? (
                            <Badge variant="warning">分支</Badge>
                          ) : null}
                        </div>
                      </div>
                      <span className="font-medium text-foreground">{step.name}</span>
                      {step.operation === undefined ? null : (
                        <code className="font-mono text-[10px] text-info">{step.operation.id}</code>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>
          ))}
        </CardContent>
      </Card>

      {/* Workflow provenance links */}
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/30 px-3.5 py-2.5 text-xs">
        <span className="font-medium text-foreground">工作流权威源码与合同测试：</span>
        {workflow.docRef === undefined ? null : (
          <SourceLink
            {...(workflow.docRef.anchor !== undefined ? { anchor: workflow.docRef.anchor } : {})}
            label={workflow.docRef.label ?? workflow.docRef.path}
            meta={meta}
            path={workflow.docRef.path}
          />
        )}
        {workflow.sourceRefs.map(ref => (
          <SourceLink key={ref.path} label={ref.label ?? ref.path} meta={meta} path={ref.path} />
        ))}
        {workflow.testRefs.map(testPath => (
          <SourceLink key={testPath} label={`测试: ${testPath}`} meta={meta} path={testPath} />
        ))}
      </div>

      {/* Collapsible Mermaid static fallback */}
      <details
        className="rounded-xl border border-border bg-card p-4"
        onToggle={event => { setShowMermaid(event.currentTarget.open) }}
      >
        <summary className="cursor-pointer select-none text-sm font-semibold text-foreground hover:text-info">
          展开静态流程图总览（Mermaid 全链路 + 异常/门禁/恢复分支回退图）
        </summary>
        <div className="mt-3">
          {showMermaid ? (
            <BrowserOnly
              fallback={
                <pre className="overflow-x-auto rounded bg-muted p-3 font-mono text-[11px] text-foreground">
                  {mermaidChart}
                </pre>
              }
            >
              {() => (
                <MermaidDiagram
                  caption="现场普通门诊全链路主干与并发冲突、开单门禁、未知支付恢复分支总览"
                  chart={mermaidChart}
                />
              )}
            </BrowserOnly>
          ) : (
            <pre className="overflow-x-auto rounded bg-muted p-3 font-mono text-[11px] text-foreground">
              {mermaidChart}
            </pre>
          )}
        </div>
      </details>
    </div>
  )
}
