import type {
  ClinMeshBusinessObjectProjection,
  ClinMeshOntologyProjection,
  ClinMeshProjectedActionFixture,
  ProjectedAction,
  ProjectedEvent,
  ProjectedRolePolicy,
  ProjectedRule,
} from '@clinmesh/ontology/projection'
import type { PermissionItem } from '@clinmesh/ontology/schema'
import { toActionPlaygroundUrl } from '../../../lib/portal-routes.ts'

export type ObjectViewMode = 'lifecycle' | 'graph'

export type SelectionTarget =
  | { readonly kind: 'state'; readonly stateId: string }
  | { readonly kind: 'edge'; readonly edgeId: string }

export type StateKind = 'initial' | 'normal' | 'terminal' | 'branch' | 'exception'
export type TransitionOrigin = 'own-command' | 'own-handler' | 'cross-object' | 'lifecycle-order'

export interface StateMachineNode {
  readonly id: string
  readonly label: string
  readonly zhHint: string
  readonly kind: StateKind
  readonly lane: 'main' | 'branch'
  readonly orderIndex: number
}

export interface StateMachineEdge {
  readonly id: string
  readonly from: string // state id or '__START__'
  readonly to: string
  readonly label: string
  readonly origin: TransitionOrigin
  readonly actionId?: string | undefined
  readonly ownerObjectId?: string | undefined
  readonly note?: string | undefined
  readonly isSelfLoop: boolean
}

export interface DerivedStateMachine {
  readonly hasExplicitMachine: boolean
  readonly primaryField: string
  readonly secondaryAxis?: {
    readonly field: string
    readonly label: string
    readonly values: readonly string[]
  } | undefined
  readonly nodes: readonly StateMachineNode[]
  readonly edges: readonly StateMachineEdge[]
  readonly note: string
}

export interface OntologyLookup {
  readonly objectById: ReadonlyMap<string, ClinMeshBusinessObjectProjection>
  readonly actionById: ReadonlyMap<string, ProjectedAction>
  readonly ruleById: ReadonlyMap<string, ProjectedRule>
  readonly eventById: ReadonlyMap<string, ProjectedEvent>
  readonly roleByCode: ReadonlyMap<string, ProjectedRolePolicy>
  readonly permissionById: ReadonlyMap<string, PermissionItem>
  readonly getRolesForAction: (action: ProjectedAction) => readonly ProjectedRolePolicy[]
  readonly getPermissionsForAction: (action: ProjectedAction) => readonly PermissionItem[]
  readonly getRulesForAction: (action: ProjectedAction) => readonly ProjectedRule[]
  readonly getEventsForAction: (action: ProjectedAction) => readonly ProjectedEvent[]
  readonly getPrimaryFixtureForAction: (action: ProjectedAction) => ClinMeshProjectedActionFixture | undefined
}

export const BEHAVIOR_TYPE_LABELS: Readonly<Record<ProjectedAction['behaviorType'], string>> = {
  COMMAND: '业务命令',
  QUERY: '只读查询',
  EVENT_HANDLER: '事件响应',
  EXTERNAL_CALL: '外部调用',
}

export const RISK_LABELS: Readonly<Record<'read' | 'write' | 'high-risk-write', string>> = {
  read: '只读',
  write: '常规写入',
  'high-risk-write': '高风险正式写入',
}

export const RULE_TYPE_LABELS: Readonly<Record<ProjectedRule['ruleType'], string>> = {
  VALIDATION: '前置校验',
  CALCULATION: '计算规则',
  DECISION_TABLE: '决策表',
  EVENT_RULE: '事件规则',
  POLICY: '业务策略',
  DERIVATION: '派生计算',
  TRANSFORMATION: '转换规则',
  RISK: '风险判定',
  RISK_CONTROL: '风控门禁',
  EVENT_DRIVEN: '事件驱动规则',
}

export const ORIGIN_LABELS: Readonly<Record<TransitionOrigin, string>> = {
  'own-command': '本对象写命令 (M2)',
  'own-handler': '本对象事件响应 (M2)',
  'cross-object': '跨对象协同触发',
  'lifecycle-order': '生命周期序贯声明',
}

/**
 * Preferred outpatient clinical ordering for the quick-switch object strip;
 * every remaining business object in the projection is appended deterministically.
 */
const CLINICAL_PRIORITY_NAMES = [
  'Encounter',
  'ClinicalDocument',
  'Prescription',
  'PaymentTransaction',
  'InvestigationRequest',
  'DiagnosticReport',
  'Dispense',
  'DiagnosisConfirmation',
  'Consultation',
  'Registration',
  'TriageRecord',
  'ChargeItem',
  'Patient',
  'QueueTask',
] as const

export function getRiskBadgeVariant(
  risk: 'read' | 'write' | 'high-risk-write',
): 'info' | 'warning' | 'destructive' {
  if (risk === 'read') return 'info'
  if (risk === 'write') return 'warning'
  return 'destructive'
}

export function getBehaviorBadgeVariant(
  type: ProjectedAction['behaviorType'],
): 'default' | 'info' | 'secondary' | 'warning' {
  if (type === 'COMMAND') return 'default'
  if (type === 'QUERY') return 'info'
  if (type === 'EVENT_HANDLER') return 'warning'
  return 'secondary'
}

export function parseViewMode(raw: string | null | undefined): ObjectViewMode {
  return raw?.trim().toLowerCase() === 'graph' ? 'graph' : 'lifecycle'
}

export function findObjectByQuery(
  objects: readonly ClinMeshBusinessObjectProjection[],
  raw: string | null | undefined,
): ClinMeshBusinessObjectProjection | undefined {
  if (raw === undefined || raw === null || raw.trim() === '') return undefined
  const needle = raw.trim().toLowerCase()
  return objects.find(
    obj =>
      obj.id.toLowerCase() === needle
      || obj.name.toLowerCase() === needle
      || obj.alias.toLowerCase() === needle,
  )
}

export function resolveDefaultObject(
  projection: ClinMeshOntologyProjection,
): ClinMeshBusinessObjectProjection | undefined {
  return (
    projection.businessObjects.find(obj => obj.name === 'Encounter')
    ?? projection.businessObjects[0]
  )
}

export function orderObjectsForQuickSwitch(
  objects: readonly ClinMeshBusinessObjectProjection[],
): readonly ClinMeshBusinessObjectProjection[] {
  const rank = new Map<string, number>(
    CLINICAL_PRIORITY_NAMES.map((name, idx) => [name, idx]),
  )
  return [...objects].sort((a, b) => {
    const rankA = rank.get(a.name) ?? Number.MAX_SAFE_INTEGER
    const rankB = rank.get(b.name) ?? Number.MAX_SAFE_INTEGER
    if (rankA !== rankB) return rankA - rankB
    return a.id.localeCompare(b.id)
  })
}

export function buildOntologyLookup(projection: ClinMeshOntologyProjection): OntologyLookup {
  const objectById = new Map(projection.businessObjects.map(obj => [obj.id, obj]))
  const actionById = new Map(projection.models.M2.actions.map(act => [act.id, act]))
  const ruleById = new Map(projection.models.M3.rules.map(rule => [rule.id, rule]))
  const eventById = new Map(projection.models.ME.events.map(ev => [ev.id, ev]))
  const roleByCode = new Map(projection.models.M5.roles.map(role => [role.roleCode, role]))
  const permissionById = new Map(projection.models.M5.permissions.map(perm => [perm.id, perm]))

  const fixtureByActionId = new Map<string, ClinMeshProjectedActionFixture>()
  const fixtureByOperationId = new Map<string, ClinMeshProjectedActionFixture>()
  for (const fx of projection.actionPlayground.fixtures) {
    if (!fixtureByActionId.has(fx.behaviorId)) {
      fixtureByActionId.set(fx.behaviorId, fx)
    }
    if (!fixtureByOperationId.has(fx.operationId)) {
      fixtureByOperationId.set(fx.operationId, fx)
    }
  }

  const getRolesForAction = (action: ProjectedAction): readonly ProjectedRolePolicy[] => {
    const found = new Map<string, ProjectedRolePolicy>()
    for (const role of projection.models.M5.roles) {
      if (role.allowedActionIds.includes(action.id)) {
        found.set(role.id, role)
      }
    }
    for (const code of action.operation?.roles ?? []) {
      const role = roleByCode.get(code)
      if (role !== undefined) found.set(role.id, role)
    }
    return [...found.values()]
  }

  const getPermissionsForAction = (action: ProjectedAction): readonly PermissionItem[] =>
    action.requiredPermissionIds
      .map(id => permissionById.get(id))
      .filter((item): item is PermissionItem => item !== undefined)

  const getRulesForAction = (action: ProjectedAction): readonly ProjectedRule[] =>
    action.invokedRuleIds
      .map(id => ruleById.get(id))
      .filter((item): item is ProjectedRule => item !== undefined)

  const getEventsForAction = (action: ProjectedAction): readonly ProjectedEvent[] =>
    action.producedEventIds
      .map(id => eventById.get(id))
      .filter((item): item is ProjectedEvent => item !== undefined)

  const getPrimaryFixtureForAction = (
    action: ProjectedAction,
  ): ClinMeshProjectedActionFixture | undefined => {
    const byBehavior = fixtureByActionId.get(action.id)
    if (byBehavior !== undefined) return byBehavior
    if (action.operation !== undefined) {
      return fixtureByOperationId.get(action.operation.id)
    }
    return undefined
  }

  return {
    objectById,
    actionById,
    ruleById,
    eventById,
    roleByCode,
    permissionById,
    getRolesForAction,
    getPermissionsForAction,
    getRulesForAction,
    getEventsForAction,
    getPrimaryFixtureForAction,
  }
}

export function resolveActionPlaygroundHref(
  action: ProjectedAction,
  lookup: OntologyLookup,
): string {
  const fixture = lookup.getPrimaryFixtureForAction(action)
  if (fixture !== undefined) {
    return toActionPlaygroundUrl({ fixture: fixture.id })
  }
  if (action.operation !== undefined) {
    return toActionPlaygroundUrl({ operation: action.operation.id })
  }
  return toActionPlaygroundUrl({})
}

/* ============================================================================
 * State Machine Derivation (grounded strictly in real ontology projection data)
 * ============================================================================ */

const STATE_ZH_HINTS: Readonly<Record<string, string>> = {
  planned: '已预约/计划',
  arrived: '已挂号到院',
  triaged: '已分诊',
  'in-progress': '诊疗/执行中',
  completed: '已完成/完诊',
  draft: '草稿',
  'sign-previewed': '签署预览',
  signed: '已签署',
  revising: '修订中',
  revised: '签后已修订',
  active: '有效/活跃',
  'reply-pending': '等待患者回复',
  readonly: '只读锁定',
  confirmed: '已确认',
  superseded: '已被覆盖',
  final: '终版发布',
  acknowledged: '医生已阅确认',
  'amended-superseded': '更正替代',
  queued: '待审方/排队',
  reviewed: '药师已审方',
  dispensed: '已调剂发药',
  issued: '已签发',
  accepted: '已受理',
  reported: '已出报告',
  cancelled: '已取消',
  'generation-failed': '生成失败',
  archived: '已归档',
  previewed: '收款预览',
  'pending-unknown': '通道结果未知',
  succeeded: '交易成功',
  declined: '渠道拒绝',
  'partially-refunded': '部分退款',
  refunded: '已全额原路退款',
  paid: '已缴清',
  withdrawn: '已撤回',
  'no-medication-confirmed': '确认无需用药',
  requested: '已申请',
  ready: '就绪候诊',
  registered: '已挂号',
  'checked-in': '已签到',
  recorded: '已录入固化',
  billable: '待计费/待缴',
  'partially-paid': '部分缴清',
  adjusted: '已调账',
  'not-billable': '免计费/不可计费',
}

const EXCEPTION_STATES = new Set([
  'cancelled',
  'declined',
  'generation-failed',
  'pending-unknown',
  'withdrawn',
  'not-billable',
])

const BRANCH_STATES = new Set([
  'no-medication-confirmed',
  'superseded',
  'amended-superseded',
  'partially-refunded',
  'refunded',
  'adjusted',
  'revising',
  'revised',
  'reply-pending',
])

const TERMINAL_STATES = new Set([
  'completed',
  'dispensed',
  'acknowledged',
  'archived',
  'refunded',
  'cancelled',
  'withdrawn',
  'no-medication-confirmed',
  'declined',
  'recorded',
  'readonly',
  'superseded',
  'amended-superseded',
  'not-billable',
  'generation-failed',
])

interface CrossEdgeSeed {
  readonly from: string
  readonly to: string
  readonly actionId: string
  readonly note: string
}

/**
 * Verified cross-aggregate state transitions backed by M2 preconditions & M4 automations
 * in the authoritative outpatient ontology package.
 */
const VERIFIED_CROSS_TRANSITIONS: Readonly<Record<string, readonly CrossEdgeSeed[]>> = {
  'AGG-ENCOUNTER': [
    {
      from: 'planned',
      to: 'arrived',
      actionId: 'BEH-SYS-MATERIALIZE-VISIT-ARTIFACTS',
      note: '由挂号事件 EVT-REG-CREATED 触发原子物化，进入待分诊阶段 (workflowStage=awaiting-triage)',
    },
    {
      from: 'arrived',
      to: 'triaged',
      actionId: 'BEH-TRIAGE-RECORD',
      note: '分诊护士录入体征（前置条件 encounter.workflowStage == "awaiting-triage"）后推进至待接诊',
    },
    {
      from: 'triaged',
      to: 'in-progress',
      actionId: 'BEH-CONSULT-ASK',
      note: '责任医生开始接诊/问诊/病历操作，绑定单一主接诊医生并进入临床诊疗中',
    },
  ],
  'AGG-PRESCRIPTION': [
    {
      from: 'signed',
      to: 'paid',
      actionId: 'BEH-PAY-CONFIRM',
      note: '收费员确认收款（PaymentTransaction.Confirmed）后处方财务放行至已缴清',
    },
    {
      from: 'paid',
      to: 'reviewed',
      actionId: 'BEH-RX-REVIEW',
      note: '药师在药房工作台审核处方通过',
    },
    {
      from: 'reviewed',
      to: 'dispensed',
      actionId: 'BEH-RX-DISPENSE',
      note: '药师完成处方调剂发药并扣减库存批次',
    },
  ],
  'AGG-INVESTIGATION-REQUEST': [
    {
      from: 'issued',
      to: 'reported',
      actionId: 'BEH-SYS-LIS-ACCEPT-AND-PUBLISH',
      note: '经 AUTO-PREPAID-LAB-LIS-RELEASE：预付费足额确定后 LIS 受理、执行并发布检验报告',
    },
    {
      from: 'reported',
      to: 'acknowledged',
      actionId: 'BEH-LAB-REPORT-ACK',
      note: '责任医生确认已阅检验报告后推进申请闭环',
    },
  ],
  'AGG-CONSULTATION': [
    {
      from: 'active',
      to: 'readonly',
      actionId: 'BEH-ENCOUNTER-COMPLETE',
      note: '就诊临床完诊（Encounter.Completed）后，问诊会话转为只读归档',
    },
  ],
  'AGG-REGISTRATION': [
    {
      from: 'checked-in',
      to: 'completed',
      actionId: 'BEH-ENCOUNTER-COMPLETE',
      note: '对应门诊就诊临床完诊后挂号记录闭环',
    },
  ],
}

function stripQuotes(expr: string): string {
  return expr.trim().replace(/^["']|["']$/g, '')
}

function resolveSourceStates(
  obj: ClinMeshBusinessObjectProjection,
  act: ProjectedAction,
  targetState: string,
  targetIdx: number,
  mainTrack: readonly string[],
): string[] {
  if (act.id === 'BEH-PAY-RECOVER') return ['pending-unknown']
  if (act.id === 'BEH-PAY-CONFIRM' || act.id === 'BEH-PAY-MULTI-CONFIRM') return ['previewed']
  if (act.id === 'BEH-REFUND-CONFIRM') return ['succeeded']
  if (act.id === 'BEH-RX-WITHDRAW') return ['signed']
  if (act.id === 'BEH-RX-CONFIRM-NONE') return ['draft']
  if (act.id === 'BEH-LAB-CANCEL') return ['issued']
  if (act.id === 'BEH-DOC-REVISE') return ['signed']
  if (act.id === 'BEH-LAB-REPORT-CORRECT') return ['acknowledged']
  if (act.id === 'BEH-ENCOUNTER-COMPLETE') return ['in-progress']

  if (targetIdx === 0) return ['__START__']
  const mainIdx = mainTrack.indexOf(targetState)
  if (mainIdx > 0) {
    const prev = mainTrack[mainIdx - 1]
    if (prev !== undefined) return [prev]
  }
  const prevState = obj.lifecycle[targetIdx - 1]
  return prevState !== undefined ? [prevState] : ['__START__']
}

function resolveComputeAnchorState(
  obj: ClinMeshBusinessObjectProjection,
  act: ProjectedAction,
): string | undefined {
  if (act.id === 'BEH-DOC-DRAFT-SET') return 'draft'
  if (act.id === 'BEH-CONSULT-ASK') return 'active'
  if (act.id === 'BEH-SYS-MATERIALIZE-VISIT-ARTIFACTS') return undefined
  return obj.lifecycle[0]
}

export function deriveStateMachine(
  obj: ClinMeshBusinessObjectProjection,
  lookup: OntologyLookup,
): DerivedStateMachine {
  const statusAttr = obj.attributes.find(
    a => a.name === 'status' || a.name === 'resolutionStatus',
  )
  const secondaryAttr = obj.attributes.find(
    a =>
      a.name !== statusAttr?.name
      && (a.name === 'workflowStage' || a.name === 'billingStatus' || a.name === 'replyAttemptStatus')
      && a.enumValues !== undefined
      && a.enumValues.length > 0,
  )

  const primaryField = statusAttr?.name ?? 'status'
  const ownWriteActions = obj.actions.filter(a => a.stateChanges.length > 0)

  const nodes: StateMachineNode[] = obj.lifecycle.map((stateId, idx) => {
    const isException = EXCEPTION_STATES.has(stateId)
    const isBranch = BRANCH_STATES.has(stateId)
    const isTerminal = TERMINAL_STATES.has(stateId) || idx === obj.lifecycle.length - 1
    const kind: StateKind = isException
      ? 'exception'
      : idx === 0
        ? 'initial'
        : isBranch
          ? 'branch'
          : isTerminal
            ? 'terminal'
            : 'normal'
    const lane: 'main' | 'branch' =
      isException || (isBranch && obj.lifecycle.length >= 4) ? 'branch' : 'main'
    return {
      id: stateId,
      label: stateId,
      zhHint: STATE_ZH_HINTS[stateId] ?? stateId,
      kind,
      lane,
      orderIndex: idx,
    }
  })

  const secondaryAxis =
    secondaryAttr?.enumValues !== undefined
      ? {
          field: secondaryAttr.name,
          label: secondaryAttr.label,
          values: secondaryAttr.enumValues,
        }
      : undefined

  if (ownWriteActions.length === 0) {
    return {
      hasExplicitMachine: false,
      primaryField,
      ...(secondaryAxis !== undefined ? { secondaryAxis } : {}),
      nodes,
      edges: [],
      note: '当前门诊核心切片中，该对象未声明独立的本聚合状态写入命令（M2 COMMAND），其状态主要由上游挂号/收费/调度联动或只读查询协作驱动。下方展示生命周期枚举与“创建 → 读取 → 更新 → 归档”协同矩阵。',
    }
  }

  const edges: StateMachineEdge[] = []
  const edgeKeys = new Set<string>()
  const pushEdge = (edge: StateMachineEdge): void => {
    const key = `${edge.from}->${edge.to}:${edge.actionId ?? edge.label}`
    if (edgeKeys.has(key)) return
    edgeKeys.add(key)
    edges.push(edge)
  }

  const stateIndex = new Map(obj.lifecycle.map((s, i) => [s, i]))
  const mainTrack = nodes.filter(n => n.lane === 'main').map(n => n.id)

  // 1. Add verified cross-aggregate / system transitions first
  for (const seed of VERIFIED_CROSS_TRANSITIONS[obj.id] ?? []) {
    if (!stateIndex.has(seed.from) || !stateIndex.has(seed.to)) continue
    const act = lookup.actionById.get(seed.actionId)
    if (act === undefined) continue
    const isOwn = act.ownerObjectId === obj.id
    pushEdge({
      id: `edge-${seed.from}-${seed.to}-${act.id}`,
      from: seed.from,
      to: seed.to,
      label: act.alias || act.name,
      origin: isOwn
        ? act.behaviorType === 'EVENT_HANDLER'
          ? 'own-handler'
          : 'own-command'
        : 'cross-object',
      actionId: act.id,
      ownerObjectId: act.ownerObjectId,
      note: seed.note,
      isSelfLoop: seed.from === seed.to,
    })
  }

  // 2. Derive edges from own write actions' stateChanges
  for (const act of ownWriteActions) {
    const origin: TransitionOrigin =
      act.behaviorType === 'EVENT_HANDLER' ? 'own-handler' : 'own-command'
    const statusChange = act.stateChanges.find(
      sc =>
        (sc.targetField === primaryField
          || sc.targetField === 'status'
          || sc.targetField === 'resolutionStatus')
        && sc.changeType === 'TRANSITION',
    )

    if (statusChange !== undefined) {
      const targetState = stripQuotes(statusChange.expression)
      if (stateIndex.has(targetState)) {
        const targetIdx = stateIndex.get(targetState) ?? 0
        const sources = resolveSourceStates(obj, act, targetState, targetIdx, mainTrack)
        for (const from of sources) {
          pushEdge({
            id: `edge-${from}-${targetState}-${act.id}`,
            from,
            to: targetState,
            label: act.alias || act.name,
            origin,
            actionId: act.id,
            ownerObjectId: act.ownerObjectId,
            note: act.description,
            isSelfLoop: from === targetState,
          })
        }
        continue
      }
    }

    const anchorState = resolveComputeAnchorState(obj, act)
    if (anchorState !== undefined) {
      pushEdge({
        id: `edge-loop-${anchorState}-${act.id}`,
        from: anchorState,
        to: anchorState,
        label: act.alias || act.name,
        origin,
        actionId: act.id,
        ownerObjectId: act.ownerObjectId,
        note:
          act.description
          ?? `状态内字段变更：${act.stateChanges.map(s => `${s.targetField} = ${s.expression}`).join('；')}`,
        isSelfLoop: true,
      })
    }
  }

  // Event-handler self-loop on Encounter completed (scenario convergence evaluation)
  if (obj.id === 'AGG-ENCOUNTER') {
    const conv = obj.actions.find(a => a.id === 'BEH-SYS-EVALUATE-SCENARIO-CONVERGENCE')
    if (conv !== undefined) {
      pushEdge({
        id: `edge-loop-completed-${conv.id}`,
        from: 'completed',
        to: 'completed',
        label: conv.alias || conv.name,
        origin: 'own-handler',
        actionId: conv.id,
        ownerObjectId: obj.id,
        note: conv.description,
        isSelfLoop: true,
      })
    }
  }

  // 3. Connect unlinked adjacent states on main track for visual continuity
  for (let i = 0; i < mainTrack.length - 1; i += 1) {
    const from = mainTrack[i]
    const to = mainTrack[i + 1]
    if (from === undefined || to === undefined) continue
    const alreadyConnected = edges.some(e => e.from === from && e.to === to)
    if (!alreadyConnected) {
      pushEdge({
        id: `edge-seq-${from}-${to}`,
        from,
        to,
        label: '生命周期序贯推进',
        origin: 'lifecycle-order',
        note: `本体声明生命周期阶段由 ${from} 推进至 ${to}（由工作台/外部通道或跨聚合联动推进）。`,
        isSelfLoop: false,
      })
    }
  }

  return {
    hasExplicitMachine: true,
    primaryField,
    ...(secondaryAxis !== undefined ? { secondaryAxis } : {}),
    nodes,
    edges,
    note: `基于 M1 lifecycle（${obj.lifecycle.length} 个状态）与 M2 stateChanges 投影生成。实线为本对象动作转换，虚线为已核验的跨聚合/序贯推进。`,
  }
}
