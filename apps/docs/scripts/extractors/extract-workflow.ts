import type {
  ClinMeshBusinessObjectProjection,
  ClinMeshOntologyProjection,
  ClinMeshProjectedActionFixture,
  MergedHisOperationMetadata,
  ProjectedAction,
  ProjectedAutomation,
  ProjectedEvent,
  ProjectedRolePolicy,
  ProjectedRule,
  ProjectedScreen,
  ProjectedWorkflowEdge,
  ProjectedWorkflowStep,
} from '@clinmesh/ontology/projection'
import { isForbiddenPublicSource } from '../../public-manifest.ts'

export type BlueprintStageMilestone = 'encounter-completed' | 'scenario-completed'

export type BlueprintRoleFilterGroup =
  | 'all'
  | 'registrar'
  | 'triage-nurse'
  | 'outpatient-doctor'
  | 'cashier'
  | 'pharmacist'

export interface BlueprintSourceRef {
  readonly path: string
  readonly anchor?: string
  readonly label?: string
}

export interface BlueprintUiComponentRef {
  readonly packageExport: string
  readonly componentName: string
  readonly sourcePath: string
}

export interface BlueprintOperationContract {
  readonly id: string
  readonly cliCommand: string
  readonly http: {
    readonly method: MergedHisOperationMetadata['http']['method']
    readonly path: string
  }
  readonly mode: MergedHisOperationMetadata['mode']
  readonly risk: MergedHisOperationMetadata['risk']
  readonly roles: readonly string[]
  readonly previewToken: MergedHisOperationMetadata['previewToken']
  readonly requirements: {
    readonly expectedVersions: boolean
    readonly idempotency: 'none' | 'required'
  }
  readonly handlerOwner: string
  readonly skill: string
  readonly summary: string
  readonly version: number
  readonly commandOperation?: string
}

export interface BlueprintActionSummary {
  readonly id: string
  readonly name: string
  readonly alias: string
  readonly ownerObjectId: string
  readonly ownerObjectName: string
  readonly behaviorType: ProjectedAction['behaviorType']
  readonly description: string
  readonly preconditions: readonly {
    readonly name: string
    readonly expression: string
    readonly violationMessage?: string
  }[]
  readonly invokedRuleIds: readonly string[]
  readonly producedEventIds: readonly string[]
  readonly operation?: BlueprintOperationContract
  readonly primaryFixtureId?: string
  readonly docRef?: BlueprintSourceRef
  readonly sourceRefs: readonly BlueprintSourceRef[]
  readonly testRefs: readonly string[]
}

export interface BlueprintRuleSummary {
  readonly id: string
  readonly name: string
  readonly alias: string
  readonly ruleType: ProjectedRule['ruleType']
  readonly scope: ProjectedRule['scope']
  readonly description: string
  readonly expression: string
  readonly violationMessage?: string
  readonly referencedObjects: readonly {
    readonly id: string
    readonly name: string
    readonly alias: string
  }[]
  readonly errorCodes: readonly string[]
  readonly docRef?: BlueprintSourceRef
  readonly sourceRefs: readonly BlueprintSourceRef[]
  readonly testRefs: readonly string[]
}

export interface BlueprintFixtureSummary {
  readonly id: string
  readonly titleZh: string
  readonly descriptionZh: string
  readonly behaviorId: string
  readonly behaviorName: string
  readonly ownerObjectId: string
  readonly operationId: string
  readonly scenarioKind: ClinMeshProjectedActionFixture['scenarioKind']
  readonly actorContext: {
    readonly roleCode: string
    readonly practitionerLabel: string
    readonly workspaceId: string
    readonly epoch: string
    readonly responsibilityMatch?: boolean
  }
  readonly preconditions: readonly string[]
  readonly request: {
    readonly idempotencyKey: string
    readonly expectedVersions?: Readonly<Record<string, string>>
    readonly input: Readonly<Record<string, unknown>>
  }
  readonly expectedOutcome: {
    readonly httpStatus: number
    readonly status: string
    readonly errorCode?: string
    readonly reason?: string
    readonly outcome: string
    readonly retryable: boolean
    readonly summaryZh: string
    readonly effects: readonly {
      readonly kind: string
      readonly resource: string
      readonly note: string
    }[]
    readonly recoveryGuidanceZh?: string
    readonly sampleResponse: Readonly<Record<string, unknown>>
  }
  readonly relatedRules: readonly {
    readonly id: string
    readonly name: string
    readonly violationMessage?: string
  }[]
  readonly sourceTestRef: string
}

export interface BlueprintRoleSummary {
  readonly id: string
  readonly roleCode: string
  readonly name: string
  readonly shortLabel: string
  readonly dataScope: ProjectedRolePolicy['dataScope']
  readonly description: string
  readonly abacCondition?: string
  readonly abacDimensions: readonly string[]
  readonly sourceRefs: readonly BlueprintSourceRef[]
}

export interface BlueprintScreenSummary {
  readonly screenId: string
  readonly name: string
  readonly route: string
  readonly description: string
  readonly roleRefs: readonly string[]
  readonly uiComponents: readonly BlueprintUiComponentRef[]
  readonly sourceRefs: readonly BlueprintSourceRef[]
}

export interface BlueprintEventSummary {
  readonly id: string
  readonly name: string
  readonly label: string
  readonly description: string
  readonly sourceObjectId: string
  readonly sourceObjectName: string
  readonly producerBehaviorRef: string
  readonly orderingSemantic: ProjectedEvent['orderingSemantic']
  readonly outboxKind?: string
  readonly payloadFields: readonly {
    readonly name: string
    readonly label: string
    readonly type: string
    readonly required: boolean
  }[]
}

export interface BlueprintAutomationSummary {
  readonly id: string
  readonly kindLabelZh: '业务联动'
  readonly kindLabelEn: 'Automation'
  readonly name: string
  readonly description: string
  readonly triggerEventRef: string
  readonly triggerBehaviorRef?: string
  readonly involvedObjects: readonly {
    readonly id: string
    readonly name: string
    readonly alias: string
  }[]
  readonly preconditions: readonly string[]
  readonly postconditions: readonly string[]
  readonly steps: readonly {
    readonly stepOrder: number
    readonly stepId: string
    readonly stepType: string
    readonly refId: string
    readonly targetAggregate?: string
    readonly description: string
  }[]
  readonly sourceRefs: readonly BlueprintSourceRef[]
}

export interface BlueprintObjectTransition {
  readonly objectId: string
  readonly objectName: string
  readonly objectAlias: string
  readonly fhirResourceType?: string
  readonly label: string
  readonly transition: string
}

export interface BlueprintStage {
  readonly id: string
  readonly index: number
  readonly title: string
  readonly shortSubtitle: string
  readonly milestone?: BlueprintStageMilestone
  readonly encounterPhase: string
  readonly scenarioRunStatus: 'active' | 'completed'
  readonly roleSummary: string
  readonly roles: readonly BlueprintRoleSummary[]
  readonly uiSurfaceNote: string
  readonly uiControls: readonly string[]
  readonly screens: readonly BlueprintScreenSummary[]
  readonly actions: readonly BlueprintActionSummary[]
  readonly objectTransitions: readonly BlueprintObjectTransition[]
  readonly rules: readonly BlueprintRuleSummary[]
  readonly errorHighlights: readonly string[]
  readonly events: readonly BlueprintEventSummary[]
  readonly automations: readonly BlueprintAutomationSummary[]
  readonly fixtures: readonly BlueprintFixtureSummary[]
  readonly docAnchor: BlueprintSourceRef
}

export interface WorkflowBlueprintBoundaries {
  readonly walkInOnly: true
  readonly excludedResources: readonly ['Appointment', 'Slot']
  readonly walkInSummary: string
  readonly clinicalTerminalStageId: 'completion-gate'
  readonly clinicalTerminalStageIndex: 7
  readonly clinicalTerminalLabel: string
  readonly clinicalTerminalDetail: string
  readonly simulationTerminalStageId: 'post-complete-convergence'
  readonly simulationTerminalStageIndex: 8
  readonly simulationTerminalLabel: string
  readonly simulationTerminalDetail: string
}

export interface WorkflowBlueprintProjection {
  readonly workflowId: string
  readonly workflowName: string
  readonly workflowDescription: string
  readonly primaryAggregate: string
  readonly boundaries: WorkflowBlueprintBoundaries
  readonly encounterLifecycle: readonly string[]
  readonly counts: {
    readonly stages: number
    readonly roles: number
    readonly screens: number
    readonly operations: number
    readonly actions: number
    readonly rules: number
    readonly events: number
    readonly automations: number
    readonly fixtures: number
    readonly workflowSteps: number
    readonly workflowEdges: number
    readonly branchEdges: number
  }
  readonly stages: readonly BlueprintStage[]
  readonly mermaidChart: string
  readonly provenance: {
    readonly docRef?: BlueprintSourceRef
    readonly sourceRefs: readonly BlueprintSourceRef[]
    readonly testRefs: readonly string[]
  }
}

interface BlueprintStageRecipe {
  readonly id: string
  readonly index: number
  readonly title: string
  readonly shortSubtitle: string
  readonly milestone?: BlueprintStageMilestone
  readonly encounterPhase: string
  readonly scenarioRunStatus: 'active' | 'completed'
  readonly roleCodes: readonly string[]
  readonly roleSummary: string
  readonly screenIds: readonly string[]
  readonly uiSurfaceNote: string
  readonly uiElementIds: readonly string[]
  readonly behaviorIds: readonly string[]
  readonly objectTransitions: readonly {
    readonly objectId: string
    readonly labelOverride?: string
    readonly transition: string
  }[]
  readonly extraRuleIds?: readonly string[]
  readonly excludedRuleIds?: readonly string[]
  readonly automationIds: readonly string[]
  readonly includeFixtures: boolean
  readonly staticHighlights?: readonly string[]
  readonly docAnchor: BlueprintSourceRef
}

const ROLE_SHORT_LABELS: Readonly<Record<string, string>> = {
  administrator: '管理员',
  registrar: '挂号员',
  'triage-nurse': '分诊护士',
  'outpatient-doctor': '接诊医生',
  cashier: '收费员',
  'lis-system': 'LIS 医技系统',
  pharmacist: '门诊药师',
}

const EDGE_KIND_LABELS: Readonly<Record<ProjectedWorkflowEdge['kind'], string>> = {
  normal: '主链路推进',
  'gate-blocked': '门禁阻断分支',
  exception: '异常冲突分支',
  recovery: '受控恢复分支',
}

/**
 * Canonical 8-stage walk-in outpatient service blueprint mapping.
 * All Operations, Rules, Events, Automations, Screens, Roles, Objects, and Fixtures
 * are deterministically resolved from the projected ClinMeshOntologyProjection.
 */
const BLUEPRINT_STAGE_RECIPES: readonly BlueprintStageRecipe[] = [
  {
    id: 'prepare',
    index: 1,
    title: '准备',
    shortSubtitle: '合成病例与 Persona 就绪',
    encounterPhase: 'planned',
    scenarioRunStatus: 'active',
    roleCodes: ['administrator', 'registrar'],
    roleSummary: '管理员生成 Synthetic Case 并选定不可变 Patient Persona Revision，挂号台读取 brief-ready 就绪列表（现场普通门诊无预约/无 Slot）。',
    screenIds: ['SCR-REGISTRAR-WORKBENCH'],
    uiSurfaceNote: '待挂号合成病例池（brief-ready）',
    uiElementIds: ['tblReadyCases'],
    behaviorIds: ['BEH-QRY-READY-CASES'],
    objectTransitions: [
      { objectId: 'AGG-PATIENT', transition: 'brief-ready (Persona 锁定)' },
      { objectId: 'AGG-ENCOUNTER', transition: 'planned (尚未创建)' },
    ],
    extraRuleIds: ['RULE-REG-CONCURRENT-MUTEX'],
    automationIds: [],
    includeFixtures: false,
    staticHighlights: ['无 Appointment / Slot'],
    docAnchor: {
      path: 'docs/architecture/outpatient-workflows.md',
      anchor: '普通现场挂号与资源边界',
      label: '普通现场挂号与资源边界',
    },
  },
  {
    id: 'registration',
    index: 2,
    title: '挂号',
    shortSubtitle: '发号与原子物化上下文',
    encounterPhase: 'arrived',
    scenarioRunStatus: 'active',
    roleCodes: ['registrar', 'administrator'],
    roleSummary: '挂号员选定科室、号别与诊室发起现场挂号，单事务分配耐用门诊号并原子物化分诊任务、账目与问诊上下文。',
    screenIds: ['SCR-REGISTRAR-WORKBENCH'],
    uiSurfaceNote: '/registrar · 门诊挂号工作台',
    uiElementIds: ['selDepartment', 'selVisitType', 'btnStartSyntheticCase'],
    behaviorIds: ['BEH-REG-START-SYNTHETIC-CASE', 'BEH-SYS-MATERIALIZE-VISIT-ARTIFACTS'],
    objectTransitions: [
      { objectId: 'AGG-REGISTRATION', transition: '∅ → registered (CM-OP-...)' },
      { objectId: 'AGG-ENCOUNTER', transition: 'planned → arrived' },
      { objectId: 'AGG-QUEUE-TASK', transition: '∅ → ready (awaiting-triage)' },
      { objectId: 'AGG-CHARGE-ITEM', transition: '∅ → billable (挂号费)' },
    ],
    automationIds: ['AUTO-REG-ATOMIC-MATERIALIZE'],
    includeFixtures: true,
    docAnchor: {
      path: 'docs/architecture/outpatient-workflows.md',
      anchor: '普通现场挂号与资源边界',
      label: '挂号并发互斥与原子物化',
    },
  },
  {
    id: 'triage',
    index: 3,
    title: '分诊',
    shortSubtitle: '体征采集与医生队列交接',
    encounterPhase: 'triaged',
    scenarioRunStatus: 'active',
    roleCodes: ['triage-nurse'],
    roleSummary: '分诊护士录入结构化生命体征、急危重分级与分诊初记主诉，完成分诊任务并交接至医生待诊队列。',
    screenIds: ['SCR-TRIAGE-WORKBENCH'],
    uiSurfaceNote: '/triage · 门诊分诊工作台',
    uiElementIds: ['tblTriageQueue', 'selTriageAcuity', 'inpTriageComplaint', 'btnSubmitTriage'],
    behaviorIds: ['BEH-QRY-TRIAGE-QUEUE', 'BEH-TRIAGE-RECORD'],
    objectTransitions: [
      { objectId: 'AGG-TRIAGE', transition: '∅ → recorded (Observation)' },
      { objectId: 'AGG-ENCOUNTER', transition: 'arrived → triaged' },
      { objectId: 'AGG-QUEUE-TASK', transition: 'awaiting-triage → awaiting-doctor' },
    ],
    automationIds: [],
    includeFixtures: false,
    docAnchor: {
      path: 'docs/architecture/outpatient-workflows.md',
      anchor: '普通现场挂号与资源边界',
      label: '分诊体征与队列交接',
    },
  },
  {
    id: 'consultation',
    index: 4,
    title: '接诊问诊',
    shortSubtitle: '主接诊责任绑定与自由问诊',
    encounterPhase: 'in-progress',
    scenarioRunStatus: 'active',
    roleCodes: ['outpatient-doctor'],
    roleSummary: '首次医生发言绑定唯一主接诊责任（outpatient_case_responsibility），开展受控自由问诊并执行隐藏诊断泄漏出口检查。',
    screenIds: ['SCR-DOCTOR-CASE-WORKBENCH'],
    uiSurfaceNote: '/doctor/cases/:caseId · 问诊记录页签',
    uiElementIds: ['cmpPatientBanner', 'tblDoctorQueue', 'btnAskConsultation'],
    behaviorIds: ['BEH-QRY-DOCTOR-QUEUE', 'BEH-CONSULT-ASK'],
    objectTransitions: [
      { objectId: 'AGG-ENCOUNTER', transition: 'triaged → in-progress (绑定责任人)' },
      { objectId: 'AGG-CONSULTATION', transition: 'active ↔ reply-pending' },
    ],
    automationIds: [],
    includeFixtures: false,
    docAnchor: {
      path: 'docs/architecture/outpatient-workflows.md',
      anchor: '受控自由问诊与回答恢复',
      label: '受控自由问诊与回答恢复',
    },
  },
  {
    id: 'record-diagnosis',
    index: 5,
    title: '病历与诊断',
    shortSubtitle: '12 字段病历签署与主诊断确认',
    encounterPhase: 'in-progress',
    scenarioRunStatus: 'active',
    roleCodes: ['outpatient-doctor'],
    roleSummary: '整理 12 字段病历草稿，通过动态病史策略 v2 预览并正式电子签署首版 Composition；再确认唯一 ICD-10 主诊断 Condition。',
    screenIds: ['SCR-DOCTOR-CASE-WORKBENCH'],
    uiSurfaceNote: '/doctor/cases/:caseId · 病历记录 / 诊断页签',
    uiElementIds: ['btnSaveClinicalDocDraft', 'btnPreviewClinicalDocSign', 'btnSignClinicalDoc', 'btnConfirmDiagnosis'],
    behaviorIds: ['BEH-DOC-DRAFT-SET', 'BEH-DOC-SIGN-PREVIEW', 'BEH-DOC-SIGN', 'BEH-DIAG-CONFIRM'],
    objectTransitions: [
      { objectId: 'AGG-CLINICAL-DOCUMENT', transition: 'draft → sign-previewed → signed (rev 1)' },
      { objectId: 'AGG-DIAGNOSIS', transition: 'draft → confirmed (唯一主诊断)' },
    ],
    automationIds: [],
    includeFixtures: false,
    docAnchor: {
      path: 'docs/architecture/outpatient-workflows.md',
      anchor: '专科动态病史策略与不可变文书签署修订',
      label: '12 字段病历与动态病史策略',
    },
  },
  {
    id: 'orders-labs-rx',
    index: 6,
    title: '医技 / 处方',
    shortSubtitle: '双前置门禁 + 预付费放行 + 处方',
    encounterPhase: 'in-progress',
    scenarioRunStatus: 'active',
    roleCodes: ['outpatient-doctor', 'cashier', 'lis-system'],
    roleSummary: '通过病历与主诊断双前置门禁后开立检验与处方；检验走 prepaid-v1 收款或原回执恢复触发 LIS 签发与医生已阅；处方走单源分轨或确认无需用药。',
    screenIds: ['SCR-DOCTOR-CASE-WORKBENCH', 'SCR-BILLING-WORKBENCH'],
    uiSurfaceNote: '/doctor/cases/:caseId & /billing 跨岗联动',
    uiElementIds: [
      'cmpOrderGateGuidance',
      'btnIssueLabRequest',
      'btnConfirmPayment',
      'btnRecoverPayment',
      'btnAckLabReport',
      'btnIssuePrescription',
      'btnConfirmNoMedication',
    ],
    behaviorIds: [
      'BEH-LAB-ISSUE',
      'BEH-PAY-CONFIRM',
      'BEH-PAY-RECOVER',
      'BEH-SYS-LIS-ACCEPT-AND-PUBLISH',
      'BEH-LAB-REPORT-ACK',
      'BEH-RX-ISSUE',
      'BEH-RX-CONFIRM-NONE',
    ],
    objectTransitions: [
      { objectId: 'AGG-INVESTIGATION-REQUEST', transition: 'draft → issued → accepted → reported → acknowledged' },
      { objectId: 'AGG-PAYMENT-TRANSACTION', transition: 'previewed → succeeded / pending-unknown → recovered' },
      { objectId: 'AGG-DIAGNOSTIC-REPORT', transition: '∅ → final (published) → acknowledged' },
      { objectId: 'AGG-PRESCRIPTION', transition: 'draft → signed (或 no-medication-confirmed)' },
    ],
    automationIds: ['AUTO-PREPAID-LAB-LIS-RELEASE'],
    includeFixtures: true,
    docAnchor: {
      path: 'docs/architecture/examinations-and-reports.md',
      anchor: '预付费冻结逐项确认与首次放行快照',
      label: '医技预付费放行与处方安全',
    },
  },
  {
    id: 'completion-gate',
    index: 7,
    title: '完诊门禁',
    shortSubtitle: '七项门禁通过 → Encounter 完成',
    milestone: 'encounter-completed',
    encounterPhase: 'completed',
    scenarioRunStatus: 'active',
    roleCodes: ['outpatient-doctor'],
    roleSummary: '医生核对完诊预览后提交 encounter.complete，事务内重算七项稳定条件与急性胸痛事中质控；通过后仅置 Encounter.status=completed（临床终点），不改动收费、发药或 Scenario Run。',
    screenIds: ['SCR-DOCTOR-CASE-WORKBENCH'],
    uiSurfaceNote: '/doctor/cases/:caseId · 完诊检查清单',
    uiElementIds: ['cmpCompletionChecklist', 'btnPreviewCompletion', 'btnCompleteEncounter', 'btnReviseClinicalDoc'],
    behaviorIds: ['BEH-QRY-COMPLETION-PREVIEW', 'BEH-ENCOUNTER-COMPLETE', 'BEH-DOC-REVISE'],
    objectTransitions: [
      { objectId: 'AGG-ENCOUNTER', transition: 'in-progress → completed（临床终点）' },
      { objectId: 'AGG-CONSULTATION', transition: 'active → readonly' },
      { objectId: 'AGG-CLINICAL-DOCUMENT', transition: '无未提交签后修订差异' },
    ],
    automationIds: [],
    includeFixtures: true,
    docAnchor: {
      path: 'docs/architecture/outpatient-workflows.md',
      anchor: '主接诊责任与七项完诊门禁',
      label: '主接诊责任与七项完诊门禁',
    },
  },
  {
    id: 'post-complete-convergence',
    index: 8,
    title: '收费发药收敛',
    shortSubtitle: '发药与退款归零 → Scenario Run 完成',
    milestone: 'scenario-completed',
    encounterPhase: 'completed',
    scenarioRunStatus: 'completed',
    roleCodes: ['cashier', 'pharmacist'],
    roleSummary: '临床完诊后收费员收取本院处方药费、办理已取消检查原路退款，药师审方并按版本化库存批次发药；发药与退款责任全部归零时 Scenario Run 收敛 completed（仿真终点）。',
    screenIds: ['SCR-BILLING-WORKBENCH', 'SCR-PHARMACY-WORKBENCH'],
    uiSurfaceNote: '/billing & /pharmacy 完诊后下游收敛',
    uiElementIds: ['btnConfirmPayment', 'btnConfirmRefund', 'btnReviewPrescription', 'btnDispensePrescription'],
    behaviorIds: [
      'BEH-PAY-CONFIRM',
      'BEH-REFUND-CONFIRM',
      'BEH-RX-REVIEW',
      'BEH-RX-DISPENSE',
      'BEH-SYS-EVALUATE-SCENARIO-CONVERGENCE',
    ],
    objectTransitions: [
      { objectId: 'AGG-PRESCRIPTION', transition: 'signed → paid → reviewed → dispensed' },
      { objectId: 'AGG-DISPENSE', transition: 'queued → reviewed → dispensed' },
      { objectId: 'AGG-ENCOUNTER', labelOverride: 'Scenario Run', transition: 'active → completed（仿真终点）' },
    ],
    excludedRuleIds: ['RULE-INV-PREPAID-RELEASE-GATE'],
    automationIds: ['AUTO-ENCOUNTER-POST-DISPENSE-CONVERGENCE'],
    includeFixtures: false,
    docAnchor: {
      path: 'docs/architecture/clinical-workflows.md',
      anchor: '状态机与责任边界总览',
      label: 'Encounter 与 Scenario Run 收敛边界',
    },
  },
]

function sanitizeSourceRef(
  ref: { readonly path: string; readonly anchor?: string | undefined; readonly label?: string | undefined } | undefined,
): BlueprintSourceRef | undefined {
  if (ref === undefined || ref.path.trim() === '' || isForbiddenPublicSource(ref.path)) {
    return undefined
  }
  return {
    path: ref.path,
    ...(ref.anchor !== undefined && ref.anchor !== '' ? { anchor: ref.anchor } : {}),
    ...(ref.label !== undefined && ref.label !== '' ? { label: ref.label } : {}),
  }
}

function sanitizeSourceRefs(
  refs: readonly { readonly path: string; readonly anchor?: string | undefined; readonly label?: string | undefined }[],
): BlueprintSourceRef[] {
  const seen = new Set<string>()
  const out: BlueprintSourceRef[] = []
  for (const ref of refs) {
    const clean = sanitizeSourceRef(ref)
    if (clean === undefined) continue
    const key = `${clean.path}#${clean.anchor ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
  }
  return out.sort((a, b) => a.path.localeCompare(b.path) || (a.anchor ?? '').localeCompare(b.anchor ?? ''))
}

function sanitizeTestRefs(refs: readonly string[]): string[] {
  return [...new Set(refs.filter(path => path.trim() !== '' && !isForbiddenPublicSource(path)))].sort((a, b) =>
    a.localeCompare(b),
  )
}

function toOperationContract(op: MergedHisOperationMetadata): BlueprintOperationContract {
  return {
    id: op.id,
    cliCommand: op.cliCommand,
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

function toBlueprintFixture(fixture: ClinMeshProjectedActionFixture): BlueprintFixtureSummary {
  const expectedVersions =
    fixture.request.expectedVersions !== undefined
      ? Object.fromEntries(
          Object.entries(fixture.request.expectedVersions).sort(([a], [b]) => a.localeCompare(b)),
        )
      : undefined
  return {
    id: fixture.id,
    titleZh: fixture.titleZh,
    descriptionZh: fixture.descriptionZh,
    behaviorId: fixture.behaviorId,
    behaviorName: fixture.behaviorName,
    ownerObjectId: fixture.ownerObjectId,
    operationId: fixture.operationId,
    scenarioKind: fixture.scenarioKind,
    actorContext: {
      roleCode: fixture.actorContext.roleCode,
      practitionerLabel: fixture.actorContext.practitionerLabel,
      workspaceId: fixture.actorContext.workspaceId,
      epoch: fixture.actorContext.epoch,
      ...(fixture.actorContext.responsibilityMatch !== undefined
        ? { responsibilityMatch: fixture.actorContext.responsibilityMatch }
        : {}),
    },
    preconditions: [...fixture.preconditions],
    request: {
      idempotencyKey: fixture.request.idempotencyKey,
      ...(expectedVersions !== undefined ? { expectedVersions } : {}),
      input: fixture.request.input,
    },
    expectedOutcome: {
      httpStatus: fixture.expectedOutcome.httpStatus,
      status: fixture.expectedOutcome.status,
      ...(fixture.expectedOutcome.errorCode !== undefined
        ? { errorCode: fixture.expectedOutcome.errorCode }
        : {}),
      ...(fixture.expectedOutcome.reason !== undefined
        ? { reason: fixture.expectedOutcome.reason }
        : {}),
      outcome: fixture.expectedOutcome.outcome,
      retryable: fixture.expectedOutcome.retryable,
      summaryZh: fixture.expectedOutcome.summaryZh,
      effects: fixture.expectedOutcome.effects.map(effect => ({
        kind: effect.kind,
        resource: effect.resource,
        note: effect.note,
      })),
      ...(fixture.expectedOutcome.recoveryGuidanceZh !== undefined
        ? { recoveryGuidanceZh: fixture.expectedOutcome.recoveryGuidanceZh }
        : {}),
      sampleResponse: fixture.expectedOutcome.sampleResponse,
    },
    relatedRules: [...fixture.relatedRules]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(rule => ({
        id: rule.id,
        name: rule.name,
        ...(rule.violationMessage !== undefined ? { violationMessage: rule.violationMessage } : {}),
      })),
    sourceTestRef: isForbiddenPublicSource(fixture.sourceTestRef) ? '' : fixture.sourceTestRef,
  }
}

/**
 * Deterministically projects the 8-stage × 5-layer walk-in outpatient Service Blueprint
 * directly from an already-projected `ClinMeshOntologyProjection` (zero disk reads).
 */
export function extractWorkflowBlueprintProjection(
  ontology: ClinMeshOntologyProjection,
): WorkflowBlueprintProjection {
  const workflow = ontology.workflows[0]
  if (workflow === undefined) {
    throw new Error('extractWorkflowBlueprintProjection: expected at least one workflow in ontology projection')
  }

  const objectById = new Map<string, ClinMeshBusinessObjectProjection>(
    ontology.businessObjects.map(obj => [obj.id, obj]),
  )
  const actionById = new Map<string, ProjectedAction>(
    ontology.models.M2.actions.map(action => [action.id, action]),
  )
  const ruleById = new Map<string, ProjectedRule>(
    ontology.models.M3.rules.map(rule => [rule.id, rule]),
  )
  const eventById = new Map<string, ProjectedEvent>(
    ontology.models.ME.events.map(event => [event.id, event]),
  )
  const automationById = new Map<string, ProjectedAutomation>(
    ontology.models.M4.automations.map(auto => [auto.id, auto]),
  )
  const roleByCode = new Map<string, ProjectedRolePolicy>(
    ontology.models.M5.roles.map(role => [role.roleCode, role]),
  )
  const screenById = new Map<string, ProjectedScreen>(
    ontology.models.MU.screens.map(screen => [screen.screenId, screen]),
  )

  const fixturesByBehaviorId = new Map<string, ClinMeshProjectedActionFixture[]>()
  const sortedPublicFixtures = [...ontology.actionPlayground.fixtures]
    .filter(fixture => fixture.visibility === 'public')
    .sort((a, b) => a.id.localeCompare(b.id))
  for (const fixture of sortedPublicFixtures) {
    const bucket = fixturesByBehaviorId.get(fixture.behaviorId) ?? []
    bucket.push(fixture)
    fixturesByBehaviorId.set(fixture.behaviorId, bucket)
  }

  const distinctRoles = new Set<string>()
  const distinctScreens = new Set<string>()
  const distinctOperations = new Set<string>()
  const distinctActions = new Set<string>()
  const distinctRules = new Set<string>()
  const distinctEvents = new Set<string>()
  const distinctAutomations = new Set<string>()
  const distinctFixtures = new Set<string>()

  const stages: BlueprintStage[] = BLUEPRINT_STAGE_RECIPES.map(recipe => {
    // Layer 1: Roles (M5)
    const roles: BlueprintRoleSummary[] = recipe.roleCodes
      .map(code => roleByCode.get(code))
      .filter((role): role is ProjectedRolePolicy => role !== undefined)
      .map(role => {
        distinctRoles.add(role.id)
        return {
          id: role.id,
          roleCode: role.roleCode,
          name: role.name,
          shortLabel: ROLE_SHORT_LABELS[role.roleCode] ?? role.name,
          dataScope: role.dataScope,
          description: role.description ?? '',
          ...(role.abacCondition !== undefined ? { abacCondition: role.abacCondition } : {}),
          abacDimensions: [...role.abacDimensions].sort((a, b) => a.localeCompare(b)),
          sourceRefs: sanitizeSourceRefs(role.sourceRefs),
        }
      })

    // Layer 2: Workbench Screens & MU controls
    const screens: BlueprintScreenSummary[] = recipe.screenIds
      .map(id => screenById.get(id))
      .filter((screen): screen is ProjectedScreen => screen !== undefined)
      .map(screen => {
        distinctScreens.add(screen.screenId)
        return {
          screenId: screen.screenId,
          name: screen.name,
          route: screen.route ?? '',
          description: screen.description ?? '',
          roleRefs: [...screen.roleRefs].sort((a, b) => a.localeCompare(b)),
          uiComponents: [...screen.uiComponents]
            .filter(comp => !isForbiddenPublicSource(comp.sourcePath))
            .sort((a, b) => a.componentName.localeCompare(b.componentName))
            .map(comp => ({
              packageExport: comp.packageExport,
              componentName: comp.componentName,
              sourcePath: comp.sourcePath,
            })),
          sourceRefs: sanitizeSourceRefs(screen.sourceRefs),
        }
      })

    const elementLabelById = new Map<string, string>()
    for (const screenId of recipe.screenIds) {
      const scr = screenById.get(screenId)
      if (scr === undefined) continue
      for (const el of scr.elements) {
        elementLabelById.set(el.elementId, `${el.elementId} ${el.label || el.name}`)
      }
    }
    const uiControls: string[] = recipe.uiElementIds.map(id => elementLabelById.get(id) ?? id)

    // Layer 3: Actions & Operations (M2) + Stage Fixtures
    const stageFixtures: BlueprintFixtureSummary[] = []
    if (recipe.includeFixtures) {
      const seenFixtureIds = new Set<string>()
      for (const behaviorId of recipe.behaviorIds) {
        for (const fix of fixturesByBehaviorId.get(behaviorId) ?? []) {
          if (seenFixtureIds.has(fix.id)) continue
          seenFixtureIds.add(fix.id)
          distinctFixtures.add(fix.id)
          stageFixtures.push(toBlueprintFixture(fix))
        }
      }
      stageFixtures.sort((a, b) => a.id.localeCompare(b.id))
    }

    const actions: BlueprintActionSummary[] = recipe.behaviorIds
      .map(id => actionById.get(id))
      .filter((action): action is ProjectedAction => action !== undefined)
      .map(action => {
        distinctActions.add(action.id)
        if (action.operation !== undefined) distinctOperations.add(action.operation.id)
        const ownerObj = objectById.get(action.ownerObjectId)
        const matchingFixtures = fixturesByBehaviorId.get(action.id) ?? []
        const primaryFixtureId = matchingFixtures[0]?.id
        const docRef = sanitizeSourceRef(action.docRef)
        return {
          id: action.id,
          name: action.name,
          alias: action.alias || action.name,
          ownerObjectId: action.ownerObjectId,
          ownerObjectName: ownerObj?.name ?? action.ownerObjectId,
          behaviorType: action.behaviorType,
          description: action.description ?? '',
          preconditions: action.preconditions.map(pre => ({
            name: pre.name,
            expression: pre.expression,
            ...(pre.violationMessage !== undefined ? { violationMessage: pre.violationMessage } : {}),
          })),
          invokedRuleIds: [...action.invokedRuleIds].sort((a, b) => a.localeCompare(b)),
          producedEventIds: [...action.producedEventIds].sort((a, b) => a.localeCompare(b)),
          ...(action.operation !== undefined ? { operation: toOperationContract(action.operation) } : {}),
          ...(primaryFixtureId !== undefined ? { primaryFixtureId } : {}),
          ...(docRef !== undefined ? { docRef } : {}),
          sourceRefs: sanitizeSourceRefs(action.sourceRefs),
          testRefs: sanitizeTestRefs(action.testRefs),
        }
      })

    // Layer 4: Core Business Object Transitions (M1)
    const objectTransitions: BlueprintObjectTransition[] = recipe.objectTransitions.map(tr => {
      const obj = objectById.get(tr.objectId)
      const objectName = obj?.name ?? tr.objectId
      return {
        objectId: tr.objectId,
        objectName,
        objectAlias: obj?.alias ?? objectName,
        ...(obj?.fhirResourceType !== undefined ? { fhirResourceType: obj.fhirResourceType } : {}),
        label: tr.labelOverride ?? objectName,
        transition: tr.transition,
      }
    })

    // Layer 5: Rules & Error Gates (M3) derived from stage actions + explicit recipe additions
    const excludedRules = new Set(recipe.excludedRuleIds ?? [])
    const ruleIdSet = new Set<string>(recipe.extraRuleIds ?? [])
    for (const action of actions) {
      for (const ruleId of action.invokedRuleIds) {
        if (!excludedRules.has(ruleId)) ruleIdSet.add(ruleId)
      }
    }
    const rules: BlueprintRuleSummary[] = [...ruleIdSet]
      .sort((a, b) => a.localeCompare(b))
      .map(id => ruleById.get(id))
      .filter((rule): rule is ProjectedRule => rule !== undefined)
      .map(rule => {
        distinctRules.add(rule.id)
        const docRef = sanitizeSourceRef(rule.docRef)
        return {
          id: rule.id,
          name: rule.name,
          alias: rule.alias || rule.name,
          ruleType: rule.ruleType,
          scope: rule.scope,
          description: rule.description ?? '',
          expression: rule.expression,
          ...(rule.violationMessage !== undefined ? { violationMessage: rule.violationMessage } : {}),
          referencedObjects: [...rule.referencedObjectIds]
            .sort((a, b) => a.localeCompare(b))
            .map(objId => {
              const obj = objectById.get(objId)
              return {
                id: objId,
                name: obj?.name ?? objId,
                alias: obj?.alias ?? obj?.name ?? objId,
              }
            }),
          errorCodes: [...rule.errorCodes].sort((a, b) => a.localeCompare(b)),
          ...(docRef !== undefined ? { docRef } : {}),
          sourceRefs: sanitizeSourceRefs(rule.sourceRefs),
          testRefs: sanitizeTestRefs(rule.testRefs),
        }
      })

    const errorCodeSet = new Set<string>()
    for (const rule of rules) {
      for (const code of rule.errorCodes) errorCodeSet.add(code)
    }
    const sortedErrorCodes = [...errorCodeSet].sort((a, b) => a.localeCompare(b))
    const fallbackPreconditions =
      sortedErrorCodes.length === 0
        ? actions.flatMap(action => action.preconditions.map(pre => pre.expression))
        : []
    const errorHighlights: string[] = [
      ...(recipe.staticHighlights ?? []),
      ...sortedErrorCodes,
      ...fallbackPreconditions,
    ]

    // Domain Events (ME) derived from stage actions
    const eventIdSet = new Set<string>()
    for (const action of actions) {
      for (const eventId of action.producedEventIds) eventIdSet.add(eventId)
    }
    const events: BlueprintEventSummary[] = [...eventIdSet]
      .sort((a, b) => a.localeCompare(b))
      .map(id => eventById.get(id))
      .filter((event): event is ProjectedEvent => event !== undefined)
      .map(event => {
        distinctEvents.add(event.id)
        const sourceObj = objectById.get(event.sourceObjectId)
        return {
          id: event.id,
          name: event.name,
          label: event.label,
          description: event.description ?? '',
          sourceObjectId: event.sourceObjectId,
          sourceObjectName: sourceObj?.name ?? event.sourceObjectId,
          producerBehaviorRef: event.producerBehaviorRef,
          orderingSemantic: event.orderingSemantic,
          ...(event.outboxKind !== undefined ? { outboxKind: event.outboxKind } : {}),
          payloadFields: event.payload.map(field => ({
            name: field.name,
            label: field.label ?? field.name,
            type: field.type,
            required: field.required,
          })),
        }
      })

    // Automations (M4 — strictly Automation / 业务联动)
    const automations: BlueprintAutomationSummary[] = [...recipe.automationIds]
      .sort((a, b) => a.localeCompare(b))
      .map(id => automationById.get(id))
      .filter((auto): auto is ProjectedAutomation => auto !== undefined)
      .map(auto => {
        distinctAutomations.add(auto.id)
        return {
          id: auto.id,
          kindLabelZh: auto.kindLabelZh,
          kindLabelEn: auto.kindLabelEn,
          name: auto.name,
          description: auto.description ?? '',
          triggerEventRef: auto.triggerEventRef,
          ...(auto.triggerBehaviorRef !== undefined ? { triggerBehaviorRef: auto.triggerBehaviorRef } : {}),
          involvedObjects: [...auto.involvedObjectIds]
            .sort((a, b) => a.localeCompare(b))
            .map(objId => {
              const obj = objectById.get(objId)
              return {
                id: objId,
                name: obj?.name ?? objId,
                alias: obj?.alias ?? obj?.name ?? objId,
              }
            }),
          preconditions: [...auto.preconditions],
          postconditions: [...auto.postconditions],
          steps: [...auto.steps]
            .sort((a, b) => a.stepOrder - b.stepOrder || (a.stepId ?? '').localeCompare(b.stepId ?? ''))
            .map(step => ({
              stepOrder: step.stepOrder,
              stepId: step.stepId ?? `step-${step.stepOrder}`,
              stepType: step.stepType,
              refId: step.refId,
              ...(step.targetAggregate !== undefined ? { targetAggregate: step.targetAggregate } : {}),
              description: step.description ?? '',
            })),
          sourceRefs: sanitizeSourceRefs(auto.sourceRefs),
        }
      })

    return {
      id: recipe.id,
      index: recipe.index,
      title: recipe.title,
      shortSubtitle: recipe.shortSubtitle,
      ...(recipe.milestone !== undefined ? { milestone: recipe.milestone } : {}),
      encounterPhase: recipe.encounterPhase,
      scenarioRunStatus: recipe.scenarioRunStatus,
      roleSummary: recipe.roleSummary,
      roles,
      uiSurfaceNote: recipe.uiSurfaceNote,
      uiControls,
      screens,
      actions,
      objectTransitions,
      rules,
      errorHighlights,
      events,
      automations,
      fixtures: stageFixtures,
      docAnchor: recipe.docAnchor,
    }
  })

  const encounterObject = ontology.businessObjects.find(
    obj => obj.id === workflow.primaryAggregate || obj.name === 'Encounter',
  )
  const encounterLifecycle =
    encounterObject !== undefined && encounterObject.lifecycle.length > 0
      ? [...encounterObject.lifecycle]
      : ['planned', 'arrived', 'triaged', 'in-progress', 'completed']

  const branchEdges = workflow.edges.filter(
    edge =>
      (edge.kind === 'gate-blocked' || edge.kind === 'exception' || edge.kind === 'recovery')
      && !edge.isDefault,
  )

  const workflowDocRef = sanitizeSourceRef(workflow.docRef)

  return {
    workflowId: workflow.id,
    workflowName: workflow.name,
    workflowDescription: workflow.description ?? '',
    primaryAggregate: workflow.primaryAggregate,
    boundaries: {
      walkInOnly: true,
      excludedResources: ['Appointment', 'Slot'],
      walkInSummary:
        '仅覆盖现场普通门诊闭环，单一 Encounter 贯穿挂号、分诊、首诊、检验检查与当日复诊；不含未实现的预约 Appointment、号源 Slot、急诊与退号。',
      clinicalTerminalStageId: 'completion-gate',
      clinicalTerminalStageIndex: 7,
      clinicalTerminalLabel: '临床终点：Encounter completed（第 7 阶段）',
      clinicalTerminalDetail:
        '七项完诊门禁与急性胸痛事中质控通过后仅置 Encounter.status = completed，不改动收费、发药队列或 Scenario Run。',
      simulationTerminalStageId: 'post-complete-convergence',
      simulationTerminalStageIndex: 8,
      simulationTerminalLabel: '仿真终点：Scenario Run completed（第 8 阶段）',
      simulationTerminalDetail:
        '须当前 Epoch 全部门诊完诊、无未归档住院，且本院药房发药与已取消检查的原路退款责任全部归零后方收敛。',
    },
    encounterLifecycle,
    counts: {
      stages: stages.length,
      roles: distinctRoles.size,
      screens: distinctScreens.size,
      operations: distinctOperations.size,
      actions: distinctActions.size,
      rules: distinctRules.size,
      events: distinctEvents.size,
      automations: distinctAutomations.size,
      fixtures: distinctFixtures.size,
      workflowSteps: workflow.steps.length,
      workflowEdges: workflow.edges.length,
      branchEdges: branchEdges.length,
    },
    stages,
    mermaidChart: buildWorkflowMermaid(workflow.steps, workflow.edges),
    provenance: {
      ...(workflowDocRef !== undefined ? { docRef: workflowDocRef } : {}),
      sourceRefs: sanitizeSourceRefs(workflow.sourceRefs),
      testRefs: sanitizeTestRefs(workflow.testRefs),
    },
  }
}
