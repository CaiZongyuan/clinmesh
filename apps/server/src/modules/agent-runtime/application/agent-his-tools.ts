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
  isHardBlacklistedHisOperation,
  isHisOperationCallableFromCodeExecution,
  requiresClinicianConfirmation,
  toAgentHisToolName,
} from '@clinmesh/contracts/agent-capabilities'
import { PRACTITIONER_ROLE_HEADER } from '@clinmesh/contracts/his'
import {
  commandReceiptLookupSchema,
  getHisOperation,
  hisOperationCatalog,
  isHisOperationEnabled,
  isHumanOnlyNoAgentGrantOperation,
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
  EphemeralHisAuthContext,
  InProcessHisDispatcher,
  OperationClient,
} from '../ports.ts'
import { z } from 'zod'

export type { EphemeralHisAuthContext, InProcessHisDispatcher, OperationClient }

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

export type StoredCompletedBatchResult = {
  isError: boolean
  text: string
  completedAt: string
}

export type StoredPendingApprovalsDoc = {
  items: StoredPendingApproval[]
  mutationVersion: number
  completedBatches?: Record<string, StoredCompletedBatchResult>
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

const APPROVAL_TIMEOUT_MS = 10 * 60 * 1_000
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
    '# 门诊自动化问诊、起草与一次确认闭环 Playbook',
    '核心原则：**自主完成全部准备工作，所有正式临床提交合并为 1 张确认卡片由医生一次确认**，严禁逐项反复弹窗打扰医生。',
    '1. **主动向患者问诊**：直接调用 `macro_consultation_ask({ message })`（内置自动获取最新 `consultation.version`，一步拿到患者回复，严禁手猜或循环试探版本号）。',
    '2. **查目录与版本号**：调用 `macro_outpatient_write_preflight({})` 获取最新病例版本与常用目录；查检验/检查/影像/诊断/药品目录优先用 `macro_search_clinical_catalog({ kind, queries })`（支持任意长度中文关键词）。',
    '3. **自主保存草稿**：`encounter_clinical_document_draft_set`、`encounter_diagnosis_draft_set`、`encounter_prescription_draft_set` 均可直接自主落库（也可配合 `ui_navigate_workspace` 切到对应栏位供医生直观查看）。',
    '4. **多项正式提交一次确认（强烈推荐）**：如需同时签署病历、确认诊断、开立多项检验/心电图/影像或签发处方，**直接调用 1 次 `batch_confirm_clinical_orders`** 把所有待签发/待确认项打包成 1 张清晰清单让医生一键确认；仅单项确认时才调用单独的 `*_sign` / `*_confirm` / `*_issue`。',
    '5. **完诊**：确认前置门禁满足后，可在 `batch_confirm_clinical_orders` 中一并勾选 `completeEncounter: true` 或单独调用 `encounter_complete`。',
  ].join('\n'),
  'inpatient-workflow': [
    '# 住院工作流自动化 Playbook',
    '1. 使用 `tool_search` 按需检索住院查询、草稿与医嘱工具。',
    '2. 只读查询、草稿保存与费用推演/准备工具可由模型直接自主执行；住院诊断确认、医嘱开立/校对/停嘱、发药给药执行、手术与高值耗材记录、住院检查开立/送检/取消、转科分床、出院清床、病案提交/审核/归档、医保核定及退费冲红均受统一 `Clinical Risk Tier` 确认红线保护，调用后会自动弹出【医生确认卡片】待人工确认后生效。',
  ].join('\n'),
  'frontend-ui-collab': [
    '# 前端工作台导航与未保存表单协同 Playbook',
    '1. **切换工作区栏位/页签**：直接调用 `ui_navigate_workspace({ target: "病历记录" })`（支持“问诊记录/患者对话”、“病历记录/病历栏”、“诊断”、“检验检查”、“处方”等模糊或精确名称），系统自动驱动虚拟光标与页签高亮完成切换，默认放行无拦截。',
    '2. **读取当前画面控件**：调用 `ui_read_workspace({})` 获取当前工作区全部可见控件（含 `ref`、`label`、`actions`、`items`、`value`）与 `humanEditedLabels`（医生手改未保存字段清单）。',
    '3. **表单代填边界（仅限未切入单轨的工作面）**：未接入待签批变更单轨的表单仍可调用 `ui_stage_form_draft({ changes })` 在浏览器内预填（自动跳过医生手改字段、绝不点击任何提交控件，支持 `ui_undo_agent_edits` 撤销）；已切入待签批变更单轨的门诊／住院核心临床表单禁止使用表单代填，须改用 `clinical_changeset_propose`。',
    '4. **体格检查起草红线**：严禁通过 `ui_stage_form_draft` 或 `clinical_changeset_propose` 臆造或代填体格检查发现（如心肺听诊、腹部触诊等）；体格检查发现必须由医生亲自录入，仅允许基于系统已记录的客观测量（如分诊生命体征）附来源引用提出。',
    '5. **通用界面交互**：调用 `ui_act_workspace({ steps })` 可执行任意非黑名单控件的合法动作（`setValue`、`press`、`setOpen`、`open`、`close`、`toggle`、`setChecked` 等）；仅命中带 `data-agent-confirm` 的高危提交按钮时会被门禁拦截。',
  ].join('\n'),
}

function getDomainPlaybook(name: string, codeExecutionEnabled: boolean): string {
  if (name === 'inpatient-workflow' && codeExecutionEnabled) {
    return [
      '# 住院工作流自动化 Playbook',
      '1. 使用 `tool_search` 按需检索住院查询、草稿与医嘱工具；当前工作区已开启可选只读代码执行，仅允许在 `codemode` 中并行编排只读查询（`mode: "query"`）。',
      '2. 草稿保存、预检与费用推演/准备工具仅允许模型直接自主调用；住院诊断确认、医嘱开立/校对/停嘱、发药给药执行、手术与高值耗材记录、住院检查开立/送检/取消、转科分床、出院清床、病案提交/审核/归档、医保核定及退费冲红均受统一 `Clinical Risk Tier` 确认红线保护，必须由模型顶层调用以弹出【医生确认卡片】待人工确认后生效。',
    ].join('\n')
  }
  return DOMAIN_PLAYBOOKS[name] ?? 'Unknown playbook'
}

export function requiresClinicianApproval(op: HisOperationDefinition): boolean {
  return requiresClinicianConfirmation(op)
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
        confirmed: diagnosis.confirmation !== undefined && diagnosis.confirmation !== null,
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
          allowedIndications: it.allowedIndicationCodes ?? ['clinical-evaluation'],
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
    return { diagnoses, medications }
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

export const APPROVAL_TITLE_MAP: Readonly<Record<string, string>> = {
  // 患者建档与门诊挂号
  'patient.create': '新建合成患者档案',
  'registration.create': '正式办理门诊挂号',
  // 门诊病历、诊断、处方、检查与完诊
  'encounter.clinical-document.sign': '正式签署门急诊结构化病历',
  'clinical-document.revise': '提交门急诊病历正式修订',
  'encounter.diagnosis.confirm': '正式确认门诊诊断',
  'encounter.prescription.issue': '正式开立门诊处方',
  'prescription.withdraw': '撤回已开立门诊处方',
  'encounter.medication-conclusion.confirm-none': '确认本次无需用药结论',
  'encounter.complete': '正式完成本次门诊接诊（完诊）',
  'doctor.case.bedside-questionnaire.record': '录入并保存门诊床旁专病问答记录',
  'encounter.risk-assessment.record': '录入并保存门诊专病风险评估',
  'encounter.laboratory-request.issue': '正式开立门诊检验申请',
  'laboratory-request.cancel': '取消门诊检验申请',
  'laboratory-report.acknowledge': '确认已阅门诊检验正式报告',
  'laboratory-report.correct': '更正检验正式报告',
  'encounter.examination-request.issue': '正式开立门诊功能检查申请',
  'examination-request.cancel': '取消门诊功能检查申请',
  'examination-report.acknowledge': '确认已阅门诊功能检查正式报告',
  'examination-report.correct': '更正功能检查正式报告',
  'encounter.imaging-request.issue': '正式开立门诊影像检查申请',
  'imaging-request.cancel': '取消门诊影像检查申请',
  'imaging-report.acknowledge': '确认已阅门诊影像检查正式报告',
  'imaging-report.correct': '更正影像正式报告',
  'encounter.pathology-request.issue': '正式开立门诊病理会诊申请',
  'pathology-request.cancel': '取消门诊病理会诊申请',
  'pathology-report.acknowledge': '确认已阅门诊病理会诊正式报告',
  'pathology-report.correct': '更正病理会诊正式报告',
  'service.order': '正式开立医院医疗服务',
  'service.complete': '确认完成医院医疗服务',
  'inpatient.referral.issue': '正式开立住院证',
  // 分诊、药房与管理目录发布
  'triage.record': '提交分诊分级与生命体征（完成分诊）',
  'prescription.review': '审方通过门诊处方',
  'prescription.dispense': '确认门诊处方发药',
  'admin.laboratory-services.publish': '发布医院检验服务与医保目录批次',
  // 门诊收费、医保与退费
  'payment.confirm': '确认门诊单笔缴费',
  'payment.recover': '恢复门诊单笔待确认缴费',
  'payment.multi-charge.confirm': '确认门诊多费用合并缴费',
  'payment.multi-charge.recover': '恢复门诊多费用合并缴费',
  'insurance.confirm': '确认医保待遇结算',
  'insurance.cancel': '冲销医保待遇结算',
  'billing.charge.adjust': '登记门诊费用冲减/调整',
  'refund.confirm': '确认门诊原路退款',
  'refund.recover': '恢复门诊待确认退款',
  // 住院入院、分床与转科
  'inpatient.admission.register': '办理住院登记与预交金入账',
  'inpatient.admission.receive': '病区接诊并分配床位',
  'inpatient.admission.move-bed': '办理同病区换床',
  'inpatient.admission.swap-bed': '办理同病区床位互换',
  'inpatient.transfer.request': '提交住院转科申请',
  'inpatient.transfer.handover': '原病区办理转科交接',
  'inpatient.transfer.receive': '目标病区接收转科并换床',
  'inpatient.transfer.cancel': '取消住院转科申请',
  // 住院诊断与医嘱
  'inpatient.diagnosis.confirm': '正式确认住院诊断',
  'inpatient.order.issue': '正式开立住院医嘱',
  'inpatient.order.verify': '护士校对住院医嘱',
  'inpatient.order.request-stop': '医生下达住院停嘱申请',
  'inpatient.order.verify-stop': '护士校对执行住院停嘱',
  // 住院发药、给药与护理执行
  'inpatient.execution.dispense': '药房确认住院发药',
  'inpatient.execution.administer': '护士执行住院给药',
  'inpatient.execution.complete': '护士完成住院护理/健康教育执行',
  'inpatient.execution.request-prn': '护士申请临时按需（PRN）给药任务',
  // 住院检查检验与临床体征/风险评估
  'inpatient.investigation.issue': '正式开立住院检查检验申请',
  'inpatient.investigation.send': '护士校对并送检住院检查',
  'inpatient.investigation.cancel': '取消住院检查检验申请',
  'inpatient.investigation.acknowledge': '确认已阅住院检查检验正式报告',
  'inpatient.vital-signs.record': '录入住院护理生命体征记录',
  'inpatient.risk-assessment.record': '录入并保存住院专病风险评估',
  'inpatient.bedside-questionnaire.record': '录入并保存住院床旁专病问答记录',
  // 住院手术与高值耗材
  'inpatient.surgery.request': '提交住院手术通知单申请',
  'inpatient.surgery.check-preop': '护士确认术前检查核对',
  'inpatient.surgery.confirm-consent': '登记手术知情同意书签署',
  'inpatient.surgery.cancel': '取消住院手术申请',
  'inpatient.surgery.start': '开始住院手术实施',
  'inpatient.surgery.record-material': '登记术中实际高值耗材并计费',
  'inpatient.surgery.record-medication': '登记术中台内基数药并计费',
  'inpatient.surgery.correct-material': '更正术中耗材记录并冲正费用',
  'inpatient.surgery.supplement-material': '补录已完成手术漏记耗材并计费',
  'inpatient.surgery.complete': '确认手术完成并汇总结算术式/护理费',
  'inpatient.surgery.execute': '一次性确认实施手术与耗材/台内用药',
  'inpatient.surgery.convert-to-pci': '确认同台冠脉造影转行 PCI',
  'inpatient.surgery.finalize-standby': '收口备选同台 PCI 造影状态',
  'inpatient.pci-selection.confirm': '正式确认 PCI 介入选型参数与依据',
  'inpatient.material-estimate.confirm': '确认术前高值耗材选型与预留清单',
  // 住院出院、清床、病案与医保核定
  'inpatient.discharge.issue': '正式开立出院医嘱',
  'inpatient.discharge.depart': '护士办理患者实际出区',
  'inpatient.discharge.recall': '办理住院出区召回',
  'inpatient.discharge.clear': '办理住院结算后清床释放床位',
  'inpatient.discharge.settle': '确认住院出院结算封账',
  'inpatient.record.submit': '提交住院病案首页',
  'inpatient.record.review': '病案编码审核通过/退回',
  'inpatient.record.archive': '冻结归档住院病案',
  'inpatient.drg.payer.review': '医保办核定住院 DRG 分组与支付',
  // 住院费用冲正、收退款与结算后财务更正
  'inpatient.charge.reverse': '全额冲正住院费用明细',
  'inpatient.payment.confirm': '确认住院预交金/补缴收款',
  'inpatient.payment.recover': '恢复住院待确认收款',
  'inpatient.refund.confirm': '确认住院退款',
  'inpatient.refund.recover': '恢复住院待确认退款',
  'inpatient.financial.adjust': '登记住院结算后费用更正',
  'inpatient.financial.refund.confirm': '确认住院结算后原路退款',
  'inpatient.financial.refund.recover': '恢复住院结算后待确认退款',
  'inpatient.financial.payment.confirm': '确认住院结算后费用补收',
  'inpatient.financial.payment.recover': '恢复住院结算后待确认补收',
  'inpatient.financial.insurance.cancel': '冲销住院结算后医保待遇',
  'inpatient.financial.insurance.confirm': '确认住院结算后替代医保待遇',
  // 专病底座、跨源患者并档与临床事实核实
  'local-ingestion.batch.ingest': '接入本院跨系统辅检批次并执行身份隔离校验',
  'identity-quarantine.confirm-merge': '确认合并或拒认隔离区跨源患者身份',
  'evidence.patient.clinical-fact-verification.record': '医生本人采信或驳回患者、计划或闭环临床事实',
  'doctor.case.clinical-fact-verification.record': '核实或驳回门诊临床事实总账条目',
  'inpatient.clinical-fact-verification.record': '核实或驳回住院临床事实总账条目',
  'doctor.case.disease-packs.toggle': '手动切换门诊病例专病包启停状态',
  'inpatient.disease-packs.toggle': '手动切换住院患者专病包启停状态',
  'doctor.case.clinical-prompts.dismiss': '带理由忽略门诊临床提示卡或排雷项',
  'inpatient.clinical-prompts.dismiss': '带理由忽略住院临床提示卡或排雷项',
  'admin.disease-packs.enable': '按全院或科室启用专病包版本',
  'admin.disease-packs.disable': '按全院或科室停用专病包',
  'admin.deployment-policy.update': '修改部署策略（8 项外发与凭据控制）',
}

export const APPROVAL_SUMMARY_MAP: Readonly<Record<string, string>> = {
  'patient.create': '创建新的合成患者身份档案并生成唯一就诊标识。',
  'registration.create': '为选定患者按顺序发号办理门诊挂号并进入分诊待办队列。',
  'encounter.clinical-document.sign': '将当前门急诊结构化病历正式电子签名并归档。',
  'clinical-document.revise': '基于最新已签病历生成不可变修订版本并同步留痕。',
  'encounter.diagnosis.confirm': '确认主诊断与次要诊断，落库成为本次就诊正式诊断。',
  'encounter.prescription.issue': '正式签发当前草稿处方并生成待发药/收费医嘱。',
  'prescription.withdraw': '撤回尚未发药的正式处方并解除关联药房任务。',
  'encounter.medication-conclusion.confirm-none': '登记本次就诊无需开具处方药的正式用药结论。',
  'encounter.complete': '完结本次门诊接诊并锁定门诊文书与医嘱。',
  'doctor.case.bedside-questionnaire.record': '按当前版本写入门诊床旁专病问答临床事实并同步更新风险评估与事实总账。',
  'encounter.risk-assessment.record': '按当前版本写入受审计门诊专病风险评估临床观察记录（未传项保持未记录）。',
  'encounter.laboratory-request.issue': '正式开立当前草稿检验申请并冻结价目计费。',
  'laboratory-request.cancel': '取消未受理的门诊检验申请并冲减原费用。',
  'laboratory-report.acknowledge': '由接诊医生确认已阅当前版本门诊检验正式报告并记录审阅责任。',
  'laboratory-report.correct': '以管理员身份更正已签发检验正式报告并同步留痕。',
  'encounter.examination-request.issue': '正式开立当前草稿功能检查申请并冻结价目计费。',
  'examination-request.cancel': '取消未受理的功能检查申请并冲减原费用。',
  'examination-report.acknowledge': '由接诊医生确认已阅当前版本门诊功能检查报告及冻结结构化结果。',
  'examination-report.correct': '以管理员身份提交完整的更正后功能检查报告内容与原因，修订当前最新已签报告。',
  'encounter.imaging-request.issue': '正式开立当前草稿影像检查申请并冻结价目计费。',
  'imaging-request.cancel': '取消未受理的影像检查申请并冲减原费用。',
  'imaging-report.acknowledge': '由接诊医生在影像可读前提下确认已阅当前版本门诊影像正式报告。',
  'imaging-report.correct': '使用同素材另一份已核对内容修订当前影像正式报告。',
  'encounter.pathology-request.issue': '正式开立当前草稿病理会诊申请并冻结价目计费。',
  'pathology-request.cancel': '取消未受理的病理会诊申请并冲减原费用。',
  'pathology-report.acknowledge': '由接诊医生在切片可读前提下确认已阅当前版本门诊病理会诊正式报告。',
  'pathology-report.correct': '使用同切片素材另一份已核对内容修订当前病理正式报告。',
  'service.order': '正式开立本院医疗服务项目并纳入本次就诊管理。',
  'service.complete': '确认已完成已开立的医院医疗服务。',
  'inpatient.referral.issue': '为当前门诊患者向目标病区开立正式住院证。',
  'triage.record': '落库分诊分级与生命体征观察记录并移交医生候诊队列。',
  'prescription.review': '药师审核通过已缴费处方，进入待调剂发药状态。',
  'prescription.dispense': '按版本化库存批次正式发药并扣减库存。',
  'admin.laboratory-services.publish': '发布显式选定的医院检验服务目录及合成医保覆盖配置。',
  'admin.disease-packs.enable': '管理员批准后按所读修订号启用已安装版本。',
  'admin.disease-packs.disable': '管理员批准后停用所选范围，保留版本及历史。',
  'admin.deployment-policy.update': '以管理员身份修改运行时 8 项部署外发与凭据策略并记录审计日志。',
  'payment.confirm': '按已冻结预览确认单笔收费并释放关联检查。',
  'payment.recover': '按原交易与版本查询并落库未知结果的单笔收费。',
  'payment.multi-charge.confirm': '按冻结预览一次性确认多费用合并收款与逐项分配。',
  'payment.multi-charge.recover': '查询原多费用合并收款通道结果并追加确定状态。',
  'insurance.confirm': '确认已审阅医保待遇预览并更新年度/账户结算记录。',
  'insurance.cancel': '按原结算年度追加医保待遇冲销补偿记录。',
  'billing.charge.adjust': '为原费用追加带理由的财务更正记录并保留原账事实。',
  'refund.confirm': '按已审阅退款预览办理原路资金退回。',
  'refund.recover': '查询原待确认退款通道结果且不重复发起退款。',
  'inpatient.admission.register': '登记患者正式入院并按整数分入账住院预交金。',
  'inpatient.admission.receive': '病区护士接诊患者并占用指定空床。',
  'inpatient.admission.move-bed': '在同病区内将患者调整至新空床并保留床位历史。',
  'inpatient.admission.swap-bed': '原子互换同病区两位住院患者的床位占用关系。',
  'inpatient.transfer.request': '向目标病区发起正式住院转科申请。',
  'inpatient.transfer.handover': '核验停嘱、待办与手术收口后办理原病区转出交接。',
  'inpatient.transfer.receive': '目标病区接收转入患者并原子切换床位与责任科室。',
  'inpatient.transfer.cancel': '取消尚未被目标病区接收的转科申请。',
  'inpatient.diagnosis.confirm': '确认本次住院主次诊断并生成正式 FHIR Condition。',
  'inpatient.order.issue': '正式开立长期/临时/PRN 住院医嘱并触发药事与质控校验。',
  'inpatient.order.verify': '病区护士校对住院医嘱并展开待执行/待发药计划。',
  'inpatient.order.request-stop': '住院医生发起正式停嘱申请并附停嘱理由。',
  'inpatient.order.verify-stop': '病区护士校对停嘱并终止后续执行计划。',
  'inpatient.execution.dispense': '药房按住院执行单核对过敏与批次后正式发药。',
  'inpatient.execution.administer': '护士按执行单与受控给药途径正式执行住院给药。',
  'inpatient.execution.complete': '护士完成住院护理/健康教育执行并生成对应费用。',
  'inpatient.execution.request-prn': '护士按已校对 PRN 医嘱与临床理由生成按需执行任务。',
  'inpatient.investigation.issue': '开立住院检验/影像/功能检查申请并冻结住院价目。',
  'inpatient.investigation.send': '护士校对并送检住院检查以进入执行与计费链路。',
  'inpatient.investigation.cancel': '取消未送检或失败的住院检查申请。',
  'inpatient.investigation.acknowledge': '由管床医生确认已阅当前版本住院检验、功能检查或影像正式报告。',
  'inpatient.vital-signs.record': '按当前版本写入受审计住院生命体征及可选身高体重临床观察记录。',
  'inpatient.risk-assessment.record': '按当前版本写入受审计住院专病风险评估临床观察记录（未传项保持未记录）。',
  'inpatient.bedside-questionnaire.record': '按当前版本写入住院床旁专病问答临床事实并同步更新风险评估与事实总账。',
  'inpatient.surgery.request': '提交六要素住院手术通知单并投影 FHIR ServiceRequest。',
  'inpatient.surgery.check-preop': '护士确认术前安全核对事实以推进双准备门禁。',
  'inpatient.surgery.confirm-consent': '登记患者或受托人签署的一术一议知情同意书不可变快照。',
  'inpatient.surgery.cancel': '取消尚未实施的手术申请并保留审计与文书留痕。',
  'inpatient.surgery.start': '通过双准备门禁并正式开始手术实施（进入 in-progress）。',
  'inpatient.surgery.record-material': '逐笔确认术中实际使用的高值耗材并原子计费。',
  'inpatient.surgery.record-medication': '逐笔登记导管室/手术室台内基数药并原子计费。',
  'inpatient.surgery.correct-material': '引用原耗材使用记录进行更正并精确冲正对应费用。',
  'inpatient.surgery.supplement-material': '为已完成但未结算手术补录漏记耗材并计费。',
  'inpatient.surgery.complete': '按审阅指纹完成手术并汇总术式费、专科护理费及术前医嘱停续。',
  'inpatient.surgery.execute': '一次性确认实施手术、实际耗材、台内基数药并原子计费。',
  'inpatient.surgery.convert-to-pci': '确认同台造影转行 PCI（Ad-hoc PCI）并校验质控门禁。',
  'inpatient.surgery.finalize-standby': '结束 standby-pci 备选态并按策略收口预留与术前医嘱。',
  'inpatient.pci-selection.confirm': '正式确认本次住院 PCI 介入参数与客观依据。',
  'inpatient.material-estimate.confirm': '确认术前高值耗材选型、整批预留与不可变术前清单。',
  'inpatient.discharge.issue': '正式开立出院医嘱进入待出院状态并校验二级预防质控。',
  'inpatient.discharge.depart': '护士核对停嘱与在途事项后办理患者实际出区离院。',
  'inpatient.discharge.recall': '在出区未结算保留床位窗口内办理患者召回在院。',
  'inpatient.discharge.clear': '结算完成后办理清床并释放病区床位占用。',
  'inpatient.discharge.settle': '核对结算预览指纹与金额，多退少补并完成住院封账。',
  'inpatient.record.submit': '主管医生确认实际主操作并提交住院病案首页。',
  'inpatient.record.review': '病案编码员审核住院病案首页编码并通过或退回。',
  'inpatient.record.archive': '核验审核与清床结算状态后不可逆冻结归档病案。',
  'inpatient.drg.payer.review': '医保办按预览指纹正式核定 DRG 病组及支付对账结果。',
  'inpatient.charge.reverse': '关联原住院费用明细执行全额冲正并保留原账记录。',
  'inpatient.payment.confirm': '按已审阅预览确认住院预交金或出院补缴收款。',
  'inpatient.payment.recover': '查询待确认住院收款通道结果并落库唯一状态。',
  'inpatient.refund.confirm': '按已审阅预览办理住院原路退款。',
  'inpatient.refund.recover': '查询待确认住院退款通道结果且不重复发起退款。',
  'inpatient.financial.adjust': '在首次结算后追加关联原住院费用的冲减或补计记录。',
  'inpatient.financial.refund.confirm': '按已审阅预览办理住院结算后后续原路退款。',
  'inpatient.financial.refund.recover': '查询住院结算后待确认退款原尝试并落库结果。',
  'inpatient.financial.payment.confirm': '按已审阅预览确认住院结算后后续费用补收。',
  'inpatient.financial.payment.recover': '查询住院结算后待确认补收原尝试并落库结果。',
  'inpatient.financial.insurance.cancel': '在住院结算后财务更正下追加原医保待遇精确冲销补偿。',
  'inpatient.financial.insurance.confirm': '确认住院结算后替代医保待遇并按差额衔接后续收退。',
  'local-ingestion.batch.ingest': '对本院跨系统辅检批次执行完整性门禁、单位规范化与跨源患者身份隔离校验后落库。',
  'identity-quarantine.confirm-merge': '核对身份信息与出生日期后确认并档或拒认为不同患者。',
  'evidence.patient.clinical-fact-verification.record': '由具备原主体写权限的门诊或住院医生本人，按确切来源版本采信或驳回患者、计划或闭环事实；智能体不能代为采信。',
  'doctor.case.clinical-fact-verification.record': '由门诊接诊医生本人正式采信或驳回自报、可疑、冲突或外院临床事实条目。',
  'inpatient.clinical-fact-verification.record': '由住院管床医生本人正式采信或驳回自报、可疑、冲突或外院临床事实条目。',
  'doctor.case.disease-packs.toggle': '受审计手动开启、关闭或恢复当前门诊病例的专病包激活状态。',
  'inpatient.disease-packs.toggle': '受审计手动开启、关闭或恢复当前住院患者的专病包激活状态。',
  'doctor.case.clinical-prompts.dismiss': '按受控原因编码与理由忽略门诊临床提示卡或单条排雷清单项。',
  'inpatient.clinical-prompts.dismiss': '按受控原因编码与理由忽略住院临床提示卡或单条排雷清单项。',
}

export function formatApprovalTitle(op: HisOperationDefinition): string {
  return APPROVAL_TITLE_MAP[op.id] ?? `确认执行高危临床操作：${op.id}`
}

export function formatApprovalSummary(op: HisOperationDefinition): string {
  return APPROVAL_SUMMARY_MAP[op.id] ?? (op.summary.length > 96 ? `${op.summary.slice(0, 96)}…` : op.summary)
}

const TECHNICAL_ARG_KEYS = new Set([
  'encounterId',
  'encounterVersion',
  'caseId',
  'admissionId',
  'taskId',
  'taskVersion',
  'patientVersion',
  'compositionVersion',
  'expectedDraftVersion',
  'expectedConsultationVersion',
  'expectedRequestVersion',
  'expectedOrderVersion',
  'expectedExecutionVersion',
  'expectedChargeVersion',
  'expectedTransferVersion',
  'expectedRevision',
  'expectedSourcesHash',
  'expectedFingerprint',
  'expectedBalanceVersion',
  'expectedSourceVersion',
  'expectedPaymentVersion',
  'expectedRefundVersion',
  'expectedEpoch',
  'catalogVersion',
  'previewId',
  'commitToken',
  'idempotencyKey',
])

const LAB_SHORT_QUERY_EXPANSIONS: Record<string, string> = {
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

function truncateText(text: string, maxLen = 72): string {
  const clean = text.replaceAll(/\s+/g, ' ').trim()
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean
}

function formatIndicationLabel(code: unknown): string {
  const map: Record<string, string> = {
    'clinical-evaluation': '临床评估',
    'diagnostic-confirmation': '明确诊断',
    'baseline-assessment': '基线评估',
    'treatment-monitoring': '疗效与安全监测',
    'preoperative-assessment': '术前评估',
  }
  const s = typeof code === 'string' ? code : ''
  return map[s] ?? (s || '临床评估')
}

function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as JsonValue
}

function previewArgs(args: unknown): string {
  try {
    const raw = JSON.stringify(args, null, 2)
    return raw.length > 1_200 ? `${raw.slice(0, 1_200)}\n…` : raw
  } catch {
    return String(args)
  }
}

export interface HisToolsBundleOptions {
  readonly getDispatcher: () => OperationClient | undefined
  readonly getAuthContext: (conversationId: number) => EphemeralHisAuthContext | undefined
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
        refs.push(ref.trim())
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

function delegatedSessionToScopeAuth(session: DelegatedHisSessionContext): EphemeralHisAuthContext {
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
  auth: EphemeralHisAuthContext,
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
  auth: EphemeralHisAuthContext,
  operationId: string | undefined,
  rawArgs: unknown,
): void {
  if (scopeResolver !== undefined) {
    scopeResolver.assertBoundPatientScopeForOperation(auth, operationId, rawArgs)
    return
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
      if (isHardBlacklistedHisOperation(op) || isHumanOnlyNoAgentGrantOperation(op.id)) {
        throw new Error(`OPERATION_IDENTITY_NOT_ALLOWED: 操作 ${op.id} 属于硬黑名单或纯人类限定操作，禁止经由内置助手调用。`)
      }
      if (!isOperationActive(op)) {
        throw new Error(`MODULE_DISABLED: 操作 ${op.id} 所属模块 "${op.ownerModule}" 当前未启用，不可调用。`)
      }

      const delegatedSession = isBuiltinAssistantAllowedOperation(op)
        ? await options.getDelegatedSessionContext?.(conversationId)
        : undefined
      const auth = delegatedSession === undefined ? options.getAuthContext(conversationId) : undefined
      if (delegatedSession === undefined && auth === undefined) {
        throw new Error(formatAuthContextExpiredError())
      }
      const scopeAuth = delegatedSession !== undefined
        ? delegatedSessionToScopeAuth(delegatedSession)
        : auth!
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
      if (delegatedSession === undefined && auth !== undefined) {
        // 过渡期旧写路径暂沿用原会话转发（留待后续统一拆除）
        if (auth.cookie) headers.set('cookie', auth.cookie)
        if (auth.cookie && auth.practitionerRoleId) {
          headers.set(PRACTITIONER_ROLE_HEADER, auth.practitionerRoleId)
        }
        if (auth.authorization) headers.set('authorization', auth.authorization)
      }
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
        if (delegatedSession === undefined) {
          headers.set('origin', scopeAuth.origin)
        }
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

  const buildApprovalDetails = async (
    conversationId: number,
    op: HisOperationDefinition,
    rawArgs: unknown,
  ): Promise<StoredApprovalDetailItem[]> => {
    const details: StoredApprovalDetailItem[] = []
    const auth = options.getAuthContext(conversationId)
    const argsObj = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
      ? rawArgs as Record<string, unknown>
      : {}
    let liveCase: Record<string, unknown> | null = null
    if (auth?.caseId && auth.roleCode === 'outpatient-doctor') {
      try {
        const fetched = await executeHisOperation(conversationId, 'doctor.case.get', { caseId: auth.caseId })
        if (fetched && typeof fetched === 'object') liveCase = fetched as Record<string, unknown>
      } catch {
        // Non-blocking enrichment: fall back to argument fields below.
      }
    }

    const patientName = (liveCase?.patient as { name?: string } | undefined)?.name
    if (patientName) {
      details.push({ label: '患者', value: patientName, badge: '病例' })
    } else if (typeof argsObj.admissionId === 'string' && argsObj.admissionId.trim()) {
      details.push({ label: '住院单', value: truncateText(argsObj.admissionId, 48), badge: '住院' })
    }

    if (op.id === 'encounter.laboratory-request.issue') {
      const draft = (liveCase?.laboratoryRequests as {
        draft?: {
          indicationCode?: string
          laboratoryService?: { nameZh?: string }
          referenceConcept?: { nameZh?: string }
          catalogItemId?: string
        }
      } | undefined)?.draft
      const name = draft?.laboratoryService?.nameZh ?? draft?.referenceConcept?.nameZh ?? draft?.catalogItemId
      if (name) details.push({ label: '检验项目', value: name, badge: '检验' })
      if (draft?.indicationCode) details.push({ label: '指征', value: formatIndicationLabel(draft.indicationCode), badge: null })
    } else if (op.id === 'encounter.examination-request.issue') {
      const draft = (liveCase?.examinationRequests as {
        draft?: { indication?: string; service?: { name?: string } }
      } | undefined)?.draft
      if (draft?.service?.name) details.push({ label: '功能检查', value: draft.service.name, badge: '检查' })
      if (draft?.indication) details.push({ label: '检查指征', value: truncateText(draft.indication), badge: null })
    } else if (op.id === 'encounter.imaging-request.issue') {
      const draft = (liveCase?.imagingRequests as {
        draft?: { indication?: string; service?: { name?: string } }
      } | undefined)?.draft
      if (draft?.service?.name) details.push({ label: '影像检查', value: draft.service.name, badge: '影像' })
      if (draft?.indication) details.push({ label: '检查指征', value: truncateText(draft.indication), badge: null })
    } else if (op.id === 'encounter.pathology-request.issue') {
      const draft = (liveCase?.pathologyRequests as {
        draft?: { purpose?: string; service?: { name?: string } }
      } | undefined)?.draft
      if (draft?.service?.name) details.push({ label: '病理检查', value: draft.service.name, badge: '病理' })
      if (draft?.purpose) details.push({ label: '会诊目的', value: truncateText(draft.purpose), badge: null })
    } else if (op.id === 'encounter.diagnosis.confirm') {
      const entries = ((liveCase?.diagnosis as {
        draft?: { entries?: Array<{ role?: string; display?: string; nameZh?: string; code?: string; referenceConcept?: { nameZh?: string; code?: string }; catalogItemId?: string }> }
      } | undefined)?.draft?.entries) ?? []
      for (const entry of entries.slice(0, 6)) {
        const title = entry.referenceConcept?.nameZh ?? entry.display ?? entry.nameZh ?? entry.code ?? entry.catalogItemId ?? '诊断'
        const code = entry.referenceConcept?.code ?? entry.code
        details.push({
          label: entry.role === 'primary' ? '主诊断' : '次要诊断',
          value: code ? `${title}（${code}）` : title,
          badge: entry.role === 'primary' ? '主诊断' : '次诊断',
        })
      }
    } else if (op.id === 'encounter.clinical-document.sign') {
      const draftObj = (liveCase?.clinicalDocument as {
        draft?: Record<string, unknown> & { content?: Record<string, unknown> }
      } | undefined)?.draft
      const docContent = draftObj?.content ?? draftObj
      if (typeof docContent?.chiefComplaint === 'string' && docContent.chiefComplaint.trim()) {
        details.push({ label: '主诉', value: truncateText(docContent.chiefComplaint), badge: '病历' })
      }
      if (typeof docContent?.assessment === 'string' && docContent.assessment.trim()) {
        details.push({ label: '初步评估', value: truncateText(docContent.assessment), badge: null })
      }
      if (typeof docContent?.disposition === 'string' && docContent.disposition.trim()) {
        details.push({ label: '处置计划', value: truncateText(docContent.disposition), badge: null })
      }
    } else if (op.id === 'encounter.prescription.issue') {
      const items = ((liveCase?.medicationConclusion as {
        draft?: { items?: Array<{ medicationNameZh?: string; display?: string; doseText?: string; frequencyCode?: string; quantity?: number }> }
      } | undefined)?.draft?.items) ?? []
      for (const it of items.slice(0, 6)) {
        const name = it.medicationNameZh ?? it.display ?? '药品'
        const spec = [it.doseText, it.frequencyCode, it.quantity ? `×${it.quantity}` : ''].filter(Boolean).join(' ')
        details.push({ label: name, value: spec || '按草稿方案开立', badge: '处方' })
      }
    } else if (op.id === 'inpatient.order.issue') {
      const selection = argsObj.selection as Record<string, unknown> | undefined
      const duration = argsObj.duration === 'long'
        ? '长期医嘱'
        : argsObj.duration === 'temporary'
          ? '临时医嘱'
          : undefined
      const selectionKind = selection?.kind === 'medication'
        ? '药品'
        : selection?.kind === 'service'
          ? '诊疗服务'
          : undefined
      const targetId = typeof selection?.catalogItemId === 'string'
        ? selection.catalogItemId
        : typeof selection?.serviceId === 'string'
          ? selection.serviceId
          : undefined
      const qty = typeof selection?.doseQuantity === 'number'
        ? selection.doseQuantity
        : typeof selection?.quantity === 'number'
          ? selection.quantity
          : undefined
      const spec = [
        selection?.doseText,
        selection?.routeCode,
        selection?.frequencyCode,
        qty !== undefined ? `×${qty}` : '',
      ].filter(Boolean).join(' ')
      if (duration || selectionKind) {
        details.push({ label: '医嘱类型', value: [duration, selectionKind].filter(Boolean).join(' · '), badge: '医嘱' })
      }
      if (targetId) details.push({ label: '项目标识', value: truncateText(targetId, 64), badge: null })
      if (spec) details.push({ label: '用法用量', value: truncateText(spec, 64), badge: null })
      if (typeof selection?.instructions === 'string' && selection.instructions.trim()) {
        details.push({ label: '医嘱说明', value: truncateText(selection.instructions, 64), badge: null })
      }
    } else if (
      op.id === 'inpatient.order.verify'
      || op.id === 'inpatient.order.request-stop'
      || op.id === 'inpatient.order.verify-stop'
    ) {
      if (typeof argsObj.orderId === 'string') details.push({ label: '医嘱编号', value: argsObj.orderId, badge: '医嘱' })
      if (Array.isArray(argsObj.orderIds)) details.push({ label: '涉及医嘱数', value: `${argsObj.orderIds.length} 条`, badge: '医嘱' })
      if (typeof argsObj.stopReason === 'string' && argsObj.stopReason.trim()) {
        details.push({ label: '停嘱理由', value: truncateText(argsObj.stopReason, 64), badge: null })
      } else if (typeof argsObj.reason === 'string' && argsObj.reason.trim()) {
        details.push({ label: '操作理由', value: truncateText(argsObj.reason, 64), badge: null })
      }
    } else if (
      op.id === 'inpatient.execution.dispense'
      || op.id === 'inpatient.execution.administer'
      || op.id === 'inpatient.execution.complete'
      || op.id === 'inpatient.execution.request-prn'
    ) {
      const badge = op.id === 'inpatient.execution.dispense' ? '发药' : '执行'
      if (typeof argsObj.executionId === 'string') details.push({ label: '执行单', value: argsObj.executionId, badge })
      if (typeof argsObj.orderId === 'string') details.push({ label: '医嘱编号', value: argsObj.orderId, badge })
      if (Array.isArray(argsObj.lotSelections) && argsObj.lotSelections.length > 0) {
        const lotsSummary = (argsObj.lotSelections as Array<{ lotId?: string; quantity?: number }>)
          .slice(0, 4)
          .map(lot => `${lot.lotId ?? '批次'}${typeof lot.quantity === 'number' ? ` ×${lot.quantity}` : ''}`)
          .join('、')
        details.push({ label: '发药批次', value: truncateText(lotsSummary, 64), badge: null })
      }
      if (typeof argsObj.reason === 'string' && argsObj.reason.trim()) {
        details.push({ label: '执行理由', value: truncateText(argsObj.reason, 64), badge: null })
      }
      if (typeof argsObj.note === 'string' && argsObj.note.trim()) {
        details.push({ label: '备注', value: truncateText(argsObj.note, 64), badge: null })
      }
    } else if (op.id.startsWith('inpatient.surgery.') || op.id === 'inpatient.pci-selection.confirm' || op.id === 'inpatient.material-estimate.confirm') {
      if (typeof argsObj.procedureId === 'string') details.push({ label: '术式编码', value: argsObj.procedureId, badge: '手术' })
      if (typeof argsObj.requestId === 'string') details.push({ label: '手术申请', value: argsObj.requestId, badge: '手术' })
      if (typeof argsObj.surgeryType === 'string') details.push({ label: '手术类型', value: argsObj.surgeryType, badge: null })
      if (typeof argsObj.plannedFor === 'string') details.push({ label: '计划时间', value: argsObj.plannedFor, badge: null })
      if (Array.isArray(argsObj.materials)) details.push({ label: '登记耗材', value: `${argsObj.materials.length} 项`, badge: '耗材' })
      if (argsObj.material && typeof argsObj.material === 'object') {
        const mat = argsObj.material as { materialId?: string; quantity?: number }
        if (mat.materialId) {
          details.push({ label: '高值耗材', value: `${mat.materialId}${mat.quantity ? ` ×${mat.quantity}` : ''}`, badge: '耗材' })
        }
      }
      if (argsObj.medication && typeof argsObj.medication === 'object') {
        const med = argsObj.medication as { medicationId?: string; doseText?: string; quantity?: number; routeCode?: string }
        if (med.medicationId) {
          details.push({
            label: '台内用药',
            value: [med.medicationId, med.doseText, med.routeCode, med.quantity ? `×${med.quantity}` : ''].filter(Boolean).join(' '),
            badge: '用药',
          })
        }
      }
      if (typeof argsObj.reason === 'string' && argsObj.reason.trim()) {
        details.push({ label: '依据/理由', value: truncateText(argsObj.reason, 64), badge: null })
      } else if (typeof argsObj.note === 'string' && argsObj.note.trim()) {
        details.push({ label: '说明', value: truncateText(argsObj.note, 64), badge: null })
      }
    } else if (op.id === 'inpatient.charge.reverse' || op.id === 'billing.charge.adjust' || op.id === 'inpatient.financial.adjust') {
      if (typeof argsObj.chargeId === 'string') details.push({ label: '原费用单', value: argsObj.chargeId, badge: '财务' })
      if (typeof argsObj.chargeItemId === 'string') details.push({ label: '原费用项', value: argsObj.chargeItemId, badge: '财务' })
      if (typeof argsObj.direction === 'string') details.push({ label: '更正方向', value: argsObj.direction === 'decrease' ? '冲减' : '补计', badge: null })
      if (typeof argsObj.amountFen === 'number') details.push({ label: '金额', value: `¥${(argsObj.amountFen / 100).toFixed(2)}`, badge: null })
      if (typeof argsObj.reason === 'string' && argsObj.reason.trim()) {
        details.push({ label: '冲正/更正理由', value: truncateText(argsObj.reason, 64), badge: null })
      }
    } else if (op.id.startsWith('inpatient.investigation.')) {
      const sel = argsObj.selection as { kind?: string; catalogItemId?: string; serviceId?: string } | undefined
      if (sel?.kind) details.push({ label: '检查类别', value: sel.kind, badge: '住院检查' })
      const itemId = sel?.catalogItemId ?? sel?.serviceId ?? (typeof argsObj.requestId === 'string' ? argsObj.requestId : undefined)
      if (itemId) details.push({ label: '申请/项目', value: truncateText(itemId, 64), badge: null })
      if (typeof argsObj.reason === 'string' && argsObj.reason.trim()) {
        details.push({ label: '说明', value: truncateText(argsObj.reason, 64), badge: null })
      }
    } else if (op.id.startsWith('inpatient.transfer.') || op.id.startsWith('inpatient.admission.') || op.id.startsWith('inpatient.discharge.')) {
      const badge = op.id.startsWith('inpatient.transfer.') ? '转科' : op.id.startsWith('inpatient.discharge.') ? '出院' : '入院/床位'
      if (typeof argsObj.targetWardId === 'string') details.push({ label: '目标病区', value: argsObj.targetWardId, badge })
      if (typeof argsObj.wardId === 'string') details.push({ label: '住院病区', value: argsObj.wardId, badge })
      if (typeof argsObj.bedId === 'string') details.push({ label: '分配床位', value: argsObj.bedId, badge })
      if (typeof argsObj.depositFen === 'number') details.push({ label: '预交金', value: `¥${(argsObj.depositFen / 100).toFixed(2)}`, badge: '财务' })
      if (typeof argsObj.reason === 'string' && argsObj.reason.trim()) {
        details.push({ label: '原因/说明', value: truncateText(argsObj.reason, 64), badge: null })
      }
    } else if (op.id.startsWith('inpatient.record.') || op.id === 'inpatient.drg.payer.review') {
      const badge = op.id === 'inpatient.drg.payer.review' ? '医保核定' : '病案'
      if (typeof argsObj.outcome === 'string') details.push({ label: '审核结论', value: argsObj.outcome, badge })
      if (typeof argsObj.primaryProcedureExecutionId === 'string') details.push({ label: '主操作', value: argsObj.primaryProcedureExecutionId, badge })
      if (typeof argsObj.reason === 'string' && argsObj.reason.trim()) {
        details.push({ label: '备注', value: truncateText(argsObj.reason, 64), badge: null })
      }
    } else if (op.id === 'triage.record') {
      if (typeof argsObj.acuityCode === 'string') details.push({ label: '分诊级别', value: argsObj.acuityCode, badge: '分诊' })
      if (typeof argsObj.chiefComplaint === 'string') details.push({ label: '主诉', value: truncateText(argsObj.chiefComplaint, 64), badge: null })
    } else if (op.id === 'admin.laboratory-services.publish' && Array.isArray(argsObj.entries)) {
      details.push({ label: '发布批次条目', value: `${argsObj.entries.length} 项检验服务`, badge: '目录发布' })
    }

    if (details.length <= 1 && rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      for (const [k, v] of Object.entries(rawArgs as Record<string, unknown>)) {
        if (TECHNICAL_ARG_KEYS.has(k) || v === undefined || v === null) continue
        const rendered = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
          ? truncateText(String(v), 80)
          : truncateText(JSON.stringify(v), 80)
        if (rendered) details.push({ label: k, value: rendered, badge: null })
        if (details.length >= 6) break
      }
    }
    return details
  }

  // Blacklist-first: exclude hard-blacklisted auth/agent/human-only ops and disabled modules
  const exposableOps = hisOperationCatalog.filter(op => (
    !isHardBlacklistedHisOperation(op)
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
  const delegatedToolsByRole = new Map<string, ToolRegistration[]>()
  const toolNameToOp = new Map<string, HisOperationDefinition>()
  const allCatalogTools: ToolRegistration[] = []

  const nsMeta: Record<string, { desc: string; instructions: string }> = {
    clinical_case: {
      desc: '门诊/住院病例详情、病历草稿/预签/签署、完诊预览与完诊',
      instructions: '读病例用 doctor_case_get({ caseId })；病历草稿与预签预览可经 tool_search 加载后由模型直接自主调用；正式签署和完诊需由模型直接调用以弹出医生确认卡片。',
    },
    diagnostics: {
      desc: '检验、影像、功能检查、病理申请草稿与报告已阅确认',
      instructions: '检验报告数值直接包含在 doctor_case_get 返回的 laboratoryReports 中；申请草稿可自主保存，正式开立会弹出医生确认卡片。',
    },
    therapy: {
      desc: '门诊/住院诊断、处方、用药结论、分诊与住院医嘱/出院管理',
      instructions: '草稿工具可自主调用；确诊、开方、确认无需用药、住院医嘱开立/停嘱与出院办理均会触发医生确认卡片。',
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
    const schema = sanitizeJsonSchema(op.input)
    const needsApproval = requiresClinicianApproval(op)
    const toolName = hisOpToToolName(op.id)
    toolNameToOp.set(toolName, op)

    type ApprovalCheckpoint = {
      approvalId: string
      operationId: string
      args: JsonValue
    }

    const isEagerBuiltinTool = BUILTIN_ASSISTANT_EAGER_OPERATION_IDS.has(op.id)
    const tool = defineTool<typeof schema, JsonValue, ApprovalCheckpoint>({
      name: toolName,
      description: needsApproval
        ? `[${op.mode}/需医生确认] ${op.summary}`
        : `[${op.mode}/${op.risk}] ${op.summary}`,
      parameters: schema,
      structuredOutputSchema: { type: 'object' },
      ...(isEagerBuiltinTool ? {} : { deferred: true as const }),
      callers: isHisOperationCallableFromCodeExecution(op) ? ['model', 'tools'] : ['model'],
      replay: op.risk === 'read' ? 'safe' : 'unsafe',
      execute: async (rawArgs, api: ToolExecutionApi<JsonValue, ApprovalCheckpoint>, context) => {
        if (!isOperationActive(op)) {
          return {
            isError: true,
            output: [{
              type: 'text',
              text: `MODULE_DISABLED: 操作 ${op.id} 所属模块 "${op.ownerModule}" 当前未启用，不可调用。`,
            }],
          }
        }
        const delegatedSession = isBuiltinAssistantAllowedOperation(op)
          ? await options.getDelegatedSessionContext?.(api.conversationId)
          : undefined
        const scopeAuth = delegatedSession !== undefined
          ? delegatedSessionToScopeAuth(delegatedSession)
          : options.getAuthContext(api.conversationId)
        if (scopeAuth !== undefined) {
          try {
            assertBoundPatientScope(options.scopeResolver, scopeAuth, op.id, rawArgs)
          } catch (error) {
            const errText = error instanceof Error ? error.message : String(error)
            const watchdogHint = options.devReflection?.recordToolOutcome(api.conversationId, op.id, false, errText)
            return {
              isError: true,
              output: [{ type: 'text', text: watchdogHint ? `${errText}\n${watchdogHint}` : errText }],
            }
          }
        }
        if (needsApproval) {
          if (api.wake === undefined) {
            // Park until the clinician explicitly approves or rejects in the sidebar!
            const approvalId = `appr-${randomUUID().slice(0, 12)}`
            const nowMs = api.now()
            const expiresAtMs = nowMs + APPROVAL_TIMEOUT_MS
            const approvalDetails = await buildApprovalDetails(api.conversationId, op, rawArgs)
            const approvalRecord: StoredPendingApproval = {
              approvalId,
              taskId: api.taskId,
              callId: api.callId,
              operationId: op.id,
              toolName,
              title: formatApprovalTitle(op),
              summary: formatApprovalSummary(op),
              risk: op.risk === 'high-risk-write' ? 'high-risk-write' : 'write',
              details: approvalDetails,
              argumentsPreview: previewArgs(rawArgs),
              createdAt: new Date(nowMs).toISOString(),
              expiresAt: new Date(expiresAtMs).toISOString(),
            }
            await api.commit(async (tx) => {
              const doc = await tx.doc(ClinMeshPendingApprovalsDoc, api.conversationId)
              doc.items = [...doc.items.filter(i => i.approvalId !== approvalId), approvalRecord]
            }, context)
            options.devReflection?.recordApprovalParked(api.conversationId, op.id)

            const park: ToolPark<ApprovalCheckpoint> = {
              kind: 'sleep',
              signals: [ClinicianApprovalSignal.key(approvalId)],
              until: expiresAtMs,
              checkpoint: {
                approvalId,
                operationId: op.id,
                args: toJsonValue(rawArgs),
              },
            }
            return park
          }

          // Woken from park: clear pending card and inspect clinician decision
          const checkpoint = api.checkpoint
          const approvalId = checkpoint?.approvalId ?? ''
          if (approvalId) {
            await api.commit(async (tx) => {
              const doc = await tx.doc(ClinMeshPendingApprovalsDoc, api.conversationId)
              doc.items = doc.items.filter(i => i.approvalId !== approvalId)
            }, context)
          }

          const signalState = approvalId
            ? await api.readSignal(ClinicianApprovalSignal, approvalId, context)
            : undefined

          if (signalState === undefined || signalState.kind === 'expired') {
            const payload = {
              approved: false,
              reason: 'DOCTOR_APPROVAL_TIMEOUT',
              message: `医生确认已超时（${formatApprovalTitle(op)}），未执行任何写入。请询问医生是否需要重新发起确认。`,
            }
            return {
              isError: true,
              output: [{ type: 'text', text: JSON.stringify(payload) }],
              structuredOutput: payload,
            }
          }

          if (!signalState.value.approved) {
            const payload = {
              approved: false,
              reason: signalState.value.reason ?? 'DOCTOR_REJECTED',
              message: `医生已拒绝执行「${formatApprovalTitle(op)}」${signalState.value.reason ? `（备注：${signalState.value.reason}）` : ''}。严禁擅自重试或绕过，请等待医生新指令。`,
            }
            return {
              isError: true,
              output: [{ type: 'text', text: JSON.stringify(payload) }],
              structuredOutput: payload,
            }
          }
        }

        // Execute real HIS operation through in-process Hono app (full RBAC + Zod + FHIR + Audit)
        try {
          const approvalId = needsApproval ? api.checkpoint?.approvalId : undefined
          const idempotencyKey = op.requirements.idempotency === 'required'
            ? deriveDeterministicIdempotencyKey({
                operationId: op.id,
                conversationId: api.conversationId,
                taskId: api.taskId,
                ...(approvalId ? { approvalId } : {}),
                callId: api.callId,
                canonicalInputHash: canonicalIdempotencyInputHash(rawArgs ?? {}),
              })
            : undefined
          const raw = await executeHisOperation(
            api.conversationId,
            op.id,
            rawArgs,
            idempotencyKey === undefined ? undefined : { idempotencyKey },
          )
          const compact = compactHisOperationOutput(op.id, raw)
          const structured = (compact !== null && typeof compact === 'object' && !Array.isArray(compact))
            ? toJsonValue(compact)
            : toJsonValue({ value: compact })
          return {
            output: [{ type: 'text', text: JSON.stringify(structured) }],
            structuredOutput: structured,
          }
        } catch (error) {
          const errText = error instanceof Error ? error.message : String(error)
          return {
            isError: true,
            output: [{ type: 'text', text: errText }],
          }
        }
      },
      cancel: async (_args, api, context) => {
        const approvalId = api.checkpoint?.approvalId
        if (!approvalId) return
        await api.commit(async (tx) => {
          const doc = await tx.doc(ClinMeshPendingApprovalsDoc, api.conversationId)
          doc.items = doc.items.filter(i => i.approvalId !== approvalId)
        }, context).catch(() => undefined)
      },
    })

    buckets[domain]!.push(tool)
    allCatalogTools.push(tool)
    const isDelegatedProjected = isBuiltinAssistantAllowedOperation(op)
    for (const role of op.roles) {
      const list = toolsByRole.get(role) ?? []
      list.push(tool)
      toolsByRole.set(role, list)
      if (isDelegatedProjected) {
        const delegatedList = delegatedToolsByRole.get(role) ?? []
        delegatedList.push(tool)
        delegatedToolsByRole.set(role, delegatedList)
      }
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
        const auth = delegated !== undefined ? delegatedSessionToScopeAuth(delegated) : options.getAuthContext(api.conversationId)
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
        const auth = delegated !== undefined ? delegatedSessionToScopeAuth(delegated) : options.getAuthContext(api.conversationId)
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
        const auth = delegated !== undefined ? delegatedSessionToScopeAuth(delegated) : options.getAuthContext(api.conversationId)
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
        const auth = options.getAuthContext(api.conversationId)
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
        const auth = options.getAuthContext(api.conversationId)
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
      name: 'macro_consultation_ask',
      description: '【门诊问诊快捷宏】一步向当前合成患者发送问诊问题并直接获取患者回复。内部自动读取最新 encounterVersion、consultation.version 与 taskVersion，严禁手动循环试探版本号。',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: '要向患者提出的问题（可一次性合并 2-4 个关键追问）' },
          caseId: { type: 'string', description: '可选，默认使用当前绑定病例' },
          encounterId: { type: 'string', description: '可选，默认使用当前绑定接诊' },
        },
        required: ['message'],
        additionalProperties: false,
      },
      callers: ['model'],
      replay: 'unsafe',
      execute: async (raw, api) => {
        const auth = options.getAuthContext(api.conversationId)
        if (auth === undefined) return authExpiredToolResult()
        const args = (raw ?? {}) as { message?: string; caseId?: string; encounterId?: string }
        try {
          assertBoundPatientScope(options.scopeResolver, auth, undefined, args)
        } catch (error) {
          return { isError: true, output: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
        }
        const caseId = args.caseId ?? auth.caseId
        const message = args.message?.trim() ?? ''
        if (!caseId || !message) {
          return { isError: true, output: [{ type: 'text', text: '缺少 caseId 或提问内容 message。' }] }
        }
        try {
          const rawCase = await executeHisOperation(api.conversationId, 'doctor.case.get', { caseId }) as {
            encounter?: { id?: string; versionId?: string }
            taskId?: string
            taskVersion?: string
            consultation?: { version?: number; turns?: Array<{ kind?: string; speaker?: string; messageText?: string }> }
          }
          const encounterId = args.encounterId ?? rawCase.encounter?.id ?? auth.encounterId
          const encounterVersion = rawCase.encounter?.versionId
          const taskId = rawCase.taskId
          const taskVersion = rawCase.taskVersion
          const consultationVersion = rawCase.consultation?.version
          if (!encounterId || !encounterVersion || !taskId || !taskVersion || typeof consultationVersion !== 'number') {
            return {
              isError: true,
              output: [{ type: 'text', text: '当前病例未处于可问诊状态或缺少问诊版本号，请确认已接诊。' }],
            }
          }

          // If previous doctor question is still unanswered, retry its patient reply first
          const turns = rawCase.consultation?.turns ?? []
          const lastText = [...turns].reverse().find(t => t.kind === 'text')
          if (lastText?.speaker === 'doctor') {
            await executeHisOperation(
              api.conversationId,
              'encounter.consultation.reply.retry',
              {
                encounterId,
                expectedConsultationVersion: consultationVersion,
              },
              {
                idempotencyKey: deriveDeterministicIdempotencyKey({
                  operationId: 'encounter.consultation.reply.retry',
                  conversationId: api.conversationId,
                  taskId: api.taskId,
                  callId: api.callId,
                  stepKey: 'retry-pending-reply',
                  canonicalInputHash: canonicalIdempotencyInputHash({ encounterId }),
                }),
              },
            )
            const refreshed = await executeHisOperation(api.conversationId, 'doctor.case.get', { caseId }) as typeof rawCase
            const nextConsultVersion = refreshed.consultation?.version ?? consultationVersion
            const askRes = await executeHisOperation(
              api.conversationId,
              'encounter.consultation.ask',
              {
                encounterId,
                encounterVersion: refreshed.encounter?.versionId ?? encounterVersion,
                expectedConsultationVersion: nextConsultVersion,
                taskId: refreshed.taskId ?? taskId,
                taskVersion: refreshed.taskVersion ?? taskVersion,
                message,
              },
              {
                idempotencyKey: deriveDeterministicIdempotencyKey({
                  operationId: 'encounter.consultation.ask',
                  conversationId: api.conversationId,
                  taskId: api.taskId,
                  callId: api.callId,
                  stepKey: 'ask-after-retry',
                  canonicalInputHash: canonicalIdempotencyInputHash({ encounterId, message }),
                }),
              },
            ) as { data?: { consultationVersion?: number; patientTurn?: { messageText?: string }; doctorTurn?: { messageText?: string } } }
            return {
              output: [{
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  consultationVersion: askRes.data?.consultationVersion,
                  doctorMessage: askRes.data?.doctorTurn?.messageText ?? message,
                  patientReply: askRes.data?.patientTurn?.messageText ?? null,
                }),
              }],
            }
          }

          const askRes = await executeHisOperation(
            api.conversationId,
            'encounter.consultation.ask',
            {
              encounterId,
              encounterVersion,
              expectedConsultationVersion: consultationVersion,
              taskId,
              taskVersion,
              message,
            },
            {
              idempotencyKey: deriveDeterministicIdempotencyKey({
                operationId: 'encounter.consultation.ask',
                conversationId: api.conversationId,
                taskId: api.taskId,
                callId: api.callId,
                stepKey: 'ask',
                canonicalInputHash: canonicalIdempotencyInputHash({ encounterId, message }),
              }),
            },
          ) as { data?: { consultationVersion?: number; patientTurn?: { messageText?: string }; doctorTurn?: { messageText?: string } } }

          return {
            output: [{
              type: 'text',
              text: JSON.stringify({
                ok: true,
                consultationVersion: askRes.data?.consultationVersion,
                doctorMessage: askRes.data?.doctorTurn?.messageText ?? message,
                patientReply: askRes.data?.patientTurn?.messageText ?? null,
              }),
            }],
          }
        } catch (error) {
          return { isError: true, output: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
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
        const auth = options.getAuthContext(api.conversationId)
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
    (() => {
      type BatchConfirmInput = {
        title?: string
        caseId?: string
        encounterId?: string
        signClinicalDocument?: boolean
        confirmDiagnosis?: boolean
        laboratoryRequests?: Array<{ catalogItemId: string; serviceName: string; indicationCode?: string }>
        examinationRequests?: Array<{ serviceId: string; serviceName: string; indication: string }>
        imagingRequests?: Array<{ serviceId: string; serviceName: string; indication: string }>
        pathologyRequests?: Array<{ serviceId: string; serviceName: string; purpose: string; sourceProcedureReference: string }>
        issuePrescription?: boolean
        confirmNoMedicationReason?: string
        completeEncounter?: boolean
      }
      type BatchCheckpoint = { approvalId: string; args: JsonValue }
      const batchParams = {
        type: 'object',
        properties: {
          title: { type: 'string', description: '确认卡片标题（如“批量开立胸痛检验与心电图”）' },
          caseId: { type: 'string' },
          encounterId: { type: 'string' },
          signClinicalDocument: { type: 'boolean', description: '正式签署当前已保存的结构化病历草稿（若已签署则自动跳过）' },
          confirmDiagnosis: { type: 'boolean', description: '正式确认当前已保存的诊断草稿（若已确认则自动跳过）' },
          laboratoryRequests: {
            type: 'array',
            description: '批量开立检验申请列表（后端按顺序自动存草稿并签发，只需医生一次确认）',
            items: {
              type: 'object',
              properties: {
                catalogItemId: { type: 'string' },
                serviceName: { type: 'string', description: '中文项目名称（用于确认卡片清晰展示）' },
                indicationCode: { type: 'string', description: '默认 clinical-evaluation' },
              },
              required: ['catalogItemId', 'serviceName'],
            },
          },
          examinationRequests: {
            type: 'array',
            description: '批量开立功能检查列表（如心电图 ECG-12、心脏超声 TTE）',
            items: {
              type: 'object',
              properties: {
                serviceId: { type: 'string' },
                serviceName: { type: 'string' },
                indication: { type: 'string' },
              },
              required: ['serviceId', 'serviceName', 'indication'],
            },
          },
          imagingRequests: {
            type: 'array',
            description: '批量开立影像检查列表（如胸片、CT、MRI）',
            items: {
              type: 'object',
              properties: {
                serviceId: { type: 'string' },
                serviceName: { type: 'string' },
                indication: { type: 'string' },
              },
              required: ['serviceId', 'serviceName', 'indication'],
            },
          },
          pathologyRequests: {
            type: 'array',
            description: '批量开立病理会诊列表',
            items: {
              type: 'object',
              properties: {
                serviceId: { type: 'string' },
                serviceName: { type: 'string' },
                purpose: { type: 'string' },
                sourceProcedureReference: { type: 'string' },
              },
              required: ['serviceId', 'serviceName', 'purpose', 'sourceProcedureReference'],
            },
          },
          issuePrescription: { type: 'boolean', description: '正式签发当前已保存的处方草稿' },
          confirmNoMedicationReason: { type: 'string', description: '若本次无需用药，填写理由以一并登记无需用药结论' },
          completeEncounter: { type: 'boolean', description: '在所有前置步骤完成后一并办理完诊' },
        },
        additionalProperties: false,
      }

      return defineTool<typeof batchParams, JsonValue, BatchCheckpoint>({
        name: 'batch_confirm_clinical_orders',
        description: '【统一批量确认提交（1 张卡片一次确认）】将多项高危正式提交（签署病历、确认诊断、多项检验、功能检查、影像、病理、处方签发、完诊）合并为 1 张可读清单由医生一键确认后由后端自动刷新版本顺序执行，彻底避免逐项弹窗打扰医生。',
        parameters: batchParams,
        callers: ['model'],
        replay: 'unsafe',
        execute: async (raw, api: ToolExecutionApi<JsonValue, BatchCheckpoint>, context) => {
          const input = (raw ?? {}) as BatchConfirmInput

          if (api.wake === undefined) {
            const auth = options.getAuthContext(api.conversationId)
            if (auth === undefined) return authExpiredToolResult()
            try {
              assertBoundPatientScope(options.scopeResolver, auth, undefined, input)
            } catch (error) {
              return {
                isError: true,
                output: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
              }
            }
            const caseId = input.caseId ?? auth.caseId
            if (!caseId) {
              return { isError: true, output: [{ type: 'text', text: '缺少 caseId。' }] }
            }
            const details: StoredApprovalDetailItem[] = []
            let liveCase: Record<string, unknown> | null = null
            try {
              const fetched = await executeHisOperation(api.conversationId, 'doctor.case.get', { caseId })
              if (fetched && typeof fetched === 'object') liveCase = fetched as Record<string, unknown>
            } catch {
              // continue with explicit names
            }

            if (input.signClinicalDocument) {
              const draftObj = (liveCase?.clinicalDocument as {
                draft?: { chiefComplaint?: string; content?: { chiefComplaint?: string } }
              } | undefined)?.draft
              const cc = draftObj?.chiefComplaint ?? draftObj?.content?.chiefComplaint
              details.push({
                label: '正式签署门诊病历',
                value: cc ? `主诉：${truncateText(cc, 48)}` : '按当前病历草稿电子签名',
                badge: '病历',
              })
            }
            if (input.confirmDiagnosis) {
              const entries = ((liveCase?.diagnosis as { draft?: { entries?: Array<{ display?: string; nameZh?: string; code?: string; referenceConcept?: { nameZh?: string; code?: string }; catalogItemId?: string }> } } | undefined)?.draft?.entries) ?? []
              const summary = entries.length > 0
                ? entries.map(e => {
                    const name = e.referenceConcept?.nameZh ?? e.display ?? e.nameZh ?? e.catalogItemId
                    const code = e.referenceConcept?.code ?? e.code
                    return `${name}${code ? `(${code})` : ''}`
                  }).join('、')
                : '按当前诊断草稿确认'
              details.push({ label: '正式确认临床诊断', value: truncateText(summary, 72), badge: '诊断' })
            }
            for (const exam of input.examinationRequests ?? []) {
              details.push({ label: exam.serviceName, value: truncateText(exam.indication, 56), badge: '功能检查' })
            }
            for (const img of input.imagingRequests ?? []) {
              details.push({ label: img.serviceName, value: truncateText(img.indication, 56), badge: '影像' })
            }
            for (const lab of input.laboratoryRequests ?? []) {
              details.push({
                label: lab.serviceName,
                value: formatIndicationLabel(lab.indicationCode ?? 'clinical-evaluation'),
                badge: '检验',
              })
            }
            for (const path of input.pathologyRequests ?? []) {
              details.push({ label: path.serviceName, value: truncateText(path.purpose, 56), badge: '病理' })
            }
            if (input.issuePrescription) {
              const items = ((liveCase?.medicationConclusion as { draft?: { items?: Array<{ medicationNameZh?: string; display?: string }> } } | undefined)?.draft?.items) ?? []
              details.push({
                label: '正式签发门诊处方',
                value: items.length > 0 ? items.map(i => i.medicationNameZh ?? i.display).join('、') : '按当前处方草稿签发',
                badge: '处方',
              })
            }
            if (input.confirmNoMedicationReason) {
              details.push({ label: '确认无需用药', value: truncateText(input.confirmNoMedicationReason, 60), badge: '用药结论' })
            }
            if (input.completeEncounter) {
              details.push({ label: '正式完诊', value: '完成本次门诊接诊并锁定文书', badge: '完诊' })
            }

            if (details.length === 0) {
              return { isError: true, output: [{ type: 'text', text: 'batch_confirm_clinical_orders 未指定任何待确认操作。' }] }
            }

            const approvalId = `appr-${randomUUID().slice(0, 12)}`
            const nowMs = api.now()
            const expiresAtMs = nowMs + APPROVAL_TIMEOUT_MS
            const approvalRecord: StoredPendingApproval = {
              approvalId,
              taskId: api.taskId,
              callId: api.callId,
              operationId: 'batch.clinical-orders.confirm',
              toolName: 'batch_confirm_clinical_orders',
              title: input.title?.trim() || `批量确认临床提交（共 ${details.length} 项）`,
              summary: `以下 ${details.length} 项临床操作已准备就绪，确认后将按临床门禁顺序一次性自动落库。`,
              risk: 'high-risk-write',
              details,
              argumentsPreview: previewArgs(input),
              createdAt: new Date(nowMs).toISOString(),
              expiresAt: new Date(expiresAtMs).toISOString(),
            }

            await api.commit(async (tx) => {
              const doc = await tx.doc(ClinMeshPendingApprovalsDoc, api.conversationId)
              doc.items = [...doc.items.filter(i => i.approvalId !== approvalId), approvalRecord]
            }, context)
            options.devReflection?.recordApprovalParked(api.conversationId, 'batch.clinical-orders.confirm')

            return {
              kind: 'sleep',
              signals: [ClinicianApprovalSignal.key(approvalId)],
              until: expiresAtMs,
              checkpoint: { approvalId, args: toJsonValue(input) },
            }
          }

          const approvalId = api.checkpoint?.approvalId ?? ''
          if (approvalId) {
            const approvalsSnap = await api.snapshot(ClinMeshPendingApprovalsDoc, api.conversationId, context)
            await api.commit(async (tx) => {
              const doc = await tx.doc(ClinMeshPendingApprovalsDoc, api.conversationId)
              doc.items = doc.items.filter(i => i.approvalId !== approvalId)
            }, context)
            const priorBatch = approvalsSnap?.completedBatches?.[approvalId]
            if (priorBatch !== undefined) {
              let parsedPrior: JsonValue | undefined
              try {
                parsedPrior = toJsonValue(JSON.parse(priorBatch.text))
              } catch {
                parsedPrior = undefined
              }
              return {
                isError: priorBatch.isError,
                output: [{ type: 'text', text: priorBatch.text }],
                ...(parsedPrior === undefined ? {} : { structuredOutput: parsedPrior }),
              }
            }
          }

          const signalState = approvalId
            ? await api.readSignal(ClinicianApprovalSignal, approvalId, context)
            : undefined

          if (signalState === undefined || signalState.kind === 'expired') {
            return {
              isError: true,
              output: [{ type: 'text', text: JSON.stringify({ approved: false, reason: 'DOCTOR_APPROVAL_TIMEOUT', message: '批量确认已超时，未执行任何提交。' }) }],
            }
          }

          if (!signalState.value.approved) {
            return {
              isError: true,
              output: [{ type: 'text', text: JSON.stringify({ approved: false, reason: signalState.value.reason ?? 'DOCTOR_REJECTED', message: '医生已拒绝本次批量提交，未执行任何写入。请按医生新指令调整方案。' }) }],
            }
          }

          const auth = options.getAuthContext(api.conversationId)
          if (auth === undefined) return authExpiredToolResult()
          try {
            assertBoundPatientScope(options.scopeResolver, auth, undefined, input)
          } catch (error) {
            return {
              isError: true,
              output: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
            }
          }
          const caseId = input.caseId ?? auth.caseId
          if (!caseId) {
            return { isError: true, output: [{ type: 'text', text: '缺少 caseId。' }] }
          }

          // Clinician approved ONCE -> execute every item in clinical gate order with fresh versions
          // and deterministic per-step idempotency keys derived from approvalId/callId + stepKey.
          const stepIdempotency = (operationId: string, stepKey: string): ExecuteHisOperationOptions => ({
            idempotencyKey: deriveDeterministicIdempotencyKey({
              operationId,
              conversationId: api.conversationId,
              taskId: api.taskId,
              ...(approvalId ? { approvalId } : { callId: api.callId }),
              stepKey,
            }),
          })

          const readFresh = async () => executeHisOperation(api.conversationId, 'doctor.case.get', { caseId }) as Promise<{
            encounter: { id: string; versionId: string }
            clinicalDocument?: { draft?: { version?: number }; signed?: unknown[] }
            diagnosis?: { draftVersion?: number; confirmation?: unknown }
            laboratoryRequests?: { draftVersion?: number }
            examinationRequests?: { draftVersion?: number }
            imagingRequests?: { draftVersion?: number }
            pathologyRequests?: { draftVersion?: number }
            medicationConclusion?: { draftVersion?: number }
          }>

          const receipt: Array<{ step: string; ok: boolean; skipped?: boolean; detail?: string; error?: string }> = []

          // 1. Sign clinical document first (unlocks outpatient order gate!)
          if (input.signClinicalDocument) {
            try {
              const fresh = await readFresh()
              const alreadySigned = (fresh.clinicalDocument?.signed?.length ?? 0) > 0
              if (alreadySigned) {
                receipt.push({ step: '签署门诊病历', ok: true, detail: '病历已签署，自动跳过' })
              } else {
                const draftVersion = fresh.clinicalDocument?.draft?.version ?? 1
                const preview = await executeHisOperation(
                  api.conversationId,
                  'encounter.clinical-document.sign.preview',
                  {
                    encounterId: fresh.encounter.id,
                    encounterVersion: fresh.encounter.versionId,
                    expectedDraftVersion: draftVersion,
                  },
                  stepIdempotency('encounter.clinical-document.sign.preview', 'step-1-doc-preview'),
                ) as { data?: { previewId?: string; commitToken?: string } }
                const fresh2 = await readFresh()
                await executeHisOperation(
                  api.conversationId,
                  'encounter.clinical-document.sign',
                  {
                    encounterId: fresh2.encounter.id,
                    encounterVersion: fresh2.encounter.versionId,
                    previewId: preview.data?.previewId ?? '',
                    commitToken: preview.data?.commitToken ?? '',
                  },
                  stepIdempotency('encounter.clinical-document.sign', 'step-1-doc-sign'),
                )
                receipt.push({ step: '签署门诊病历', ok: true, detail: '已正式电子签名' })
              }
            } catch (err) {
              receipt.push({ step: '签署门诊病历', ok: false, error: err instanceof Error ? err.message : String(err) })
            }
          }

          // 2. Confirm diagnosis
          if (input.confirmDiagnosis) {
            try {
              const fresh = await readFresh()
              if (fresh.diagnosis?.confirmation) {
                receipt.push({ step: '确认临床诊断', ok: true, detail: '诊断已确认，自动跳过' })
              } else {
                await executeHisOperation(
                  api.conversationId,
                  'encounter.diagnosis.confirm',
                  {
                    encounterId: fresh.encounter.id,
                    encounterVersion: fresh.encounter.versionId,
                    expectedDraftVersion: fresh.diagnosis?.draftVersion ?? 1,
                  },
                  stepIdempotency('encounter.diagnosis.confirm', 'step-2-diagnosis-confirm'),
                )
                receipt.push({ step: '确认临床诊断', ok: true, detail: '已确认落库' })
              }
            } catch (err) {
              receipt.push({ step: '确认临床诊断', ok: false, error: err instanceof Error ? err.message : String(err) })
            }
          }

          // 3. Issue examination requests (ECG / TTE)
          for (const [index, exam] of (input.examinationRequests ?? []).entries()) {
            try {
              const fresh = await readFresh()
              const saved = await executeHisOperation(
                api.conversationId,
                'encounter.examination-request.draft.set',
                {
                  encounterId: fresh.encounter.id,
                  encounterVersion: fresh.encounter.versionId,
                  expectedDraftVersion: fresh.examinationRequests?.draftVersion ?? 0,
                  serviceId: exam.serviceId,
                  indication: exam.indication,
                },
                stepIdempotency('encounter.examination-request.draft.set', `step-3-exam-${index}-draft`),
              ) as { data?: { draftVersion?: number } }
              const freshAfterDraft = await readFresh()
              await executeHisOperation(
                api.conversationId,
                'encounter.examination-request.issue',
                {
                  encounterId: freshAfterDraft.encounter.id,
                  encounterVersion: freshAfterDraft.encounter.versionId,
                  expectedDraftVersion: saved.data?.draftVersion ?? freshAfterDraft.examinationRequests?.draftVersion ?? 1,
                },
                stepIdempotency('encounter.examination-request.issue', `step-3-exam-${index}-issue`),
              )
              receipt.push({ step: `功能检查：${exam.serviceName}`, ok: true, detail: '已开立' })
            } catch (err) {
              receipt.push({ step: `功能检查：${exam.serviceName}`, ok: false, error: err instanceof Error ? err.message : String(err) })
            }
          }

          // 4. Issue imaging requests
          for (const [index, img] of (input.imagingRequests ?? []).entries()) {
            try {
              const fresh = await readFresh()
              const saved = await executeHisOperation(
                api.conversationId,
                'encounter.imaging-request.draft.set',
                {
                  encounterId: fresh.encounter.id,
                  encounterVersion: fresh.encounter.versionId,
                  expectedDraftVersion: fresh.imagingRequests?.draftVersion ?? 0,
                  serviceId: img.serviceId,
                  indication: img.indication,
                },
                stepIdempotency('encounter.imaging-request.draft.set', `step-4-img-${index}-draft`),
              ) as { data?: { draftVersion?: number } }
              const freshAfterDraft = await readFresh()
              await executeHisOperation(
                api.conversationId,
                'encounter.imaging-request.issue',
                {
                  encounterId: freshAfterDraft.encounter.id,
                  encounterVersion: freshAfterDraft.encounter.versionId,
                  expectedDraftVersion: saved.data?.draftVersion ?? freshAfterDraft.imagingRequests?.draftVersion ?? 1,
                },
                stepIdempotency('encounter.imaging-request.issue', `step-4-img-${index}-issue`),
              )
              receipt.push({ step: `影像检查：${img.serviceName}`, ok: true, detail: '已开立' })
            } catch (err) {
              receipt.push({ step: `影像检查：${img.serviceName}`, ok: false, error: err instanceof Error ? err.message : String(err) })
            }
          }

          // 5. Issue laboratory requests sequentially with fresh draftVersion each time
          for (const [index, lab] of (input.laboratoryRequests ?? []).entries()) {
            try {
              const fresh = await readFresh()
              const saved = await executeHisOperation(
                api.conversationId,
                'encounter.laboratory-request.draft.set',
                {
                  encounterId: fresh.encounter.id,
                  encounterVersion: fresh.encounter.versionId,
                  expectedDraftVersion: fresh.laboratoryRequests?.draftVersion ?? 0,
                  catalogItemId: lab.catalogItemId,
                  indicationCode: lab.indicationCode ?? 'clinical-evaluation',
                },
                stepIdempotency('encounter.laboratory-request.draft.set', `step-5-lab-${index}-draft`),
              ) as { data?: { draftVersion?: number } }
              const freshAfterDraft = await readFresh()
              await executeHisOperation(
                api.conversationId,
                'encounter.laboratory-request.issue',
                {
                  encounterId: freshAfterDraft.encounter.id,
                  encounterVersion: freshAfterDraft.encounter.versionId,
                  expectedDraftVersion: saved.data?.draftVersion ?? freshAfterDraft.laboratoryRequests?.draftVersion ?? 1,
                },
                stepIdempotency('encounter.laboratory-request.issue', `step-5-lab-${index}-issue`),
              )
              receipt.push({ step: `检验：${lab.serviceName}`, ok: true, detail: '已开立' })
            } catch (err) {
              receipt.push({ step: `检验：${lab.serviceName}`, ok: false, error: err instanceof Error ? err.message : String(err) })
            }
          }

          // 6. Issue pathology requests
          for (const [index, path] of (input.pathologyRequests ?? []).entries()) {
            try {
              const fresh = await readFresh()
              const saved = await executeHisOperation(
                api.conversationId,
                'encounter.pathology-request.draft.set',
                {
                  encounterId: fresh.encounter.id,
                  encounterVersion: fresh.encounter.versionId,
                  expectedDraftVersion: fresh.pathologyRequests?.draftVersion ?? 0,
                  serviceId: path.serviceId,
                  purpose: path.purpose,
                  sourceProcedureReference: path.sourceProcedureReference,
                },
                stepIdempotency('encounter.pathology-request.draft.set', `step-6-path-${index}-draft`),
              ) as { data?: { draftVersion?: number } }
              const freshAfterDraft = await readFresh()
              await executeHisOperation(
                api.conversationId,
                'encounter.pathology-request.issue',
                {
                  encounterId: freshAfterDraft.encounter.id,
                  encounterVersion: freshAfterDraft.encounter.versionId,
                  expectedDraftVersion: saved.data?.draftVersion ?? freshAfterDraft.pathologyRequests?.draftVersion ?? 1,
                },
                stepIdempotency('encounter.pathology-request.issue', `step-6-path-${index}-issue`),
              )
              receipt.push({ step: `病理：${path.serviceName}`, ok: true, detail: '已开立' })
            } catch (err) {
              receipt.push({ step: `病理：${path.serviceName}`, ok: false, error: err instanceof Error ? err.message : String(err) })
            }
          }

          // 7. Prescription or no-medication conclusion
          if (input.issuePrescription) {
            try {
              const fresh = await readFresh()
              await executeHisOperation(
                api.conversationId,
                'encounter.prescription.issue',
                {
                  encounterId: fresh.encounter.id,
                  encounterVersion: fresh.encounter.versionId,
                  expectedDraftVersion: fresh.medicationConclusion?.draftVersion ?? 1,
                },
                stepIdempotency('encounter.prescription.issue', 'step-7-rx-issue'),
              )
              receipt.push({ step: '签发门诊处方', ok: true, detail: '已签发' })
            } catch (err) {
              receipt.push({ step: '签发门诊处方', ok: false, error: err instanceof Error ? err.message : String(err) })
            }
          } else if (input.confirmNoMedicationReason) {
            try {
              const fresh = await readFresh()
              await executeHisOperation(
                api.conversationId,
                'encounter.medication-conclusion.confirm-none',
                {
                  encounterId: fresh.encounter.id,
                  encounterVersion: fresh.encounter.versionId,
                  expectedDraftVersion: fresh.medicationConclusion?.draftVersion ?? 0,
                  reason: input.confirmNoMedicationReason,
                },
                stepIdempotency('encounter.medication-conclusion.confirm-none', 'step-7-no-med'),
              )
              receipt.push({ step: '确认无需用药结论', ok: true, detail: '已确认' })
            } catch (err) {
              receipt.push({ step: '确认无需用药结论', ok: false, error: err instanceof Error ? err.message : String(err) })
            }
          }

          // 8. Complete encounter (short-circuit if any prerequisite clinical step failed!)
          const hasPrerequisiteFailure = receipt.some(item => !item.ok)
          if (input.completeEncounter) {
            if (hasPrerequisiteFailure) {
              receipt.push({
                step: '门诊完诊',
                ok: false,
                skipped: true,
                error: '前置临床提交存在失败项，已自动短路阻断完诊步骤，请核对失败项并补齐后再办理完诊。',
              })
            } else {
              try {
                const fresh = await readFresh()
                await executeHisOperation(
                  api.conversationId,
                  'encounter.complete',
                  {
                    encounterId: fresh.encounter.id,
                    encounterVersion: fresh.encounter.versionId,
                  },
                  stepIdempotency('encounter.complete', 'step-8-complete'),
                )
                receipt.push({ step: '门诊完诊', ok: true, detail: '已完成接诊' })
              } catch (err) {
                receipt.push({ step: '门诊完诊', ok: false, error: err instanceof Error ? err.message : String(err) })
              }
            }
          }

          const succeededCount = receipt.filter(r => r.ok).length
          const failedCount = receipt.filter(r => !r.ok).length
          const skippedCount = receipt.filter(r => r.skipped === true).length
          const status: 'succeeded' | 'partial_failed' | 'failed' = failedCount === 0
            ? 'succeeded'
            : succeededCount > 0
              ? 'partial_failed'
              : 'failed'
          const payload = {
            ok: failedCount === 0,
            status,
            succeededCount,
            failedCount,
            skippedCount,
            items: receipt,
          }
          const serialized = JSON.stringify(payload)
          const isError = failedCount > 0

          if (approvalId) {
            await api.commit(async (tx) => {
              const doc = await tx.doc(ClinMeshPendingApprovalsDoc, api.conversationId)
              const nextCompleted: Record<string, StoredCompletedBatchResult> = {
                ...doc.completedBatches,
                [approvalId]: {
                  isError,
                  text: serialized,
                  completedAt: new Date(api.now()).toISOString(),
                },
              }
              const keys = Object.keys(nextCompleted)
              if (keys.length > 32) {
                for (const staleKey of keys.slice(0, keys.length - 32)) {
                  Reflect.deleteProperty(nextCompleted, staleKey)
                }
              }
              doc.completedBatches = nextCompleted
            }, context).catch(() => undefined)
          }

          return {
            isError,
            output: [{
              type: 'text',
              text: serialized,
            }],
            structuredOutput: toJsonValue(payload),
          }
        },
        cancel: async (_args, api, context) => {
          const approvalId = api.checkpoint?.approvalId
          if (!approvalId) return
          await api.commit(async (tx) => {
            const doc = await tx.doc(ClinMeshPendingApprovalsDoc, api.conversationId)
            doc.items = doc.items.filter(i => i.approvalId !== approvalId)
          }, context).catch(() => undefined)
        },
      })
    })(),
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
              message: '当前前端浏览器工作台未响应界面桥接请求（可能未打开界面或正处于无头调用模式）。请改用后端 HIS 工具（如 encounter_clinical_document_draft_set）直接读取或保存草稿。',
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
      '【前端 UI-SDK 栏位切换（默认放行）】直接切换当前工作区的页签、分栏或展开导航面板（例如从“问诊记录/患者对话”切换到“病历记录/病历栏”、“诊断”、“检验检查”、“处方”等），同步驱动页面虚拟光标与目标高亮。',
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
      '【前端 UI-SDK 通用界面操作（黑名单制默认放行）】在当前工作台执行任意非黑名单界面交互（如 Tabs 的 setValue、按钮 press、下拉/弹层 setOpen/open/close、手风琴 toggle、开关 setChecked、输入框 setValue/clear 等）。仅命中带 data-agent-confirm 的高危提交按钮与医生手改锁字段时拦截。',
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

  return {
    domainExtensions,
    macroExtension,
    uiBridgeExtension,
    allCatalogTools,
    macroTools,
    uiBridgeTools,
    getRoleAllowedHisTools: (roleCode: string) => {
      const roleTools = toolsByRole.get(roleCode) ?? []
      const filter = resolveAssemblyFilter()
      if (filter.enabledModules === undefined && filter.worldMode === undefined) return roleTools
      return roleTools.filter(tool => {
        const op = toolNameToOp.get(tool.name)
        return op === undefined || matchesAssemblyFilter(op, filter)
      })
    },
    getRoleDelegatedHisTools: (roleCode: string) => {
      const roleTools = delegatedToolsByRole.get(roleCode) ?? []
      const filter = resolveAssemblyFilter()
      if (filter.enabledModules === undefined && filter.worldMode === undefined) return roleTools
      return roleTools.filter(tool => {
        const op = toolNameToOp.get(tool.name)
        return op === undefined || matchesAssemblyFilter(op, filter)
      })
    },
    executeHisOperation,
  }
}
