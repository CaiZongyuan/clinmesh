import {
  clinicalChangesetGroupKindSchema, laboratoryBatchItemSchema, pathologyBatchItemSchema,
  proposeClinicalChangesetInputSchema, proposeDraftEntryInputSchema, proposeGroupDraftInputSchema,
  serviceIndicationBatchItemSchema,
} from '@clinmesh/contracts/clinical-proposal'
import { diagnosisConfirmationSchema } from '@clinmesh/contracts/his'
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
    '读取病例与目录后，通过 clinical_changeset_propose 提出临床草稿；医生在中栏采纳并签批。',
    '问诊追问在提供 ask_patient 时可直接代问，否则通过 agent_action_propose 提出 encounter.consultation.ask；读取最新版本，禁止猜测。',
  ].join('\n'),
  'inpatient-workflow': [
    '# 住院草稿与提议',
    '使用只读查询核查医嘱与出院资料，通过 clinical_changeset_propose 提出建议；正式操作由人处理。',
  ].join('\n'),
  'frontend-ui-collab': [
    '# 前端工作台导航与未保存表单协同 Playbook',
    '1. **切换工作区栏位/页签**：直接调用 `ui_navigate_workspace({ target: "病历记录" })`（支持“问诊记录/患者对话”、“病历记录/病历栏”、“诊断”、“检验检查”、“处方”等模糊或精确名称），系统轻高亮目标位置，默认放行无拦截。',
    '2. **读取当前画面控件**：调用 `ui_read_workspace({})` 获取当前工作区全部可见控件（含 `ref`、`label`、`actions`、`items`、`value`）与 `humanEditedLabels`（医生手改未保存字段清单）。',
    '3. **表单代填边界（仅限未切入单轨的工作面）**：未接入待签批变更单轨的表单仍可调用 `ui_stage_form_draft({ changes })` 在浏览器内预填（自动跳过医生手改字段、绝不点击任何提交控件，支持 `ui_undo_agent_edits` 撤销）；已切入待签批变更单轨的门诊／住院核心临床表单禁止使用表单代填，须改用 `clinical_changeset_propose`。',
    '4. **体格检查起草红线**：严禁臆造或表单代填。仅可通过 clinical_changeset_propose 逐字引用同诊次口述查体专道定稿（保留医生提供的 ambientSource 和 value），或附已记录的客观测量来源与原值；普通听写不得生成查体发现。',
    '5. **通用界面交互**：调用 `ui_act_workspace({ steps })` 可执行任意非黑名单控件的合法动作（`setValue`、`press`、`setOpen`、`open`、`close`、`toggle`、`setChecked` 等）；提交、签署、确认、作废、发送与取消／重试等责任控件一律拒绝，助手只可高亮说明。',
    '6. **医疗影像**：在医疗影像页，可按医生指定选择「肝脏案例 01」等教学案例，用「定位病灶层」「下一层」「四视图」和图层按钮调整显示。切换后用 ui_read_workspace 重新读取状态。文件选择、导出和完整标注工作台由医生操作。只操作医生明确指定的当前检查。用 ui_read_workspace 查找「多平面阅片」，用 ui_act_workspace 按 ref 执行 press。界面切换后重新读取控件，按需选择「冠状位」「矢状位」「三维重建」、HU 阈值或「侧视」。同名控件有歧义时请医生指定。只反馈控件状态，禁止读像素、截图、推断诊断或代为确认已阅。',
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

function investigationToolGroup(kind: 'laboratory' | 'examination' | 'imaging' | 'pathology', row: z.ZodType) {
  return proposeGroupDraftInputSchema.extend({
    groupKind: z.literal('investigation-batch'),
    investigationKind: z.literal(kind),
    entries: z.array(z.union([
      proposeDraftEntryInputSchema.extend({ operation: z.literal('list-add'), value: row }),
      proposeDraftEntryInputSchema.extend({ operation: z.literal('list-remove') }).omit({ value: true }),
      proposeDraftEntryInputSchema.extend({ operation: z.literal('set'), value: z.union([z.string(), row, z.array(row)]) }),
    ])).min(1).max(64),
  })
}

const proposalToolInput = proposeClinicalChangesetInputSchema.extend({
  proposals: z.array(z.union([
    proposeGroupDraftInputSchema.extend({ groupKind: clinicalChangesetGroupKindSchema.exclude(['investigation-batch']) }),
    investigationToolGroup('laboratory', laboratoryBatchItemSchema),
    investigationToolGroup('examination', serviceIndicationBatchItemSchema),
    investigationToolGroup('imaging', serviceIndicationBatchItemSchema),
    investigationToolGroup('pathology', pathologyBatchItemSchema),
  ])).min(1).max(16),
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

  if (opId === 'doctor.case.get') {
    const encounter = obj.encounter as Record<string, unknown> | undefined
    const patient = obj.patient as Record<string, unknown> | undefined
    const triage = obj.triage as Record<string, unknown> | undefined
    const consultation = obj.consultation as {
      version?: number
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
        turnCount: consultationTurns.length,
        hasPendingDoctorTurn: lastTextTurn?.speaker === 'doctor',
        latestTurns: consultationTurns.slice(-6).map(t => ({
          speaker: t.speaker,
          messageText: typeof t.messageText === 'string' ? t.messageText.slice(0, 220) : '',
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
        hasPrescription: medConclusion.prescription != null,
        hasNoMedication: medConclusion.noMedication != null,
        prescription: medConclusion.prescription ?? null,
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
        serviceName: (r.service as Record<string, unknown> | undefined)?.name,
        status: r.status,
      })),
      imagingDraftVersion: imgState?.draftVersion ?? 0,
      imagingRequests: (imgState?.requests ?? []).map(r => ({
        id: r.id,
        serviceName: (r.service as Record<string, unknown> | undefined)?.name,
        status: r.status,
      })),
      pathologyDraftVersion: pathState?.draftVersion ?? 0,
      pathologyRequests: (pathState?.requests ?? []).map(r => ({
        id: r.id,
        serviceName: (r.service as Record<string, unknown> | undefined)?.name,
        status: r.status,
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
          serviceId: r.serviceId ?? r.catalogItemId,
          serviceName: r.serviceNameZh ?? r.serviceName ?? r.display,
          status: r.status,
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
    const items = Array.isArray(obj.items)
      ? (obj.items as Array<Record<string, unknown>>).map(it => {
          const svc = (it.service as Record<string, unknown> | undefined) ?? it
          return {
            available: it.available ?? true,
            id: svc.id,
            code: svc.code,
            name: svc.name ?? svc.nameZh,
            department: svc.department,
          }
        })
      : []
    return { items }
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
    return { diagnoses, medications, laboratory }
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

function formatHttpError(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { error?: { code?: string; message?: string; clinicalQuality?: unknown; conflict?: unknown } }
    if (parsed.error) {
      return JSON.stringify({ status, error: parsed.error })
    }
  } catch {
    // plain text fallback
  }
  return JSON.stringify({ status, error: { code: `HTTP_${status}`, message: bodyText.slice(0, 600) } })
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

function assertBoundPatientScope(
  scopeResolver: AgentScopeResolverPort | undefined,
  auth: AssistantSessionScope,
  operationId: string | undefined,
  rawArgs: unknown,
): void {
  if (scopeResolver !== undefined) {
    scopeResolver.assertBoundPatientScopeForOperation(auth, operationId, rawArgs)
    return
  }
  if ((operationId === 'longitudinal.care-plan.read' || operationId === 'longitudinal.work-item.read'
    || operationId === 'longitudinal.work-item.list' || operationId === 'longitudinal.work-item.outreach.list')
    && (auth.patientId || auth.caseId || auth.encounterId)) {
    throw new Error('AGENT_SCOPE_CONFLICT: 无法核验计划或随访工作项归属。')
  }
  assertBoundPatientScopeInMemoryFallback(auth, rawArgs)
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
      const input = op.input.parse(rawArgs ?? {}) as Record<string, unknown>
      try {
        assertBoundPatientScope(options.scopeResolver, scopeAuth, operationId, input)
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
        assertBoundPatientScope(options.scopeResolver, scopeAuth, 'command.receipt.get', receiptInput)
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
      const response = await dispatcher.dispatch(request)
      const rawText = await response.text()
      if (!response.ok) {
        if (collection !== undefined && response.status < 500) await options.failedReferenceOperation?.(conversationId, collection.intentId)
        const formatted = formatHttpError(response.status, rawText)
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
      description: '【临床工作流宏】一次性并行读取门诊可见病例、分诊生命体征、已发布检验报告、专病临床评分与完诊预览（紧凑投影）。',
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
        try {
          const [caseDetail, scores, completion] = await Promise.all([
            executeHisOperation(api.conversationId, 'doctor.case.get', { caseId }),
            executeHisOperation(api.conversationId, 'doctor.case.clinical-scores.read', { caseId }),
            encounterId
              ? executeHisOperation(api.conversationId, 'encounter.completion.preview', { encounterId })
              : Promise.resolve(null),
          ])
          return {
            output: [{
              type: 'text',
              text: JSON.stringify({
                case: compactHisOperationOutput('doctor.case.get', caseDetail),
                clinicalScores: compactHisOperationOutput('doctor.case.clinical-scores.read', scores),
                completionPreview: completion,
              }),
            }],
          }
        } catch (error) {
          return { isError: true, output: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
        }
      },
    }),
    defineTool({
      name: 'macro_safety_completion_audit',
      description: '【临床工作流宏】只读并行核查门诊完诊门禁、临床质控、专病评分、指南主题与医嘱组草稿适用性。',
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
        try {
          const [caseDetail, completion, quality, scores, guidelines, orderSets] = await Promise.all([
            executeHisOperation(api.conversationId, 'doctor.case.get', { caseId }),
            executeHisOperation(api.conversationId, 'encounter.completion.preview', { encounterId }),
            executeHisOperation(api.conversationId, 'encounter.clinical-quality.read', { encounterId, gate: 'outpatient-completion' }),
            executeHisOperation(api.conversationId, 'doctor.case.clinical-scores.read', { caseId }),
            executeHisOperation(api.conversationId, 'doctor.case.guideline-topics.read', { caseId }),
            executeHisOperation(api.conversationId, 'doctor.case.order-set-drafts.read', { caseId }),
          ])
          return {
            output: [{
              type: 'text',
              text: JSON.stringify({
                caseSummary: compactHisOperationOutput('doctor.case.get', caseDetail),
                completionPreview: completion,
                clinicalQuality: quality,
                clinicalScores: compactHisOperationOutput('doctor.case.clinical-scores.read', scores),
                guidelineTopics: compactHisOperationOutput('doctor.case.guideline-topics.read', guidelines),
                orderSetDrafts: compactHisOperationOutput('doctor.case.order-set-drafts.read', orderSets),
              }),
            }],
          }
        } catch (error) {
          return { isError: true, output: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
        }
      },
    }),
    defineTool({
      name: 'macro_outpatient_write_preflight',
      description: '【临床工作流宏】一次性读取最新 encounterVersion、病历/诊断/处方草稿版本、完诊阻断项及有效诊断/药品目录 ID，为自动写病历/诊断/处方做好准备。',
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
        try {
          const [caseDetail, catalog, completion] = await Promise.all([
            executeHisOperation(api.conversationId, 'doctor.case.get', { caseId }),
            executeHisOperation(api.conversationId, 'catalog.clinical.read', {}),
            executeHisOperation(api.conversationId, 'encounter.completion.preview', { encounterId }),
          ])
          return {
            output: [{
              type: 'text',
              text: JSON.stringify({
                case: compactHisOperationOutput('doctor.case.get', caseDetail),
                catalog: compactHisOperationOutput('catalog.clinical.read', catalog),
                completionPreview: completion,
              }),
            }],
          }
        } catch (error) {
          return { isError: true, output: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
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
      description: '【临床目录批量检索宏】一次按多个关键词（支持 2 字简写如“血脂/肝功/肾功/血糖”）并行查询有效的检验/功能检查/影像/病理/诊断/药品目录 ID，返回极简结果永不截断。',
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
            description: '可选关键词列表（功能检查/影像/病理留空可一次返回本院全部可用项目）',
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
              items?: Array<{ available?: boolean; id?: string; code?: string; name?: string; department?: string }>
            }
            const allItems = data.items ?? []
            const filtered = queries.length === 0
              ? allItems
              : allItems.filter(it => queries.some(q => (it.name ?? '').toLowerCase().includes(q.toLowerCase()) || (it.code ?? '').toLowerCase().includes(q.toLowerCase())))
            return { output: [{ type: 'text', text: JSON.stringify({ kind: args.kind, items: filtered.length > 0 ? filtered : allItems }) }] }
          }

          if (args.kind === 'laboratory') {
            if (!caseId) return { isError: true, output: [{ type: 'text', text: '缺少 caseId。' }] }
            const keywords = queries.length > 0 ? queries : ['血常规', '肌钙蛋白', '肝功', '肾功']
            const results: Record<string, unknown> = {}
            await Promise.all(keywords.map(async (kw) => {
              const expanded = LAB_SHORT_QUERY_EXPANSIONS[kw] ?? (kw.length < 3 ? `${kw}测定` : kw)
              try {
                const rawRes = await executeHisOperation(api.conversationId, 'doctor.case.laboratory-catalog.search', {
                  caseId,
                  query: expanded,
                  page: 1,
                  pageSize: 8,
                })
                results[kw] = (compactHisOperationOutput('doctor.case.laboratory-catalog.search', rawRes) as { items?: unknown[] }).items ?? []
              } catch (err) {
                results[kw] = { error: err instanceof Error ? err.message : String(err) }
              }
            }))
            return { output: [{ type: 'text', text: JSON.stringify({ kind: 'laboratory', results }) }] }
          }

          if (args.kind === 'diagnosis' || args.kind === 'medication') {
            const opId = args.kind === 'diagnosis' ? 'reference.diagnoses.search' : 'reference.medications.search'
            const keywords = queries.length > 0 ? queries : ['高血压']
            const results: Record<string, unknown> = {}
            await Promise.all(keywords.map(async (kw) => {
              const effectiveQuery = kw.length < 2 ? `${kw} ` : kw
              try {
                const rawRes = await executeHisOperation(api.conversationId, opId, {
                  query: effectiveQuery.trim(),
                  page: 1,
                  pageSize: 8,
                })
                results[kw] = (compactHisOperationOutput(opId, rawRes) as { items?: unknown[] }).items ?? []
              } catch (err) {
                results[kw] = { error: err instanceof Error ? err.message : String(err) }
              }
            }))
            return { output: [{ type: 'text', text: JSON.stringify({ kind: args.kind, results }) }] }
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

  const studioEnabled = () => {
    const { enabledModules, worldMode } = resolveAssemblyFilter()
    return worldMode === 'sandbox' && enabledModules !== undefined && Array.from(enabledModules).includes('imaging-viewer')
  }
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
        if (action === 'medicalView') {
          const role = options.getSessionScope(api.conversationId)?.roleCode
          if (!studioEnabled() || !role || !['inpatient-doctor', 'outpatient-doctor', 'administrator'].includes(role)) {
            return { isError: true, output: [{ type: 'text', text: 'Studio unavailable' }] }
          }
        }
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
        return {
          isError: true,
          output: [{
            type: 'text',
            text: JSON.stringify({
              ok: false,
              error: signalState.value.error ?? 'UI action failed',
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
      '【前端 UI-SDK 表单代填（仅限未切入单轨的工作面）】将起草内容仅暂存于医生浏览器当前表单（如主诉、现病史、既往史、初步评估或非单轨辅助表单），自动跳过医生手改字段、严禁点击任何提交控件，且支持一键撤销。已切入待签批变更单轨的临床表单请改用 clinical_changeset_propose；严禁起草或填写体格检查发现。',
      'stage',
      {
        type: 'object',
        properties: {
          changes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                ref: { type: 'string', description: '目标控件 label（如 现病史、既往史、初步评估，禁止填写体格检查）或 ref' },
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

  const medicalView = makeUiBridgeTool(
    'medical_view',
    '完整标注工作台中查询当前轴位层号和总层数。仅按医生要求传入从 1 起算的 slice 跳层，仅返回层号和总层数。',
    'medicalView',
    { type: 'object', properties: { slice: { type: 'integer', minimum: 1 } }, additionalProperties: false },
  )
  const uiBridgeExtension = defineExtension({
    name: 'clinmesh.ui_bridge',
    tools: [...uiBridgeTools, medicalView],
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
    get uiBridgeTools() { return studioEnabled() ? [...uiBridgeTools, medicalView] : uiBridgeTools },
    getRoleAllowedHisTools: roleTools,
    getRoleDelegatedHisTools: roleTools,
    executeHisOperation,
  }
}
