import {
  diagnosisGroupItemSchema,
  laboratoryBatchItemSchema,
  pathologyBatchItemSchema,
  prescriptionGroupItemSchema,
  proposeClinicalChangesetInputSchema,
  serviceIndicationBatchItemSchema,
} from '@clinmesh/contracts/clinical-proposal'
import { agentActionProposeResponseSchema } from '@clinmesh/contracts/agent-actions'
import { diagnosisConfirmationSchema } from '@clinmesh/contracts/his'
import { inpatientWardMonitoringOverviewSchema } from '@clinmesh/contracts/inpatient-monitoring'
import { createHash, randomUUID } from 'node:crypto'
import type { JsonValue } from '@earendil-works/chord/json'
import { bool, obj, opt, str } from '@earendil-works/pi-schema'
import {
  defineDoc,
  defineExtension,
  defineSignal,
  defineTool,
  type Extension,
  type ToolExecutionApi,
  type ToolPark,
  type ToolRegistration,
} from '@earendil-works/pi-durable'
import {
  buildRoleAgentCapabilitiesManifest,
  isBuiltinAssistantAllowedOperation,
  isHisOperationCallableFromCodeExecution,
  toAgentHisToolName,
} from '@clinmesh/contracts/agent-capabilities'
import {
  commandReceiptLookupSchema,
  getHisOperation,
  hisOperationCatalog,
  isHisOperationEnabled,
  type HisOperationDefinition,
} from '@clinmesh/contracts/his-operations'
import type { ContractModuleId, WorldMode } from '@clinmesh/contracts/runtime-assembly'
import type {
  AgentUiBridgeAction,
  AgentUiBridgeRequest,
} from '@clinmesh/contracts/agent-sessions'
import {
  bindInProcessDelegatedSessionRequest,
  type ClinMeshTelemetry,
} from '../../../kernel/index.ts'
import { collectsClinicalReferences, type ReferenceReceiptIdentity } from './agent-session-references.ts'
import type { DevReflectionRuntime } from './agent-dev-reflection.ts'
import type {
  AgentScopeResolverPort,
  DelegatedHisSessionContext,
  AssistantSessionScope,
  InProcessHisDispatcher,
  OperationClient,
} from '../ports.ts'
import { z } from 'zod'

export type { AssistantSessionScope, InProcessHisDispatcher, OperationClient }

export type StoredApprovalDetailItem = {
  label: string
  value: string
  badge: string | null
}

export type StoredPendingApproval = {
  approvalId: string
  taskId: number
  callId: string
  operationId: string
  toolName: string
  title: string
  summary: string
  risk: 'write' | 'high-risk-write'
  details: StoredApprovalDetailItem[]
  argumentsPreview: string
  createdAt: string
  expiresAt: string
  memoryId?: string
  memoryScope?: string
}

export type StoredPendingApprovalsDoc = {
  items: StoredPendingApproval[]
  mutationVersion: number
}

export type StoredUiBridgeDoc = {
  requests: AgentUiBridgeRequest[]
}

export const ClinMeshPendingApprovalsDoc = defineDoc<StoredPendingApprovalsDoc>({
  kind: 'clinmesh.pending_approvals',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ items: [], mutationVersion: 0 }),
  checkpointWhen: () => true,
})

export const ClinMeshUiBridgeDoc = defineDoc<StoredUiBridgeDoc>({
  kind: 'clinmesh.ui_bridge',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ requests: [] }),
  checkpointWhen: () => true,
})

export const ClinicianApprovalSignal = defineSignal({
  name: 'clinmesh.clinician_approval',
  version: 1,
  schema: obj({
    approved: bool(),
    reason: opt(str()),
  }),
})

export const UiBridgeResultSignal = defineSignal({
  name: 'clinmesh.ui_bridge_result',
  version: 1,
  schema: obj({
    ok: bool(),
    resultJson: opt(str()),
    error: opt(str()),
  }),
})

const UI_BRIDGE_TIMEOUT_MS = 12_000

const DOMAIN_PLAYBOOKS: Record<string, string> = {
  'outpatient-briefing': [
    '# 门诊病例综合简报 Playbook',
    '1. 首选调用 `macro_clinical_briefing({ caseId, encounterId })` 一次性并行获取可见病例、分诊生命体征、既往史、全部已发布检验报告、临床评分与完诊预览。',
    '2. 明确区分异常指标（H/L）与正常指标，并标出参考范围与待确认已阅状态。',
    '3. 红线：严格遵守 Reveal Policy，严禁臆造或推测未向医生公开的隐藏诊断。',
  ].join('\n'),
  'outpatient-safety-audit': [
    '# 门诊完诊前安全与临床质控预检 Playbook',
    '1. 调用 `macro_safety_completion_audit({ caseId, encounterId })` 一次核查完诊阻断项、临床质控、专病评分、指南主题与医嘱组草稿。',
    '2. 纯审计任务禁止执行写操作，逐条列出待补齐项与优先级。',
  ].join('\n'),
  'outpatient-e2e-write': [
    '# 门诊草稿与提议',
    '1. 先调用 `macro_outpatient_write_preflight({ caseId, encounterId })` 或 `clinical_changeset_read({ subjectKind: "outpatient", subjectId: caseId })` 读取最新 `changesetRev`、病例状态与目录 ID。',
    '2. `clinical_changeset_read` 返回 `changeset: null` 表示当前尚无草稿（正常初始态），直接以 `subjectKind: "outpatient"`, `subjectId: <caseId>`, `expectedRev: 0` 调用 `clinical_changeset_propose`；已有变更时传入 `changeset.rev`。严禁探测其他主体或回退到 `ui_stage_form_draft`。',
    '3. `fieldPath` 必须带规范前缀（如 `clinicalNote.chiefComplaint`、`clinicalNote.presentIllness`、`diagnosis.items`、`investigation.items`、`prescription.items`、`medicationConclusion.decision`），不可省略前缀。',
    '4. 问诊追问在提供 `ask_patient` 时可直接代问，否则通过 `agent_action_propose` 提出 `encounter.consultation.ask`；医技重试通过 `agent_action_propose` 提出（字段取自 `doctor_case_get`）。',
  ].join('\n'),
  'inpatient-workflow': [
    '# 住院查房、监护只读与草稿提议',
    '1. 首选调用 `macro_inpatient_briefing({})` 一次性并行读取当前住院患者的入院信息、诊断与在用医嘱、每日照料与健康监测（生命体征趋势、MEWS 预警、24h 出入量、床旁血糖与护理交班）、冠脉造影/FFR 报告、已触发专病包、临床评分、手术计划与住院检验检查；全病区查房优先级可调用 `inpatient_ward_monitoring_read`。',
    '2. 需要提出住院诊断、医嘱或出院草稿时，使用 `clinical_changeset_propose` 走住院单轨待签批变更；切勿通过 UI 代填绕过单轨。',
    '3. 所有住院高危写入（含 `inpatient.vital-signs.record`、`inpatient.fluid-io.record`、`inpatient.glucose.record`、`inpatient.daily-care.record` 及正式诊断/医嘱/手术/出院/病案写入）均须由临床人员本人确认后生效，禁止静默直写。',
  ].join('\n'),
  'frontend-ui-collab': [
    '# 前端工作台导航与未保存表单协同 Playbook',
    '1. **切换工作区栏位/页签**：直接调用 `ui_navigate_workspace({ target: "病历记录" })`（支持“问诊记录/患者对话”、“病历记录/病历栏”、“诊断”、“检验检查”、“处方”等模糊或精确名称），系统轻高亮目标位置，默认放行无拦截。',
    '2. **读取当前画面控件**：调用 `ui_read_workspace({})` 获取当前工作区全部可见控件（含 `ref`、`label`、`actions`、`items`、`value`）与 `humanEditedLabels`（医生手改未保存字段清单）。',
    '3. **表单代填边界（仅限未切入单轨的工作面）**：未接入待签批变更单轨的表单仍可调用 `ui_stage_form_draft({ changes })` 在浏览器内预填（自动跳过医生手改字段、绝不点击任何提交控件，支持 `ui_undo_agent_edits` 撤销）；已切入待签批变更单轨的门诊／住院核心临床表单禁止使用表单代填，须改用 `clinical_changeset_propose`。',
    '4. **体格检查起草红线**：严禁臆造或表单代填。仅可通过 clinical_changeset_propose 逐字引用同诊次口述查体专道定稿（保留医生提供的 ambientSource 和 value），或附已记录的客观测量来源与原值；普通听写不得生成查体发现。',
    '5. **通用界面交互**：调用 `ui_act_workspace({ steps })` 可执行任意非黑名单控件的合法动作（`setValue`、`press`、`setOpen`、`open`、`close`、`toggle`、`setChecked` 等）；提交、签署、确认、作废、发送与取消／重试等责任控件一律拒绝，助手只可高亮说明。',
  ].join('\n'),
}

function getDomainPlaybook(name: string, codeExecutionEnabled: boolean): string {
  void codeExecutionEnabled
  return DOMAIN_PLAYBOOKS[name] ?? 'Unknown playbook'
}

export function hisOpToToolName(opId: string): string {
  return toAgentHisToolName(opId)
}

function classifyDomain(op: HisOperationDefinition): 'clinical_case' | 'diagnostics' | 'therapy' | 'cds' | 'finance' {
  const id = op.id
  if (
    id.includes('clinical-scores')
    || id.includes('guideline')
    || id.includes('order-set')
    || id.includes('clinical-quality')
    || id.includes('risk-assessment')
  ) {
    return 'cds'
  }
  if (id.includes('laboratory') || id.includes('imaging') || id.includes('pathology') || id.includes('examination')) {
    return 'diagnostics'
  }
  if (
    id.includes('prescription')
    || id.includes('medication')
    || id.includes('diagnosis')
    || id.includes('service.')
    || id.includes('inpatient')
    || id.includes('triage')
    || id.includes('pharmacy')
  ) {
    return 'therapy'
  }
  if (
    id.includes('payment')
    || id.includes('billing')
    || id.includes('refund')
    || id.includes('receipt')
    || id.includes('catalog')
    || id.includes('reference.')
    || id.includes('registration')
  ) {
    return 'finance'
  }
  return 'clinical_case'
}

const changesetEntryValueUnion = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  diagnosisGroupItemSchema,
  laboratoryBatchItemSchema,
  serviceIndicationBatchItemSchema,
  pathologyBatchItemSchema,
  prescriptionGroupItemSchema,
  z.array(z.union([
    diagnosisGroupItemSchema,
    laboratoryBatchItemSchema,
    serviceIndicationBatchItemSchema,
    pathologyBatchItemSchema,
    prescriptionGroupItemSchema,
    z.record(z.string(), z.unknown()),
  ])),
  z.record(z.string(), z.unknown()),
])

const proposalToolEntrySchema = z.object({
  ambientSource: z.object({
    sessionId: z.string().min(1).max(128),
    seq: z.int().nonnegative(),
    streamId: z.string().min(1).max(64),
    startMs: z.int().nonnegative(),
    endMs: z.int().nonnegative(),
  }).strict().optional(),
  draftId: z.string().trim().min(1).max(128).optional(),
  fieldPath: z.string().trim().min(1).max(256).describe(
    '规范字段路径（不可省略前缀）：clinical-note 用 clinicalNote.<chiefComplaint|presentIllness|pastHistory|allergyHistory|familyHistory|menstrualHistory|obstetricHistory|physicalExamination|auxiliaryExamination|assessment|disposition|followUp|physicalExamMeasurements>；diagnosis-set 用 diagnosis.items；investigation-batch 用 investigation.items；prescription-sheet 用 prescription.items；medication-conclusion 用 medicationConclusion.<decision|reason>；inpatient-order 用 inpatientOrder.<field>；inpatient-discharge 用 inpatientDischarge.<reason|followUpPlan|dischargeSummary|medicationsNote>；支持行级 <root>.items[<rowId>] 与 <root>.items[<rowId>].<subField>（prescription 行含 instructions）。',
  ),
  operation: z.enum(['set', 'list-add', 'list-remove']).default('set').describe(
    'set 用于标量/整表/行字段写入；list-add 用于列表新增行对象（必填 rowId）；list-remove 用于移除行（省略 value）。',
  ),
  rowId: z.string().trim().min(1).max(64).optional().describe('行级增删改时的稳定 rowId（与路径或 value.rowId 一致）。'),
  value: changesetEntryValueUnion.optional().describe(
    '按 groupKind 传入值：clinical-note 为字符串（例 chiefComplaint: "胸闷 2 天"）；diagnosis-set list-add 为 { rowId, catalogItemId, role: "primary"|"secondary", verificationStatus?, note? }（禁传 confirmed）；investigation-batch list-add：laboratory={ rowId, catalogItemId, indicationCode }，examination/imaging={ rowId, serviceId, indication }，pathology={ rowId, serviceId, purpose, sourceProcedureReference }；prescription-sheet list-add={ rowId, catalogItemId, doseText, frequencyCode, routeCode, quantity, courseDays?, instructions? }；medication-conclusion 为 decision="no-medication" 或 reason 字符串。',
  ),
  rationale: z.string().trim().max(1_000).optional(),
  sourceReferences: z.array(z.object({
    reference: z.string().min(1),
    versionId: z.string().min(1),
  }).passthrough()).max(32).default([]),
  reportedFactReferences: z.array(z.object({
    factId: z.string().min(1),
    sourceReference: z.string().min(1),
    sourceVersion: z.string().min(1),
  }).strict()).max(32).optional(),
}).strict()

const httpErrorEnvelopeSchema = z.object({
  status: z.number().optional(),
  code: z.string().optional(),
  error: z.union([
    z.string(),
    z.object({
      code: z.string().optional(),
      message: z.string().optional(),
      clinicalQuality: z.unknown().optional(),
      conflict: z.unknown().optional(),
    }).passthrough(),
  ]).optional(),
}).passthrough()

const uiBridgeDetailsSchema = z.union([
  z.record(z.string(), z.unknown()),
  z.array(z.unknown()),
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
])

const proposalToolInput = proposeClinicalChangesetInputSchema.extend({
  subjectKind: proposeClinicalChangesetInputSchema.shape.subjectKind.describe(
    '主体类别：门诊病例用 "outpatient"，住院单用 "inpatient"；禁止探测其他主体类别。',
  ),
  subjectId: z.string().trim().min(1).max(128).describe('门诊传当前绑定 caseId；住院传当前绑定 admissionId。'),
  expectedRev: z.number().int().nonnegative().describe('来自 clinical_changeset_read 或 macro_outpatient_write_preflight；changeset 为 null 时传 0。'),
  proposals: z.array(z.object({
    groupId: z.string().trim().min(1).max(128).optional(),
    groupKind: proposeClinicalChangesetInputSchema.shape.proposals.element.shape.groupKind.describe(
      '组类型：clinical-note | diagnosis-set | investigation-batch | prescription-sheet | medication-conclusion | inpatient-order | inpatient-discharge | longitudinal-action。',
    ),
    investigationKind: proposeClinicalChangesetInputSchema.shape.proposals.element.shape.investigationKind.describe(
      '仅 investigation-batch 必填：laboratory | examination | imaging | pathology。',
    ),
    orderAction: proposeClinicalChangesetInputSchema.shape.proposals.element.shape.orderAction.describe(
      '仅 inpatient-order 必填：issue | request-stop | investigation-issue。',
    ),
    entries: z.array(proposalToolEntrySchema).min(1).max(64),
  }).strict()).min(1).max(16).describe(
    '示例：[{ "groupKind": "clinical-note", "entries": [{ "fieldPath": "clinicalNote.chiefComplaint", "operation": "set", "value": "阵发性胸闷 2 天" }] }]；pathology 须用目录返回的 sourceProcedures[].sourceReference 作为 sourceProcedureReference。',
  ),
}).strict().superRefine((data, ctx) => {
  for (const [groupIndex, group] of data.proposals.entries()) {
    if (group.groupKind === 'investigation-batch' && !group.investigationKind) {
      ctx.addIssue({
        code: 'custom',
        path: ['proposals', groupIndex, 'investigationKind'],
        message: 'groupKind 为 investigation-batch 时必须提供 investigationKind（laboratory | examination | imaging | pathology）',
      })
    }
    if (group.groupKind === 'inpatient-order' && !group.orderAction) {
      ctx.addIssue({
        code: 'custom',
        path: ['proposals', groupIndex, 'orderAction'],
        message: 'groupKind 为 inpatient-order 时必须提供 orderAction（issue | request-stop | investigation-issue）',
      })
    }
    for (const [entryIndex, entry] of group.entries.entries()) {
      if (entry.operation === 'list-remove' && entry.value !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['proposals', groupIndex, 'entries', entryIndex, 'value'],
          message: 'operation 为 list-remove 时必须省略 value',
        })
        continue
      }
      if (group.groupKind === 'investigation-batch' && group.investigationKind && entry.operation === 'list-add') {
        const schema = group.investigationKind === 'laboratory'
          ? laboratoryBatchItemSchema
          : group.investigationKind === 'pathology'
            ? pathologyBatchItemSchema
            : serviceIndicationBatchItemSchema
        const checked = schema.safeParse(entry.value)
        if (!checked.success) {
          for (const issue of checked.error.issues.slice(0, 6)) {
            ctx.addIssue({
              code: 'custom',
              path: ['proposals', groupIndex, 'entries', entryIndex, 'value', ...issue.path],
              message: `${group.investigationKind} list-add 值不符合 schema：${issue.message}`,
            })
          }
        }
      }
    }
  }
})

function sanitizeJsonSchema(zodSchema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(zodSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>
  const clean = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(clean)
    if (node !== null && typeof node === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (k === '$schema') continue
        out[k] = clean(v)
      }
      return out
    }
    return node
  }
  const cleaned = clean(raw) as Record<string, unknown>
  if (cleaned.type !== 'object') {
    return { type: 'object', properties: {}, additionalProperties: false }
  }
  if (!cleaned.properties) cleaned.properties = {}
  return cleaned
}

const OPTIMISTIC_LOCK_VERSION_KEYS: ReadonlySet<string> = new Set([
  'activeBriefRevision',
  'catalogVersion',
  'chargeVersion',
  'compositionVersion',
  'consultationVersion',
  'diagnosticReportVersion',
  'encounterVersion',
  'expectedBalanceVersion',
  'expectedBasisFingerprint',
  'expectedCaseRevision',
  'expectedChargeVersion',
  'expectedConsultationVersion',
  'expectedDiagnosisRevision',
  'expectedDraftRevision',
  'expectedDraftVersion',
  'expectedDrgFingerprint',
  'expectedExecutionVersion',
  'expectedFingerprint',
  'expectedOrderVersion',
  'expectedPaymentVersion',
  'expectedPrescriptionVersion',
  'expectedRefundVersion',
  'expectedRequestVersion',
  'expectedReservationFingerprint',
  'expectedReservationVersion',
  'expectedRevision',
  'expectedSourceVersion',
  'expectedSourcesHash',
  'expectedTodoVersion',
  'expectedTransferVersion',
  'expectedVersion',
  'expectedVersions',
  'fingerprint',
  'medicationRequestVersion',
  'otherEncounterVersion',
  'patientVersion',
  'prescriptionVersion',
  'reportRevision',
  'serviceRequestVersion',
  'serviceVersion',
  'taskVersion',
  'version',
  'versionId',
])

export function stripDynamicVersionFields(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(item => stripDynamicVersionFields(item))
  }
  const result: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === undefined || OPTIMISTIC_LOCK_VERSION_KEYS.has(key)) continue
    result[key] = stripDynamicVersionFields(entry)
  }
  return result
}

export function canonicalIdempotencyInputHash(value: unknown): string {
  return sha256Short(canonicalJson(stripDynamicVersionFields(value)))
}

function sha256Short(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJson(item)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
  return `{${entries.join(',')}}`
}

export function deriveDeterministicIdempotencyKey(parts: {
  operationId: string
  conversationId?: number | string
  taskId?: number | string
  approvalId?: string
  callId?: string
  stepKey?: string
  canonicalInputHash?: string
}): string {
  const scope = parts.approvalId?.trim() || parts.callId?.trim() || 'call'
  const ownerScope = parts.approvalId?.trim()
    ? ''
    : [
        parts.conversationId === undefined ? '' : `conv:${String(parts.conversationId)}`,
        parts.taskId === undefined ? '' : `task:${String(parts.taskId)}`,
      ].filter(Boolean).join(':')
  const material = [
    parts.operationId,
    ownerScope,
    scope,
    parts.stepKey ?? '',
    parts.canonicalInputHash ?? '',
  ].join('|')
  const digest = createHash('sha256').update(material).digest('hex').slice(0, 24)
  const opSlug = parts.operationId.replace(/[^a-zA-Z0-9.-]/g, '-').slice(0, 48)
  return `agent-${opSlug}-${digest}`.slice(0, 128)
}

export function formatAuthContextExpiredError(): string {
  return JSON.stringify({
    status: 401,
    error: {
      code: 'AGENT_AUTH_CONTEXT_EXPIRED',
      recoverable: true,
      message: '当前会话的登录凭据上下文已过期或因服务重启失效，请重新发送消息、点击“重试”或刷新页面后再试。',
    },
  })
}

function authExpiredToolResult() {
  return {
    isError: true as const,
    output: [{ type: 'text' as const, text: formatAuthContextExpiredError() }],
  }
}

function encodePath(template: string, input: Record<string, unknown>): { path: string; remaining: Record<string, unknown> } {
  const remaining = { ...input }
  const path = template.replaceAll(/:([A-Za-z][A-Za-z0-9]*)/g, (_match, name: string) => {
    const value = remaining[name]
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`Missing required path parameter: ${name}`)
    }
    Reflect.deleteProperty(remaining, name)
    return encodeURIComponent(value)
  })
  return { path, remaining }
}

function encodeQuery(input: Record<string, unknown>): URLSearchParams {
  const query = new URLSearchParams()
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) query.append(name, String(item))
    } else {
      query.set(name, String(value))
    }
  }
  return query
}

export function compactHisOperationOutput(opId: string, raw: unknown): unknown {
  if (raw === null || raw === undefined || typeof raw !== 'object') return raw
  const obj = raw as Record<string, unknown>

  if (opId === 'inpatient.ward-monitoring.read') {
    const parsed = inpatientWardMonitoringOverviewSchema.safeParse(raw)
    if (!parsed.success) return raw
    const overview = parsed.data
    return {
      beds: overview.beds.map((bed) => {
        if (!bed.occupied) {
          return {
            bedId: bed.bedId,
            bedName: bed.bedName,
            occupied: false,
            riskTier: bed.riskTier,
            wardId: bed.wardId,
          }
        }
        return {
          admissionId: bed.admissionId,
          bedId: bed.bedId,
          bedName: bed.bedName,
          currentNursingLevel: bed.currentNursingLevel,
          hasStandbyPciDecision: bed.hasStandbyPciDecision,
          latestMews: bed.latestMews,
          latestVital: bed.latestVital,
          occupied: true,
          patientName: bed.patientName,
          primaryDiagnosisDisplay: bed.primaryDiagnosisDisplay,
          riskTier: bed.riskTier,
          stayDay: bed.stayDay,
          todayFluidBalance: bed.todayFluidBalance,
          unacknowledgedEscalationCount: bed.unacknowledgedEscalationCount,
          unacknowledgedReportCount: bed.unacknowledgedReportCount,
          wardId: bed.wardId,
          watchFlags: bed.watchFlags,
        }
      }),
      generatedAt: overview.generatedAt,
      summary: overview.summary,
      wards: overview.wards,
    }
  }

  if (opId === 'inpatient.monitoring.read') {
    const vitals = Array.isArray(obj.vitalSignsHistory) ? obj.vitalSignsHistory : []
    const fluidBalances = Array.isArray(obj.dailyFluidBalances) ? obj.dailyFluidBalances : []
    const glucose = Array.isArray(obj.glucoseReadings) ? obj.glucoseReadings : []
    const careEntries = Array.isArray(obj.dailyCareEntries) ? obj.dailyCareEntries : []
    return {
      admissionId: obj.admissionId,
      businessDays: obj.businessDays,
      clinicalEvents: obj.clinicalEvents,
      dailyCareEntries: careEntries.slice(-6),
      dailyFluidBalances: fluidBalances.slice(-4),
      glucoseReadings: glucose.slice(-8),
      readOnly: obj.readOnly,
      summary: obj.summary,
      vitalSignsCount: vitals.length,
      vitalSignsHistory: vitals.slice(-8),
    }
  }

  if (opId === 'clinical-changeset.read') {
    if (obj.changeset === null || obj.changeset === undefined) {
      return {
        subjectKind: obj.subjectKind,
        subjectId: obj.subjectId,
        changeset: null,
        expectedRev: 0,
        nextStep: '当前主体尚未建立待签批变更（正常初始状态）。请直接使用相同的 subjectKind、subjectId 与 expectedRev: 0 调用 clinical_changeset_propose 提出草稿；禁止探测其他 subjectKind/subjectId，也禁止在单轨临床工作面回退到 ui_stage_form_draft。',
      }
    }
    const changesetRec = obj.changeset as Record<string, unknown>
    const rev = typeof changesetRec.rev === 'number' ? changesetRec.rev : undefined
    const serialized = JSON.stringify(raw)
    if (serialized.length <= 6_500) {
      return rev === undefined ? raw : { ...obj, expectedRev: rev }
    }
    return {
      subjectKind: obj.subjectKind,
      subjectId: obj.subjectId,
      ...(rev === undefined ? {} : { expectedRev: rev }),
      _truncated: true,
      preview: serialized.slice(0, 6_000),
    }
  }

  if (opId === 'doctor.case.get') {
    const encounter = obj.encounter as Record<string, unknown> | undefined
    const patient = obj.patient as Record<string, unknown> | undefined
    const triage = obj.triage as Record<string, unknown> | undefined
    const consultation = obj.consultation as {
      version?: number
      awaitingHuman?: boolean
      turns?: Array<Record<string, unknown>>
      replyAttempt?: Record<string, unknown>
    } | undefined
    const clinicalDoc = obj.clinicalDocument as Record<string, unknown> | undefined
    const diagnosis = obj.diagnosis as Record<string, unknown> | undefined
    const medConclusion = obj.medicationConclusion as Record<string, unknown> | undefined
    const labState = obj.laboratoryRequests as { draftVersion?: number; draft?: Record<string, unknown>; requests?: Array<Record<string, unknown>> } | undefined
    const examState = obj.examinationRequests as { draftVersion?: number; draft?: Record<string, unknown>; requests?: Array<Record<string, unknown>> } | undefined
    const imgState = obj.imagingRequests as { draftVersion?: number; draft?: Record<string, unknown>; requests?: Array<Record<string, unknown>> } | undefined
    const pathState = obj.pathologyRequests as { draftVersion?: number; draft?: Record<string, unknown>; requests?: Array<Record<string, unknown>> } | undefined
    const labReqs = labState?.requests ?? []
    const consultationTurns = Array.isArray(consultation?.turns) ? consultation.turns : []
    const lastTextTurn = [...consultationTurns].reverse().find(t => t.kind === 'text')
    return {
      caseId: obj.caseId,
      status: obj.status,
      taskId: obj.taskId,
      taskVersion: obj.taskVersion,
      patient: patient ? { id: patient.id, name: patient.name, gender: patient.gender, birthDate: patient.birthDate } : undefined,
      encounter: encounter ? { id: encounter.id, status: encounter.status, versionId: encounter.versionId } : undefined,
      consultation: consultation ? {
        version: consultation.version,
        ...(consultation.awaitingHuman === undefined ? {} : { awaitingHuman: consultation.awaitingHuman }),
        ...(consultation.replyAttempt === undefined
          ? {}
          : {
              replyAttempt: {
                status: consultation.replyAttempt.status,
                ...(consultation.replyAttempt.errorCode === undefined ? {} : { errorCode: consultation.replyAttempt.errorCode }),
              },
            }),
        turnCount: consultationTurns.length,
        hasPendingDoctorTurn: lastTextTurn?.speaker === 'doctor',
        latestTurns: consultationTurns.slice(-6).map(t => ({
          speaker: t.speaker,
          messageText: typeof t.messageText !== 'string' ? '' : t.messageText.length > 220 ? `${t.messageText.slice(0, 219)}…` : t.messageText,
        })),
      } : undefined,
      triage: triage ? {
        acuityCode: triage.acuityCode,
        chiefComplaint: triage.chiefComplaint,
        bloodPressure: triage.bloodPressure,
        temperatureC: triage.temperatureC,
        pulseBpm: triage.pulseBpm,
        respirationBpm: triage.respirationBpm,
        oxygenSaturationPct: triage.oxygenSaturationPct,
      } : undefined,
      priorFacts: obj.priorFacts,
      allergies: obj.allergies,
      clinicalDocument: clinicalDoc ? {
        draftVersion: (clinicalDoc.draft as Record<string, unknown> | undefined)?.version ?? 0,
        draft: clinicalDoc.draft ?? null,
        signedCount: Array.isArray(clinicalDoc.signed) ? clinicalDoc.signed.length : 0,
        latestSigned: Array.isArray(clinicalDoc.signed) && clinicalDoc.signed.length > 0
          ? {
              compositionId: (clinicalDoc.signed[clinicalDoc.signed.length - 1] as Record<string, unknown>).compositionId,
              content: (clinicalDoc.signed[clinicalDoc.signed.length - 1] as Record<string, unknown>).content,
            }
          : null,
      } : undefined,
      diagnosis: diagnosis ? {
        draftVersion: diagnosis.draftVersion,
        confirmed: diagnosisConfirmationSchema.safeParse(diagnosis.confirmation).data?.entries.some(
          entry => entry.role === 'primary' && entry.verificationStatus === 'confirmed',
        ) === true,
        confirmation: diagnosis.confirmation ?? null,
        draft: diagnosis.draft ?? null,
      } : undefined,
      medicationConclusion: medConclusion ? {
        draftVersion: medConclusion.draftVersion,
        hasPrescription: Array.isArray(medConclusion.prescriptions) && medConclusion.prescriptions.length > 0,
        hasNoMedication: medConclusion.noMedication != null,
        prescriptions: medConclusion.prescriptions ?? [],
        noMedication: medConclusion.noMedication ?? null,
      } : null,
      laboratoryDraftVersion: labState?.draftVersion ?? 0,
      laboratoryDraft: labState?.draft ? {
        catalogItemId: labState.draft.catalogItemId,
        indicationCode: labState.draft.indicationCode,
        serviceName: (labState.draft.laboratoryService as Record<string, unknown> | undefined)?.nameZh
          ?? (labState.draft.referenceConcept as Record<string, unknown> | undefined)?.nameZh,
      } : null,
      examinationDraftVersion: examState?.draftVersion ?? 0,
      examinationRequests: (examState?.requests ?? []).map(r => ({
        id: r.id,
        version: r.version,
        taskId: r.taskId,
        taskVersion: r.taskVersion,
        executionTaskId: r.executionTaskId ?? r.taskId,
        executionTaskVersion: r.executionTaskVersion ?? r.taskVersion,
        serviceName: (r.service as Record<string, unknown> | undefined)?.name,
        status: r.status,
        ...(r.generationError === undefined ? {} : { generationError: r.generationError }),
      })),
      imagingDraftVersion: imgState?.draftVersion ?? 0,
      imagingRequests: (imgState?.requests ?? []).map(r => ({
        id: r.id,
        version: r.version,
        taskId: r.taskId,
        taskVersion: r.taskVersion,
        executionTaskId: r.executionTaskId ?? r.taskId,
        executionTaskVersion: r.executionTaskVersion ?? r.taskVersion,
        serviceName: (r.service as Record<string, unknown> | undefined)?.name,
        status: r.status,
        ...(r.generationError === undefined ? {} : { generationError: r.generationError }),
      })),
      pathologyDraftVersion: pathState?.draftVersion ?? 0,
      pathologyRequests: (pathState?.requests ?? []).map(r => ({
        id: r.id,
        version: r.version,
        taskId: r.taskId,
        taskVersion: r.taskVersion,
        executionTaskId: r.executionTaskId ?? r.taskId,
        executionTaskVersion: r.executionTaskVersion ?? r.taskVersion,
        serviceName: (r.service as Record<string, unknown> | undefined)?.name,
        status: r.status,
        ...(r.generationError === undefined ? {} : { generationError: r.generationError }),
      })),
      laboratoryReports: labReqs.map(r => {
        const rep = r.report as Record<string, unknown> | undefined
        const rawResults = Array.isArray(rep?.results) ? rep.results : []
        const results = (rawResults as Array<Record<string, unknown>>).map(it => ({
          code: it.code,
          name: it.display ?? it.name ?? it.code,
          value: it.value,
          unit: it.unit,
          referenceRange: it.referenceRangeText ?? it.referenceRange,
          interpretation: it.interpretation ?? it.flag,
        }))
        return {
          requestId: r.id,
          version: r.version,
          taskId: r.taskId,
          taskVersion: r.taskVersion,
          executionTaskId: r.executionTaskId ?? r.taskId,
          executionTaskVersion: r.executionTaskVersion ?? r.taskVersion,
          serviceId: r.serviceId ?? r.catalogItemId,
          serviceName: r.serviceNameZh ?? r.serviceName ?? r.display,
          status: r.status,
          ...(r.generationError === undefined ? {} : { generationError: r.generationError }),
          reportId: rep?.diagnosticReportId ?? null,
          conclusion: rep?.conclusion ?? null,
          acknowledged: rep?.acknowledgement != null,
          results,
        }
      }),
    }
  }

  if (opId === 'doctor.case.laboratory-catalog.search') {
    const items = Array.isArray(obj.items)
      ? (obj.items as Array<Record<string, unknown>>).slice(0, 20).map(it => ({
          id: it.id,
          code: it.code,
          nameZh: it.nameZh ?? it.name,
          orderable: it.doctorOrderable ?? true,
          allowedIndicationCodes: it.allowedIndicationCodes,
        }))
      : []
    return { total: obj.total ?? items.length, items }
  }

  if (
    opId === 'doctor.case.examination-services.list'
    || opId === 'doctor.case.imaging-services.list'
    || opId === 'doctor.case.pathology-services.list'
  ) {
    const isPathology = opId === 'doctor.case.pathology-services.list'
    const items = Array.isArray(obj.items)
      ? (obj.items as Array<Record<string, unknown>>).map(it => {
          const svc = (it.service as Record<string, unknown> | undefined) ?? it
          const sourceProcedures = isPathology && Array.isArray(it.sourceProcedures)
            ? (it.sourceProcedures as Array<Record<string, unknown>>).map(proc => ({
                code: proc.code,
                ...(proc.display === undefined ? {} : { display: proc.display }),
                sourceReference: proc.sourceReference,
                performedAt: proc.performedAt,
              }))
            : undefined
          return {
            available: it.available ?? true,
            id: svc.id,
            code: svc.code,
            name: svc.name ?? svc.nameZh,
            department: svc.department,
            ...(sourceProcedures === undefined ? {} : { sourceProcedures }),
          }
        })
      : []
    return { total: obj.total ?? items.length, items }
  }

  if (opId === 'reference.diagnoses.search') {
    const items = Array.isArray(obj.items)
      ? (obj.items as Array<Record<string, unknown>>).slice(0, 20).map(d => ({
          id: d.id,
          code: d.code,
          nameZh: d.nameZh ?? d.display,
        }))
      : []
    return { total: obj.total ?? items.length, items }
  }

  if (opId === 'reference.medications.search') {
    const items = Array.isArray(obj.items)
      ? (obj.items as Array<Record<string, unknown>>).slice(0, 20).map(m => ({
          id: m.id,
          nameZh: m.nameZh ?? m.display,
          specification: m.specification,
          allowedDoseTexts: m.allowedDoseTexts,
          allowedFrequencyCodes: m.allowedFrequencyCodes,
          allowedRouteCodes: m.allowedRouteCodes,
        }))
      : []
    return { total: obj.total ?? items.length, items }
  }

  if (opId === 'catalog.clinical.read') {
    const diagnoses = Array.isArray(obj.diagnoses)
      ? (obj.diagnoses as Array<Record<string, unknown>>).slice(0, 20).map(d => ({
          id: d.id,
          code: d.code,
          nameZh: d.nameZh ?? d.display,
        }))
      : []
    const medications = Array.isArray(obj.medications)
      ? (obj.medications as Array<Record<string, unknown>>).slice(0, 20).map(m => ({
          id: m.id,
          nameZh: m.nameZh,
          allowedDoseTexts: m.allowedDoseTexts,
          allowedFrequencyCodes: m.allowedFrequencyCodes,
          allowedRouteCodes: m.allowedRouteCodes,
        }))
      : []
    const laboratory = Array.isArray(obj.laboratory)
      ? obj.laboratory.slice(0, 20).map(({ id, nameZh, allowedIndicationCodes }) => ({ id, nameZh, allowedIndicationCodes }))
      : []
    const total = {
      diagnoses: Array.isArray(obj.diagnoses) ? obj.diagnoses.length : 0,
      medications: Array.isArray(obj.medications) ? obj.medications.length : 0,
      laboratory: Array.isArray(obj.laboratory) ? obj.laboratory.length : 0,
    }
    return {
      total,
      truncated: total.diagnoses > diagnoses.length || total.medications > medications.length || total.laboratory > laboratory.length,
      diagnoses, medications, laboratory,
    }
  }

  if (opId === 'doctor.case.clinical-scores.read') {
    const scores = Array.isArray(obj.scores)
      ? (obj.scores as Array<Record<string, unknown>>).map(s => ({
          id: s.id,
          titleZh: s.titleZh,
          status: s.status,
          value: s.value,
          tierLabelZh: s.tierLabelZh,
          missingInputs: s.missingInputs,
          summaryZh: s.summaryZh,
        }))
      : []
    return {
      encounterId: obj.encounterId,
      encounterVersion: obj.encounterVersion,
      scores,
    }
  }

  if (opId === 'doctor.case.guideline-topics.read') {
    const topics = Array.isArray(obj.topics)
      ? (obj.topics as Array<Record<string, unknown>>).map(t => ({
          id: t.id,
          titleZh: t.titleZh,
          applicable: t.applicable ?? t.status,
          summaryZh: t.summaryZh,
        }))
      : obj
    return { topics }
  }

  if (opId === 'doctor.case.order-set-drafts.read') {
    const drafts = Array.isArray(obj.drafts)
      ? (obj.drafts as Array<Record<string, unknown>>).map(d => ({
          templateId: d.templateId,
          titleZh: d.titleZh,
          applicable: d.applicable ?? d.status,
          itemCount: Array.isArray(d.items) ? d.items.length : 0,
        }))
      : obj
    return { drafts }
  }

  if (opId === 'doctor.case.encounter-review.read') {
    const rawRuns = Array.isArray(obj.agentWorkLog) ? (obj.agentWorkLog as Array<Record<string, unknown>>) : []
    const ambientRuns = rawRuns.filter(r => r.source === 'ambient-trigger').slice(0, 4)
    const assistantRuns = rawRuns.filter(r => r.source === 'assistant-chat').slice(0, 4)
    const keptRunIds = new Set<unknown>()
    const selectedRuns: Array<Record<string, unknown>> = []
    for (const run of [...ambientRuns.slice(0, 3), ...assistantRuns.slice(0, 3)]) {
      if (selectedRuns.length >= 6 || keptRunIds.has(run.runId)) continue
      keptRunIds.add(run.runId)
      const { output: _output, telemetry: _telemetry, ...rest } = run
      selectedRuns.push({
        ...rest,
        toolCalls: Array.isArray(run.toolCalls) ? run.toolCalls.slice(0, 6) : [],
        candidateOutcomes: Array.isArray(run.candidateOutcomes) ? run.candidateOutcomes.slice(0, 12) : undefined,
      })
    }
    const trimStr = (val: unknown, max: number) =>
      typeof val === 'string' && val.length > max ? `${val.slice(0, max - 1)}…` : val
    const rawChanges = Array.isArray(obj.recordChanges) ? (obj.recordChanges as Array<Record<string, unknown>>) : []
    const recordChanges = rawChanges.slice(0, 20).map(change => ({
      ...change,
      ...(typeof change.currentValue === 'string' ? { currentValue: trimStr(change.currentValue, 200) } : {}),
      ...(typeof change.proposedValue === 'string' ? { proposedValue: trimStr(change.proposedValue, 200) } : {}),
      ...(typeof change.previousValue === 'string' ? { previousValue: trimStr(change.previousValue, 200) } : {}),
      ...(typeof change.sourceQuote === 'string' ? { sourceQuote: trimStr(change.sourceQuote, 200) } : {}),
      ...(typeof change.rationale === 'string' ? { rationale: trimStr(change.rationale, 160) } : {}),
    }))
    const rawTimeline = Array.isArray(obj.timeline) ? (obj.timeline as Array<Record<string, unknown>>) : []
    const timeline = rawTimeline.slice(-10).map(item => ({
      ...item,
      ...(typeof item.body === 'string' ? { body: trimStr(item.body, 160) } : {}),
    }))
    const rawAdvice = Array.isArray(obj.adviceHistory) ? (obj.adviceHistory as unknown[]) : []
    const base: Record<string, unknown> = {
      caseId: obj.caseId,
      encounterId: obj.encounterId,
      patientName: obj.patientName,
      paused: obj.paused,
      activeTriggerStatus: obj.activeTriggerStatus,
      ...(obj.lastError !== undefined ? { lastError: obj.lastError } : {}),
      ...(obj.turnProgress !== undefined ? { turnProgress: obj.turnProgress } : {}),
      timeline,
      recordChanges,
      agentWorkLog: selectedRuns,
      adviceHistory: rawAdvice.slice(-3),
    }
    // 被裁掉的条数必须告知，空数组不能让助手误以为没有记录。
    const withOmitted = (view: Record<string, unknown>) => {
      const omitted = Object.fromEntries(['timeline', 'recordChanges', 'agentWorkLog', 'adviceHistory'].flatMap(name => {
        const all = obj[name]
        const kept = view[name]
        const count = (Array.isArray(all) ? all.length : 0) - (Array.isArray(kept) ? kept.length : 0)
        return count > 0 ? [[name, count]] : []
      }))
      return Object.keys(omitted).length > 0 ? { ...view, omitted } : view
    }
    if (JSON.stringify(base).length <= 6_500) return withOmitted(base)
    const noAdvice = { ...base, adviceHistory: [] }
    if (JSON.stringify(noAdvice).length <= 6_500) return withOmitted(noAdvice)
    const noTimeline = { ...noAdvice, timeline: [] }
    if (JSON.stringify(noTimeline).length <= 6_500) return withOmitted(noTimeline)
    return withOmitted({
      ...noTimeline,
      agentWorkLog: selectedRuns.map(run => ({
        ...run,
        candidateOutcomes: undefined,
        toolCalls: Array.isArray(run.toolCalls) ? run.toolCalls.slice(0, 3) : [],
      })),
    })
  }

  const serialized = JSON.stringify(raw)
  if (serialized.length <= 6_500) return raw
  return { _truncated: true, preview: serialized.slice(0, 6_200) }
}

const LAB_SHORT_QUERY_EXPANSIONS: Readonly<Record<string, string>> = {
  血脂: '胆固醇',
  肝功: '转氨酶',
  肾功: '肌酐测定',
  血糖: '葡萄糖',
  糖化: '糖化血红蛋白',
  心梗: '肌钙蛋白',
  心肌酶: '肌酸激酶',
  凝血: '凝血酶原',
  血常规: '白细胞计数',
  甲功: '甲状腺',
  电解质: '钾测定',
  尿常规: '尿液分析',
}

function toJsonValue(value: unknown): JsonValue {
  return z.json().parse(JSON.parse(JSON.stringify(value)))
}

// ── Production Tool Loop Guard (B3) ──────────────────────────────────────────

export interface ToolLoopGuardConfig {
  readonly maxIdenticalErrorRepeats: number
  readonly maxSimilarOpErrorRepeats: number
  readonly maxTotalToolCallsPerMessage: number
}

export const DEFAULT_TOOL_LOOP_GUARD_CONFIG: ToolLoopGuardConfig = Object.freeze({
  maxIdenticalErrorRepeats: 2,
  maxSimilarOpErrorRepeats: 3,
  maxTotalToolCallsPerMessage: 24,
})

export type ToolErrorKind =
  | 'permission-refusal'
  | 'scope-refusal'
  | 'single-track-refusal'
  | 'conflict'
  | 'uncertain-write'
  | 'validation'
  | 'other'

export interface ClassifiedToolError {
  readonly kind: ToolErrorKind
  readonly code: string
  readonly status?: number | undefined
  readonly recoveryHint: string
}

const SINGLE_TRACK_REFUSAL_CODES = new Set([
  'FORM_AUTOFILL_DISABLED_FOR_SINGLE_TRACK_SURFACE',
  'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED',
  'FORM_AUTOFILL_SUBMIT_CONTROL_FORBIDDEN',
  'CHANGESET_OWNS_DRAFT',
])

const SCOPE_REFUSAL_CODES = new Set([
  'AGENT_SCOPE_CONFLICT',
])

const PERMISSION_REFUSAL_CODES = new Set([
  'ROLE_NOT_ALLOWED',
  'OPERATION_NOT_ALLOWED',
  'OPERATION_IDENTITY_NOT_ALLOWED',
  'OPERATION_WORLD_NOT_ALLOWED',
  'OPERATION_NOT_PROPOSABLE',
  'AGENT_SESSION_FORBIDDEN',
  'AGENT_TOKEN_INVALID',
  'AGENT_AUTH_CONTEXT_EXPIRED',
  'AUTHENTICATION_REQUIRED',
  'AMBIENT_SCRIBE_FORBIDDEN',
  'MODULE_DISABLED',
  'OPEN_ARTIFACT_FORBIDDEN',
  'OPEN_ARTIFACT_PATH_FORBIDDEN',
  'FORBIDDEN',
  'tool_unavailable',
])

const CONFLICT_CODES = new Set([
  'CHANGESET_REV_CONFLICT',
  'EXPECTED_VERSION_CONFLICT',
  'VERSION_CONFLICT',
  'WORKFLOW_CONFLICT',
  'CHANGESET_PREVIEW_STALE',
  'PACK_BINDING_REV_CONFLICT',
  'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED',
  'CHANGESET_EXECUTING',
])

const VALIDATION_CODES = new Set([
  'invalid_arguments',
  'INVALID_INPUT',
  'CHANGESET_INVALID_FIELD_PATH',
  'VALIDATION_FAILED',
])

export function classifyToolFamily(toolName: string): string {
  if (toolName === 'ui_stage_form_draft' || toolName === 'ui_act_workspace') return 'ui-autofill'
  if (toolName === 'clinical_changeset_propose') return 'changeset-propose'
  if (toolName === 'agent_action_propose') return 'action-propose'
  if (toolName === 'ask_patient') return 'ask-patient'
  if (
    toolName === 'macro_search_clinical_catalog'
    || toolName === 'doctor_case_laboratory_catalog_search'
    || toolName === 'doctor_case_examination_services_list'
    || toolName === 'doctor_case_imaging_services_list'
    || toolName === 'doctor_case_pathology_services_list'
    || toolName === 'reference_diagnoses_search'
    || toolName === 'reference_medications_search'
    || toolName === 'reference_laboratory_search'
    || toolName === 'catalog_services_search'
  ) {
    return 'catalog-search'
  }
  if (toolName.startsWith('fhir_resource_')) return 'fhir-read'
  if (toolName.startsWith('longitudinal_')) return 'longitudinal-read'
  if (toolName === 'Artifact' || toolName === 'ArtifactData' || toolName === 'ArtifactComments') return 'open-artifact-write'
  if (toolName.startsWith('read_') || toolName === 'doctor_case_get' || toolName === 'clinical_changeset_read') return 'clinical-read'
  return toolName
}

function isWriteLikeTool(toolName: string): boolean {
  if (
    toolName === 'clinical_changeset_propose'
    || toolName === 'agent_action_propose'
    || toolName === 'catalog_concept_mappings_propose'
    || toolName === 'ask_patient'
    || toolName === 'propose_clinician_preference'
    || toolName === 'ui_stage_form_draft'
    || toolName === 'ui_act_workspace'
    || toolName === 'Artifact'
    || toolName === 'ArtifactData'
    || toolName === 'ArtifactComments'
    || toolName === 'oa_write_file'
    || toolName === 'create_artifact'
    || toolName === 'update_artifact'
  ) {
    return true
  }
  const op = hisOperationCatalog.find(item => hisOpToToolName(item.id) === toolName)
  return op !== undefined && op.risk !== 'read'
}

function isReadOrReceiptTool(toolName: string): boolean {
  if (
    toolName === 'command_receipt_get'
    || toolName === 'clinical_changeset_read'
    || toolName === 'doctor_case_get'
    || toolName === 'macro_outpatient_write_preflight'
    || toolName === 'macro_clinical_briefing'
    || toolName === 'agent_action_list'
    || toolName.startsWith('read_')
    || toolName.startsWith('longitudinal_')
    || toolName.startsWith('fhir_resource_')
    || toolName === 'doctor_case_encounter_review_read'
  ) {
    return true
  }
  const op = hisOperationCatalog.find(item => hisOpToToolName(item.id) === toolName)
  return op !== undefined && op.risk === 'read'
}

const proposalExecutionErrorSchema = z.object({ code: z.string(), message: z.string(), httpStatus: z.number() })

const jsonRecordSchema = z.record(z.string(), z.unknown())

interface PendingWriteCheck {
  readonly reason: string
  readonly subjectId: string | undefined
  readonly operationId: string | undefined
  readonly receiptLookup: { readonly operationId: string; readonly idempotencyKey: string } | undefined
}

const receiptLookupErrorSchema = z.object({
  receiptLookup: z.object({ operationId: z.string().min(1), idempotencyKey: z.string().min(1) }),
})

function parseJsonRecord(text: string): Record<string, unknown> {
  try {
    return jsonRecordSchema.safeParse(JSON.parse(text)).data ?? {}
  } catch {
    return {}
  }
}

/** 开发态反思提示可能追加在错误信封之后，只解析首行。 */
function parseErrorEnvelope(errorText: string): Record<string, unknown> {
  return parseJsonRecord(errorText.split('\n', 1)[0]!)
}

function readReceiptLookup(errorText: string): PendingWriteCheck['receiptLookup'] {
  return receiptLookupErrorSchema.safeParse(parseErrorEnvelope(errorText)).data?.receiptLookup
}

/** 只有真正读到所需状态才解除写工具锁定；工具调用成功但相关子项失败、主体不符或回执未完成都不算。 */
function doesReadConfirmWrite(
  readToolName: string,
  readArgs: Record<string, unknown>,
  output: Record<string, unknown>,
  writeToolName: string,
  pending: PendingWriteCheck,
  kind: 'conflict' | 'uncertain-write',
): boolean {
  if (readToolName === 'command_receipt_get') {
    const operationId = pending.receiptLookup?.operationId
      ?? hisOperationCatalog.find(item => hisOpToToolName(item.id) === writeToolName)?.id
    return kind === 'uncertain-write'
      && output.status === 'completed'
      && readArgs.operationId === operationId
      && (pending.receiptLookup === undefined || readArgs.idempotencyKey === pending.receiptLookup.idempotencyKey)
  }
  const isPreflight = readToolName === 'macro_outpatient_write_preflight'
  if (writeToolName === 'clinical_changeset_propose') {
    if (!isPreflight && readToolName !== 'clinical_changeset_read') return false
    return typeof (isPreflight ? output.changesetRev : output.expectedRev) === 'number'
      && (pending.subjectId === undefined || output.subjectId === pending.subjectId)
  }
  if (writeToolName === 'agent_action_propose') {
    if (readToolName === 'agent_action_list') {
      // 带状态等筛选的列表可能恰好漏掉已落盘的提议，不能据此判断未写入。
      return Array.isArray(output.items)
        && readArgs.status === undefined
        && readArgs.approvalMode === undefined
        && (readArgs.operationId === undefined || readArgs.operationId === pending.operationId)
    }
    return kind === 'conflict'
      && (isPreflight ? output.case !== undefined : readToolName === 'doctor_case_get')
  }
  if (readToolName === 'doctor_case_get' || (isPreflight && output.case !== undefined)) return true
  const writePrefix = writeToolName.split('_').slice(0, 2).join('_')
  return writePrefix.length > 0 && readToolName.startsWith(`${writePrefix}_`)
}

export function classifyToolError(
  toolName: string,
  errorText: string,
  diagnosticCode?: string,
): ClassifiedToolError {
  let code = diagnosticCode?.trim() || ''
  let status: number | undefined
  const parsed = httpErrorEnvelopeSchema.safeParse(parseErrorEnvelope(errorText))
  if (parsed.success) {
    if (parsed.data.status !== undefined) status = parsed.data.status
    if (!code && parsed.data.code) code = parsed.data.code
    if (!code && parsed.data.error && typeof parsed.data.error === 'object' && parsed.data.error.code) {
      code = parsed.data.error.code
    }
  }
  // ZodError 的 message 是问题数组的 JSON，不带错误名。
  if (!code && /^\[\s*\{[\s\S]*"path": \[/.test(errorText)) code = 'VALIDATION_FAILED'
  if (!code) {
    const match = /\b([A-Z][A-Z0-9_]{3,})\b/.exec(errorText)
    code = match?.[1] ?? (/ZodError/i.test(errorText) ? 'VALIDATION_FAILED' : 'TOOL_ERROR')
  }
  if (status === undefined) {
    const httpMatch = /HTTP_(\d{3})/.exec(errorText)
    if (httpMatch?.[1]) status = Number(httpMatch[1])
  }

  if (SINGLE_TRACK_REFUSAL_CODES.has(code)) {
    if (toolName === 'clinical_changeset_propose') {
      return {
        kind: 'validation',
        code,
        status,
        recoveryHint: `[RECOVERY:VALIDATION] 查体草稿未满足来源约束（${code}）。请仅引用已记录客观测量来源（如 Observation/<id>）或同诊次医生口述查体专道定稿（ambientSource），或改提非查体合法字段；禁止原样重试。`,
      }
    }
    return {
      kind: 'single-track-refusal',
      code,
      status,
      recoveryHint: `[LOOP-GUARD:STOP] 触发单轨／查体边界拒绝（${code}），已停止本轮对 ${toolName} 的重试。请改用 clinical_changeset_propose 向待签批变更草稿层提出结构化建议（禁止表单代填查体或单轨临床字段）。`,
    }
  }
  if (SCOPE_REFUSAL_CODES.has(code)) {
    return {
      kind: 'scope-refusal',
      code,
      status,
      recoveryHint: `[LOOP-GUARD:STOP] 触发会话作用域拒绝（${code}），已停止本轮对 ${toolName} 的重试。请核对当前绑定患者/就诊标识，禁止跨患者探测。`,
    }
  }
  if (PERMISSION_REFUSAL_CODES.has(code) || status === 401 || status === 403) {
    return {
      kind: 'permission-refusal',
      code,
      status,
      recoveryHint: `[LOOP-GUARD:STOP] 触发权限／不可用拒绝（${code}），已停止本轮对 ${toolName} 的重试。请直接向用户说明权限或模块限制，不要重试或更换同类工具试探。`,
    }
  }
  if (CONFLICT_CODES.has(code) || status === 409) {
    return {
      kind: 'conflict',
      code,
      status,
      recoveryHint: `[RECOVERY:CONFLICT] 检测到版本或状态冲突（${code}）。请先重新读取最新状态（如 clinical_changeset_read 或 doctor_case_get）核对最新版本号，再决定是否重新提交；禁止直接原样重试。`,
    }
  }
  const looksTimeoutOrUncertain = code === 'interrupted'
    || (status !== undefined && status >= 500)
    || /timeout|timed out|ECONNRESET|socket hang up|network|outcome.*unknown|may have partially run/i.test(errorText)
  if (isWriteLikeTool(toolName) && looksTimeoutOrUncertain) {
    const receiptLookup = readReceiptLookup(errorText)
    const receiptStep = receiptLookup === undefined
      ? '用 command_receipt_get 核对原 operationId 与幂等键'
      : `用 command_receipt_get(${JSON.stringify(receiptLookup)}) 核对原命令回执`
    const readStep = toolName === 'clinical_changeset_propose'
      ? '用 clinical_changeset_read 重读同一主体'
      : toolName === 'agent_action_propose' ? '用不带状态筛选的 agent_action_list 核对提议'
        : toolName === 'ask_patient' ? '用 doctor_case_get 查看问诊记录（问题已写入时不得重复提问）' : '用对应读取工具核对'
    return {
      kind: 'uncertain-write',
      code,
      status,
      recoveryHint: `[RECOVERY:UNCERTAIN_WRITE] 写操作结果不确定（${code}${status === undefined ? '' : ` / HTTP ${status}`}），服务端可能已经提交。禁止更换新幂等键盲目重试！请先${receiptStep}，或${readStep}。`,
    }
  }
  if (VALIDATION_CODES.has(code) || status === 400 || status === 422 || /ZodError|invalid_arguments/i.test(errorText)) {
    return {
      kind: 'validation',
      code,
      status,
      recoveryHint: `[RECOVERY:VALIDATION] 参数校验失败（${code}）。请依据错误信息中的合法字段路径与取值约束修正参数后再调用一次（同类参数错误重复将被拦截）。`,
    }
  }
  return {
    kind: 'other',
    code,
    status,
    recoveryHint: `[RECOVERY:ERROR] 工具 ${toolName} 执行失败（${code}）。请检查原因后再决定是否调整调用。`,
  }
}

interface MessageLoopState {
  runKey: string | null
  totalCalls: number
  errorCountsByToolAndCode: Map<string, number>
  errorCountsByFamily: Map<string, number>
  lastArgsHashByTool: Map<string, string>
  stoppedTools: Map<string, string>
  stoppedFamilies: Map<string, string>
  awaitingReadBeforeRetry: Map<string, PendingWriteCheck>
  awaitingReceiptCheck: Map<string, PendingWriteCheck>
}

export class ClinicianToolLoopGuard {
  readonly #config: ToolLoopGuardConfig
  readonly #stateByConversation = new Map<number, MessageLoopState>()

  constructor(config: Partial<ToolLoopGuardConfig> = {}) {
    this.#config = {
      maxIdenticalErrorRepeats: config.maxIdenticalErrorRepeats ?? DEFAULT_TOOL_LOOP_GUARD_CONFIG.maxIdenticalErrorRepeats,
      maxSimilarOpErrorRepeats: config.maxSimilarOpErrorRepeats ?? DEFAULT_TOOL_LOOP_GUARD_CONFIG.maxSimilarOpErrorRepeats,
      maxTotalToolCallsPerMessage: config.maxTotalToolCallsPerMessage ?? DEFAULT_TOOL_LOOP_GUARD_CONFIG.maxTotalToolCallsPerMessage,
    }
  }

  #createEmptyState(runKey: string | null): MessageLoopState {
    return {
      runKey,
      totalCalls: 0,
      errorCountsByToolAndCode: new Map(),
      errorCountsByFamily: new Map(),
      lastArgsHashByTool: new Map(),
      stoppedTools: new Map(),
      stoppedFamilies: new Map(),
      awaitingReadBeforeRetry: new Map(),
      awaitingReceiptCheck: new Map(),
    }
  }

  #ensureState(conversationId: number, runKey: string | null): MessageLoopState {
    let st = this.#stateByConversation.get(conversationId)
    if (st === undefined || (runKey !== null && st.runKey !== null && st.runKey !== runKey)) {
      st = this.#createEmptyState(runKey)
      this.#stateByConversation.set(conversationId, st)
    } else if (st.runKey === null && runKey !== null) {
      st.runKey = runKey
    }
    return st
  }

  startMessage(conversationId: number, runKey: string | null = null): void {
    this.#stateByConversation.set(conversationId, this.#createEmptyState(runKey))
  }

  clearConversation(conversationId: number): void {
    this.#stateByConversation.delete(conversationId)
  }

  beforeCall(
    conversationId: number,
    toolName: string,
    rawArgs: unknown,
    runKey: string | null = null,
  ): { readonly allowed: true } | { readonly allowed: false; readonly reason: string; readonly code: string } {
    const st = this.#ensureState(conversationId, runKey)
    if (st.totalCalls >= this.#config.maxTotalToolCallsPerMessage) {
      return {
        allowed: false,
        code: 'LOOP_GUARD_MAX_CALLS',
        reason: `[LOOP-GUARD:STOP] 本轮消息工具调用已达上限（${this.#config.maxTotalToolCallsPerMessage} 次）。请立即停止继续调用工具，基于已有结果向用户总结并说明未完成项。`,
      }
    }
    const stoppedToolReason = st.stoppedTools.get(toolName)
    if (stoppedToolReason !== undefined) {
      return { allowed: false, code: 'LOOP_GUARD_TOOL_STOPPED', reason: stoppedToolReason }
    }
    const family = classifyToolFamily(toolName)
    const stoppedFamilyReason = st.stoppedFamilies.get(family)
    if (stoppedFamilyReason !== undefined) {
      return { allowed: false, code: 'LOOP_GUARD_FAMILY_STOPPED', reason: stoppedFamilyReason }
    }
    const receiptCheckReason = st.awaitingReceiptCheck.get(toolName)?.reason
    if (receiptCheckReason !== undefined) {
      return { allowed: false, code: 'LOOP_GUARD_RECEIPT_REQUIRED', reason: receiptCheckReason }
    }
    const conflictReadReason = st.awaitingReadBeforeRetry.get(toolName)?.reason
    if (conflictReadReason !== undefined) {
      return { allowed: false, code: 'LOOP_GUARD_REREAD_REQUIRED', reason: conflictReadReason }
    }
    const argsHash = sha256Short(canonicalJson(rawArgs ?? {}))
    const lastFailedArgs = st.lastArgsHashByTool.get(toolName)
    if (lastFailedArgs !== undefined && lastFailedArgs === argsHash) {
      return {
        allowed: false,
        code: 'LOOP_GUARD_IDENTICAL_ARGS',
        reason: `[LOOP-GUARD:STOP] 工具 ${toolName} 使用与上次失败完全相同的参数重复调用。请修正参数后再试，或直接向用户说明卡点。`,
      }
    }
    // 并行调用会在任何一个返回前全部到达这里，放行时即占用名额才能守住上限。
    st.totalCalls += 1
    return { allowed: true }
  }

  afterCall(
    conversationId: number,
    toolName: string,
    rawArgs: unknown,
    outcome: {
      readonly isError: boolean
      readonly text: string
      readonly diagnosticCode?: string | undefined
    },
    runKey: string | null = null,
  ): string | null {
    const st = this.#ensureState(conversationId, runKey)
    const family = classifyToolFamily(toolName)
    const args = jsonRecordSchema.safeParse(rawArgs).data ?? {}

    if (!outcome.isError) {
      st.lastArgsHashByTool.delete(toolName)
      for (const key of st.errorCountsByToolAndCode.keys()) {
        if (key.startsWith(`${toolName}:`)) st.errorCountsByToolAndCode.delete(key)
      }
      if (isReadOrReceiptTool(toolName)) {
        const output = parseJsonRecord(outcome.text)
        for (const [kind, awaiting] of [
          ['conflict', st.awaitingReadBeforeRetry],
          ['uncertain-write', st.awaitingReceiptCheck],
        ] as const) {
          for (const [key, pending] of awaiting) {
            if (doesReadConfirmWrite(toolName, args, output, key, pending, kind)) {
              awaiting.delete(key)
              st.lastArgsHashByTool.delete(key)
            }
          }
        }
      }
      return null
    }

    // Do not count calls already blocked by loop guard as new upstream failures.
    if (outcome.diagnosticCode === 'blocked' && /\[(?:LOOP-GUARD|RECOVERY):/.test(outcome.text)) {
      return null
    }

    const classified = classifyToolError(toolName, outcome.text, outcome.diagnosticCode)
    const argsHash = sha256Short(canonicalJson(rawArgs ?? {}))
    const errorKey = `${toolName}:${classified.code}`
    const identicalCount = (st.errorCountsByToolAndCode.get(errorKey) ?? 0) + 1
    st.errorCountsByToolAndCode.set(errorKey, identicalCount)
    const familyCount = (st.errorCountsByFamily.get(family) ?? 0) + 1
    st.errorCountsByFamily.set(family, familyCount)

    if (classified.kind === 'permission-refusal' || classified.kind === 'scope-refusal' || classified.kind === 'single-track-refusal') {
      st.stoppedTools.set(toolName, classified.recoveryHint)
      if (classified.kind === 'single-track-refusal') {
        st.stoppedFamilies.set('ui-autofill', classified.recoveryHint)
      }
      return classified.recoveryHint
    }

    const pendingCheck: PendingWriteCheck = {
      reason: classified.recoveryHint,
      subjectId: typeof args.subjectId === 'string' ? args.subjectId : undefined,
      operationId: typeof args.operationId === 'string' ? args.operationId : undefined,
      receiptLookup: readReceiptLookup(outcome.text),
    }
    if (classified.kind === 'conflict') {
      st.awaitingReadBeforeRetry.set(toolName, pendingCheck)
      st.lastArgsHashByTool.set(toolName, argsHash)
      if (identicalCount >= this.#config.maxIdenticalErrorRepeats) {
        const stopMsg = `[LOOP-GUARD:STOP] 工具 ${toolName} 已连续 ${identicalCount} 次触发版本冲突（${classified.code}），请停止自动重试并请医生核对当前内容。`
        st.stoppedTools.set(toolName, stopMsg)
        return stopMsg
      }
      return classified.recoveryHint
    }

    if (classified.kind === 'uncertain-write') {
      st.awaitingReceiptCheck.set(toolName, pendingCheck)
      st.lastArgsHashByTool.set(toolName, argsHash)
      return classified.recoveryHint
    }

    if (classified.kind === 'validation') {
      st.lastArgsHashByTool.set(toolName, argsHash)
    }

    if (identicalCount >= this.#config.maxIdenticalErrorRepeats) {
      const stopMsg = `[LOOP-GUARD:STOP] 工具 ${toolName} 已连续 ${identicalCount} 次触发 ${classified.code}，已停止本轮重复重试。请基于已知信息向用户说明卡点。`
      st.stoppedTools.set(toolName, stopMsg)
      return stopMsg
    }

    if (familyCount >= this.#config.maxSimilarOpErrorRepeats) {
      const stopMsg = `[LOOP-GUARD:STOP] 同类操作（${family}）已累计失败 ${familyCount} 次，已停止继续更换工具或参数重试。请向用户说明当前阻断原因。`
      st.stoppedFamilies.set(family, stopMsg)
      return stopMsg
    }

    return classified.recoveryHint
  }
}

export function appendRecoveryHintToToolOutput<
  T extends { readonly type: string; readonly text?: string },
>(
  output: readonly T[] | undefined,
  hint: string,
): Array<T | { type: 'text'; text: string }> {
  const items = output ?? []
  const textItems = items.filter(
    (item): item is T & { readonly type: 'text'; readonly text: string } =>
      item.type === 'text' && typeof item.text === 'string',
  )
  const nonTextItems = items.filter(item => !(item.type === 'text' && typeof item.text === 'string'))
  const joined = textItems.map(item => item.text).join('\n').trim()
  if (joined.startsWith('{') && joined.endsWith('}')) {
    try {
      const parsed = jsonRecordSchema.safeParse(JSON.parse(joined))
      if (parsed.success) {
        const existingHint = typeof parsed.data.recoveryHint === 'string' && parsed.data.recoveryHint.trim().length > 0
          ? parsed.data.recoveryHint
          : undefined
        const nextHint = existingHint
          ? (existingHint.includes(hint) ? existingHint : `${existingHint}\n${hint}`)
          : hint
        return [
          { type: 'text' as const, text: JSON.stringify({ ...parsed.data, recoveryHint: nextHint }) },
          ...nonTextItems,
        ]
      }
    } catch {
      // Non-JSON text falls through to plain-text append.
    }
  }
  return [...items, { type: 'text' as const, text: `\n${hint}` }]
}

export interface HisToolsBundleOptions {
  readonly getDispatcher: () => OperationClient | undefined
  readonly getSessionScope: (conversationId: number) => AssistantSessionScope | undefined
  readonly getDelegatedSessionContext?: (
    conversationId: number,
  ) => Promise<DelegatedHisSessionContext | undefined> | DelegatedHisSessionContext | undefined
  readonly isSingleTrackAutofillSurface?: (conversationId: number) => Promise<boolean> | boolean
  readonly onMutationCommitted: (conversationId: number, operationId: string) => Promise<void>
  readonly isCodeExecutionEnabled?: (workspaceId: string) => boolean
  readonly devReflection?: DevReflectionRuntime
  readonly scopeResolver?: AgentScopeResolverPort | undefined
  readonly enabledModules?: readonly ContractModuleId[] | ReadonlySet<ContractModuleId> | undefined
  readonly worldMode?: WorldMode | undefined
  readonly getEnabledModules?: (() => readonly ContractModuleId[] | ReadonlySet<ContractModuleId> | undefined) | undefined
  readonly getWorldMode?: (() => WorldMode | undefined) | undefined
  readonly beforeReferenceOperation?: (input: {
    conversationId: number; operationId: string; input: unknown; receipt: ReferenceReceiptIdentity | null
  }) => Promise<{ intentId: string; recoverFromReceipt?: true } | undefined>
  readonly afterReferenceOperation?: (conversationId: number, intentId: string, operationId: string, output: unknown) => Promise<void>
  readonly failedReferenceOperation?: (conversationId: number, intentId: string) => Promise<void>
  readonly telemetry?: ClinMeshTelemetry | undefined
}

export interface ExecuteHisOperationOptions {
  readonly idempotencyKey?: string
}

export interface ProductionHisToolsBundle {
  readonly domainExtensions: readonly Extension[]
  readonly macroExtension: Extension
  readonly uiBridgeExtension: Extension
  readonly allCatalogTools: readonly ToolRegistration[]
  readonly macroTools: readonly ToolRegistration[]
  readonly uiBridgeTools: readonly ToolRegistration[]
  readonly getRoleAllowedHisTools: (roleCode: string) => readonly ToolRegistration[]
  readonly getRoleDelegatedHisTools: (roleCode: string) => readonly ToolRegistration[]
  readonly executeHisOperation: (
    conversationId: number,
    operationId: string,
    rawArgs: unknown,
    execOptions?: ExecuteHisOperationOptions | string,
  ) => Promise<unknown>
}

/** 内置助手优先直出的核心新提出与读取工具（无需先调用 tool_search 即可见）。 */
const BUILTIN_ASSISTANT_EAGER_OPERATION_IDS = new Set<string>([
  'agent-action.list',
  'agent-action.propose',
  'care-team.list',
  'clinical-changeset.propose',
  'clinical-changeset.read',
])

const PHYSICAL_EXAM_AUTOFILL_PATTERNS: readonly RegExp[] = [
  /体格检查/i,
  /查体/i,
  /physical[\s_-]*exam(?:ination)?/i,
  /physicalexam/i,
]

const FIRST_WAVE_SINGLE_TRACK_AUTOFILL_PATTERNS: readonly RegExp[] = [
  /主诉|chief[\s_-]*complaint/i,
  /现病史|history[\s_-]*of[\s_-]*present|hpi/i,
  /既往史|past[\s_-]*history/i,
  /过敏史|allergy/i,
  /家族史|family[\s_-]*history/i,
  /月经史|婚育史|reproductive/i,
  /随访|follow[\s_-]*up/i,
  /初步评估|评估|assessment/i,
  /处置计划|计划|disposition|plan/i,
  /诊断|diagnosis/i,
  /处方|用药|prescription|medication/i,
  /检验|检查|影像|病理|lab|imaging|pathology|investigation/i,
  /医嘱|inpatient[\s_-]*order|order/i,
  /出院|discharge/i,
]

const VALUE_MUTATING_UI_ACT_ACTIONS = new Set(['setValue', 'clear', 'setChecked'])

function extractUiStageChangeRefs(rawArgs: unknown): string[] {
  if (rawArgs === null || rawArgs === undefined || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return []
  }
  const refs: string[] = []
  const changes = (rawArgs as { changes?: unknown }).changes
  if (Array.isArray(changes)) {
    for (const item of changes) {
      if (item !== null && typeof item === 'object' && 'ref' in item) {
        const ref = (item as { ref?: unknown }).ref
        if (typeof ref === 'string' && ref.trim().length > 0) {
          refs.push(ref.trim())
        }
      }
    }
  }
  const steps = (rawArgs as { steps?: unknown }).steps
  if (Array.isArray(steps)) {
    for (const step of steps) {
      if (step === null || typeof step !== 'object') continue
      const action = (step as { action?: unknown }).action
      const ref = (step as { ref?: unknown }).ref
      if (
        typeof action === 'string'
        && VALUE_MUTATING_UI_ACT_ACTIONS.has(action)
        && typeof ref === 'string'
        && ref.trim().length > 0
      ) {
        if (!/搜索|检索|search/i.test(ref)) refs.push(ref.trim())
      }
    }
  }
  return refs
}

function findPhysicalExamAutofillRef(rawArgs: unknown): string | undefined {
  for (const ref of extractUiStageChangeRefs(rawArgs)) {
    if (PHYSICAL_EXAM_AUTOFILL_PATTERNS.some(pattern => pattern.test(ref))) {
      return ref
    }
  }
  return undefined
}

function findFirstWaveSingleTrackAutofillRef(rawArgs: unknown): string | undefined {
  for (const ref of extractUiStageChangeRefs(rawArgs)) {
    if (FIRST_WAVE_SINGLE_TRACK_AUTOFILL_PATTERNS.some(pattern => pattern.test(ref))) {
      return ref
    }
  }
  return undefined
}

function delegatedSessionToScopeAuth(session: DelegatedHisSessionContext): AssistantSessionScope {
  return {
    origin: session.origin,
    practitionerRoleId: session.practitionerRoleId,
    roleCode: session.roleCode,
    workspaceId: session.workspaceId,
    epoch: session.epoch,
    actorId: session.actorId,
    caseId: session.caseId,
    encounterId: session.encounterId,
    ...(session.patientId === undefined ? {} : { patientId: session.patientId }),
  }
}

function formatHttpError(
  status: number,
  bodyText: string,
  receiptLookup?: { readonly operationId: string; readonly idempotencyKey: string },
): string {
  const extra = receiptLookup === undefined ? {} : { receiptLookup }
  try {
    const parsed = httpErrorEnvelopeSchema.safeParse(JSON.parse(bodyText))
    if (parsed.success && parsed.data.error) {
      return JSON.stringify({ status, error: parsed.data.error, ...extra })
    }
  } catch {
    // plain text fallback
  }
  return JSON.stringify({ status, error: { code: `HTTP_${status}`, message: bodyText.slice(0, 600) }, ...extra })
}

function trimScopeId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function assertBoundPatientScopeInMemoryFallback(
  auth: AssistantSessionScope,
  rawArgs: unknown,
): void {
  const boundPatientId = trimScopeId(auth.patientId ?? null)
  const boundEncounterId = trimScopeId(auth.encounterId)
  const boundCaseId = trimScopeId(auth.caseId)
  if (boundPatientId === null && boundEncounterId === null && boundCaseId === null) return

  const inspectRecord = (record: Record<string, unknown>, depth: number): void => {
    if (depth > 3) return
    const otherAdm = trimScopeId(record.otherAdmissionId)
    if (otherAdm !== null) {
      throw new Error(`AGENT_SCOPE_CONFLICT: 当前会话已绑定单一患者作用域，禁止操作跨患者字段 otherAdmissionId=${otherAdm}。`)
    }
    const reqPatientId = trimScopeId(record.patientId)
    if (reqPatientId !== null && (boundPatientId === null || reqPatientId !== boundPatientId)) {
      throw new Error(`AGENT_SCOPE_CONFLICT: 当前会话已绑定患者作用域（patientId=${boundPatientId ?? 'unknown'}），禁止跨患者读取或修改 patientId=${reqPatientId}。`)
    }
    for (const caseField of ['caseId', 'outpatientCaseId'] as const) {
      const value = trimScopeId(record[caseField])
      if (value !== null && boundCaseId !== null && value !== boundCaseId) {
        throw new Error(`AGENT_SCOPE_CONFLICT: 当前会话已绑定患者作用域（${caseField}=${boundCaseId}），禁止跨患者读取或修改 ${caseField}=${value}。`)
      }
    }
    for (const encField of ['encounterId', 'admissionId'] as const) {
      const value = trimScopeId(record[encField])
      const expectedEnc = boundEncounterId ?? boundCaseId
      if (value !== null && expectedEnc !== null && value !== expectedEnc) {
        throw new Error(`AGENT_SCOPE_CONFLICT: 当前会话已绑定患者作用域（${encField}=${expectedEnc}），禁止跨患者读取或修改 ${encField}=${value}。`)
      }
    }
    const nested = record.input
    if (nested !== null && nested !== undefined && typeof nested === 'object' && !Array.isArray(nested)) {
      inspectRecord(nested as Record<string, unknown>, depth + 1)
    }
  }

  if (rawArgs !== null && rawArgs !== undefined && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    inspectRecord(rawArgs as Record<string, unknown>, 0)
  }
}

const BOUND_PATIENT_AUTOFILL_LIST_OPS = new Set([
  'doctor.completed-cases.list',
  'evidence.external-report.list',
  'longitudinal.work-item.list',
  'longitudinal.closure.list',
  'longitudinal.care-plan.list',
  'agent-action.list',
])

const FALLBACK_DB_REQUIRED_OPS = new Set([
  'longitudinal.care-plan.read',
  'longitudinal.work-item.read',
  'longitudinal.work-item.outreach.list',
  'longitudinal.closure.read',
  'command.receipt.get',
  'prescription.withdraw',
  'service.complete',
])

const FALLBACK_GLOBAL_FHIR_TYPES = new Set([
  'Organization',
  'Location',
  'Practitioner',
  'PractitionerRole',
  'Medication',
  'InventoryItem',
])

const FALLBACK_PATIENT_SCOPED_FHIR_TYPES = new Set([
  'AllergyIntolerance',
  'Condition',
  'Encounter',
  'Task',
  'Account',
  'ChargeItem',
  'Observation',
  'ServiceRequest',
  'Specimen',
  'DiagnosticReport',
  'DocumentReference',
  'MedicationRequest',
  'MedicationDispense',
  'MedicationAdministration',
  'Composition',
  'Procedure',
  'ImagingStudy',
])

const FALLBACK_ENCOUNTER_SEARCHABLE_FHIR_TYPES = new Set([
  'Condition',
  'ChargeItem',
  'Observation',
  'ServiceRequest',
  'DiagnosticReport',
  'DocumentReference',
  'MedicationRequest',
  'MedicationDispense',
  'MedicationAdministration',
  'Composition',
  'Procedure',
  'ImagingStudy',
])

const FALLBACK_BLOCKED_CROSS_PATIENT_OPS = new Set([
  'inpatient.admission.swap-bed',
  'patient.search',
  'patient.create',
  'doctor.queue.list',
  'inpatient.admission.list',
  'registration.list',
  'identity-quarantine.list',
  'registration.synthetic-case.list',
  'registration.synthetic-case.start',
  'registration.synthetic-case.start-inpatient',
  'triage.queue.list',
  'billing.queue.list',
  'pharmacy.queue.list',
  'inpatient.transfer.incoming',
  'inpatient.pharmacy.list',
  'inpatient.referral.list',
])

function normalizeAndAssertBoundPatientScope(
  scopeResolver: AgentScopeResolverPort | undefined,
  auth: AssistantSessionScope,
  operationId: string,
  rawArgs: Record<string, unknown>,
): Record<string, unknown> {
  if (scopeResolver !== undefined) {
    if (scopeResolver.normalizeAndAssertBoundPatientScopeForOperation !== undefined) {
      return scopeResolver.normalizeAndAssertBoundPatientScopeForOperation(auth, operationId, rawArgs)
    }
    scopeResolver.assertBoundPatientScopeForOperation(auth, operationId, rawArgs)
    return rawArgs
  }

  const boundPatientId = trimScopeId(auth.patientId ?? null)
  const boundEncounterId = trimScopeId(auth.encounterId)
  const boundCaseId = trimScopeId(auth.caseId)
  if (boundPatientId === null && boundEncounterId === null && boundCaseId === null) {
    return rawArgs
  }

  if (FALLBACK_BLOCKED_CROSS_PATIENT_OPS.has(operationId)) {
    throw new Error(`AGENT_SCOPE_CONFLICT: 当前会话已绑定单一患者作用域，禁止调用跨患者操作 ${operationId}。`)
  }
  if (FALLBACK_DB_REQUIRED_OPS.has(operationId)) {
    throw new Error(`AGENT_SCOPE_CONFLICT: 无法在无作用域解析器上下文时核验 ${operationId} 的患者归属。`)
  }

  assertBoundPatientScopeInMemoryFallback(auth, rawArgs)

  const checkFallbackSubjectKind = (rec: Record<string, unknown>, depth: number): void => {
    if (depth > 3) return
    const sk = trimScopeId(rec.subjectKind)
    if (sk === 'diagnostic-closure' || sk === 'care-plan') {
      throw new Error(`AGENT_SCOPE_CONFLICT: 无法在无作用域解析器上下文时核验 ${sk} 归属。`)
    }
    if (rec.input && typeof rec.input === 'object' && !Array.isArray(rec.input)) {
      checkFallbackSubjectKind(rec.input as Record<string, unknown>, depth + 1)
    }
  }
  checkFallbackSubjectKind(rawArgs, 0)

  if (
    operationId === 'fhir.resource.read'
    || operationId === 'fhir.resource.vread'
    || operationId === 'fhir.resource.history'
  ) {
    const rt = trimScopeId(rawArgs.resourceType)
    if (rt === null || !FALLBACK_GLOBAL_FHIR_TYPES.has(rt)) {
      throw new Error(`AGENT_SCOPE_CONFLICT: 无法在无作用域解析器上下文时核验 ${operationId}(${rt ?? 'unknown'}) 的患者归属。`)
    }
    return rawArgs
  }

  let next: Record<string, unknown> = { ...rawArgs }
  if (BOUND_PATIENT_AUTOFILL_LIST_OPS.has(operationId)) {
    if (operationId === 'agent-action.list' && next.nonPatientOnly === true) {
      throw new Error('AGENT_SCOPE_CONFLICT: 当前会话已绑定患者作用域，禁止查询非患者级全局提议。')
    }
    if (next.patientId === undefined) {
      if (boundPatientId !== null) {
        // 此路径无法核验主体归属，即使带了 subject 也必须限定到当前患者。
        next = { ...next, patientId: boundPatientId }
      } else {
        throw new Error(`AGENT_SCOPE_CONFLICT: 当前会话未解析到权威 patientId，拒绝在无作用域解析器上下文时调用 ${operationId}。`)
      }
    }
    return next
  }

  if (operationId === 'fhir.resource.search') {
    const rt = trimScopeId(next.resourceType)
    if (rt === null) {
      throw new Error('AGENT_SCOPE_CONFLICT: fhir.resource.search 缺少 resourceType。')
    }
    if (FALLBACK_GLOBAL_FHIR_TYPES.has(rt)) {
      return next
    }
    if (!FALLBACK_PATIENT_SCOPED_FHIR_TYPES.has(rt)) {
      throw new Error(`AGENT_SCOPE_CONFLICT: 当前会话已绑定患者作用域，禁止检索无患者范围约束的资源类型 ${rt}。`)
    }
    const rawParams = next.parameters
    if (rawParams !== undefined && (rawParams === null || typeof rawParams !== 'object' || Array.isArray(rawParams))) {
      throw new Error('AGENT_SCOPE_CONFLICT: fhir.resource.search parameters 格式无效。')
    }
    const params = rawParams === undefined ? {} : { ...(rawParams as Record<string, unknown>) }
    const pVal = params.patient
    const eVal = params.encounter
    if (pVal !== undefined && pVal !== null) {
      const s = typeof pVal === 'string' ? pVal.trim() : ''
      const expected = boundPatientId ? `Patient/${boundPatientId}` : null
      if (!expected || (s !== expected && s !== boundPatientId)) {
        throw new Error(`AGENT_SCOPE_CONFLICT: 禁止跨患者检索 fhir.resource.search(${rt}) patient=${String(pVal)}。`)
      }
    }
    if (eVal !== undefined && eVal !== null) {
      const s = typeof eVal === 'string' ? eVal.trim() : ''
      const expected = boundEncounterId ? `Encounter/${boundEncounterId}` : null
      if (!FALLBACK_ENCOUNTER_SEARCHABLE_FHIR_TYPES.has(rt) || !expected || (s !== expected && s !== boundEncounterId)) {
        throw new Error(`AGENT_SCOPE_CONFLICT: 禁止跨就诊检索 fhir.resource.search(${rt}) encounter=${String(eVal)}。`)
      }
    }
    if (pVal === undefined && eVal === undefined) {
      if (boundPatientId !== null) {
        params.patient = `Patient/${boundPatientId}`
        next = { ...next, parameters: params }
      } else if (boundEncounterId !== null && FALLBACK_ENCOUNTER_SEARCHABLE_FHIR_TYPES.has(rt)) {
        params.encounter = `Encounter/${boundEncounterId}`
        next = { ...next, parameters: params }
      } else {
        throw new Error(`AGENT_SCOPE_CONFLICT: 当前会话缺少可用于限定 fhir.resource.search(${rt}) 的患者或就诊标识。`)
      }
    }
    return next
  }

  return next
}

export function createProductionHisToolsBundle(
  options: HisToolsBundleOptions,
): ProductionHisToolsBundle {
  const resolveAssemblyFilter = () => {
    const enabledModules = options.getEnabledModules?.() ?? options.enabledModules
    const worldMode = options.getWorldMode?.() ?? options.worldMode
    return { enabledModules, worldMode }
  }

  const matchesAssemblyFilter = (
    op: HisOperationDefinition,
    filter: {
      readonly enabledModules: readonly ContractModuleId[] | ReadonlySet<ContractModuleId> | undefined
      readonly worldMode: WorldMode | undefined
    },
  ): boolean => {
    if (filter.enabledModules !== undefined) {
      return isHisOperationEnabled(op, {
        enabledModules: filter.enabledModules,
        ...(filter.worldMode === undefined ? {} : { worldMode: filter.worldMode }),
      })
    }
    if (filter.worldMode !== undefined) {
      return (op.worlds as readonly string[]).includes(filter.worldMode)
    }
    return true
  }

  const isOperationActive = (op: HisOperationDefinition): boolean => (
    matchesAssemblyFilter(op, resolveAssemblyFilter())
  )

  const executeHisOperation = async (
    conversationId: number,
    operationId: string,
    rawArgs: unknown,
    execOptions?: ExecuteHisOperationOptions | string,
  ): Promise<unknown> => {
    const run = async (): Promise<unknown> => {
      const dispatcher = options.getDispatcher()
      if (dispatcher === undefined) {
        throw new Error('HIS 内部操作通道尚未就绪（HTTP Dispatcher 未挂载）。')
      }
      const op = getHisOperation(operationId)
      if (!isBuiltinAssistantAllowedOperation(op)) {
        throw new Error(`OPERATION_IDENTITY_NOT_ALLOWED: 操作 ${op.id} 不属于内置助手允许的查询、只读预检与提议，禁止直接调用。`)
      }
      if (!isOperationActive(op)) {
        throw new Error(`MODULE_DISABLED: 操作 ${op.id} 所属模块 "${op.ownerModule}" 当前未启用，不可调用。`)
      }

      const delegatedSession = await options.getDelegatedSessionContext?.(conversationId)
      if (delegatedSession === undefined) {
        throw new Error(formatAuthContextExpiredError())
      }
      const scopeAuth = delegatedSessionToScopeAuth(delegatedSession)
      const validationSchema = op.id === 'clinical-changeset.propose' ? proposalToolInput : op.input
      const parsedRawInput = validationSchema.parse(rawArgs ?? {}) as Record<string, unknown>
      let input: Record<string, unknown>
      try {
        const normalizedInput = normalizeAndAssertBoundPatientScope(options.scopeResolver, scopeAuth, operationId, parsedRawInput)
        input = op.input.parse(normalizedInput) as Record<string, unknown>
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error)
        const watchdogHint = options.devReflection?.recordToolOutcome(conversationId, operationId, false, errMsg)
        throw new Error(watchdogHint ? `${errMsg}\n${watchdogHint}` : errMsg)
      }
      const { path, remaining } = encodePath(op.http.path, input)
      const url = new URL(path, scopeAuth.origin)
      if (op.http.method === 'GET') {
        const query = op.http.encodeQuery === undefined ? remaining : op.http.encodeQuery(input)
        url.search = encodeQuery(query).toString()
      }

      const headers = new Headers({ accept: 'application/json' })
      if (op.requirements.idempotency === 'required') {
        const explicitKey = typeof execOptions === 'string'
          ? undefined
          : execOptions?.idempotencyKey?.trim()
        const callScope = typeof execOptions === 'string' ? execOptions : undefined
        const idempotencyKey = explicitKey && explicitKey.length >= 8
          ? explicitKey.slice(0, 128)
          : deriveDeterministicIdempotencyKey({
              operationId: op.id,
              conversationId,
              ...(callScope === undefined ? {} : { callId: callScope }),
              canonicalInputHash: canonicalIdempotencyInputHash(input),
            })
        headers.set('idempotency-key', idempotencyKey)
      }

      let body: string | undefined
      if (op.http.method !== 'GET') {
        if (op.http.encodeBody === undefined) {
          throw new Error(`HIS operation missing HTTP body encoder: ${op.id}`)
        }
        headers.set('content-type', 'application/json')
        body = JSON.stringify(op.http.encodeBody(input))
      }

      const request = new Request(url, {
        method: op.http.method,
        headers,
        ...(body === undefined ? {} : { body }),
      })
      const delegatedBinding = delegatedSession === undefined ? undefined : {
        actorId: delegatedSession.actorId,
        delegatingActorId: delegatedSession.delegatingActorId,
        delegatedSessionId: delegatedSession.delegatedSessionId,
        workspaceId: delegatedSession.workspaceId,
        epoch: delegatedSession.epoch,
        scenarioRunId: delegatedSession.scenarioRunId,
        practitionerRoleId: delegatedSession.practitionerRoleId,
        practitionerId: delegatedSession.practitionerId,
        roleCode: delegatedSession.roleCode,
        organizationId: delegatedSession.organizationId,
        locationId: delegatedSession.locationId,
      }
      if (delegatedBinding !== undefined) bindInProcessDelegatedSessionRequest(request.headers, delegatedBinding)
      const key = headers.get('idempotency-key')
      const collection = await options.beforeReferenceOperation?.({
        conversationId, operationId: op.id, input,
        receipt: key === null ? null : {
          workspaceId: scopeAuth.workspaceId, epoch: scopeAuth.epoch,
          actorId: delegatedSession?.actorId ?? scopeAuth.actorId ?? '',
          practitionerRoleId: scopeAuth.practitionerRoleId ?? null,
          delegatingActorId: delegatedSession?.delegatingActorId ?? null,
          delegatedSessionId: delegatedSession?.delegatedSessionId ?? null,
          operation: op.commandOperation ?? op.id, idempotencyKey: key,
        },
      })
      if (collection?.recoverFromReceipt === true) {
        if (key === null) throw new Error('Original reference receipt key missing')
        const receiptInput = { operationId: op.id, idempotencyKey: key }
        normalizeAndAssertBoundPatientScope(options.scopeResolver, scopeAuth, 'command.receipt.get', receiptInput)
        const receiptUrl = new URL(getHisOperation('command.receipt.get').http.path, scopeAuth.origin)
        receiptUrl.search = encodeQuery(receiptInput).toString()
        const receiptRequest = new Request(receiptUrl, { headers })
        if (delegatedBinding !== undefined) bindInProcessDelegatedSessionRequest(receiptRequest.headers, delegatedBinding)
        const receiptResponse = await dispatcher.dispatch(receiptRequest)
        const receiptText = await receiptResponse.text()
        if (!receiptResponse.ok) throw new Error(formatHttpError(receiptResponse.status, receiptText))
        const receipt = commandReceiptLookupSchema.parse(JSON.parse(receiptText) as unknown)
        if (receipt.status !== 'completed' || receipt.operationId !== op.id || receipt.idempotencyKey !== key) throw new Error('Original reference receipt mismatch')
        return op.output.parse(receipt.response)
      }
      let rejected = false
      try {
        const response = await dispatcher.dispatch(request)
        const rawText = await response.text()
        if (!response.ok) {
          rejected = true
          if (collection !== undefined && response.status < 500) await options.failedReferenceOperation?.(conversationId, collection.intentId)
          // 5xx 时写入可能已经提交，附上原幂等键才能查询回执。
          const formatted = formatHttpError(response.status, rawText,
            key !== null && response.status >= 500 ? { operationId: op.id, idempotencyKey: key } : undefined)
          const watchdogHint = options.devReflection?.recordToolOutcome(conversationId, operationId, false, formatted)
          throw new Error(watchdogHint ? `${formatted}\n${watchdogHint}` : formatted)
        }
        const responseJson: unknown = rawText.length > 0 ? JSON.parse(rawText) as unknown : {}
        const parsedJson = collectsClinicalReferences(op.id) ? op.output.parse(responseJson) : responseJson
        if (collection !== undefined) await options.afterReferenceOperation?.(conversationId, collection.intentId, op.id, parsedJson)
        options.devReflection?.recordToolOutcome(conversationId, operationId, true)
        if (op.risk !== 'read') {
          await options.onMutationCommitted(conversationId, op.id).catch(() => undefined)
        }
        return parsedJson
      } catch (error) {
        if (rejected || key === null) throw error
        // 请求已发出但没拿到可用回执，写入可能已经提交。
        throw new Error(formatHttpError(500, JSON.stringify({
          error: { code: 'WRITE_OUTCOME_UNKNOWN', message: error instanceof Error ? error.message : String(error) },
        }), { operationId: op.id, idempotencyKey: key }), { cause: error })
      }
    }

    if (options.telemetry === undefined) {
      return run()
    }
    return options.telemetry.runAgentToolSpan(
      {
        toolName: hisOpToToolName(operationId),
        conversationId: String(conversationId),
        hisOperationId: operationId,
      },
      run,
    )
  }

  const exposableOps = hisOperationCatalog.filter(op => (
    isBuiltinAssistantAllowedOperation(op)
    && matchesAssemblyFilter(op, { enabledModules: options.enabledModules, worldMode: options.worldMode })
  ))

  const buckets: Record<string, ToolRegistration[]> = {
    clinical_case: [],
    diagnostics: [],
    therapy: [],
    cds: [],
    finance: [],
  }
  const toolsByRole = new Map<string, ToolRegistration[]>()
  const toolNameToOp = new Map<string, HisOperationDefinition>()
  const allCatalogTools: ToolRegistration[] = []

  const nsMeta: Record<string, { desc: string; instructions: string }> = {
    clinical_case: {
      desc: '门诊/住院病例详情、病历草稿/预签/签署、完诊预览与完诊',
      instructions: '读病例用 doctor_case_get({ caseId })；只读查询和预检可经 tool_search 加载，临床起草用 clinical_changeset_propose，签批由医生在中栏处理。',
    },
    diagnostics: {
      desc: '检验、影像、功能检查、病理申请草稿与报告已阅确认',
      instructions: '检验报告数值直接包含在 doctor_case_get 返回的 laboratoryReports 中；申请建议经 clinical_changeset_propose 提出，医生在中栏签批。',
    },
    therapy: {
      desc: '门诊/住院诊断、处方、用药结论、分诊与住院医嘱/出院管理',
      instructions: '读取可见资料，通过 clinical_changeset_propose 提出草稿；正式写入由人处理。',
    },
    cds: {
      desc: '专病临床评分、指南主题、医嘱组草稿、风险评估与临床质控门禁',
      instructions: '专病临床评分、指南主题与质控读取可按需查询；风险评估记录等写入操作遵循统一角色权限与确认红线。',
    },
    finance: {
      desc: '临床诊断/药品/服务参考目录、挂号与收费退款预览确认',
      instructions: '写病历/诊断/处方前先用 catalog_clinical_read({}) 查询有效目录 ID。',
    },
  }

  for (const op of exposableOps) {
    const domain = classifyDomain(op)
    const schema = sanitizeJsonSchema(op.id === 'clinical-changeset.propose' ? proposalToolInput : op.input)
    const toolName = hisOpToToolName(op.id)
    toolNameToOp.set(toolName, op)
    const tool = defineTool({
      name: toolName,
      description: `[${op.mode}/${op.risk}] ${op.summary}`,
      parameters: schema,
      structuredOutputSchema: { type: 'object' },
      ...(BUILTIN_ASSISTANT_EAGER_OPERATION_IDS.has(op.id) ? {} : { deferred: true as const }),
      callers: isHisOperationCallableFromCodeExecution(op) ? ['model', 'tools'] : ['model'],
      replay: op.risk === 'read' ? 'safe' : 'unsafe',
      execute: async (rawArgs, api) => {
        try {
          const idempotencyKey = op.requirements.idempotency === 'required'
            ? deriveDeterministicIdempotencyKey({
                operationId: op.id,
                conversationId: api.conversationId,
                taskId: api.taskId,
                callId: api.callId,
                canonicalInputHash: canonicalIdempotencyInputHash(rawArgs ?? {}),
              })
            : undefined
          const raw = await executeHisOperation(api.conversationId, op.id, rawArgs,
            idempotencyKey === undefined ? undefined : { idempotencyKey })
          if (op.id === 'agent-action.propose') {
            const { proposal } = agentActionProposeResponseSchema.parse(raw).data
            // 免审批提议落库后执行失败仍返回 200，不能当作成功。
            if (proposal.status === 'failed' || proposal.status === 'expired') {
              const failure = proposalExecutionErrorSchema.safeParse(proposal.error).data
              return { isError: true, output: [{ type: 'text', text: JSON.stringify({
                ...(failure === undefined ? {} : { status: failure.httpStatus }),
                error: { code: failure?.code ?? 'PROPOSAL_NOT_EXECUTED', message: failure?.message ?? '提议未执行' },
                proposalId: proposal.proposalId,
                proposalStatus: proposal.status,
              }) }] }
            }
          }
          const compact = compactHisOperationOutput(op.id, raw)
          const structured = toJsonValue(compact !== null && typeof compact === 'object' && !Array.isArray(compact)
            ? compact : { value: compact })
          return { output: [{ type: 'text', text: JSON.stringify(structured) }], structuredOutput: structured }
        } catch (error) {
          return { isError: true, output: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
        }
      },
    })

    buckets[domain]!.push(tool)
    allCatalogTools.push(tool)
    for (const role of op.roles) {
      const list = toolsByRole.get(role) ?? []
      list.push(tool)
      toolsByRole.set(role, list)

    }
  }

  const domainExtensions = Object.entries(buckets).map(([domain, tools]) =>
    defineExtension({
      name: `clinmesh.${domain}`,
      namespace: {
        name: domain,
        description: nsMeta[domain]!.desc,
        instructions: nsMeta[domain]!.instructions,
      },
      tools,
    }),
  )

  // Eager Clinical Workflow Macros + Playbook
  const macroTools: ToolRegistration[] = [
    defineTool({
      name: 'macro_clinical_briefing',
      description: '【临床工作流宏】一次性并行读取门诊可见病例、分诊生命体征、已发布检验报告、专病临床评分与完诊预览（紧凑投影，按子项汇报部分失败）。',
      parameters: {
        type: 'object',
        properties: {
          caseId: { type: 'string', description: '门诊病例 caseId（可省略，默认取当前会话绑定病例）' },
          encounterId: { type: 'string', description: '门诊接诊 encounterId（可省略，默认取当前会话绑定接诊）' },
        },
        additionalProperties: false,
      },
      callers: ['model'],
      replay: 'safe',
      execute: async (raw, api) => {
        const delegated = await options.getDelegatedSessionContext?.(api.conversationId)
        const auth = delegated !== undefined ? delegatedSessionToScopeAuth(delegated) : options.getSessionScope(api.conversationId)
        if (auth === undefined) return authExpiredToolResult()
        const args = (raw ?? {}) as { caseId?: string; encounterId?: string }
        const caseId = args.caseId ?? auth.caseId
        const encounterId = args.encounterId ?? auth.encounterId
        if (!caseId) {
          return { isError: true, output: [{ type: 'text', text: '缺少 caseId，请打开一个门诊病例或在参数中传入 caseId。' }] }
        }
        const tasks: Array<{ key: string; opId: string; promise: Promise<unknown> }> = [
          { key: 'case', opId: 'doctor.case.get', promise: executeHisOperation(api.conversationId, 'doctor.case.get', { caseId }) },
          { key: 'clinicalScores', opId: 'doctor.case.clinical-scores.read', promise: executeHisOperation(api.conversationId, 'doctor.case.clinical-scores.read', { caseId }) },
        ]
        if (encounterId) {
          tasks.push({ key: 'completionPreview', opId: 'encounter.completion.preview', promise: executeHisOperation(api.conversationId, 'encounter.completion.preview', { encounterId }) })
        }
        const settled = await Promise.allSettled(tasks.map(t => t.promise))
        const payload: Record<string, unknown> = {}
        const errors: Record<string, string> = {}
        let succeededCount = 0
        settled.forEach((res, idx) => {
          const task = tasks[idx]!
          if (res.status === 'fulfilled') {
            succeededCount += 1
            payload[task.key] = task.opId === 'encounter.completion.preview'
              ? res.value
              : compactHisOperationOutput(task.opId, res.value)
          } else {
            errors[task.key] = res.reason instanceof Error ? res.reason.message : String(res.reason)
          }
        })
        if (!encounterId) payload.completionPreview = null
        const hasErrors = Object.keys(errors).length > 0
        return {
          ...(succeededCount === 0 ? { isError: true } : {}),
          output: [{
            type: 'text',
            text: JSON.stringify({
              ...payload,
              partialFailure: hasErrors && succeededCount > 0,
              ...(hasErrors ? { errors } : {}),
            }),
          }],
        }
      },
    }),
    defineTool({
      name: 'macro_inpatient_briefing',
      description: '【住院工作流宏】只读并行读取当前住院患者的入院信息、诊断/在用医嘱、每日照料与健康监测（生命体征趋势/MEWS/24h出入量/床旁血糖/护理交班）、冠脉造影与 FFR 报告、已触发专病包、临床评分、手术计划与住院检验检查（住院查房首选，不触发写入）。',
      parameters: {
        type: 'object',
        properties: {
          admissionId: { type: 'string', description: '住院 admissionId（可省略，默认取当前会话绑定的住院患者）' },
        },
        additionalProperties: false,
      },
      callers: ['model'],
      replay: 'safe',
      execute: async (raw, api) => {
        const delegated = await options.getDelegatedSessionContext?.(api.conversationId)
        const auth = delegated !== undefined ? delegatedSessionToScopeAuth(delegated) : options.getSessionScope(api.conversationId)
        if (auth === undefined) return authExpiredToolResult()
        const args = (raw ?? {}) as { admissionId?: string }
        const admissionId = args.admissionId ?? auth.caseId ?? auth.encounterId
        if (!admissionId) {
          return { isError: true, output: [{ type: 'text', text: '缺少 admissionId，请先打开一位住院患者或在参数中传入 admissionId。' }] }
        }
        const slices: Array<{ key: string; opId: string }> = [
          { key: 'admission', opId: 'inpatient.admission.read' },
          { key: 'clinical', opId: 'inpatient.clinical.read' },
          { key: 'monitoring', opId: 'inpatient.monitoring.read' },
          { key: 'angiographyReports', opId: 'inpatient.angiography-reports.read' },
          { key: 'diseasePacks', opId: 'inpatient.disease-packs.read' },
          { key: 'clinicalScores', opId: 'inpatient.clinical-scores.read' },
          { key: 'surgeries', opId: 'inpatient.surgery.read' },
          ...(auth.roleCode === 'inpatient-doctor' || auth.roleCode === 'ward-nurse'
            ? [{ key: 'investigations', opId: 'inpatient.investigation.read' }]
            : []),
        ]
        const settled = await Promise.allSettled(
          slices.map(slice => executeHisOperation(api.conversationId, slice.opId, { admissionId })),
        )
        const payload: Record<string, unknown> = { admissionId }
        const errors: Record<string, string> = {}
        let succeededCount = 0
        settled.forEach((res, idx) => {
          const slice = slices[idx]!
          if (res.status === 'fulfilled') {
            succeededCount += 1
            payload[slice.key] = compactHisOperationOutput(slice.opId, res.value)
          } else {
            errors[slice.key] = res.reason instanceof Error ? res.reason.message : String(res.reason)
          }
        })
        const hasErrors = Object.keys(errors).length > 0
        return {
          ...(succeededCount === 0 ? { isError: true } : {}),
          output: [{
            type: 'text',
            text: JSON.stringify({
              ...payload,
              partialFailure: hasErrors && succeededCount > 0,
              ...(hasErrors ? { errors } : {}),
            }),
          }],
        }
      },
    }),
    defineTool({
      name: 'macro_safety_completion_audit',
      description: '【临床工作流宏】只读并行核查门诊完诊门禁、临床质控、专病评分、指南主题与医嘱组草稿适用性（按子项汇报部分失败）。',
      parameters: {
        type: 'object',
        properties: {
          caseId: { type: 'string' },
          encounterId: { type: 'string' },
        },
        additionalProperties: false,
      },
      callers: ['model'],
      replay: 'safe',
      execute: async (raw, api) => {
        const delegated = await options.getDelegatedSessionContext?.(api.conversationId)
        const auth = delegated !== undefined ? delegatedSessionToScopeAuth(delegated) : options.getSessionScope(api.conversationId)
        if (auth === undefined) return authExpiredToolResult()
        const args = (raw ?? {}) as { caseId?: string; encounterId?: string }
        const caseId = args.caseId ?? auth.caseId
        const encounterId = args.encounterId ?? auth.encounterId
        if (!caseId || !encounterId) {
          return { isError: true, output: [{ type: 'text', text: '缺少 caseId 或 encounterId。' }] }
        }
        const tasks: Array<{ key: string; opId: string; promise: Promise<unknown> }> = [
          { key: 'caseSummary', opId: 'doctor.case.get', promise: executeHisOperation(api.conversationId, 'doctor.case.get', { caseId }) },
          { key: 'completionPreview', opId: 'encounter.completion.preview', promise: executeHisOperation(api.conversationId, 'encounter.completion.preview', { encounterId }) },
          { key: 'clinicalQuality', opId: 'encounter.clinical-quality.read', promise: executeHisOperation(api.conversationId, 'encounter.clinical-quality.read', { encounterId, gate: 'outpatient-completion' }) },
          { key: 'clinicalScores', opId: 'doctor.case.clinical-scores.read', promise: executeHisOperation(api.conversationId, 'doctor.case.clinical-scores.read', { caseId }) },
          { key: 'guidelineTopics', opId: 'doctor.case.guideline-topics.read', promise: executeHisOperation(api.conversationId, 'doctor.case.guideline-topics.read', { caseId }) },
          { key: 'orderSetDrafts', opId: 'doctor.case.order-set-drafts.read', promise: executeHisOperation(api.conversationId, 'doctor.case.order-set-drafts.read', { caseId }) },
        ]
        const settled = await Promise.allSettled(tasks.map(t => t.promise))
        const payload: Record<string, unknown> = {}
        const errors: Record<string, string> = {}
        let succeededCount = 0
        settled.forEach((res, idx) => {
          const task = tasks[idx]!
          if (res.status === 'fulfilled') {
            succeededCount += 1
            payload[task.key] = (task.opId === 'encounter.completion.preview' || task.opId === 'encounter.clinical-quality.read')
              ? res.value
              : compactHisOperationOutput(task.opId, res.value)
          } else {
            errors[task.key] = res.reason instanceof Error ? res.reason.message : String(res.reason)
          }
        })
        const hasErrors = Object.keys(errors).length > 0
        return {
          ...(succeededCount === 0 ? { isError: true } : {}),
          output: [{
            type: 'text',
            text: JSON.stringify({
              ...payload,
              partialFailure: hasErrors && succeededCount > 0,
              ...(hasErrors ? { errors } : {}),
            }),
          }],
        }
      },
    }),
    defineTool({
      name: 'macro_outpatient_write_preflight',
      description: '【临床工作流宏】一次性读取最新 encounterVersion、待签批变更 changesetRev（为空时为 0）、病历/诊断/处方草稿版本、完诊阻断项及有效诊断/药品/检验目录 ID，为 clinical_changeset_propose 做好准备。',
      parameters: {
        type: 'object',
        properties: {
          caseId: { type: 'string' },
          encounterId: { type: 'string' },
        },
        additionalProperties: false,
      },
      callers: ['model'],
      replay: 'safe',
      execute: async (raw, api) => {
        const delegated = await options.getDelegatedSessionContext?.(api.conversationId)
        const auth = delegated !== undefined ? delegatedSessionToScopeAuth(delegated) : options.getSessionScope(api.conversationId)
        if (auth === undefined) return authExpiredToolResult()
        const args = (raw ?? {}) as { caseId?: string; encounterId?: string }
        const caseId = args.caseId ?? auth.caseId
        const encounterId = args.encounterId ?? auth.encounterId
        if (!caseId || !encounterId) {
          return { isError: true, output: [{ type: 'text', text: '缺少 caseId 或 encounterId。' }] }
        }
        const tasks: Array<{ key: string; opId: string; promise: Promise<unknown> }> = [
          { key: 'case', opId: 'doctor.case.get', promise: executeHisOperation(api.conversationId, 'doctor.case.get', { caseId }) },
          { key: 'catalog', opId: 'catalog.clinical.read', promise: executeHisOperation(api.conversationId, 'catalog.clinical.read', {}) },
          { key: 'completionPreview', opId: 'encounter.completion.preview', promise: executeHisOperation(api.conversationId, 'encounter.completion.preview', { encounterId }) },
          { key: 'changeset', opId: 'clinical-changeset.read', promise: executeHisOperation(api.conversationId, 'clinical-changeset.read', { subjectKind: 'outpatient', subjectId: caseId }) },
        ]
        const settled = await Promise.allSettled(tasks.map(t => t.promise))
        const payload: Record<string, unknown> = {
          subjectKind: 'outpatient',
          subjectId: caseId,
        }
        const errors: Record<string, string> = {}
        let succeededCount = 0
        let changesetRev: number | null = null
        settled.forEach((res, idx) => {
          const task = tasks[idx]!
          if (res.status === 'fulfilled') {
            succeededCount += 1
            if (task.opId === 'clinical-changeset.read') {
              const rawChangesetResp = res.value as { changeset?: { rev?: number } | null }
              changesetRev = rawChangesetResp?.changeset === null || rawChangesetResp?.changeset === undefined
                ? 0
                : (typeof rawChangesetResp.changeset.rev === 'number' ? rawChangesetResp.changeset.rev : null)
              payload.changeset = compactHisOperationOutput('clinical-changeset.read', res.value)
            } else if (task.opId === 'encounter.completion.preview') {
              payload.completionPreview = res.value
            } else {
              payload[task.key] = compactHisOperationOutput(task.opId, res.value)
            }
          } else {
            errors[task.key] = res.reason instanceof Error ? res.reason.message : String(res.reason)
          }
        })
        payload.changesetRev = changesetRev
        const hasErrors = Object.keys(errors).length > 0
        return {
          ...(succeededCount === 0 ? { isError: true } : {}),
          output: [{
            type: 'text',
            text: JSON.stringify({
              ...payload,
              partialFailure: hasErrors && succeededCount > 0,
              ...(hasErrors ? { errors } : {}),
            }),
          }],
        }
      },
    }),
    defineTool({
      name: 'read_clinical_playbook',
      description: '按需加载临床任务操作手册（简报/安全审计/门诊自动写病历与完诊闭环/住院流程/前端表单协同）。',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            enum: [
              'outpatient-briefing',
              'outpatient-safety-audit',
              'outpatient-e2e-write',
              'inpatient-workflow',
              'frontend-ui-collab',
            ],
          },
        },
        required: ['name'],
        additionalProperties: false,
      },
      callers: ['model'],
      replay: 'safe',
      execute: async (raw, api) => {
        const { name } = raw as { name: string }
        const auth = options.getSessionScope(api.conversationId)
        const codeExecutionEnabled = auth !== undefined && (options.isCodeExecutionEnabled?.(auth.workspaceId) ?? false)
        return { output: [{ type: 'text', text: getDomainPlaybook(name, codeExecutionEnabled) }] }
      },
    }),
    defineTool({
      name: 'list_agent_capabilities',
      description: '查看当前角色的「黑名单默认放行」权限策略、可执行的全部事件清单（感知/切栏导航/起草填表/目录发现/安全核验/高危确认/撤销）以及需医生确认的高危操作清单。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      callers: ['model', 'tools'],
      replay: 'safe',
      execute: async (_raw, api) => {
        const auth = options.getSessionScope(api.conversationId)
        const codeExecutionEnabled = auth !== undefined && (options.isCodeExecutionEnabled?.(auth.workspaceId) ?? false)
        const assemblyFilter = resolveAssemblyFilter()
        const manifest = buildRoleAgentCapabilitiesManifest(auth?.roleCode ?? 'outpatient-doctor', {
          codeExecutionEnabled,
          ...(assemblyFilter.enabledModules === undefined ? {} : { enabledModules: assemblyFilter.enabledModules }),
          ...(assemblyFilter.worldMode === undefined ? {} : { worldMode: assemblyFilter.worldMode }),
        })
        return {
          output: [{ type: 'text', text: JSON.stringify(manifest) }],
        }
      },
    }),
    defineTool({
      name: 'macro_search_clinical_catalog',
      description: '【临床目录批量检索宏】一次按多个关键词（支持 2 字简写如“血脂/肝功/肾功/血糖”）并行查询有效的检验/功能检查/影像/病理/诊断/药品目录 ID。关键词零命中返回空列表（绝不回退为全量），明确区分 unfiltered / zero-match / unavailable / truncated（含 total）与 subquery-failed（全部子查询失败时返回 isError: true）。',
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['laboratory', 'examination', 'imaging', 'pathology', 'diagnosis', 'medication'],
          },
          queries: {
            type: 'array',
            items: { type: 'string' },
            description: '关键词列表：功能检查/影像/病理留空返回本院全部可用与不可用项目（mode: unfiltered）；检验/诊断/药品需显式提供关键词（无隐式默认词）。',
          },
          caseId: { type: 'string' },
        },
        required: ['kind'],
        additionalProperties: false,
      },
      callers: ['model', 'tools'],
      replay: 'safe',
      execute: async (raw, api) => {
        const auth = options.getSessionScope(api.conversationId)
        if (auth === undefined) return authExpiredToolResult()
        const args = (raw ?? {}) as { kind: string; queries?: string[]; caseId?: string }
        const caseId = args.caseId ?? auth.caseId
        const queries = (args.queries ?? []).map(q => q.trim()).filter(Boolean)

        try {
          if (args.kind === 'examination' || args.kind === 'imaging' || args.kind === 'pathology') {
            if (!caseId) return { isError: true, output: [{ type: 'text', text: '缺少 caseId。' }] }
            const opId = args.kind === 'examination'
              ? 'doctor.case.examination-services.list'
              : args.kind === 'imaging'
                ? 'doctor.case.imaging-services.list'
                : 'doctor.case.pathology-services.list'
            const data = compactHisOperationOutput(opId, await executeHisOperation(api.conversationId, opId, { caseId })) as {
              total?: number
              items?: Array<{
                available?: boolean
                id?: string
                code?: string
                name?: string
                department?: string
                sourceProcedures?: Array<{ code?: unknown; display?: unknown; sourceReference?: unknown; performedAt?: unknown }>
              }>
            }
            const allItems = data.items ?? []
            const catalogTotal = typeof data.total === 'number' ? data.total : allItems.length
            const truncated = catalogTotal > allItems.length
            const isUnfiltered = queries.length === 0
            const matchedItems = isUnfiltered
              ? allItems
              : allItems.filter(it => queries.some(q => (it.name ?? '').toLowerCase().includes(q.toLowerCase()) || (it.code ?? '').toLowerCase().includes(q.toLowerCase())))
            const availableCount = matchedItems.filter(it => it.available !== false).length
            const unavailableCount = matchedItems.length - availableCount
            const status = matchedItems.length === 0
              ? (isUnfiltered ? 'empty-catalog' : 'zero-match')
              : availableCount === 0
                ? 'unavailable'
                : (isUnfiltered ? 'unfiltered' : 'matched')
            return {
              output: [{
                type: 'text',
                text: JSON.stringify({
                  kind: args.kind,
                  mode: isUnfiltered ? 'unfiltered' : 'filtered',
                  status,
                  ...(isUnfiltered ? {} : { queries }),
                  total: matchedItems.length,
                  catalogTotal,
                  truncated,
                  availableCount,
                  unavailableCount,
                  items: matchedItems,
                  ...(status === 'zero-match' ? { message: `关键词 ${queries.join('、')} 在${args.kind}目录中未命中任何项目，未回退为全量目录。` } : {}),
                }),
              }],
            }
          }

          if (args.kind === 'laboratory' || args.kind === 'diagnosis' || args.kind === 'medication') {
            if (args.kind === 'laboratory' && !caseId) {
              return { isError: true, output: [{ type: 'text', text: '缺少 caseId。' }] }
            }
            if (queries.length === 0) {
              return {
                isError: true,
                output: [{
                  type: 'text',
                  text: JSON.stringify({
                    kind: args.kind,
                    status: 'missing-queries',
                    message: `检索 ${args.kind} 目录必须提供非空 queries 关键词（已移除隐式默认关键词）；如需查看概览请直接调用 catalog_clinical_read。`,
                  }),
                }],
              }
            }
            const opId = args.kind === 'laboratory'
              ? 'doctor.case.laboratory-catalog.search'
              : args.kind === 'diagnosis'
                ? 'reference.diagnoses.search'
                : 'reference.medications.search'
            const results: Record<string, unknown> = {}
            let failedCount = 0
            const settled = await Promise.allSettled(queries.map(async (kw) => {
              const trimmedKw = kw.trim()
              if (args.kind === 'diagnosis' && trimmedKw.length < 3) {
                const rawClinical = await executeHisOperation(api.conversationId, 'catalog.clinical.read', {})
                const lower = trimmedKw.toLowerCase()
                // 在完整目录上匹配，压缩输出只保留前 20 条。
                const matched = ((rawClinical as { diagnoses?: Array<{ id: string; code: string; nameZh: string }> }).diagnoses ?? [])
                  .filter(item => [item.nameZh, item.code, item.id].some(value => value.toLowerCase().includes(lower)))
                  .map(({ id, code, nameZh }) => ({ id, code, nameZh }))
                return {
                  kw,
                  effectiveQuery: trimmedKw,
                  items: matched as Array<Record<string, unknown>>,
                  total: matched.length,
                  truncated: true,
                  scope: 'hospital-catalog-only' as const,
                  note: '参考诊断库检索要求至少 3 个字符，短关键词仅检索院内常用诊断目录；如需全量国标诊断请补充至 3 字以上关键词',
                  unavailableCount: 0,
                  status: matched.length === 0 ? 'zero-match' : 'matched',
                }
              }
              const effectiveQuery = args.kind === 'laboratory'
                ? (LAB_SHORT_QUERY_EXPANSIONS[kw] ?? (trimmedKw.length < 3 ? `${trimmedKw}测定` : trimmedKw))
                : trimmedKw
              const rawRes = await executeHisOperation(api.conversationId, opId, {
                ...(args.kind === 'laboratory' ? { caseId } : {}),
                query: effectiveQuery,
                page: 1,
                pageSize: 8,
              })
              const compacted = compactHisOperationOutput(opId, rawRes) as { total?: number; items?: Array<Record<string, unknown>> }
              const items = compacted.items ?? []
              const total = typeof compacted.total === 'number' ? compacted.total : items.length
              const truncated = total > items.length
              const unavailableCount = items.filter(it => it.orderable === false || it.available === false).length
              const status = items.length === 0
                ? 'zero-match'
                : (unavailableCount === items.length ? 'unavailable' : 'matched')
              return { kw, effectiveQuery, items, total, truncated, unavailableCount, status }
            }))
            settled.forEach((res, idx) => {
              const kw = queries[idx]!
              if (res.status === 'fulfilled') {
                const { effectiveQuery, items, total, truncated, unavailableCount, status } = res.value
                results[kw] = {
                  status,
                  ...('scope' in res.value && res.value.scope ? { scope: res.value.scope } : {}),
                  ...('note' in res.value && res.value.note ? { note: res.value.note } : {}),
                  effectiveQuery,
                  total,
                  truncated,
                  ...(unavailableCount > 0 ? { unavailableCount } : {}),
                  items,
                }
              } else {
                failedCount += 1
                results[kw] = {
                  status: 'subquery-failed',
                  error: res.reason instanceof Error ? res.reason.message : String(res.reason),
                }
              }
            })
            const allFailed = failedCount === queries.length
            const partialFailure = failedCount > 0 && failedCount < queries.length
            return {
              ...(allFailed ? { isError: true } : {}),
              output: [{
                type: 'text',
                text: JSON.stringify({
                  kind: args.kind,
                  mode: 'filtered',
                  status: allFailed ? 'subquery-failed' : (partialFailure ? 'partial-failure' : 'completed'),
                  totalQueries: queries.length,
                  failedCount,
                  partialFailure,
                  results,
                }),
              }],
            }
          }

          return { isError: true, output: [{ type: 'text', text: `Unsupported catalog kind: ${args.kind}` }] }
        } catch (error) {
          return { isError: true, output: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
        }
      },
    }),
  ]

  const macroExtension = defineExtension({
    name: 'clinmesh.macros',
    tools: macroTools,
  })

  // Frontend UI-SDK Park Bridge Extension
  type UiCheckpoint = { requestId: string; action: AgentUiBridgeAction }

  const makeUiBridgeTool = <S extends Record<string, unknown>>(
    name: string,
    description: string,
    action: AgentUiBridgeAction,
    parameters: S,
  ) => defineTool<S, JsonValue, UiCheckpoint>({
    name,
    description,
    parameters,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (rawArgs, api: ToolExecutionApi<JsonValue, UiCheckpoint>, context) => {
      if (api.wake === undefined) {
        if (action === 'stage' || action === 'act') {
          const blockedPhysicalExamRef = findPhysicalExamAutofillRef(rawArgs)
          if (blockedPhysicalExamRef !== undefined) {
            return {
              isError: true,
              output: [{
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  code: 'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED',
                  field: blockedPhysicalExamRef,
                  message: '体格检查发现必须由医生亲自录入，禁止通过表单代填起草或填写体格检查内容；已记录的客观生命体征仅可通过 clinical_changeset_propose 附来源引用提出。',
                }),
              }],
            }
          }
          if (await options.isSingleTrackAutofillSurface?.(api.conversationId) === true) {
            const singleTrackRef = findFirstWaveSingleTrackAutofillRef(rawArgs)
            if (singleTrackRef !== undefined) {
              return {
                isError: true,
                output: [{
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    code: 'FORM_AUTOFILL_DISABLED_FOR_SINGLE_TRACK_SURFACE',
                    field: singleTrackRef,
                    message: `当前临床工作面已切入待签批变更单轨，禁止对字段「${singleTrackRef}」使用表单代填；请改用 clinical_changeset_propose 向待签批变更草稿层提出结构化建议。`,
                  }),
                }],
              }
            }
          }
        }
        const requestId = `uibr-${randomUUID().slice(0, 12)}`
        const nowMs = api.now()
        const expiresAtMs = nowMs + UI_BRIDGE_TIMEOUT_MS
        const reqRecord: AgentUiBridgeRequest = {
          requestId,
          taskId: api.taskId,
          callId: api.callId,
          action,
          payloadJson: JSON.stringify(rawArgs ?? {}),
          createdAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(expiresAtMs).toISOString(),
        }
        await api.commit(async (tx) => {
          const doc = await tx.doc(ClinMeshUiBridgeDoc, api.conversationId)
          doc.requests = [...doc.requests.filter(r => r.requestId !== requestId), reqRecord]
        }, context)

        const park: ToolPark<UiCheckpoint> = {
          kind: 'sleep',
          signals: [UiBridgeResultSignal.key(requestId)],
          until: expiresAtMs,
          checkpoint: { requestId, action },
        }
        return park
      }

      const requestId = api.checkpoint?.requestId ?? ''
      if (requestId) {
        await api.commit(async (tx) => {
          const doc = await tx.doc(ClinMeshUiBridgeDoc, api.conversationId)
          doc.requests = doc.requests.filter(r => r.requestId !== requestId)
        }, context)
      }

      const signalState = requestId
        ? await api.readSignal(UiBridgeResultSignal, requestId, context)
        : undefined
      if (signalState === undefined || signalState.kind === 'expired') {
        return {
          isError: true,
          output: [{
            type: 'text',
            text: JSON.stringify({
              ok: false,
              code: 'UI_BRIDGE_UNAVAILABLE',
              message: '当前前端浏览器工作台未响应界面桥接请求（可能未打开界面或正处于无头调用模式）。请使用只读查询或 clinical_changeset_propose 提出待审草稿。',
            }),
          }],
        }
      }

      if (!signalState.value.ok) {
        let details: unknown
        if (signalState.value.resultJson) {
          try {
            const parsedDetails = uiBridgeDetailsSchema.safeParse(JSON.parse(signalState.value.resultJson))
            details = parsedDetails.success ? parsedDetails.data : signalState.value.resultJson
          } catch {
            details = signalState.value.resultJson
          }
        }
        return {
          isError: true,
          output: [{
            type: 'text',
            text: JSON.stringify({
              ok: false,
              error: signalState.value.error ?? 'UI action failed',
              ...(details === undefined ? {} : { details }),
            }),
          }],
        }
      }

      return {
        output: [{ type: 'text', text: signalState.value.resultJson ?? '{"ok":true}' }],
      }
    },
    cancel: async (_args, api, context) => {
      const requestId = api.checkpoint?.requestId
      if (!requestId) return
      await api.commit(async (tx) => {
        const doc = await tx.doc(ClinMeshUiBridgeDoc, api.conversationId)
        doc.requests = doc.requests.filter(r => r.requestId !== requestId)
      }, context).catch(() => undefined)
    },
  })

  const uiBridgeTools: ToolRegistration[] = [
    makeUiBridgeTool(
      'ui_read_workspace',
      '【前端 UI-SDK 感知】读取医生浏览器当前工作区的可见控件（含 ref、component、label、actions、items、value、confirm）与医生手改未保存字段清单（humanEditedLabels），侧边栏与隐藏真值已物理隔离。',
      'scopedSnapshot',
      {
        type: 'object',
        properties: {
          selector: { type: 'string', description: '可选 CSS 作用域选择器，留空自动聚焦当前工作区主容器。' },
        },
        additionalProperties: false,
      },
    ),
    makeUiBridgeTool(
      'ui_navigate_workspace',
      '【前端 UI-SDK 栏位切换（默认放行）】直接切换当前工作区的页签、分栏或展开导航面板（例如从“问诊记录/患者对话”切换到“病历记录/病历栏”、“诊断”、“检验检查”、“处方”等），轻高亮目标位置。',
      'navigate',
      {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: '目标栏位或页签名称（如“病历记录”、“病历栏”、“问诊记录”、“患者对话”、“诊断”、“检验检查”、“处方”或对应 value 如 record/consultation/diagnosis/laboratory/prescription）。',
          },
          container: {
            type: 'string',
            description: '可选：目标所在页签组或容器名称（如“工作分区”），留空自动匹配当前工作区页签。',
          },
        },
        required: ['target'],
        additionalProperties: false,
      },
    ),
    makeUiBridgeTool(
      'ui_stage_form_draft',
      '【前端 UI-SDK 表单代填（仅限未切入单轨的工作面）】将起草内容仅暂存于医生浏览器当前非单轨辅助表单（如分诊补充备注、工作备注等），自动跳过医生手改字段、严禁点击任何提交控件，且支持一键撤销。已切入待签批变更单轨的门诊／住院核心临床表单请改用 clinical_changeset_propose；严禁起草或填写体格检查发现。',
      'stage',
      {
        type: 'object',
        properties: {
          changes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                ref: { type: 'string', description: '目标非单轨辅助控件 label（如 分诊补充备注、工作备注，禁止填写体格检查及单轨临床字段）或 ref' },
                value: {},
              },
              required: ['ref', 'value'],
            },
          },
        },
        required: ['changes'],
        additionalProperties: false,
      },
    ),
    makeUiBridgeTool(
      'ui_act_workspace',
      '【前端 UI-SDK 通用界面操作（黑名单制默认放行）】在当前工作台执行任意非黑名单界面交互（如 Tabs 的 setValue、按钮 press、下拉/弹层 setOpen/open/close、手风琴 toggle、开关 setChecked、输入框 setValue/clear 等）。责任类控件及其子元素一律拒绝激活，只能高亮说明；医生手改字段仍受保护。',
      'act',
      {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                ref: { type: 'string', description: '控件 ref 或可见 label（也可直接传页签名称自动映射至对应 Tabs）' },
                action: { type: 'string', description: '组件支持的动作名（如 setValue、press、toggle、setChecked、clear、setOpen、open、close、increment、decrement 等）' },
                args: { type: 'array', items: {} },
              },
              required: ['ref', 'action'],
            },
          },
        },
        required: ['steps'],
        additionalProperties: false,
      },
    ),
    makeUiBridgeTool(
      'ui_undo_agent_edits',
      '【前端 UI-SDK 独立撤销】仅撤销临床助手在当前表单上的修改（history.undoSource("agent")），完整保留医生手工编辑的内容。',
      'undoAgent',
      {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    ),
  ]

  const uiBridgeExtension = defineExtension({
    name: 'clinmesh.ui_bridge',
    tools: uiBridgeTools,
  })

  const roleTools = (roleCode: string): readonly ToolRegistration[] => {
    const tools = toolsByRole.get(roleCode) ?? []
    const filter = resolveAssemblyFilter()
    return tools.filter(tool => {
      const op = toolNameToOp.get(tool.name)
      return op !== undefined && matchesAssemblyFilter(op, filter)
    })
  }

  return {
    domainExtensions,
    macroExtension,
    uiBridgeExtension,
    allCatalogTools,
    macroTools,
    uiBridgeTools,
    getRoleAllowedHisTools: roleTools,
    getRoleDelegatedHisTools: roleTools,
    executeHisOperation,
  }
}
