import {
  hisOperationCatalog,
  type HisOperationDefinition,
} from '@clinmesh/contracts/his-operations'
import type {
  ActionFixture,
  ActionFixturesDocument,
  AutomationBinding,
  BindingStatus,
  BindingVisibility,
  ClinMeshBindings,
  EventBinding,
  FhirOwnership,
  FlowBinding,
  ObjectBinding,
  OntologyContext,
  OperationBinding,
  RoleBinding,
  RuleBinding,
  ScreenBinding,
  SourceAnchor,
  UiComponentBinding,
} from './bindings.ts'
import {
  CLINMESH_MODEL_VOCABULARY,
  CLINMESH_STAGE_ORDER,
  type AggregateAssociation,
  type AggregateInvariant,
  type AggregateRoot,
  type Attribute,
  type BehaviorItem,
  type ClinMeshModelVocabulary,
  type DataDictionary,
  type EventItem,
  type FlowActivity,
  type FlowItem,
  type InterfaceItem,
  type ModelCode,
  type ObjectTableMapping,
  type OntologySuite,
  type PermissionItem,
  type QueryReportItem,
  type RoleItem,
  type RuleItem,
  type ScenarioItem,
  type ScreenItem,
  type SubEntity,
  type ValueObject,
} from './schema.ts'

export interface MergedHisOperationMetadata {
  readonly id: string
  readonly cliPath: readonly string[]
  readonly cliCommand: string
  readonly http: {
    readonly method: HisOperationDefinition['http']['method']
    readonly path: string
  }
  readonly mode: HisOperationDefinition['mode']
  readonly risk: HisOperationDefinition['risk']
  readonly roles: readonly string[]
  readonly previewToken: HisOperationDefinition['previewToken']
  readonly requirements: {
    readonly expectedVersions: boolean
    readonly idempotency: 'none' | 'required'
  }
  readonly handlerOwner: HisOperationDefinition['handlerOwner']
  readonly skill: HisOperationDefinition['skill']
  readonly summary: string
  readonly version: number
  readonly commandOperation?: string | undefined
}

export interface BusinessObjectRefSummary {
  readonly id: string
  readonly name: string
  readonly alias: string
  readonly displayName: string
  readonly context: OntologyContext
  readonly fhirResourceType?: string | undefined
}

export interface ProjectedAttribute {
  readonly name: string
  readonly label: string
  readonly type: Attribute['type']
  readonly required: boolean
  readonly unique?: boolean | undefined
  readonly description?: string | undefined
  readonly enumValues?: readonly string[] | undefined
  readonly valueObjectRef?: string | undefined
  readonly targetObject?: BusinessObjectRefSummary | undefined
  readonly dictionary?: {
    readonly dictionaryId: string
    readonly typeCode: string
    readonly typeName: string
    readonly items: readonly { readonly code: string; readonly label: string }[]
  } | undefined
}

export interface ProjectedAction {
  readonly id: string
  readonly name: string
  readonly alias: string
  readonly displayName: string
  readonly ownerObjectId: string
  readonly behaviorType: BehaviorItem['behaviorType']
  readonly triggerType: BehaviorItem['triggerType']
  readonly description?: string | undefined
  readonly inputParameters: BehaviorItem['inputParameters']
  readonly outputParameters: BehaviorItem['outputParameters']
  readonly preconditions: BehaviorItem['preconditions']
  readonly stateChanges: BehaviorItem['stateChanges']
  readonly invokedRuleIds: readonly string[]
  readonly producedEventIds: readonly string[]
  readonly requiredPermissionIds: readonly string[]
  readonly queryReportRef?: string | undefined
  readonly operation?: MergedHisOperationMetadata | undefined
  readonly bindingStatus?: BindingStatus | undefined
  readonly visibility?: BindingVisibility | undefined
  readonly docRef?: SourceAnchor | undefined
  readonly sourceRefs: readonly SourceAnchor[]
  readonly testRefs: readonly string[]
}

export interface ProjectedRule {
  readonly id: string
  readonly name: string
  readonly alias: string
  readonly ruleType: RuleItem['ruleType']
  readonly scope: RuleItem['scope']
  readonly description?: string | undefined
  readonly expression: string
  readonly violationMessage?: string | undefined
  readonly referencedObjectIds: readonly string[]
  readonly errorCodes: readonly string[]
  readonly bindingStatus?: BindingStatus | undefined
  readonly visibility?: BindingVisibility | undefined
  readonly docRef?: SourceAnchor | undefined
  readonly sourceRefs: readonly SourceAnchor[]
  readonly testRefs: readonly string[]
}

export interface ProjectedEvent {
  readonly id: string
  readonly name: string
  readonly label: string
  readonly description?: string | undefined
  readonly sourceObjectId: string
  readonly producerBehaviorRef: string
  readonly orderingSemantic: EventItem['orderingSemantic']
  readonly payload: EventItem['payload']
  readonly subscribers: EventItem['subscribers']
  readonly relation?: 'PRODUCED' | 'SUBSCRIBED' | 'BOTH' | undefined
  readonly outboxKind?: string | undefined
  readonly bindingStatus?: BindingStatus | undefined
  readonly visibility?: BindingVisibility | undefined
  readonly docRef?: SourceAnchor | undefined
  readonly sourceRefs: readonly SourceAnchor[]
  readonly testRefs: readonly string[]
}

/**
 * M4 业务联动投影（遵循 Q5 裁决：对外统一称为 Automation / 业务联动，绝不称为仿真 Scenario）
 */
export interface ProjectedAutomation {
  readonly id: string
  readonly kindLabelZh: '业务联动'
  readonly kindLabelEn: 'Automation'
  readonly name: string
  readonly description?: string | undefined
  readonly triggerEventRef: string
  readonly triggerBehaviorRef?: string | undefined
  readonly involvedObjectIds: readonly string[]
  readonly preconditions: readonly string[]
  readonly postconditions: readonly string[]
  readonly steps: ScenarioItem['steps']
  readonly bindingStatus?: BindingStatus | undefined
  readonly visibility?: BindingVisibility | undefined
  readonly docRef?: SourceAnchor | undefined
  readonly sourceRefs: readonly SourceAnchor[]
  readonly testRefs: readonly string[]
}

/**
 * M5 岗位与授权策略投影（遵循 Q5 裁决：对外统一称为 Practitioner Role & Authorization Policy / 岗位与授权）
 */
export interface ProjectedRolePolicy {
  readonly id: string
  readonly kindLabelZh: '岗位与授权'
  readonly kindLabelEn: 'Practitioner Role & Authorization Policy'
  readonly name: string
  readonly roleCode: string
  readonly dataScope: RoleItem['dataScope']
  readonly abacCondition?: string | undefined
  readonly abacDimensions: readonly string[]
  readonly description?: string | undefined
  readonly permissionIds: readonly string[]
  readonly allowedActionIds: readonly string[]
  readonly bindingStatus?: BindingStatus | undefined
  readonly visibility?: BindingVisibility | undefined
  readonly docRef?: SourceAnchor | undefined
  readonly sourceRefs: readonly SourceAnchor[]
  readonly testRefs: readonly string[]
}

export interface ProjectedScreen {
  readonly screenId: string
  readonly name: string
  readonly screenType: ScreenItem['screenType']
  readonly route?: string | undefined
  readonly description?: string | undefined
  readonly roleRefs: readonly string[]
  readonly elements: ScreenItem['elements']
  readonly events: ScreenItem['events']
  readonly uiComponents: readonly UiComponentBinding[]
  readonly bindingStatus?: BindingStatus | undefined
  readonly visibility?: BindingVisibility | undefined
  readonly docRef?: SourceAnchor | undefined
  readonly sourceRefs: readonly SourceAnchor[]
  readonly testRefs: readonly string[]
}

export interface ProjectedAssociation {
  readonly id: string
  readonly direction: 'OUTGOING' | 'INCOMING' | 'SELF'
  readonly associationType: AggregateAssociation['associationType']
  readonly cardinality: AggregateAssociation['cardinality']
  readonly sourceRole: string
  readonly targetRole: string
  readonly referenceField: string
  readonly description?: string | undefined
  readonly sourceObject: BusinessObjectRefSummary
  readonly targetObject: BusinessObjectRefSummary
}

export interface ClinMeshBusinessObjectProjection {
  readonly id: string
  readonly name: string
  readonly alias: string
  readonly displayName: string
  readonly description?: string | undefined
  readonly context: OntologyContext
  readonly fhirResourceType?: string | undefined
  readonly fhirOwnership: FhirOwnership
  readonly status: BindingStatus
  readonly visibility: BindingVisibility
  readonly lifecycle: readonly string[]
  readonly tags: readonly string[]
  readonly attributes: readonly ProjectedAttribute[]
  readonly entities: readonly SubEntity[]
  readonly valueObjects: readonly ValueObject[]
  readonly invariants: readonly AggregateInvariant[]
  readonly associations: readonly ProjectedAssociation[]
  readonly actions: readonly ProjectedAction[]
  readonly rules: readonly ProjectedRule[]
  readonly events: readonly ProjectedEvent[]
  readonly automations: readonly ProjectedAutomation[]
  readonly authorizedRoles: readonly ProjectedRolePolicy[]
  readonly queries: readonly QueryReportItem[]
  readonly screens: readonly ProjectedScreen[]
  readonly storageMappings: readonly ObjectTableMapping[]
  readonly interfaces: readonly InterfaceItem[]
  readonly docRef?: SourceAnchor | undefined
  readonly sourceRefs: readonly SourceAnchor[]
  readonly testRefs: readonly string[]
}

export interface ObjectGraphNode {
  readonly id: string
  readonly name: string
  readonly alias: string
  readonly displayName: string
  readonly context: OntologyContext
  readonly fhirResourceType?: string | undefined
  readonly fhirOwnership: FhirOwnership
  readonly lifecycle: readonly string[]
  readonly actionCount: number
  readonly ruleCount: number
  readonly tags: readonly string[]
}

export interface ObjectGraphEdge {
  readonly id: string
  readonly source: string
  readonly target: string
  readonly associationType: AggregateAssociation['associationType']
  readonly cardinality: AggregateAssociation['cardinality']
  readonly sourceRole: string
  readonly targetRole: string
  readonly referenceField: string
  readonly label: string
}

export interface ProjectedWorkflowSwimlane {
  readonly roleId: string
  readonly roleCode: string
  readonly roleName: string
  readonly abacCondition?: string | undefined
  readonly abacDimensions: readonly string[]
  readonly activityIds: readonly string[]
}

export interface ProjectedWorkflowStep {
  readonly id: string
  readonly name: string
  readonly activityType: FlowActivity['activityType']
  readonly roleRef?: string | undefined
  readonly roleCode?: string | undefined
  readonly roleName?: string | undefined
  readonly behaviorRef?: string | undefined
  readonly operation?: MergedHisOperationMetadata | undefined
  readonly automationRef?: string | undefined
  readonly screenRef?: string | undefined
  readonly uiComponents: readonly UiComponentBinding[]
  readonly ruleRef?: string | undefined
  readonly eventRef?: string | undefined
  readonly conditionExpression?: string | undefined
}

export interface ProjectedWorkflowEdge {
  readonly id: string
  readonly source: string
  readonly target: string
  readonly kind: 'normal' | 'exception' | 'gate-blocked' | 'recovery'
  readonly label?: string | undefined
  readonly condition?: string | undefined
  readonly ruleRef?: string | undefined
  readonly isDefault: boolean
}

export interface ClinMeshWorkflowProjection {
  readonly id: string
  readonly name: string
  readonly flowType: FlowItem['flowType']
  readonly primaryAggregate: string
  readonly businessObjectRefs: readonly string[]
  readonly description?: string | undefined
  readonly preconditions: readonly string[]
  readonly postconditions: readonly string[]
  readonly swimlanes: readonly ProjectedWorkflowSwimlane[]
  readonly steps: readonly ProjectedWorkflowStep[]
  readonly edges: readonly ProjectedWorkflowEdge[]
  readonly bindingStatus?: BindingStatus | undefined
  readonly visibility?: BindingVisibility | undefined
  readonly docRef?: SourceAnchor | undefined
  readonly sourceRefs: readonly SourceAnchor[]
  readonly testRefs: readonly string[]
}

export interface ClinMeshProjectedActionFixture {
  readonly id: string
  readonly titleZh: string
  readonly titleEn: string
  readonly descriptionZh: string
  readonly behaviorId: string
  readonly behaviorName: string
  readonly ownerObjectId: string
  readonly operationId: string
  readonly operation?: MergedHisOperationMetadata | undefined
  readonly scenarioKind: ActionFixture['scenarioKind']
  readonly visibility: BindingVisibility
  readonly status: BindingStatus
  readonly actorContext: ActionFixture['actorContext']
  readonly preconditions: readonly string[]
  readonly request: ActionFixture['request']
  readonly expectedOutcome: ActionFixture['expectedOutcome']
  readonly relatedRules: readonly { readonly id: string; readonly name: string; readonly violationMessage?: string | undefined }[]
  readonly sourceTestRef: string
}

export interface ClinMeshOntologyProjection {
  readonly meta: {
    readonly domain: string
    readonly version: string
    readonly vocabulary: Readonly<Record<ModelCode, ClinMeshModelVocabulary>>
    readonly stageOrder: readonly ClinMeshModelVocabulary[]
    readonly counts: {
      readonly businessObjects: number
      readonly actions: number
      readonly boundOperations: number
      readonly rules: number
      readonly events: number
      readonly automations: number
      readonly roles: number
      readonly permissions: number
      readonly workflows: number
      readonly queries: number
      readonly screens: number
      readonly storageMappings: number
      readonly interfaces: number
      readonly fixtures: number
    }
  }
  readonly businessObjects: readonly ClinMeshBusinessObjectProjection[]
  readonly objectGraph: {
    readonly nodes: readonly ObjectGraphNode[]
    readonly edges: readonly ObjectGraphEdge[]
  }
  readonly workflows: readonly ClinMeshWorkflowProjection[]
  readonly actionPlayground: {
    readonly fixtures: readonly ClinMeshProjectedActionFixture[]
  }
  readonly models: {
    readonly M1: {
      readonly vocabulary: ClinMeshModelVocabulary
      readonly aggregates: readonly AggregateRoot[]
      readonly dataDictionaries: readonly DataDictionary[]
      readonly associations: readonly AggregateAssociation[]
    }
    readonly M2: {
      readonly vocabulary: ClinMeshModelVocabulary
      readonly actions: readonly ProjectedAction[]
    }
    readonly M3: {
      readonly vocabulary: ClinMeshModelVocabulary
      readonly rules: readonly ProjectedRule[]
    }
    readonly ME: {
      readonly vocabulary: ClinMeshModelVocabulary
      readonly events: readonly ProjectedEvent[]
    }
    readonly M4: {
      readonly vocabulary: ClinMeshModelVocabulary
      readonly automations: readonly ProjectedAutomation[]
    }
    readonly M5: {
      readonly vocabulary: ClinMeshModelVocabulary
      readonly roles: readonly ProjectedRolePolicy[]
      readonly permissions: readonly PermissionItem[]
    }
    readonly M6: {
      readonly vocabulary: ClinMeshModelVocabulary
      readonly workflows: readonly ClinMeshWorkflowProjection[]
    }
    readonly M7: {
      readonly vocabulary: ClinMeshModelVocabulary
      readonly queries: readonly QueryReportItem[]
    }
    readonly MU: {
      readonly vocabulary: ClinMeshModelVocabulary
      readonly screens: readonly ProjectedScreen[]
      readonly navigationEdges: NonNullable<OntologySuite['MU']>['navigation_edges']
      readonly crossCuttingUi: NonNullable<OntologySuite['MU']>['cross_cutting_ui']
    }
    readonly MM: {
      readonly vocabulary: ClinMeshModelVocabulary
      readonly mappings: readonly ObjectTableMapping[]
    }
    readonly MI: {
      readonly vocabulary: ClinMeshModelVocabulary
      readonly interfaces: readonly InterfaceItem[]
    }
  }
}

function sortById<T extends { readonly id: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.id.localeCompare(b.id))
}

function mergeOperationMetadata(op: HisOperationDefinition): MergedHisOperationMetadata {
  return {
    id: op.id,
    cliPath: [...op.cliPath],
    cliCommand: `clinmesh ${op.cliPath.join(' ')}`,
    http: {
      method: op.http.method,
      path: op.http.path,
    },
    mode: op.mode,
    risk: op.risk,
    roles: [...op.roles].sort((a, b) => a.localeCompare(b)),
    previewToken: op.previewToken,
    requirements: {
      expectedVersions: op.requirements.expectedVersions,
      idempotency: op.requirements.idempotency,
    },
    handlerOwner: op.handlerOwner,
    skill: op.skill,
    summary: op.summary,
    version: op.version,
    ...(op.commandOperation !== undefined ? { commandOperation: op.commandOperation } : {}),
  }
}

function classifyWorkflowEdgeKind(
  label: string | undefined,
  condition: string | undefined,
  targetName: string | undefined,
): ProjectedWorkflowEdge['kind'] {
  const combined = `${label ?? ''} ${condition ?? ''} ${targetName ?? ''}`.toLowerCase()
  if (/(recover|恢复|查回执|unknown|未知|ambiguous)/.test(combined)) return 'recovery'
  if (/(unsigned|unconfirmed|门禁|阻断|未签|未确认|blocked|gate)/.test(combined)) {
    return 'gate-blocked'
  }
  if (/(conflict|冲突|拒绝|驳回|失败|failed|cancel|取消|exception|异常)/.test(combined)) {
    return 'exception'
  }
  return 'normal'
}

export function projectClinMeshOntology(
  suite: OntologySuite,
  bindings?: ClinMeshBindings | undefined,
  operationCatalog: readonly HisOperationDefinition[] = hisOperationCatalog,
  actionFixtures?: ActionFixturesDocument | undefined,
): ClinMeshOntologyProjection {
  const domain =
    suite.M1?.domain ??
    suite.M2?.domain ??
    bindings?.domain ??
    actionFixtures?.domain ??
    'clinmesh-outpatient'
  const version = suite.M1?.version ?? bindings?.version ?? '1.0'

  const operationById = new Map<string, HisOperationDefinition>(
    operationCatalog.map((op) => [op.id, op]),
  )

  const objectBindingById = new Map<string, ObjectBinding>(
    (bindings?.objects ?? []).map((b) => [b.ontologyId, b]),
  )
  const opBindingById = new Map<string, OperationBinding>(
    (bindings?.operations ?? []).map((b) => [b.ontologyId, b]),
  )
  const ruleBindingById = new Map<string, RuleBinding>(
    (bindings?.rules ?? []).map((b) => [b.ontologyId, b]),
  )
  const eventBindingById = new Map<string, EventBinding>(
    (bindings?.events ?? []).map((b) => [b.ontologyId, b]),
  )
  const automationBindingById = new Map<string, AutomationBinding>(
    (bindings?.automations ?? []).map((b) => [b.ontologyId, b]),
  )
  const flowBindingById = new Map<string, FlowBinding>(
    (bindings?.flows ?? []).map((b) => [b.ontologyId, b]),
  )
  const roleBindingById = new Map<string, RoleBinding>(
    (bindings?.roles ?? []).map((b) => [b.ontologyId, b]),
  )
  const screenBindingById = new Map<string, ScreenBinding>(
    (bindings?.screens ?? []).map((b) => [b.ontologyId, b]),
  )

  // Canonical M1 aggregate lookup
  const aggByKey = new Map<string, AggregateRoot>()
  const summaryByAggId = new Map<string, BusinessObjectRefSummary>()
  const sortedAggregates = sortById(suite.M1?.aggregates ?? [])

  for (const agg of sortedAggregates) {
    const objBinding = objectBindingById.get(agg.id)
    const summary: BusinessObjectRefSummary = {
      id: agg.id,
      name: agg.name,
      alias: agg.alias,
      displayName: agg.alias ? `${agg.alias} (${agg.name})` : agg.name,
      context: objBinding?.context ?? 'clinical-business',
      ...(objBinding?.fhirResourceType !== undefined
        ? { fhirResourceType: objBinding.fhirResourceType }
        : {}),
    }
    summaryByAggId.set(agg.id, summary)
    aggByKey.set(agg.id, agg)
    aggByKey.set(agg.name, agg)
    aggByKey.set(agg.alias, agg)
  }

  const resolveAggId = (ref: string | undefined): string | undefined => {
    if (!ref) return undefined
    const direct = aggByKey.get(ref)
    if (direct) return direct.id
    const prefix = ref.split('.')[0]
    return prefix ? aggByKey.get(prefix)?.id : undefined
  }

  // Dictionary lookup
  const dictTypeLookup = new Map<
    string,
    { readonly typeName: string; readonly items: readonly { readonly code: string; readonly label: string }[] }
  >()
  for (const dict of suite.M1?.data_dictionaries ?? []) {
    for (const dt of dict.types) {
      dictTypeLookup.set(`${dict.id}:${dt.typeCode}`, {
        typeName: dt.typeName,
        items: [...dt.items]
          .filter((item) => item.enabled)
          .sort((a, b) => a.sortOrder - b.sortOrder || a.code.localeCompare(b.code))
          .map((item) => ({ code: item.code, label: item.label })),
      })
    }
  }

  // Project M2 Actions with merged real hisOperationCatalog metadata
  const projectedActions: ProjectedAction[] = sortById(suite.M2?.behaviors ?? []).map((b) => {
    const opBind = opBindingById.get(b.id)
    const realOp = opBind ? operationById.get(opBind.operationId) : undefined
    const ownerObjectId = resolveAggId(b.ownerEntity) ?? b.ownerEntity
    return {
      id: b.id,
      name: b.name,
      alias: b.alias,
      displayName: b.alias ? `${b.alias} (${b.name})` : b.name,
      ownerObjectId,
      behaviorType: b.behaviorType,
      triggerType: b.triggerType,
      ...(b.description !== undefined ? { description: b.description } : {}),
      inputParameters: b.inputParameters,
      outputParameters: b.outputParameters,
      preconditions: b.preconditions,
      stateChanges: b.stateChanges,
      invokedRuleIds: [...b.invokedRules].sort((a, c) => a.localeCompare(c)),
      producedEventIds: b.producedEvents
        .map((pe) => (typeof pe === 'string' ? pe : pe.eventRef))
        .sort((a, c) => a.localeCompare(c)),
      requiredPermissionIds: [...b.requiredPermissions].sort((a, c) => a.localeCompare(c)),
      ...(b.queryReportRef !== undefined ? { queryReportRef: b.queryReportRef } : {}),
      ...(realOp !== undefined ? { operation: mergeOperationMetadata(realOp) } : {}),
      ...(opBind?.status !== undefined ? { bindingStatus: opBind.status } : {}),
      ...(opBind?.visibility !== undefined ? { visibility: opBind.visibility } : {}),
      ...(opBind?.docRef !== undefined ? { docRef: opBind.docRef } : {}),
      sourceRefs: opBind?.sourceRefs ?? [],
      testRefs: opBind?.testRefs ?? [],
    }
  })
  const actionById = new Map(projectedActions.map((a) => [a.id, a]))

  // Project M3 Rules
  const projectedRules: ProjectedRule[] = sortById(suite.M3?.rules ?? []).map((r) => {
    const rBind = ruleBindingById.get(r.id)
    const refObjIds = [
      ...new Set(r.referencedObjects.map((o) => resolveAggId(o) ?? o)),
    ].sort((a, b) => a.localeCompare(b))
    return {
      id: r.id,
      name: r.name,
      alias: r.alias,
      ruleType: r.ruleType,
      scope: r.scope,
      ...(r.description !== undefined ? { description: r.description } : {}),
      expression: r.expression,
      ...(r.violationMessage !== undefined ? { violationMessage: r.violationMessage } : {}),
      referencedObjectIds: refObjIds,
      errorCodes: [...(rBind?.errorCodes ?? [])].sort((a, b) => a.localeCompare(b)),
      ...(rBind?.status !== undefined ? { bindingStatus: rBind.status } : {}),
      ...(rBind?.visibility !== undefined ? { visibility: rBind.visibility } : {}),
      ...(rBind?.docRef !== undefined ? { docRef: rBind.docRef } : {}),
      sourceRefs: rBind?.sourceRefs ?? [],
      testRefs: rBind?.testRefs ?? [],
    }
  })
  const ruleById = new Map(projectedRules.map((r) => [r.id, r]))

  // Project ME Events
  const projectedEvents: ProjectedEvent[] = sortById(suite.ME?.events ?? []).map((ev) => {
    const evBind = eventBindingById.get(ev.id)
    return {
      id: ev.id,
      name: ev.name,
      label: ev.label,
      ...(ev.description !== undefined ? { description: ev.description } : {}),
      sourceObjectId: resolveAggId(ev.sourceAggregate) ?? ev.sourceAggregate,
      producerBehaviorRef: ev.producerBehaviorRef,
      orderingSemantic: ev.orderingSemantic,
      payload: ev.payload,
      subscribers: ev.subscribers,
      ...(evBind?.outboxKind !== undefined ? { outboxKind: evBind.outboxKind } : {}),
      ...(evBind?.status !== undefined ? { bindingStatus: evBind.status } : {}),
      ...(evBind?.visibility !== undefined ? { visibility: evBind.visibility } : {}),
      ...(evBind?.docRef !== undefined ? { docRef: evBind.docRef } : {}),
      sourceRefs: evBind?.sourceRefs ?? [],
      testRefs: evBind?.testRefs ?? [],
    }
  })

  // Project M4 Automations (explicitly Automation / 业务联动 per Q5)
  const projectedAutomations: ProjectedAutomation[] = sortById(
    suite.M4?.event_scenarios ?? [],
  ).map((sc) => {
    const autoBind = automationBindingById.get(sc.id)
    const involvedObjectIds = [
      ...new Set(
        [
          ...sc.involvedAggregates,
          ...(sc.sourceObjectRef ? [sc.sourceObjectRef] : []),
          ...(sc.targetObjectRefs ?? []),
          ...sc.steps.flatMap((st) => (st.targetAggregate ? [st.targetAggregate] : [])),
        ].map((ref) => resolveAggId(ref) ?? ref),
      ),
    ].sort((a, b) => a.localeCompare(b))
    return {
      id: sc.id,
      kindLabelZh: '业务联动',
      kindLabelEn: 'Automation',
      name: sc.name,
      ...(sc.description !== undefined ? { description: sc.description } : {}),
      triggerEventRef: sc.triggerEventRef,
      ...(sc.triggerBehaviorRef !== undefined ? { triggerBehaviorRef: sc.triggerBehaviorRef } : {}),
      involvedObjectIds,
      preconditions: sc.preconditions,
      postconditions: sc.postconditions,
      steps: [...sc.steps].sort((a, b) => a.stepOrder - b.stepOrder),
      ...(autoBind?.status !== undefined ? { bindingStatus: autoBind.status } : {}),
      ...(autoBind?.visibility !== undefined ? { visibility: autoBind.visibility } : {}),
      ...(autoBind?.docRef !== undefined ? { docRef: autoBind.docRef } : {}),
      sourceRefs: autoBind?.sourceRefs ?? [],
      testRefs: autoBind?.testRefs ?? [],
    }
  })

  // Project M5 Roles & Policies (explicitly Practitioner Role & Authorization Policy per Q5)
  const permissionById = new Map<string, PermissionItem>(
    (suite.M5?.permissions ?? []).map((p) => [p.id, p]),
  )
  const permGroupById = new Map(
    (suite.M5?.permissionGroups ?? []).map((pg) => [pg.id, pg]),
  )
  const rawRoleById = new Map<string, RoleItem>((suite.M5?.roles ?? []).map((r) => [r.id, r]))

  const resolveEffectiveRolePermissions = (roleId: string, visited = new Set<string>()): Set<string> => {
    const out = new Set<string>()
    if (visited.has(roleId)) return out
    visited.add(roleId)
    const role = rawRoleById.get(roleId)
    if (!role) return out
    for (const pId of role.permissions) out.add(pId)
    for (const pgId of role.permissionGroups ?? []) {
      for (const pId of permGroupById.get(pgId)?.permissions ?? []) out.add(pId)
    }
    for (const parentId of role.inheritsFrom) {
      for (const pId of resolveEffectiveRolePermissions(parentId, visited)) out.add(pId)
    }
    return out
  }

  const projectedRoles: ProjectedRolePolicy[] = sortById(suite.M5?.roles ?? []).map((role) => {
    const rBind = roleBindingById.get(role.id)
    const effPerms = [...resolveEffectiveRolePermissions(role.id)].sort((a, b) => a.localeCompare(b))
    const allowedActionSet = new Set<string>()
    for (const pId of effPerms) {
      const perm = permissionById.get(pId)
      if (!perm) continue
      for (const bId of perm.allowedBehaviors) allowedActionSet.add(bId)
    }
    return {
      id: role.id,
      kindLabelZh: '岗位与授权',
      kindLabelEn: 'Practitioner Role & Authorization Policy',
      name: role.name,
      roleCode: rBind?.roleCode ?? role.code,
      dataScope: role.dataScope,
      ...(role.abacCondition !== undefined ? { abacCondition: role.abacCondition } : {}),
      abacDimensions: [...(rBind?.abacDimensions ?? [])].sort((a, b) => a.localeCompare(b)),
      ...(role.description !== undefined ? { description: role.description } : {}),
      permissionIds: effPerms,
      allowedActionIds: [...allowedActionSet].sort((a, b) => a.localeCompare(b)),
      ...(rBind?.status !== undefined ? { bindingStatus: rBind.status } : {}),
      ...(rBind?.visibility !== undefined ? { visibility: rBind.visibility } : {}),
      ...(rBind?.docRef !== undefined ? { docRef: rBind.docRef } : {}),
      sourceRefs: rBind?.sourceRefs ?? [],
      testRefs: rBind?.testRefs ?? [],
    }
  })
  const projectedRoleById = new Map(projectedRoles.map((r) => [r.id, r]))

  // Project MU Screens
  const projectedScreens: ProjectedScreen[] = [...(suite.MU?.screens ?? [])]
    .sort((a, b) => a.screenId.localeCompare(b.screenId))
    .map((screen) => {
      const sBind = screenBindingById.get(screen.screenId)
      return {
        screenId: screen.screenId,
        name: screen.name,
        screenType: screen.screenType,
        ...(sBind?.route !== undefined
          ? { route: sBind.route }
          : screen.route !== undefined
            ? { route: screen.route }
            : {}),
        ...(screen.description !== undefined ? { description: screen.description } : {}),
        roleRefs: [...screen.roleRefs].sort((a, b) => a.localeCompare(b)),
        elements: screen.elements,
        events: screen.events,
        uiComponents: sBind?.uiComponents ?? [],
        ...(sBind?.status !== undefined ? { bindingStatus: sBind.status } : {}),
        ...(sBind?.visibility !== undefined ? { visibility: sBind.visibility } : {}),
        ...(sBind?.docRef !== undefined ? { docRef: sBind.docRef } : {}),
        sourceRefs: sBind?.sourceRefs ?? [],
        testRefs: sBind?.testRefs ?? [],
      }
    })
  const projectedScreenById = new Map(projectedScreens.map((s) => [s.screenId, s]))

  // Map screens -> referenced M1 objects via element dataBinding & event behaviors
  const screenObjectIds = new Map<string, Set<string>>()
  for (const screen of projectedScreens) {
    const objSet = new Set<string>()
    for (const el of screen.elements) {
      if (el.dataBinding) {
        const aggId = resolveAggId(el.dataBinding)
        if (aggId) objSet.add(aggId)
      }
    }
    for (const ev of screen.events) {
      for (const step of ev.callChain) {
        if (step.stepType === 'BEHAVIOR_CALL') {
          const act = actionById.get(step.refId)
          if (act) objSet.add(act.ownerObjectId)
        }
      }
    }
    screenObjectIds.set(screen.screenId, objSet)
  }

  // Project M1 Business Objects (object-centric aggregate views)
  const sortedAssociations = sortById(suite.M1?.aggregate_associations ?? [])
  const sortedQueries = sortById(suite.M7?.query_reports ?? [])
  const sortedMappings = sortById(suite.MM?.mappings ?? [])
  const sortedInterfaces = [...(suite.MI?.interfaces ?? [])].sort((a, b) =>
    a.interfaceId.localeCompare(b.interfaceId),
  )

  const businessObjects: ClinMeshBusinessObjectProjection[] = sortedAggregates.map((agg) => {
    const objBind = objectBindingById.get(agg.id)
    const attributes: ProjectedAttribute[] = agg.attributes.map((attr) => {
      const targetAggId =
        attr.type === 'AggregateRootRef' ? resolveAggId(attr.targetAggregate) : undefined
      const targetObject = targetAggId ? summaryByAggId.get(targetAggId) : undefined
      const dictKey = attr.dictionaryRef
        ? `${attr.dictionaryRef.dictionaryId}:${attr.dictionaryRef.typeCode}`
        : undefined
      const dictData = dictKey ? dictTypeLookup.get(dictKey) : undefined
      return {
        name: attr.name,
        label: attr.label,
        type: attr.type,
        required: attr.required,
        ...(attr.unique !== undefined ? { unique: attr.unique } : {}),
        ...(attr.description !== undefined ? { description: attr.description } : {}),
        ...(attr.enumValues !== undefined ? { enumValues: attr.enumValues } : {}),
        ...(attr.valueObjectRef !== undefined ? { valueObjectRef: attr.valueObjectRef } : {}),
        ...(targetObject !== undefined ? { targetObject } : {}),
        ...(attr.dictionaryRef !== undefined && dictData !== undefined
          ? {
              dictionary: {
                dictionaryId: attr.dictionaryRef.dictionaryId,
                typeCode: attr.dictionaryRef.typeCode,
                typeName: dictData.typeName,
                items: dictData.items,
              },
            }
          : {}),
      }
    })

    const associations: ProjectedAssociation[] = []
    for (const assoc of sortedAssociations) {
      const srcId = resolveAggId(assoc.sourceAggregate)
      const tgtId = resolveAggId(assoc.targetAggregate)
      if (srcId !== agg.id && tgtId !== agg.id) continue
      const srcSummary = srcId ? summaryByAggId.get(srcId) : undefined
      const tgtSummary = tgtId ? summaryByAggId.get(tgtId) : undefined
      if (!srcSummary || !tgtSummary) continue
      const direction: ProjectedAssociation['direction'] =
        srcId === agg.id && tgtId === agg.id
          ? 'SELF'
          : srcId === agg.id
            ? 'OUTGOING'
            : 'INCOMING'
      associations.push({
        id: assoc.id,
        direction,
        associationType: assoc.associationType,
        cardinality: assoc.cardinality,
        sourceRole: assoc.sourceRole,
        targetRole: assoc.targetRole,
        referenceField: assoc.referenceField,
        ...(assoc.description !== undefined ? { description: assoc.description } : {}),
        sourceObject: srcSummary,
        targetObject: tgtSummary,
      })
    }

    const actions = projectedActions.filter((a) => a.ownerObjectId === agg.id)
    const actionIdsForObj = new Set(actions.map((a) => a.id))
    const rules = projectedRules.filter((r) => r.referencedObjectIds.includes(agg.id))

    const events: ProjectedEvent[] = []
    for (const ev of projectedEvents) {
      const produced = ev.sourceObjectId === agg.id
      const subscribed = ev.subscribers.some(
        (sub) =>
          resolveAggId(sub.subscriberEntityRef) === agg.id ||
          (sub.subscriberType === 'BEHAVIOR' && actionIdsForObj.has(sub.subscriberRef)),
      )
      if (!produced && !subscribed) continue
      events.push({
        ...ev,
        relation: produced && subscribed ? 'BOTH' : produced ? 'PRODUCED' : 'SUBSCRIBED',
      })
    }

    const automations = projectedAutomations.filter((auto) =>
      auto.involvedObjectIds.includes(agg.id),
    )

    const authorizedRoles = projectedRoles.filter((role) =>
      role.permissionIds.some((pId) => {
        const perm = permissionById.get(pId)
        if (!perm) return false
        return (
          resolveAggId(perm.targetAggregate) === agg.id ||
          perm.allowedBehaviors.some((bId) => actionIdsForObj.has(bId))
        )
      }),
    )

    const queries = sortedQueries.filter(
      (qr) =>
        resolveAggId(qr.primarySource.aggregateRef) === agg.id ||
        qr.joins.some((jn) => resolveAggId(jn.aggregateRef) === agg.id),
    )

    const screens = projectedScreens.filter((scr) => screenObjectIds.get(scr.screenId)?.has(agg.id))

    const storageMappings = sortedMappings.filter(
      (mp) => resolveAggId(mp.objectRef) === agg.id || resolveAggId(mp.objectName) === agg.id,
    )

    const interfaces = sortedInterfaces.filter(
      (intf) =>
        resolveAggId(intf.relatedEntityRef) === agg.id ||
        (intf.relatedBehaviorRef !== undefined && actionIdsForObj.has(intf.relatedBehaviorRef)),
    )

    return {
      id: agg.id,
      name: agg.name,
      alias: agg.alias,
      displayName: agg.alias ? `${agg.alias} (${agg.name})` : agg.name,
      ...(agg.description !== undefined ? { description: agg.description } : {}),
      context: objBind?.context ?? 'clinical-business',
      ...(objBind?.fhirResourceType !== undefined
        ? { fhirResourceType: objBind.fhirResourceType }
        : {}),
      fhirOwnership: objBind?.fhirOwnership ?? 'domain-native',
      status: objBind?.status ?? 'implemented',
      visibility: objBind?.visibility ?? 'public',
      lifecycle: agg.lifecycle,
      tags: agg.tags,
      attributes,
      entities: agg.entities,
      valueObjects: agg.valueObjects,
      invariants: agg.invariants,
      associations,
      actions,
      rules,
      events,
      automations,
      authorizedRoles,
      queries,
      screens,
      storageMappings,
      interfaces,
      ...(objBind?.docRef !== undefined ? { docRef: objBind.docRef } : {}),
      sourceRefs: objBind?.sourceRefs ?? [],
      testRefs: objBind?.testRefs ?? [],
    }
  })

  // Build Object Graph for React Flow
  const objectGraphNodes: ObjectGraphNode[] = businessObjects.map((obj) => ({
    id: obj.id,
    name: obj.name,
    alias: obj.alias,
    displayName: obj.displayName,
    context: obj.context,
    ...(obj.fhirResourceType !== undefined ? { fhirResourceType: obj.fhirResourceType } : {}),
    fhirOwnership: obj.fhirOwnership,
    lifecycle: obj.lifecycle,
    actionCount: obj.actions.length,
    ruleCount: obj.rules.length,
    tags: obj.tags,
  }))

  const objectGraphEdges: ObjectGraphEdge[] = []
  for (const assoc of sortedAssociations) {
    const source = resolveAggId(assoc.sourceAggregate)
    const target = resolveAggId(assoc.targetAggregate)
    if (!source || !target) continue
    objectGraphEdges.push({
      id: assoc.id,
      source,
      target,
      associationType: assoc.associationType,
      cardinality: assoc.cardinality,
      sourceRole: assoc.sourceRole,
      targetRole: assoc.targetRole,
      referenceField: assoc.referenceField,
      label: `${assoc.targetRole} (${assoc.cardinality})`,
    })
  }

  // Project M6 Workflows with swimlanes & typed edges
  const workflows: ClinMeshWorkflowProjection[] = sortById(suite.M6?.flows ?? []).map((flow) => {
    const fBind = flowBindingById.get(flow.id)
    const actById = new Map(flow.activities.map((a) => [a.id, a]))

    const steps: ProjectedWorkflowStep[] = flow.activities.map((act) => {
      const role = act.roleRef ? projectedRoleById.get(act.roleRef) : undefined
      const action = act.behaviorRef ? actionById.get(act.behaviorRef) : undefined
      const screen = act.screenRef ? projectedScreenById.get(act.screenRef) : undefined
      return {
        id: act.id,
        name: act.name,
        activityType: act.activityType,
        ...(act.roleRef !== undefined ? { roleRef: act.roleRef } : {}),
        ...(role !== undefined ? { roleCode: role.roleCode, roleName: role.name } : {}),
        ...(act.behaviorRef !== undefined ? { behaviorRef: act.behaviorRef } : {}),
        ...(action?.operation !== undefined ? { operation: action.operation } : {}),
        ...(act.scenarioRef !== undefined ? { automationRef: act.scenarioRef } : {}),
        ...(act.screenRef !== undefined ? { screenRef: act.screenRef } : {}),
        uiComponents: screen?.uiComponents ?? [],
        ...(act.ruleRef !== undefined ? { ruleRef: act.ruleRef } : {}),
        ...(act.eventRef !== undefined ? { eventRef: act.eventRef } : {}),
        ...(act.conditionExpression !== undefined
          ? { conditionExpression: act.conditionExpression }
          : {}),
      }
    })

    const swimlanes: ProjectedWorkflowSwimlane[] = flow.roleRefs.map((rId) => {
      const role = projectedRoleById.get(rId)
      return {
        roleId: rId,
        roleCode: role?.roleCode ?? rId,
        roleName: role?.name ?? rId,
        ...(role?.abacCondition !== undefined ? { abacCondition: role.abacCondition } : {}),
        abacDimensions: role?.abacDimensions ?? [],
        activityIds: flow.activities.filter((a) => a.roleRef === rId).map((a) => a.id),
      }
    })

    const edges: ProjectedWorkflowEdge[] = []
    for (const act of flow.activities) {
      if (act.nextActivity) {
        const tgt = actById.get(act.nextActivity)
        edges.push({
          id: `${flow.id}:${act.id}->${act.nextActivity}`,
          source: act.id,
          target: act.nextActivity,
          kind: classifyWorkflowEdgeKind(undefined, undefined, tgt?.name),
          isDefault: true,
        })
      }
      for (const na of act.nextActivities ?? []) {
        if (na === act.nextActivity) continue
        const tgt = actById.get(na)
        edges.push({
          id: `${flow.id}:${act.id}->${na}`,
          source: act.id,
          target: na,
          kind: classifyWorkflowEdgeKind(undefined, undefined, tgt?.name),
          isDefault: false,
        })
      }
      for (const [bIdx, br] of act.branches.entries()) {
        const tgt = actById.get(br.targetActivity)
        const label = br.label ?? br.branchName
        const condition = br.condition ?? br.conditionExpression
        edges.push({
          id: `${flow.id}:${act.id}-b${bIdx}->${br.targetActivity}`,
          source: act.id,
          target: br.targetActivity,
          kind: classifyWorkflowEdgeKind(label, condition, tgt?.name),
          ...(label !== undefined ? { label } : {}),
          ...(condition !== undefined ? { condition } : {}),
          ...(br.ruleRef !== undefined ? { ruleRef: br.ruleRef } : {}),
          isDefault: br.isDefault,
        })
      }
    }

    return {
      id: flow.id,
      name: flow.name,
      flowType: flow.flowType,
      primaryAggregate: resolveAggId(flow.primaryAggregate) ?? flow.primaryAggregate,
      businessObjectRefs: (flow.businessObjectRefs ?? []).map((ref) => resolveAggId(ref) ?? ref),
      ...(flow.description !== undefined ? { description: flow.description } : {}),
      preconditions: flow.preconditions ?? [],
      postconditions: flow.postconditions ?? [],
      swimlanes,
      steps,
      edges,
      ...(fBind?.status !== undefined ? { bindingStatus: fBind.status } : {}),
      ...(fBind?.visibility !== undefined ? { visibility: fBind.visibility } : {}),
      ...(fBind?.docRef !== undefined ? { docRef: fBind.docRef } : {}),
      sourceRefs: fBind?.sourceRefs ?? [],
      testRefs: fBind?.testRefs ?? [],
    }
  })

  // Project ActionPlayground Fixtures
  const projectedFixtures: ClinMeshProjectedActionFixture[] = sortById(
    actionFixtures?.fixtures ?? [],
  ).map((fix) => {
    const action = actionById.get(fix.behaviorId)
    const realOp = operationById.get(fix.operationId)
    return {
      id: fix.id,
      titleZh: fix.titleZh,
      titleEn: fix.titleEn,
      descriptionZh: fix.descriptionZh,
      behaviorId: fix.behaviorId,
      behaviorName: action?.displayName ?? fix.behaviorId,
      ownerObjectId: action?.ownerObjectId ?? '',
      operationId: fix.operationId,
      ...(realOp !== undefined ? { operation: mergeOperationMetadata(realOp) } : {}),
      scenarioKind: fix.scenarioKind,
      visibility: fix.visibility,
      status: fix.status,
      actorContext: fix.actorContext,
      preconditions: fix.preconditions,
      request: fix.request,
      expectedOutcome: fix.expectedOutcome,
      relatedRules: fix.relatedRuleIds.map((rId) => {
        const rule = ruleById.get(rId)
        return {
          id: rId,
          name: rule?.name ?? rId,
          ...(rule?.violationMessage !== undefined
            ? { violationMessage: rule.violationMessage }
            : {}),
        }
      }),
      sourceTestRef: fix.sourceTestRef,
    }
  })

  return {
    meta: {
      domain,
      version,
      vocabulary: CLINMESH_MODEL_VOCABULARY,
      stageOrder: CLINMESH_STAGE_ORDER,
      counts: {
        businessObjects: businessObjects.length,
        actions: projectedActions.length,
        boundOperations: projectedActions.filter((a) => a.operation !== undefined).length,
        rules: projectedRules.length,
        events: projectedEvents.length,
        automations: projectedAutomations.length,
        roles: projectedRoles.length,
        permissions: suite.M5?.permissions.length ?? 0,
        workflows: workflows.length,
        queries: sortedQueries.length,
        screens: projectedScreens.length,
        storageMappings: sortedMappings.length,
        interfaces: sortedInterfaces.length,
        fixtures: projectedFixtures.length,
      },
    },
    businessObjects,
    objectGraph: {
      nodes: objectGraphNodes,
      edges: objectGraphEdges,
    },
    workflows,
    actionPlayground: {
      fixtures: projectedFixtures,
    },
    models: {
      M1: {
        vocabulary: CLINMESH_MODEL_VOCABULARY.M1,
        aggregates: sortedAggregates,
        dataDictionaries: sortById(suite.M1?.data_dictionaries ?? []),
        associations: sortedAssociations,
      },
      M2: {
        vocabulary: CLINMESH_MODEL_VOCABULARY.M2,
        actions: projectedActions,
      },
      M3: {
        vocabulary: CLINMESH_MODEL_VOCABULARY.M3,
        rules: projectedRules,
      },
      ME: {
        vocabulary: CLINMESH_MODEL_VOCABULARY.ME,
        events: projectedEvents,
      },
      M4: {
        vocabulary: CLINMESH_MODEL_VOCABULARY.M4,
        automations: projectedAutomations,
      },
      M5: {
        vocabulary: CLINMESH_MODEL_VOCABULARY.M5,
        roles: projectedRoles,
        permissions: sortById(suite.M5?.permissions ?? []),
      },
      M6: {
        vocabulary: CLINMESH_MODEL_VOCABULARY.M6,
        workflows,
      },
      M7: {
        vocabulary: CLINMESH_MODEL_VOCABULARY.M7,
        queries: sortedQueries,
      },
      MU: {
        vocabulary: CLINMESH_MODEL_VOCABULARY.MU,
        screens: projectedScreens,
        navigationEdges: sortById(suite.MU?.navigation_edges ?? []),
        crossCuttingUi: sortById(suite.MU?.cross_cutting_ui ?? []),
      },
      MM: {
        vocabulary: CLINMESH_MODEL_VOCABULARY.MM,
        mappings: sortedMappings,
      },
      MI: {
        vocabulary: CLINMESH_MODEL_VOCABULARY.MI,
        interfaces: sortedInterfaces,
      },
    },
  }
}
