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
  isHardBlacklistedHisOperation,
  requiresClinicianConfirmation,
  toAgentHisToolName,
} from '@clinmesh/contracts/agent-capabilities'
import {
  getHisOperation,
  hisOperationCatalog,
  type HisOperationDefinition,
} from '@clinmesh/contracts/his-operations'
import {
  clinicalDocumentContentSchema,
  type ClinicalDocumentContent,
  type DiagnosisDraftEntry,
} from '@clinmesh/contracts/his'
import {
  consultationCluesRecordBodySchema,
  diseasePackPreloadMutationResponseSchema,
} from '@clinmesh/contracts/consultation-clues'
import { consultationClueInputSchema } from '@clinmesh/contracts/disease-pack-preload'
import { inpatientWardMonitoringOverviewSchema } from '@clinmesh/contracts/inpatient-monitoring'
import {
  ambientClinicalDocumentFieldKeySchema,
  ambientSuggestedActionSchema,
  type AgentUiBridgeAction,
  type AgentUiBridgeRequest,
  type AmbientClinicalDocumentFieldKey,
} from '@clinmesh/contracts/agent-sessions'
import type { DevReflectionRuntime } from './agent-dev-reflection.ts'
import {
  ClinMeshAmbientStateDoc,
  patchClinicalDocumentDraftViaAdapter,
  toStoredAmbientSuggestedAction,
  type AmbientTurnRuntimeTracker,
} from './ambient-consultation-service.ts'
import {
  ClinMeshClinicalSuggestionsDoc,
  mergeClinicalSuggestionsList,
  normalizeAndEnrichClinicalSuggestions,
  normalizeAndMergeClinicalOverview,
  toPublicClinicalOverview,
  toPublicClinicalSuggestions,
  toStoredClinicalOverview,
  toStoredClinicalSuggestionItems,
} from './clinical-suggestions-service.ts'
import {
  AMBIENT_FORBIDDEN_CATALOG_OPERATION_IDS,
  ambientCaseProjectionSchema,
  isAmbientForbiddenTool,
} from '../domain/ambient-consultation.ts'
import type {
  AgentScopeResolverPort,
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

type DiagnosisApprovalEntry = Pick<DiagnosisDraftEntry, 'catalogItemId' | 'role' | 'verificationStatus'> & {
  display?: string | undefined
  nameZh?: string | undefined
  code?: string | undefined
  referenceConcept?: { nameZh?: string | undefined; display?: string | undefined; code?: string | undefined } | undefined
}

const diagnosisVerificationLabels: Record<DiagnosisDraftEntry['verificationStatus'], string> = {
  unconfirmed: '疑似/待查',
  provisional: '初步诊断',
  confirmed: '确诊',
  refuted: '已排除',
}

const batchDiagnosisEntrySchema = z.object({
  catalogItemId: z.string().default(''),
  role: z.enum(['primary', 'secondary']),
  verificationStatus: z.enum(['unconfirmed', 'provisional', 'confirmed', 'refuted']),
  display: z.string().optional(),
  nameZh: z.string().optional(),
  code: z.string().optional(),
  referenceConcept: z.object({
    nameZh: z.string().optional(),
    display: z.string().optional(),
    code: z.string().optional(),
  }).loose().optional(),
}).loose()

const batchDiagnosisStateSchema = z.object({
  draftVersion: z.number().int().nonnegative().optional(),
  draft: z.object({
    entries: z.array(batchDiagnosisEntrySchema).optional(),
  }).loose().nullable().optional(),
  confirmation: z.object({
    entries: z.array(batchDiagnosisEntrySchema).optional(),
  }).loose().nullable().optional(),
}).loose()

const batchSignedClinicalDocumentSchema = z.object({
  compositionId: z.string().min(1).optional(),
  compositionVersion: z.string().regex(/^\d+$/).optional(),
  revisionNumber: z.number().int().positive().optional(),
  content: z.record(z.string(), z.unknown()).optional(),
}).loose()

type BatchSignedClinicalDocument = z.infer<typeof batchSignedClinicalDocumentSchema>

const batchCaseSnapshotSchema = z.object({
  encounter: z.object({
    id: z.string(),
    versionId: z.string(),
  }).loose(),
  consultation: z.unknown().optional(),
  clinicalDocument: z.object({
    draft: z.object({
      version: z.number().int().nonnegative().optional(),
      chiefComplaint: z.string().optional(),
      content: z.record(z.string(), z.unknown()).optional(),
    }).loose().nullable().optional(),
    signed: z.array(batchSignedClinicalDocumentSchema).optional(),
  }).loose().nullable().optional(),
  diagnosis: batchDiagnosisStateSchema.nullable().optional(),
  laboratoryRequests: z.object({ draftVersion: z.number().int().nonnegative().optional() }).loose().nullable().optional(),
  examinationRequests: z.object({ draftVersion: z.number().int().nonnegative().optional() }).loose().nullable().optional(),
  imagingRequests: z.object({ draftVersion: z.number().int().nonnegative().optional() }).loose().nullable().optional(),
  pathologyRequests: z.object({ draftVersion: z.number().int().nonnegative().optional() }).loose().nullable().optional(),
  medicationConclusion: z.object({
    draftVersion: z.number().int().nonnegative().optional(),
    draft: z.object({ items: z.array(z.unknown()).optional() }).loose().nullable().optional(),
    noMedication: z.unknown().nullable().optional(),
  }).loose().nullable().optional(),
}).loose()

const batchDraftSetResponseSchema = z.object({
  data: z.object({ draftVersion: z.number().int().nonnegative().optional() }).loose().optional(),
}).loose()

const batchSignPreviewResponseSchema = z.object({
  data: z.object({
    previewId: z.string().optional(),
    commitToken: z.string().optional(),
  }).loose().optional(),
}).loose()

type BatchDiagnosisState = z.infer<typeof batchDiagnosisStateSchema>
type BatchCaseSnapshot = z.infer<typeof batchCaseSnapshotSchema>

const OPTIONAL_CLINICAL_DOCUMENT_FIELDS = new Set<AmbientClinicalDocumentFieldKey>([
  'allergyHistory',
  'auxiliaryExamination',
  'familyHistory',
  'menstrualHistory',
  'obstetricHistory',
  'priorMedicalHistory',
])

function extractDraftFieldSource(
  draft: NonNullable<NonNullable<BatchCaseSnapshot['clinicalDocument']>['draft']> | null | undefined,
): Record<string, unknown> | undefined {
  if (draft === null || draft === undefined) return undefined
  return draft.content !== undefined ? draft.content : draft
}

function getLatestSignedClinicalDocument(
  signed: readonly BatchSignedClinicalDocument[] | undefined,
): BatchSignedClinicalDocument | undefined {
  if (signed === undefined || signed.length === 0) return undefined
  return [...signed].sort((left, right) => (left.revisionNumber ?? 0) - (right.revisionNumber ?? 0)).at(-1)
}

function hasPendingClinicalDocumentRevision(
  clinicalDocument: BatchCaseSnapshot['clinicalDocument'],
): boolean {
  const latestSigned = getLatestSignedClinicalDocument(clinicalDocument?.signed)
  const draftSource = extractDraftFieldSource(clinicalDocument?.draft)
  if (latestSigned === undefined || latestSigned.content === undefined || draftSource === undefined) {
    return false
  }
  return ambientClinicalDocumentFieldKeySchema.options.some((field) => {
    const draftValue = typeof draftSource[field] === 'string' ? draftSource[field].trim() : ''
    const signedValue = typeof latestSigned.content?.[field] === 'string' ? latestSigned.content[field].trim() : ''
    return draftValue !== signedValue
  })
}

function buildStructuredRevisionDocumentFromDraft(
  draft: NonNullable<NonNullable<BatchCaseSnapshot['clinicalDocument']>['draft']> | null | undefined,
): ClinicalDocumentContent {
  const source = extractDraftFieldSource(draft) ?? {}
  const candidate: Record<string, string> = {}
  for (const field of ambientClinicalDocumentFieldKeySchema.options) {
    const rawValue = typeof source[field] === 'string' ? source[field].trim() : ''
    if (OPTIONAL_CLINICAL_DOCUMENT_FIELDS.has(field)) {
      if (rawValue.length > 0) {
        candidate[field] = rawValue
      }
    } else {
      candidate[field] = rawValue
    }
  }
  return clinicalDocumentContentSchema.parse(candidate)
}

interface NormalizedSuggestionOutcome {
  readonly valid: Array<z.infer<typeof ambientSuggestedActionSchema>>
  readonly dropped: Array<{
    readonly index: number
    readonly id?: string
    readonly kind?: string
    readonly reason: string
  }>
}

function normalizeClinicalSuggestions(rawList: readonly unknown[]): NormalizedSuggestionOutcome {
  const valid: Array<z.infer<typeof ambientSuggestedActionSchema>> = []
  const dropped: NormalizedSuggestionOutcome['dropped'] = []

  for (const [index, rawItem] of rawList.entries()) {
    if (valid.length >= 6) break
    if (rawItem === null || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      dropped.push({ index, reason: '条目必须为对象' })
      continue
    }
    const rec = rawItem as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    const kind = typeof rec.kind === 'string' ? rec.kind.trim() : ''
    const label = typeof rec.label === 'string' ? rec.label.trim() : ''

    let projected: unknown = rawItem
    if (kind === 'ask-patient') {
      const reason = typeof rec.reason === 'string' ? rec.reason.trim() : ''
      projected = {
        id,
        kind: 'ask-patient',
        label,
        question: typeof rec.question === 'string' ? rec.question.trim() : undefined,
        ...(reason.length > 0 ? { reason } : {}),
      }
    } else if (kind === 'assistant-action') {
      projected = {
        id,
        kind: 'assistant-action',
        label,
        prompt: typeof rec.prompt === 'string' ? rec.prompt.trim() : undefined,
        ...(typeof rec.requiresConfirmationHint === 'boolean'
          ? { requiresConfirmationHint: rec.requiresConfirmationHint }
          : {}),
      }
    } else if (kind === 'inspect-record') {
      const parsedField = ambientClinicalDocumentFieldKeySchema.safeParse(
        typeof rec.field === 'string' ? rec.field.trim() : undefined,
      )
      projected = {
        id,
        kind: 'inspect-record',
        label,
        target: typeof rec.target === 'string' ? rec.target.trim() : undefined,
        ...(parsedField.success ? { field: parsedField.data } : {}),
      }
    }

    const parsed = ambientSuggestedActionSchema.safeParse(projected)
    if (parsed.success) {
      valid.push(parsed.data)
    } else {
      const reason = parsed.error.issues
        .slice(0, 3)
        .map(issue => `${issue.path.join('.') || 'item'}: ${issue.message}`)
        .join('; ')
      dropped.push({
        index,
        ...(id ? { id } : {}),
        ...(kind ? { kind } : {}),
        reason,
      })
    }
  }

  return { valid, dropped }
}

function batchDiagnosisDraftError(diagnosis: BatchDiagnosisState | null | undefined): string | undefined {
  const draftEntries = diagnosis?.draft?.entries ?? []
  if (draftEntries.length === 0) return undefined
  const primaries = draftEntries.filter(entry => entry.role === 'primary')
  if (primaries.length === 1 && primaries[0]!.verificationStatus !== 'refuted') return undefined
  return 'DIAGNOSIS_PRIMARY_REQUIRED: 临床诊断草稿必须包含且仅包含一条未排除的主诊断。请先调用 encounter_diagnosis_draft_set 修正主诊断后再重试。'
}

function batchConfirmedPrimaryDiagnosisError(
  diagnosis: BatchDiagnosisState | null | undefined,
  confirmDiagnosis: boolean | undefined,
  purpose: 'prescription' | 'complete',
): string | undefined {
  const draftEntries = diagnosis?.draft?.entries ?? []
  const effectiveEntries = confirmDiagnosis && draftEntries.length > 0 ? draftEntries : diagnosis?.confirmation?.entries ?? []
  const primaries = effectiveEntries.filter(entry => entry.role === 'primary')
  if (primaries.length === 1 && primaries[0]!.verificationStatus === 'confirmed') return undefined
  if (purpose === 'complete') {
    return 'DIAGNOSIS_UNCONFIRMED: 门诊完诊前须有唯一确诊主诊断。请核对现有诊断草稿，必要时用 encounter_diagnosis_draft_set 保存 verificationStatus 为 confirmed 的主诊断，再通过 batch_confirm_clinical_orders({ confirmDiagnosis: true, completeEncounter: true, ... }) 重试。'
  }
  return 'DIAGNOSIS_UNCONFIRMED: 正式开具处方前须有确诊主诊断。请核对现有诊断草稿，必要时用 encounter_diagnosis_draft_set 保存 verificationStatus 为 confirmed 的主诊断，再通过 batch_confirm_clinical_orders({ confirmDiagnosis: true, issuePrescription: true, ... }) 重试。'
}

function diagnosisApprovalDetails(entries: DiagnosisApprovalEntry[], label?: string): StoredApprovalDetailItem[] {
  return entries.map(entry => {
    const title = entry.referenceConcept?.nameZh ?? entry.referenceConcept?.display ?? entry.display ?? entry.nameZh ?? entry.code ?? entry.catalogItemId
    const code = entry.referenceConcept?.code ?? entry.code
    return {
      label: label ?? (entry.role === 'primary' ? '主诊断' : '次要诊断'),
      value: `${code ? `${title}（${code}）` : title} · ${diagnosisVerificationLabels[entry.verificationStatus]}`,
      badge: entry.role === 'primary' ? '主诊断' : '次诊断',
    }
  })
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
    '4. **多项正式提交一次确认（强烈推荐）**：如需同时签署病历、确认诊断、开立多项检验/心电图/影像或签发处方，**直接调用 1 次 `batch_confirm_clinical_orders`** 把所有待签发/待确认项打包成 1 张清晰清单让医生一键确认。若本批确认诊断并签发处方，先确保诊断草稿的主诊断已按临床依据设为 `verificationStatus: "confirmed"`。仅单项确认时调用对应的 `*_sign` / `*_confirm` / `*_issue`。',
    '5. **完诊**：确认前置门禁满足后，可在 `batch_confirm_clinical_orders` 中一并勾选 `completeEncounter: true` 或单独调用 `encounter_complete`。',
  ].join('\n'),
  'inpatient-workflow': [
    '# 住院工作流自动化 Playbook',
    '1. 首选调用 `macro_inpatient_briefing({})` 一次性并行读取当前住院患者的入院信息、诊断与在用医嘱、每日照料与健康监测（含生命体征趋势、MEWS 预警、24h 出入量、床旁血糖与护理交班）、冠脉造影/FFR 报告、已触发专病包、临床评分、手术计划与住院检验检查（默认自动使用当前会话绑定的 `admissionId`）。',
    '2. 需要进一步查询专病指南/知识、事实账本、质控检查或住院医嘱目录时，使用 `codemode` 或 `tool_search("inpatient ...")` 按需加载住院工具（如 `inpatient_disease_pack_knowledge_read`、`inpatient_clinical_fact_ledger_read`、`inpatient_clinical_quality_read`）。',
    '3. 只读查询、草稿保存与费用推演/准备工具可自主执行；住院诊断确认、医嘱开立/校对/停嘱、发药给药执行、手术与高值耗材记录、住院检查开立/送检/取消、转科分床、出院清床、病案提交/审核/归档、医保核定及退费冲红均受统一 `Clinical Risk Tier` 确认红线保护，禁止在 `codemode` 中嵌套调用，必须由模型顶层调用以弹出【医生确认卡片】待人工确认后生效。',
  ].join('\n'),
  'frontend-ui-collab': [
    '# 前端工作台导航与未保存表单协同 Playbook（默认放行制）',
    '1. **切换工作区栏位/页签**：直接调用 `ui_navigate_workspace({ target: "病历记录" })`（支持“问诊记录/患者对话”、“病历记录/病历栏”、“诊断”、“检验检查”、“处方”等模糊或精确名称），系统自动驱动虚拟光标与页签高亮完成切换，默认放行无拦截。',
    '2. **读取当前画面控件**：调用 `ui_read_workspace({})` 获取当前工作区全部可见控件（含 `ref`、`label`、`actions`、`items`、`value`）与 `humanEditedLabels`（医生手改未保存字段清单）。',
    '3. **批量预填表单草稿**：调用 `ui_stage_form_draft({ changes })` 实时写入屏幕表单；内置手改锁会自动跳过医生刚手改的字段绝不覆写，并支持医生一键撤销。',
    '4. **通用界面交互**：调用 `ui_act_workspace({ steps })` 可执行任意非黑名单控件的合法动作（`setValue`、`press`、`setOpen`、`open`、`close`、`toggle`、`setChecked` 等）；仅命中带 `data-agent-confirm` 的高危提交按钮时会被门禁拦截，此时请改用对应的后端审批工具以弹出医生一键确认卡片。',
  ].join('\n'),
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
  const raw = z.toJSONSchema(zodSchema, { unrepresentable: 'any' }) as Record<string, unknown>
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
          latestMews: bed.latestMews === null
            ? null
            : { riskLevel: bed.latestMews.riskLevel, total: bed.latestMews.total, triggersZh: bed.latestMews.triggersZh },
          latestVital: bed.latestVital === null
            ? null
            : {
                bloodPressure: bed.latestVital.bloodPressure,
                oxygenSaturationPct: bed.latestVital.oxygenSaturationPct,
                pulseBpm: bed.latestVital.pulseBpm,
                recordedAt: bed.latestVital.recordedAt,
                respirationBpm: bed.latestVital.respirationBpm,
                temperatureC: bed.latestVital.temperatureC,
              },
          occupied: true,
          patientName: bed.patientName,
          pendingInvestigationCount: bed.pendingInvestigationCount,
          pendingSurgeryCount: bed.pendingSurgeryCount,
          primaryDiagnosisDisplay: bed.primaryDiagnosisDisplay,
          riskTier: bed.riskTier,
          stayDay: bed.stayDay,
          todayFluidBalance: bed.todayFluidBalance === null
            ? null
            : {
                balanceAlert: bed.todayFluidBalance.balanceAlert,
                netBalanceMl: bed.todayFluidBalance.netBalanceMl,
                oliguriaAlert: bed.todayFluidBalance.oliguriaAlert,
                urineMl: bed.todayFluidBalance.urineMl,
              },
          unacknowledgedEscalationCount: bed.unacknowledgedEscalationCount,
          unacknowledgedReportCount: bed.unacknowledgedReportCount,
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
    const compactDiagnosticRequest = (r: Record<string, unknown>) => {
      const rep = r.report as Record<string, unknown> | undefined
      return {
        id: r.id,
        requestId: r.id,
        requestVersion: r.version,
        serviceRequestId: r.serviceRequestId,
        serviceName: (r.service as Record<string, unknown> | undefined)?.name,
        status: r.status,
        reportId: rep?.diagnosticReportId ?? null,
        diagnosticReportId: rep?.diagnosticReportId ?? null,
        diagnosticReportVersion: rep?.diagnosticReportVersion ?? null,
        acknowledged: rep?.acknowledgement != null,
      }
    }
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
          turnId: t.id,
          sequence: t.sequence,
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
              compositionVersion: (clinicalDoc.signed[clinicalDoc.signed.length - 1] as Record<string, unknown>).compositionVersion,
              revisionNumber: (clinicalDoc.signed[clinicalDoc.signed.length - 1] as Record<string, unknown>).revisionNumber,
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
        ...(Array.isArray(medConclusion.prescriptionHistory) && medConclusion.prescriptionHistory.length > 1
          ? { prescriptionHistory: medConclusion.prescriptionHistory }
          : {}),
        noMedication: medConclusion.noMedication ?? null,
        ...(Array.isArray(medConclusion.noMedicationHistory) && medConclusion.noMedicationHistory.length > 1
          ? { noMedicationHistory: medConclusion.noMedicationHistory }
          : {}),
      } : null,
      laboratoryDraftVersion: labState?.draftVersion ?? 0,
      laboratoryDraft: labState?.draft ? {
        catalogItemId: labState.draft.catalogItemId,
        indicationCode: labState.draft.indicationCode,
        serviceName: (labState.draft.laboratoryService as Record<string, unknown> | undefined)?.nameZh
          ?? (labState.draft.referenceConcept as Record<string, unknown> | undefined)?.nameZh,
      } : null,
      examinationDraftVersion: examState?.draftVersion ?? 0,
      examinationRequests: (examState?.requests ?? []).map(compactDiagnosticRequest),
      imagingDraftVersion: imgState?.draftVersion ?? 0,
      imagingRequests: (imgState?.requests ?? []).map(compactDiagnosticRequest),
      pathologyDraftVersion: pathState?.draftVersion ?? 0,
      pathologyRequests: (pathState?.requests ?? []).map(compactDiagnosticRequest),
      laboratoryReports: labReqs.map((r) => {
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
        const labService = r.laboratoryService as Record<string, unknown> | undefined
        const refConcept = r.referenceConcept as Record<string, unknown> | undefined
        return {
          requestId: r.id,
          requestVersion: r.version,
          serviceRequestId: r.serviceRequestId,
          serviceId: r.serviceId ?? r.catalogItemId,
          serviceName: labService?.nameZh ?? refConcept?.display ?? r.serviceNameZh ?? r.serviceName ?? r.display,
          status: r.status,
          reportId: rep?.diagnosticReportId ?? null,
          diagnosticReportId: rep?.diagnosticReportId ?? null,
          diagnosticReportVersion: rep?.diagnosticReportVersion ?? null,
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
          genericName: m.genericName ?? m.nameZh ?? m.display,
          brandName: m.brandName,
          dosageForm: m.dosageForm,
          strength: m.strength,
          packageDescription: m.packageDescription,
          manufacturer: m.manufacturer,
          defaultRouteCode: m.defaultRouteCode,
          allowedRouteCodes: m.allowedRouteCodes,
        }))
      : []
    return { total: obj.total ?? items.length, items }
  }

  if (opId === 'catalog.clinical.read') {
    const diagnoses = Array.isArray(obj.diagnoses)
      ? (obj.diagnoses as Array<Record<string, unknown>>).slice(0, 50).map(d => ({
          id: d.id,
          code: d.code,
          nameZh: d.nameZh ?? d.display,
        }))
      : []
    const medications = Array.isArray(obj.medications)
      ? (obj.medications as Array<Record<string, unknown>>).slice(0, 50).map(m => ({
          id: m.id,
          nameZh: m.nameZh,
          strength: m.strength,
          packageDescription: m.packageDescription,
          unit: m.unit,
          outpatientPackage: m.outpatientPackage,
          priceFen: m.priceFen,
          defaultCourseDays: m.defaultCourseDays,
          defaultQuantity: m.defaultQuantity,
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

  if (opId === 'fhir.resource.search' && obj.resourceType === 'Bundle' && Array.isArray(obj.entry)) {
    const serializedBundle = JSON.stringify(raw)
    if (serializedBundle.length <= 6_500) return raw
    const entries = (obj.entry as Array<Record<string, unknown>>).map((entry) => {
      const res = (entry.resource ?? {}) as Record<string, unknown>
      const meta = res.meta as Record<string, unknown> | undefined
      const conclusion = typeof res.conclusion === 'string' ? truncateText(res.conclusion, 120) : undefined
      const description = typeof res.description === 'string' ? truncateText(res.description, 120) : undefined
      return {
        resource: {
          resourceType: res.resourceType,
          id: res.id,
          ...(meta === undefined ? {} : { meta: { versionId: meta.versionId, lastUpdated: meta.lastUpdated } }),
          ...(res.status === undefined ? {} : { status: res.status }),
          ...(res.intent === undefined ? {} : { intent: res.intent }),
          ...(res.code === undefined ? {} : { code: res.code }),
          ...(res.category === undefined ? {} : { category: res.category }),
          ...(res.subject === undefined ? {} : { subject: res.subject }),
          ...(res.encounter === undefined ? {} : { encounter: res.encounter }),
          ...(res.basedOn === undefined ? {} : { basedOn: res.basedOn }),
          ...(conclusion === undefined ? {} : { conclusion }),
          ...(description === undefined ? {} : { description }),
        },
      }
    })
    return {
      resourceType: 'Bundle',
      type: obj.type ?? 'searchset',
      total: obj.total ?? entries.length,
      entry: entries,
    }
  }

  const serialized = JSON.stringify(raw)
  if (serialized.length <= 6_500) return raw
  return { _truncated: true, preview: serialized.slice(0, 6_200) }
}

export const APPROVAL_TITLE_MAP: Readonly<Record<string, string>> = {
  // 门诊病历、诊断、处方、检查与完诊
  'encounter.clinical-document.sign': '正式签署门急诊结构化病历',
  'clinical-document.revise': '提交门急诊病历正式修订',
  'encounter.diagnosis.confirm': '正式确认门诊诊断',
  'encounter.prescription.issue': '正式开立门诊处方',
  'prescription.withdraw': '撤回已开立门诊处方',
  'encounter.medication-conclusion.confirm-none': '确认本次无需用药结论',
  'encounter.medication-conclusion.withdraw-none': '撤回本次无需用药结论',
  'encounter.complete': '正式完成本次门诊接诊（完诊）',
  'encounter.laboratory-request.issue': '正式开立门诊检验申请',
  'laboratory-request.cancel': '取消门诊检验申请',
  'laboratory-report.correct': '更正检验正式报告',
  'encounter.examination-request.issue': '正式开立门诊功能检查申请',
  'examination-request.cancel': '取消门诊功能检查申请',
  'encounter.imaging-request.issue': '正式开立门诊影像检查申请',
  'imaging-request.cancel': '取消门诊影像检查申请',
  'imaging-report.correct': '更正影像正式报告',
  'encounter.pathology-request.issue': '正式开立门诊病理会诊申请',
  'pathology-request.cancel': '取消门诊病理会诊申请',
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
  // 住院检查检验
  'inpatient.investigation.issue': '正式开立住院检查检验申请',
  'inpatient.investigation.send': '护士校对并送检住院检查',
  'inpatient.investigation.cancel': '取消住院检查检验申请',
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
  'admin.disease-packs.activate': '启用专病包进入线上临床运行时',
  'identity-quarantine.confirm-merge': '确认合并或拒认隔离区跨源患者身份',
  'doctor.case.clinical-fact-verification.record': '核实或驳回门诊临床事实总账条目',
  'inpatient.clinical-fact-verification.record': '核实或驳回住院临床事实总账条目',
  'doctor.case.disease-packs.toggle': '手动切换门诊病例专病包启停状态',
  'inpatient.disease-packs.toggle': '手动切换住院患者专病包启停状态',
  'doctor.case.clinical-prompts.dismiss': '带理由忽略门诊临床提示卡或排雷项',
  'inpatient.clinical-prompts.dismiss': '带理由忽略住院临床提示卡或排雷项',
}

export const APPROVAL_SUMMARY_MAP: Readonly<Record<string, string>> = {
  'encounter.clinical-document.sign': '将当前门急诊结构化病历正式电子签名并归档。',
  'clinical-document.revise': '基于最新已签病历生成不可变修订版本并同步留痕。',
  'encounter.diagnosis.confirm': '确认主诊断与次要诊断，落库成为本次就诊正式诊断。',
  'encounter.prescription.issue': '正式签发当前草稿处方并生成待发药/收费医嘱。',
  'prescription.withdraw': '撤回尚未发药的正式处方并解除关联药房任务。',
  'encounter.medication-conclusion.confirm-none': '登记本次就诊无需开具处方药的正式用药结论。',
  'encounter.medication-conclusion.withdraw-none': '撤回当前无需用药结论并解锁重新开具处方或再次确认无需用药。',
  'encounter.complete': '完结本次门诊接诊并锁定门诊文书与医嘱。',
  'encounter.laboratory-request.issue': '正式开立当前草稿检验申请并冻结价目计费。',
  'laboratory-request.cancel': '取消未受理的门诊检验申请并冲减原费用。',
  'laboratory-report.correct': '通过受控 LIS 执行者更正已签发检验正式报告。',
  'encounter.examination-request.issue': '正式开立当前草稿功能检查申请并冻结价目计费。',
  'examination-request.cancel': '取消未受理的功能检查申请并冲减原费用。',
  'encounter.imaging-request.issue': '正式开立当前草稿影像检查申请并冻结价目计费。',
  'imaging-request.cancel': '取消未受理的影像检查申请并冲减原费用。',
  'imaging-report.correct': '使用同素材另一份已核对内容修订当前影像正式报告。',
  'encounter.pathology-request.issue': '正式开立当前草稿病理会诊申请并冻结价目计费。',
  'pathology-request.cancel': '取消未受理的病理会诊申请并冲减原费用。',
  'pathology-report.correct': '使用同切片素材另一份已核对内容修订当前病理正式报告。',
  'service.order': '正式开立本院医疗服务项目并纳入本次就诊管理。',
  'service.complete': '确认已完成已开立的医院医疗服务。',
  'inpatient.referral.issue': '为当前门诊患者向目标病区开立正式住院证。',
  'triage.record': '落库分诊分级与生命体征观察记录并移交医生候诊队列。',
  'prescription.review': '药师审核通过已缴费处方，进入待调剂发药状态。',
  'prescription.dispense': '按版本化库存批次正式发药并扣减库存。',
  'admin.laboratory-services.publish': '发布显式选定的医院检验服务目录及合成医保覆盖配置。',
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
  'admin.disease-packs.activate': '校对回归门槛与 7 类公共陷阱全部通过后正式启用目标专病包。',
  'identity-quarantine.confirm-merge': '核对身份信息与出生日期后确认并档或拒认为不同患者。',
  'doctor.case.clinical-fact-verification.record': '由门诊接诊医生正式核实或驳回可疑、冲突或外院临床事实条目。',
  'inpatient.clinical-fact-verification.record': '由住院管床医生正式核实或驳回可疑、冲突或外院临床事实条目。',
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
  血脂四项: '胆固醇',
  脂代谢: '胆固醇',
  肝功: '转氨酶',
  肝功能: '转氨酶',
  肾功: '肌酐',
  肾功能: '肌酐',
  血糖: '葡萄糖',
  糖化: '糖化血红蛋白',
  心梗: '肌钙蛋白',
  心肌酶: '肌酸激酶',
  凝血: '凝血酶原',
  血常规: '白细胞',
  甲功: '甲状腺',
  甲功三项: '甲状腺',
  甲功五项: '甲状腺',
  甲状腺功能: '甲状腺',
  促甲状腺: '甲状腺',
  促甲状腺激素: '甲状腺',
  电解质: '钾',
  血钾: '钾',
  尿常规: '尿液',
  脑钠肽: '利钠肽',
  二聚体: 'D-二聚体',
  低密度: '低密度脂蛋白胆固醇',
  TSH: '甲状腺',
  FT3: '甲状腺',
  FT4: '甲状腺',
  T3: '甲状腺',
  T4: '甲状腺',
  HBA1C: '糖化血红蛋白',
  A1C: '糖化血红蛋白',
  BNP: '利钠肽',
  'NT-PROBNP': '利钠肽',
  NTPROBNP: '利钠肽',
  'D-DIMER': 'D-二聚体',
  DDIMER: 'D-二聚体',
  'HS-CTNI': '肌钙蛋白',
  HSCTNI: '肌钙蛋白',
  CTNI: '肌钙蛋白',
  CTNT: '肌钙蛋白',
  CTN: '肌钙蛋白',
  TROPONIN: '肌钙蛋白',
  'CK-MB': '肌酸激酶',
  CKMB: '肌酸激酶',
  'LDL-C': '低密度脂蛋白胆固醇',
  LDLC: '低密度脂蛋白胆固醇',
  LDL: '低密度脂蛋白胆固醇',
  'HDL-C': '高密度脂蛋白胆固醇',
  HDLC: '高密度脂蛋白胆固醇',
  HDL: '高密度脂蛋白胆固醇',
  TC: '总胆固醇',
  TG: '甘油三酯',
  ALT: '转氨酶',
  AST: '转氨酶',
  CR: '肌酐',
  SCR: '肌酐',
  CREA: '肌酐',
  EGFR: '肌酐',
  CBC: '白细胞',
  WBC: '白细胞',
  GLU: '葡萄糖',
  FBG: '葡萄糖',
  FPG: '葡萄糖',
  PT: '凝血酶原',
  APTT: '凝血酶原',
  INR: '凝血酶原',
}

function expandLabShortQuery(query: string): string {
  const trimmed = query.trim()
  const direct = LAB_SHORT_QUERY_EXPANSIONS[trimmed]
  if (direct !== undefined) return direct
  const upper = trimmed.toUpperCase()
  const upperDirect = LAB_SHORT_QUERY_EXPANSIONS[upper]
  if (upperDirect !== undefined) return upperDirect
  const compact = upper.replaceAll(/[\s_-]+/g, '')
  return LAB_SHORT_QUERY_EXPANSIONS[compact] ?? trimmed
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
  readonly onMutationCommitted: (conversationId: number, operationId: string) => Promise<void>
  readonly devReflection?: DevReflectionRuntime
  readonly scopeResolver?: AgentScopeResolverPort | undefined
  readonly ambientTracker?: AmbientTurnRuntimeTracker | undefined
}

export interface ExecuteHisOperationOptions {
  readonly idempotencyKey?: string
  readonly internalSubCall?: boolean
}

export interface ProductionHisToolsBundle {
  readonly domainExtensions: readonly Extension[]
  readonly macroExtension: Extension
  readonly uiBridgeExtension: Extension
  readonly allCatalogTools: readonly ToolRegistration[]
  readonly macroTools: readonly ToolRegistration[]
  readonly uiBridgeTools: readonly ToolRegistration[]
  readonly getRoleAllowedHisTools: (roleCode: string) => readonly ToolRegistration[]
  readonly executeHisOperation: (
    conversationId: number,
    operationId: string,
    rawArgs: unknown,
    execOptions?: ExecuteHisOperationOptions | string,
  ) => Promise<unknown>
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
  const executeHisOperation = async (
    conversationId: number,
    operationId: string,
    rawArgs: unknown,
    execOptions?: ExecuteHisOperationOptions | string,
  ): Promise<unknown> => {
    const dispatcher = options.getDispatcher()
    if (dispatcher === undefined) {
      throw new Error('HIS 内部操作通道尚未就绪（HTTP Dispatcher 未挂载）。')
    }
    const auth = options.getAuthContext(conversationId)
    if (auth === undefined) {
      throw new Error(formatAuthContextExpiredError())
    }
    const isInternalSubCall = typeof execOptions === 'object' && execOptions?.internalSubCall === true
    const op = getHisOperation(operationId)
    const input = op.input.parse(rawArgs ?? {}) as Record<string, unknown>
    try {
      assertBoundPatientScope(options.scopeResolver, auth, operationId, input)
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error)
      const watchdogHint = isInternalSubCall
        ? null
        : options.devReflection?.recordToolOutcome(conversationId, operationId, false, errMsg)
      throw new Error(watchdogHint ? `${errMsg}\n${watchdogHint}` : errMsg)
    }
    const { path, remaining } = encodePath(op.http.path, input)
    const url = new URL(path, auth.origin)
    if (op.http.method === 'GET') {
      const query = op.http.encodeQuery === undefined ? remaining : op.http.encodeQuery(input)
      url.search = encodeQuery(query).toString()
    }

    const headers = new Headers({ accept: 'application/json' })
    if (auth.cookie) headers.set('cookie', auth.cookie)
    if (auth.authorization) headers.set('authorization', auth.authorization)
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
      headers.set('origin', auth.origin)
      body = JSON.stringify(op.http.encodeBody(input))
    }

    const request = new Request(url, {
      method: op.http.method,
      headers,
      ...(body === undefined ? {} : { body }),
    })
    const response = await dispatcher.dispatch(request)
    const rawText = await response.text()
    if (!response.ok) {
      const formatted = formatHttpError(response.status, rawText)
      const watchdogHint = isInternalSubCall
        ? null
        : options.devReflection?.recordToolOutcome(conversationId, operationId, false, formatted)
      throw new Error(watchdogHint ? `${formatted}\n${watchdogHint}` : formatted)
    }
    const parsedJson = rawText.length > 0 ? JSON.parse(rawText) as unknown : {}
    if (!isInternalSubCall) {
      options.devReflection?.recordToolOutcome(conversationId, operationId, true)
    }
    if (op.risk !== 'read') {
      await options.onMutationCommitted(conversationId, op.id).catch(() => undefined)
    }
    return parsedJson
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
        const fetched = await executeHisOperation(
          conversationId,
          'doctor.case.get',
          { caseId: auth.caseId },
          { internalSubCall: true },
        )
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
        draft?: { entries?: DiagnosisApprovalEntry[] }
      } | undefined)?.draft?.entries) ?? []
      details.push(...diagnosisApprovalDetails(entries))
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
      if (typeof docContent?.followUp === 'string' && docContent.followUp.trim()) {
        details.push({ label: '随访安排', value: truncateText(docContent.followUp), badge: null })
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

  // Blacklist-first: exclude ONLY hard-blacklisted auth/agent ops; everything else in catalog is exposed
  const exposableOps = hisOperationCatalog.filter(op => !isHardBlacklistedHisOperation(op))

  const buckets: Record<string, ToolRegistration[]> = {
    clinical_case: [],
    diagnostics: [],
    therapy: [],
    cds: [],
    finance: [],
  }
  const toolsByRole = new Map<string, ToolRegistration[]>()
  const allCatalogTools: ToolRegistration[] = []

  const nsMeta: Record<string, { desc: string; instructions: string }> = {
    clinical_case: {
      desc: '门诊/住院病例详情、病历草稿/预签/签署、完诊预览与完诊',
      instructions: '读病例用 doctor_case_get({ caseId })；草稿和预签可直接在 codemode 内执行；正式签署和完诊需经 tool_search 加载后由模型直接调用以弹出医生确认卡片。',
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
      instructions: '均为只读或低风险评估工具，可在 codemode 内用 Promise.all 并行读取。',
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

    type ApprovalCheckpoint = {
      approvalId: string
      operationId: string
      args: JsonValue
    }

    const tool = defineTool<typeof schema, JsonValue, ApprovalCheckpoint>({
      name: toolName,
      description: needsApproval
        ? `[${op.mode}/需医生确认] ${op.summary}`
        : `[${op.mode}/${op.risk}] ${op.summary}`,
      parameters: schema,
      structuredOutputSchema: { type: 'object' },
      deferred: true,
      callers: needsApproval ? ['model'] : ['model', 'tools'],
      replay: op.risk === 'read' ? 'safe' : 'unsafe',
      execute: async (rawArgs, api: ToolExecutionApi<JsonValue, ApprovalCheckpoint>, context) => {
        const auth = options.getAuthContext(api.conversationId)
        if (auth !== undefined) {
          try {
            assertBoundPatientScope(options.scopeResolver, auth, op.id, rawArgs)
          } catch (error) {
            const errText = error instanceof Error ? error.message : String(error)
            const watchdogHint = options.devReflection?.recordToolOutcome(api.conversationId, op.id, false, errText)
            return {
              isError: true,
              output: [{ type: 'text', text: watchdogHint ? `${errText}\n${watchdogHint}` : errText }],
            }
          }
        }
        if (api.wake === undefined && options.ambientTracker?.isAmbientTurn(api.conversationId)) {
          if (AMBIENT_FORBIDDEN_CATALOG_OPERATION_IDS.has(op.id)) {
            const guidance = op.id === 'encounter.clinical-document.draft.set'
              ? '请改用 macro_clinical_document_patch_draft 增量更新病历草稿（以自动执行手改保护、体格检查防杜撰、签后锁定与字段溯源）。'
              : '请改用 emit_clinical_suggestions 输出 kind="ask-patient" 推荐追问芯片交由医生点击发送。'
            return {
              isError: true,
              output: [{
                type: 'text',
                text: `AMBIENT_TURN_FORBIDDEN: 伴随自动记录回合禁止直接调用 ${op.id}。${guidance}`,
              }],
            }
          }
        }
        if (needsApproval) {
          if (api.wake === undefined && options.ambientTracker?.isAmbientTurn(api.conversationId)) {
            return {
              isError: true,
              output: [{
                type: 'text',
                text: `AMBIENT_TURN_FORBIDDEN: 伴随自动记录回合禁止直接触发高危写入确认（${op.id}）。请改用 emit_clinical_suggestions 输出推荐操作芯片，由医生主动点击后再确认。`,
              }],
            }
          }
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

          // Woken from park: stop human-wait timer, clear pending card, and inspect clinician decision
          options.devReflection?.recordApprovalResumed(api.conversationId)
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
      name: 'record_consultation_clues',
      description: '从当前公开问诊原话记录可溯源的症状线索，立即返回候选专病追问、排雷与指南上下文；候选不代表确诊，不改变正式激活或评分输入。线索须引用患者原话，医生提问只可作为回答的上下文。陈述的最后一条引用须为患者原话。',
      parameters: {
        type: 'object',
        properties: {
          caseId: { type: 'string', description: '默认绑定当前接诊病例，不接受其他患者病例' },
          throughSequence: { type: 'number', description: '已处理到的问诊序号。伴随模式自动绑定线索窗口末尾；交互模式省略时仅推进到所引原话末尾，零线索须显式提供' },
          expectedVersion: { type: 'number' },
          clues: {
            type: 'array', maxItems: 64,
            items: z.toJSONSchema(consultationClueInputSchema),
          },
        },
        required: ['clues'],
        additionalProperties: false,
      },
      structuredOutputSchema: { type: 'object' },
      callers: ['model', 'tools'],
      replay: 'unsafe',
      execute: async (raw, api) => {
        const auth = options.getAuthContext(api.conversationId)
        if (auth === undefined) return authExpiredToolResult()
        const args = z.object({
          caseId: z.string().min(1).optional(),
          throughSequence: z.number().int().positive().optional(),
          expectedVersion: z.number().int().nonnegative().optional(),
          clues: z.array(consultationClueInputSchema).max(64),
        }).strict().safeParse(raw)
        if (!args.success) {
          const msg = `INVALID_CONSULTATION_CLUES: ${args.error.issues[0]?.message ?? '线索格式无效'}`
          const hint = options.devReflection?.recordToolOutcome(api.conversationId, 'record_consultation_clues', false, msg)
          return { isError: true, output: [{ type: 'text', text: hint ? `${msg}\n${hint}` : msg }] }
        }
        try {
          assertBoundPatientScope(options.scopeResolver, auth, undefined, args.data)
          const meta = options.ambientTracker?.getActiveMeta(api.conversationId)
          const caseId = args.data.caseId ?? meta?.caseId ?? auth.caseId
          if (caseId === undefined) throw new Error('CONSULTATION_CLUES_CASE_REQUIRED: 请绑定当前门诊病例。')
          if (meta?.clueTurnSequenceTo === null) {
            throw new Error('INVALID_CONSULTATION_CLUES: 本轮没有待处理的问诊线索。')
          }
          let throughSequence = meta?.clueTurnSequenceTo ?? meta?.turnSequenceTo ?? args.data.throughSequence
          if (throughSequence === undefined) {
            if (args.data.clues.length === 0) {
              throw new Error('INVALID_CONSULTATION_CLUES: 零线索提交须提供实际处理到的 throughSequence。')
            }
            const visible = ambientCaseProjectionSchema.parse(await executeHisOperation(
              api.conversationId,
              'doctor.case.get',
              { caseId },
              { internalSubCall: true },
            ))
            const turnsById = new Map((visible.consultation?.turns ?? []).filter(turn => turn.kind === 'text').map(turn => [turn.id, turn.sequence]))
            const sourceSequences = args.data.clues.flatMap(clue => clue.sourceRefs.map(ref => {
              const sequence = turnsById.get(ref.turnId)
              if (sequence === undefined) {
                throw new Error(`CONSULTATION_CLUE_SOURCE_INVALID: 问诊线索引用的 turnId=${ref.turnId} 不属于本次就诊已公开原话。`)
              }
              return sequence
            }))
            throughSequence = Math.max(...sourceSequences)
          }
          const input = consultationCluesRecordBodySchema.parse({
            clues: args.data.clues,
            throughSequence,
            ...(args.data.expectedVersion === undefined ? {} : { expectedVersion: args.data.expectedVersion }),
          })
          const response = diseasePackPreloadMutationResponseSchema.parse(await executeHisOperation(
            api.conversationId,
            'doctor.case.consultation-clues.record',
            { caseId, ...input },
            {
              idempotencyKey: deriveDeterministicIdempotencyKey({
                operationId: 'doctor.case.consultation-clues.record',
                conversationId: api.conversationId,
                taskId: api.taskId,
                callId: api.callId,
                canonicalInputHash: canonicalIdempotencyInputHash({ caseId, ...input }),
              }),
              internalSubCall: true,
            },
          ))
          const result = {
            ok: true,
            consultationCluesVersion: response.data.consultationCluesVersion ?? 0,
            sourceRevision: response.data.preloadSourceRevision ?? throughSequence,
            preloads: (response.data.preloads ?? []).slice(0, 3),
            additionalPreloadCount: Math.max(0, (response.data.preloads?.length ?? 0) - 3),
            reminder: '候选内容仅供追问、排查与指南核对，不代表确诊，不改变正式专病激活或治疗门禁。',
          }
          options.devReflection?.recordToolOutcome(api.conversationId, 'record_consultation_clues', true)
          return { output: [{ type: 'text', text: JSON.stringify(result) }], structuredOutput: toJsonValue(result) }
        } catch (error) {
          const errText = error instanceof Error ? error.message : String(error)
          const hint = options.devReflection?.recordToolOutcome(api.conversationId, 'record_consultation_clues', false, errText)
          return { isError: true, output: [{ type: 'text', text: hint ? `${errText}\n${hint}` : errText }] }
        }
      },
    }),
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
      callers: ['model', 'tools'],
      replay: 'safe',
      execute: async (raw, api) => {
        const auth = options.getAuthContext(api.conversationId)
        if (auth === undefined) return authExpiredToolResult()
        const args = (raw ?? {}) as { caseId?: string; encounterId?: string }
        const caseId = args.caseId ?? auth.caseId
        const encounterId = args.encounterId ?? auth.encounterId
        if (!caseId) {
          return { isError: true, output: [{ type: 'text', text: '缺少 caseId，请打开一个门诊病例或在参数中传入 caseId。' }] }
        }
        try {
          const [caseDetail, scores, completion] = await Promise.all([
            executeHisOperation(api.conversationId, 'doctor.case.get', { caseId }, { internalSubCall: true }),
            executeHisOperation(api.conversationId, 'doctor.case.clinical-scores.read', { caseId }, { internalSubCall: true }),
            encounterId
              ? executeHisOperation(api.conversationId, 'encounter.completion.preview', { encounterId }, { internalSubCall: true })
              : Promise.resolve(null),
          ])
          options.devReflection?.recordToolOutcome(api.conversationId, 'macro_clinical_briefing', true)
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
          const errText = error instanceof Error ? error.message : String(error)
          const hint = options.devReflection?.recordToolOutcome(api.conversationId, 'macro_clinical_briefing', false, errText)
          return { isError: true, output: [{ type: 'text', text: hint ? `${errText}\n${hint}` : errText }] }
        }
      },
    }),
    defineTool({
      name: 'macro_inpatient_briefing',
      description: '【住院工作流宏】一次性并行读取当前住院患者的入院信息、诊断/在用医嘱、每日照料与健康监测（生命体征趋势/MEWS/24h出入量/床旁血糖/护理交班）、冠脉造影与 FFR 报告、已触发专病包、临床评分、手术计划与住院检验检查（住院场景首选，替代门诊只读工具）。',
      parameters: {
        type: 'object',
        properties: {
          admissionId: { type: 'string', description: '住院 admissionId（可省略，默认取当前会话绑定的住院患者）' },
        },
        additionalProperties: false,
      },
      callers: ['model', 'tools'],
      replay: 'safe',
      execute: async (raw, api) => {
        const auth = options.getAuthContext(api.conversationId)
        if (auth === undefined) return authExpiredToolResult()
        const args = (raw ?? {}) as { admissionId?: string }
        const admissionId = args.admissionId ?? auth.caseId ?? auth.encounterId
        if (!admissionId) {
          return { isError: true, output: [{ type: 'text', text: '缺少 admissionId，请先在住院病区选中一位住院患者或传入 admissionId。' }] }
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
          slices.map(slice => executeHisOperation(api.conversationId, slice.opId, { admissionId }, { internalSubCall: true })),
        )
        const result: Record<string, unknown> = { admissionId }
        const errors: Record<string, string> = {}
        for (let i = 0; i < slices.length; i += 1) {
          const slice = slices[i]!
          const outcome = settled[i]!
          if (outcome.status === 'fulfilled') {
            result[slice.key] = compactHisOperationOutput(slice.opId, outcome.value)
          } else {
            errors[slice.key] = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
          }
        }
        if (result.admission === undefined && result.clinical === undefined) {
          const errText = `无法读取住院患者 ${admissionId} 的病历资料：${Object.values(errors)[0] ?? '权限或住院记录不可用'}`
          const hint = options.devReflection?.recordToolOutcome(api.conversationId, 'macro_inpatient_briefing', false, errText)
          return {
            isError: true,
            output: [{ type: 'text', text: hint ? `${errText}\n${hint}` : errText }],
          }
        }
        if (Object.keys(errors).length > 0) {
          result.partialErrors = errors
        }
        options.devReflection?.recordToolOutcome(api.conversationId, 'macro_inpatient_briefing', true)
        return {
          output: [{ type: 'text', text: JSON.stringify(result) }],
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
      callers: ['model', 'tools'],
      replay: 'safe',
      execute: async (raw, api) => {
        const auth = options.getAuthContext(api.conversationId)
        if (auth === undefined) return authExpiredToolResult()
        const args = (raw ?? {}) as { caseId?: string; encounterId?: string }
        const caseId = args.caseId ?? auth.caseId
        const encounterId = args.encounterId ?? auth.encounterId
        if (!caseId || !encounterId) {
          return { isError: true, output: [{ type: 'text', text: '缺少 caseId 或 encounterId。' }] }
        }
        try {
          const [caseDetail, completion, quality, scores, guidelines, orderSets] = await Promise.all([
            executeHisOperation(api.conversationId, 'doctor.case.get', { caseId }, { internalSubCall: true }),
            executeHisOperation(api.conversationId, 'encounter.completion.preview', { encounterId }, { internalSubCall: true }),
            executeHisOperation(api.conversationId, 'encounter.clinical-quality.read', { encounterId, gate: 'outpatient-completion' }, { internalSubCall: true }),
            executeHisOperation(api.conversationId, 'doctor.case.clinical-scores.read', { caseId }, { internalSubCall: true }),
            executeHisOperation(api.conversationId, 'doctor.case.guideline-topics.read', { caseId }, { internalSubCall: true }),
            executeHisOperation(api.conversationId, 'doctor.case.order-set-drafts.read', { caseId }, { internalSubCall: true }),
          ])
          options.devReflection?.recordToolOutcome(api.conversationId, 'macro_safety_completion_audit', true)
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
          const errText = error instanceof Error ? error.message : String(error)
          const hint = options.devReflection?.recordToolOutcome(api.conversationId, 'macro_safety_completion_audit', false, errText)
          return { isError: true, output: [{ type: 'text', text: hint ? `${errText}\n${hint}` : errText }] }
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
      callers: ['model', 'tools'],
      replay: 'safe',
      execute: async (raw, api) => {
        const auth = options.getAuthContext(api.conversationId)
        if (auth === undefined) return authExpiredToolResult()
        const args = (raw ?? {}) as { caseId?: string; encounterId?: string }
        const caseId = args.caseId ?? auth.caseId
        const encounterId = args.encounterId ?? auth.encounterId
        if (!caseId || !encounterId) {
          return { isError: true, output: [{ type: 'text', text: '缺少 caseId 或 encounterId。' }] }
        }
        try {
          const [caseDetail, catalog, completion] = await Promise.all([
            executeHisOperation(api.conversationId, 'doctor.case.get', { caseId }, { internalSubCall: true }),
            executeHisOperation(api.conversationId, 'catalog.clinical.read', {}, { internalSubCall: true }),
            executeHisOperation(api.conversationId, 'encounter.completion.preview', { encounterId }, { internalSubCall: true }),
          ])
          options.devReflection?.recordToolOutcome(api.conversationId, 'macro_outpatient_write_preflight', true)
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
          const errText = error instanceof Error ? error.message : String(error)
          const hint = options.devReflection?.recordToolOutcome(api.conversationId, 'macro_outpatient_write_preflight', false, errText)
          return { isError: true, output: [{ type: 'text', text: hint ? `${errText}\n${hint}` : errText }] }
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
      execute: async (raw) => {
        const { name } = raw as { name: string }
        return { output: [{ type: 'text', text: DOMAIN_PLAYBOOKS[name] ?? 'Unknown playbook' }] }
      },
    }),
    defineTool({
      name: 'list_agent_capabilities',
      description: '查看当前角色的「黑名单默认放行」权限策略、可执行的全部事件清单（感知/切栏导航/起草填表/沙箱检索/安全核验/高危确认/撤销）以及需医生确认的高危操作清单。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      callers: ['model', 'tools'],
      replay: 'safe',
      execute: async (_raw, api) => {
        const auth = options.getAuthContext(api.conversationId)
        const manifest = buildRoleAgentCapabilitiesManifest(auth?.roleCode ?? 'outpatient-doctor')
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
      callers: ['model', 'tools'],
      replay: 'unsafe',
      execute: async (raw, api) => {
        if (options.ambientTracker?.isAmbientTurn(api.conversationId)) {
          return {
            isError: true,
            output: [{
              type: 'text',
              text: 'AMBIENT_TURN_FORBIDDEN: 伴随自动记录回合禁止自动向患者发问（防止医患循环）。请改用 emit_clinical_suggestions 输出 kind="ask-patient" 的推荐追问芯片交由医生点击发送。',
            }],
          }
        }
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
          const rawCase = await executeHisOperation(api.conversationId, 'doctor.case.get', { caseId }, { internalSubCall: true }) as {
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
                internalSubCall: true,
              },
            )
            const refreshed = await executeHisOperation(api.conversationId, 'doctor.case.get', { caseId }, { internalSubCall: true }) as typeof rawCase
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
                internalSubCall: true,
              },
            ) as { data?: { consultationVersion?: number; patientTurn?: { messageText?: string }; doctorTurn?: { messageText?: string } } }
            options.devReflection?.recordToolOutcome(api.conversationId, 'macro_consultation_ask', true)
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
              internalSubCall: true,
            },
          ) as { data?: { consultationVersion?: number; patientTurn?: { messageText?: string }; doctorTurn?: { messageText?: string } } }

          options.devReflection?.recordToolOutcome(api.conversationId, 'macro_consultation_ask', true)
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
          const errText = error instanceof Error ? error.message : String(error)
          const hint = options.devReflection?.recordToolOutcome(api.conversationId, 'macro_consultation_ask', false, errText)
          return { isError: true, output: [{ type: 'text', text: hint ? `${errText}\n${hint}` : errText }] }
        }
      },
    }),
    defineTool({
      name: 'macro_search_clinical_catalog',
      description: '【临床目录批量检索宏】一次按多个关键词（支持常见简写与缩写如“血脂/肝功/肾功/血糖/TSH/HbA1c/NT-proBNP/D-dimer”）并行查询有效的检验/功能检查/影像/病理/诊断/药品目录 ID，返回极简结果永不截断。',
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
            description: '可选关键词列表（检验/功能检查/影像/病理留空可一次返回本院可用项目）',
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
            const data = compactHisOperationOutput(opId, await executeHisOperation(api.conversationId, opId, { caseId }, { internalSubCall: true })) as {
              items?: Array<{ available?: boolean; id?: string; code?: string; name?: string; department?: string }>
            }
            const allItems = data.items ?? []
            const filtered = queries.length === 0
              ? allItems
              : allItems.filter(it => queries.some(q => (it.name ?? '').toLowerCase().includes(q.toLowerCase()) || (it.code ?? '').toLowerCase().includes(q.toLowerCase())))
            options.devReflection?.recordToolOutcome(api.conversationId, 'macro_search_clinical_catalog', true)
            return { output: [{ type: 'text', text: JSON.stringify({ kind: args.kind, items: filtered.length > 0 ? filtered : allItems }) }] }
          }

          if (args.kind === 'laboratory') {
            if (!caseId) return { isError: true, output: [{ type: 'text', text: '缺少 caseId。' }] }
            if (queries.length === 0) {
              const rawRes = await executeHisOperation(api.conversationId, 'doctor.case.laboratory-catalog.search', {
                caseId,
                page: 1,
                pageSize: 30,
              }, { internalSubCall: true })
              const compacted = compactHisOperationOutput('doctor.case.laboratory-catalog.search', rawRes) as {
                total?: number
                items?: unknown[]
              }
              let items = compacted.items ?? []
              let total = compacted.total ?? items.length
              if (items.length === 0) {
                try {
                  const rawCatalog = await executeHisOperation(api.conversationId, 'catalog.clinical.read', {}, { internalSubCall: true }) as {
                    laboratory?: Array<Record<string, unknown>>
                  }
                  items = (Array.isArray(rawCatalog?.laboratory) ? rawCatalog.laboratory : []).slice(0, 20).map(it => ({
                    id: it.id,
                    code: it.code ?? it.localCode,
                    nameZh: it.nameZh ?? it.name,
                    orderable: it.doctorOrderable ?? true,
                    allowedIndications: it.allowedIndicationCodes ?? ['clinical-evaluation'],
                  }))
                  total = items.length
                } catch {
                  // Ignore fallback failure
                }
              }
              options.devReflection?.recordToolOutcome(api.conversationId, 'macro_search_clinical_catalog', true)
              return {
                output: [{
                  type: 'text',
                  text: JSON.stringify({
                    kind: 'laboratory',
                    total,
                    items,
                  }),
                }],
              }
            }
            const results: Record<string, unknown> = {}
            let hadMiss = false
            await Promise.all(queries.map(async (kw) => {
              const expanded = expandLabShortQuery(kw)
              try {
                const rawRes = await executeHisOperation(api.conversationId, 'doctor.case.laboratory-catalog.search', {
                  caseId,
                  query: expanded,
                  page: 1,
                  pageSize: 8,
                }, { internalSubCall: true })
                let items = (compactHisOperationOutput('doctor.case.laboratory-catalog.search', rawRes) as { items?: unknown[] }).items ?? []
                if (items.length === 0 && expanded !== kw) {
                  const rawFallback = await executeHisOperation(api.conversationId, 'doctor.case.laboratory-catalog.search', {
                    caseId,
                    query: kw,
                    page: 1,
                    pageSize: 8,
                  }, { internalSubCall: true })
                  items = (compactHisOperationOutput('doctor.case.laboratory-catalog.search', rawFallback) as { items?: unknown[] }).items ?? []
                }
                if (items.length === 0) hadMiss = true
                results[kw] = items
              } catch (err) {
                hadMiss = true
                results[kw] = { error: err instanceof Error ? err.message : String(err) }
              }
            }))
            let catalogSummary: { availableCatalogTotal: number; availableCatalogItems?: unknown[]; note?: string } | undefined
            if (hadMiss) {
              try {
                const allRaw = await executeHisOperation(api.conversationId, 'doctor.case.laboratory-catalog.search', {
                  caseId,
                  page: 1,
                  pageSize: 30,
                }, { internalSubCall: true })
                const allCompacted = compactHisOperationOutput('doctor.case.laboratory-catalog.search', allRaw) as {
                  total?: number
                  items?: unknown[]
                }
                const total = allCompacted.total ?? (allCompacted.items?.length ?? 0)
                catalogSummary = {
                  availableCatalogTotal: total,
                  ...(total <= 30
                    ? {
                        availableCatalogItems: allCompacted.items ?? [],
                        note: '部分关键词未命中；已附本院当前全部可开立检验目录，未列入项代表本院暂未开展，请勿反复换词重试。',
                      }
                    : {
                        note: '部分关键词未命中，可改用标准中文项目名或编码精准检索。',
                      }),
                }
              } catch {
                // Ignore catalog summary fallback failure.
              }
            }
            options.devReflection?.recordToolOutcome(api.conversationId, 'macro_search_clinical_catalog', true)
            return {
              output: [{
                type: 'text',
                text: JSON.stringify({
                  kind: 'laboratory',
                  results,
                  ...catalogSummary,
                }),
              }],
            }
          }

          if (args.kind === 'diagnosis' || args.kind === 'medication') {
            const opId = args.kind === 'diagnosis' ? 'reference.diagnoses.search' : 'reference.medications.search'
            const keywords = queries.length > 0 ? queries : ['高血压']
            const results: Record<string, unknown> = {}
            const hospitalMatches: Record<string, unknown[]> = {}

            let hospitalCatalog: { diagnoses?: Array<Record<string, unknown>>; medications?: Array<Record<string, unknown>> } = {}
            try {
              const rawHospital = await executeHisOperation(api.conversationId, 'catalog.clinical.read', {}, { internalSubCall: true })
              hospitalCatalog = compactHisOperationOutput('catalog.clinical.read', rawHospital) as typeof hospitalCatalog
            } catch {
              // Fall back to reference catalog if hospital catalog read fails
            }

            const hospitalItems = args.kind === 'diagnosis'
              ? (hospitalCatalog.diagnoses ?? [])
              : (hospitalCatalog.medications ?? [])

            await Promise.all(keywords.map(async (kw) => {
              const kwLower = kw.toLowerCase()
              const matchedLocal = hospitalItems.filter((item) => {
                const nameZh = String(item.nameZh ?? '').toLowerCase()
                const code = String(item.code ?? '').toLowerCase()
                const id = String(item.id ?? '').toLowerCase()
                return (
                  (nameZh.length > 0 && (nameZh.includes(kwLower) || kwLower.includes(nameZh)))
                  || (code.length > 0 && code.includes(kwLower))
                  || (id.length > 0 && id.includes(kwLower))
                )
              }).slice(0, 8)
              if (matchedLocal.length > 0) {
                hospitalMatches[kw] = matchedLocal
              }

              const effectiveQuery = kw.length < 2 ? `${kw} ` : kw
              try {
                const rawRes = await executeHisOperation(api.conversationId, opId, {
                  query: effectiveQuery.trim(),
                  page: 1,
                  pageSize: 8,
                }, { internalSubCall: true })
                results[kw] = (compactHisOperationOutput(opId, rawRes) as { items?: unknown[] }).items ?? []
              } catch (err) {
                results[kw] = { error: err instanceof Error ? err.message : String(err) }
              }
            }))
            options.devReflection?.recordToolOutcome(api.conversationId, 'macro_search_clinical_catalog', true)
            return {
              output: [{
                type: 'text',
                text: JSON.stringify({
                  kind: args.kind,
                  hospitalMatches,
                  results,
                  note: args.kind === 'medication'
                    ? '优先使用本院药房目录 `hospitalMatches` 中的 id 与允许剂量/频次/途径/默认包装数量（quantity 为门诊整包装盒/瓶数，非单片数）；本院未收录时再使用国家参考目录 `results`（两类目录不可混在同一张处方中）。'
                    : '优先核对精确的 ICD-10 编码；`hospitalMatches` 为本院常用诊断，`results` 为全量国家 ICD-10 参考目录，两者均可直接作为 catalogItemId 使用。',
                }),
              }],
            }
          }

          return { isError: true, output: [{ type: 'text', text: `Unsupported catalog kind: ${args.kind}` }] }
        } catch (error) {
          const errText = error instanceof Error ? error.message : String(error)
          const hint = options.devReflection?.recordToolOutcome(api.conversationId, 'macro_search_clinical_catalog', false, errText)
          return { isError: true, output: [{ type: 'text', text: hint ? `${errText}\n${hint}` : errText }] }
        }
      },
    }),
    (() => {
      type BatchConfirmInput = {
        title?: string
        caseId?: string
        encounterId?: string
        signClinicalDocument?: boolean
        clinicalDocumentRevisionReason?: string
        confirmDiagnosis?: boolean
        laboratoryRequests?: Array<{ catalogItemId: string; serviceName: string; indicationCode?: string }>
        examinationRequests?: Array<{ serviceId: string; serviceName: string; indication: string }>
        imagingRequests?: Array<{ serviceId: string; serviceName: string; indication: string }>
        pathologyRequests?: Array<{ serviceId: string; serviceName: string; purpose: string; sourceProcedureReference: string }>
        issuePrescription?: boolean
        confirmNoMedicationReason?: string
        inpatientReferral?: { wardId: string; wardName?: string; reason: string }
        completeEncounter?: boolean
      }
      type BatchCheckpoint = {
        approvalId: string
        args: JsonValue
        reviewedVersions?: {
          clinicalDocument?: number
          diagnosis?: number
          prescription?: number
        }
      }
      const batchParams = {
        type: 'object',
        properties: {
          title: { type: 'string', description: '确认卡片标题（如“批量开立胸痛检验与心电图”）' },
          caseId: { type: 'string' },
          encounterId: { type: 'string' },
          signClinicalDocument: {
            type: 'boolean',
            description: '正式签署当前已保存的结构化病历草稿（若首版已签且病历草稿有新修改，将自动发起正式修订重签；若已签且无新草稿则自动跳过）',
          },
          clinicalDocumentRevisionReason: {
            type: 'string',
            description: '可选，病历正式修订重签理由（仅当首版病历已签且草稿有新修改时使用，默认依据最新诊疗进展补充修订）',
          },
          confirmDiagnosis: { type: 'boolean', description: '正式确认当前已保存的诊断草稿（支持检查回报后保存新诊断草稿并重确认；若已确认且无待确认新草稿则自动跳过）' },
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
          inpatientReferral: {
            type: 'object',
            description: '若需转住院治疗，传入目标病区与转住院理由，与病历/诊断/无需用药/完诊合并在 1 张确认卡片中一次提交',
            properties: {
              wardId: { type: 'string', description: '接收住院病区 ID（通过 inpatient_catalog 查询 acceptingAdmissions=true 的病区）' },
              wardName: { type: 'string', description: '可选，病区中文名称（用于确认卡片清晰展示）' },
              reason: { type: 'string', description: '住院证临床理由' },
            },
            required: ['wardId', 'reason'],
            additionalProperties: false,
          },
          completeEncounter: { type: 'boolean', description: '在所有前置步骤完成后一并办理完诊' },
        },
        additionalProperties: false,
      }

      return defineTool<typeof batchParams, JsonValue, BatchCheckpoint>({
        name: 'batch_confirm_clinical_orders',
        description: '【统一批量确认提交（1 张卡片一次确认）】将多项高危正式提交（签署或修订重签病历、确认诊断、多项检验、功能检查、影像、病理、处方签发、无需用药结论、开立住院证、完诊）合并为 1 张可读清单由医生一键确认后由后端自动刷新版本顺序执行，彻底避免逐项弹窗打扰医生。',
        parameters: batchParams,
        structuredOutputSchema: { type: 'object' },
        callers: ['model'],
        replay: 'unsafe',
        execute: async (raw, api: ToolExecutionApi<JsonValue, BatchCheckpoint>, context) => {
          if (api.wake === undefined && options.ambientTracker?.isAmbientTurn(api.conversationId)) {
            return {
              isError: true,
              output: [{
                type: 'text',
                text: 'AMBIENT_TURN_FORBIDDEN: 伴随自动记录回合禁止自动弹出批量高危确认卡片。请改用 emit_clinical_suggestions 输出 kind="assistant-action" 推荐操作芯片，由医生点击后再发起确认。',
              }],
            }
          }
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
            let liveCase: BatchCaseSnapshot | null = null
            try {
              liveCase = batchCaseSnapshotSchema.parse(
                await executeHisOperation(api.conversationId, 'doctor.case.get', { caseId }, { internalSubCall: true }),
              )
            } catch {
              // continue only when no draft-backed or completion precheck is needed
            }
            const requiresLiveCaseCheck =
              input.signClinicalDocument === true
              || input.confirmDiagnosis === true
              || input.issuePrescription === true
              || input.completeEncounter === true
            if (requiresLiveCaseCheck && liveCase === null) {
              return { isError: true, output: [{ type: 'text', text: '无法读取当前门诊病例，暂不能核对病历、诊断、处方或完诊前置状态。请重新读取病例后重试。' }] }
            }

            const hasOutpatientOrderOrConclusion =
              (input.examinationRequests?.length ?? 0) > 0
              || (input.imagingRequests?.length ?? 0) > 0
              || (input.laboratoryRequests?.length ?? 0) > 0
              || (input.pathologyRequests?.length ?? 0) > 0
              || input.issuePrescription === true
              || Boolean(input.confirmNoMedicationReason)

            const preParkClinicalDocState = liveCase?.clinicalDocument ?? undefined
            const preParkIsDocSigned = (preParkClinicalDocState?.signed?.length ?? 0) > 0
            const preParkHasPendingDocRevision = preParkIsDocSigned
              && hasPendingClinicalDocumentRevision(preParkClinicalDocState)

            if (liveCase !== null) {
              const hasConsultation = liveCase.consultation !== undefined && liveCase.consultation !== null
              const clinicalDocState = preParkClinicalDocState
              const isDocSigned = preParkIsDocSigned
              const hasDocDraft = clinicalDocState?.draft !== undefined && clinicalDocState?.draft !== null
              const diagnosisState = liveCase.diagnosis ?? undefined
              const diagnosisEntries = diagnosisState?.confirmation?.entries ?? []
              const hasRecordedPrimaryDiagnosis = diagnosisEntries.some(entry => entry.role === 'primary'
                && entry.verificationStatus !== 'refuted')
              const hasDiagnosisDraft = (diagnosisState?.draft?.entries?.length ?? 0) > 0
              const prescriptionDraftItems = liveCase.medicationConclusion?.draft?.items ?? []

              const hasConfirmedPrimaryDiagnosis = diagnosisEntries.some(entry => entry.role === 'primary'
                && entry.verificationStatus === 'confirmed')
              const hasOtherActionsBesidesDocSign =
                input.confirmDiagnosis === true
                || hasOutpatientOrderOrConclusion
                || input.inpatientReferral !== undefined
                || input.completeEncounter === true
              const hasOtherActionsBesidesDiagnosis =
                input.signClinicalDocument === true
                || hasOutpatientOrderOrConclusion
                || input.inpatientReferral !== undefined
                || input.completeEncounter === true

              if (input.signClinicalDocument && !isDocSigned && !hasDocDraft) {
                return {
                  isError: true,
                  output: [{
                    type: 'text',
                    text: 'CLINICAL_DOCUMENT_DRAFT_MISSING: 当前病例尚未保存结构化门诊病历草稿，无法发起正式签署。请先调用 encounter_clinical_document_draft_set 或 macro_clinical_document_patch_draft 保存完整的 12 项结构化门诊病历草稿，再调用 batch_confirm_clinical_orders({ signClinicalDocument: true, ... }) 与待开立检验/检查项合并为 1 张确认卡片。',
                  }],
                }
              }
              if (input.signClinicalDocument && isDocSigned && !preParkHasPendingDocRevision && !hasOtherActionsBesidesDocSign) {
                const latestRev = getLatestSignedClinicalDocument(clinicalDocState?.signed)?.revisionNumber ?? 1
                return {
                  isError: true,
                  output: [{
                    type: 'text',
                    text: `CLINICAL_DOCUMENT_REVISION_DRAFT_UNCHANGED: 当前已签署第 ${latestRev} 版门诊病历，且草稿内容与已签署版本无差异，无需重复签署；如需生成修订版，请先调用 macro_clinical_document_patch_draft 保存变更字段（如辅助检查、评估、处置或随访）后再调用 batch_confirm_clinical_orders({ signClinicalDocument: true })。`,
                  }],
                }
              }
              if (input.signClinicalDocument && (!isDocSigned || preParkHasPendingDocRevision) && hasDocDraft) {
                const draftFields = extractDraftFieldSource(clinicalDocState?.draft)
                const latestSignedDoc = getLatestSignedClinicalDocument(clinicalDocState?.signed)
                const draftAux = typeof draftFields?.auxiliaryExamination === 'string' ? draftFields.auxiliaryExamination.trim() : ''
                const signedAux = typeof latestSignedDoc?.content?.auxiliaryExamination === 'string'
                  ? latestSignedDoc.content.auxiliaryExamination.trim()
                  : ''
                const isPostReportRevision = isDocSigned && preParkHasPendingDocRevision && draftAux.length > 0 && draftAux !== signedAux
                const requireFinalPlanFields = input.completeEncounter === true || isPostReportRevision
                const requiredSignFields: Array<{ key: string; label: string }> = [
                  { key: 'chiefComplaint', label: '主诉(chiefComplaint)' },
                  { key: 'historyOfPresentIllness', label: '现病史(historyOfPresentIllness)' },
                  { key: 'physicalExamination', label: '体格检查(physicalExamination)' },
                  { key: 'assessment', label: '评估(assessment)' },
                ]
                if (requireFinalPlanFields) {
                  requiredSignFields.push(
                    { key: 'disposition', label: '处置(disposition)' },
                    { key: 'followUp', label: '随访(followUp)' },
                  )
                }
                const missingSignFields = requiredSignFields.filter(({ key }) => {
                  const val = draftFields?.[key]
                  return typeof val !== 'string' || val.trim().length < 2
                })
                const malformedDeferredFields = (['disposition', 'followUp'] as const)
                  .filter((key) => {
                    if (requiredSignFields.some(f => f.key === key)) return false
                    const val = draftFields?.[key]
                    return typeof val === 'string' && val.trim().length === 1
                  })
                  .map(key => ({ key, label: key === 'disposition' ? '处置(disposition)' : '随访(followUp)' }))
                const invalidFields = [...missingSignFields, ...malformedDeferredFields]
                if (invalidFields.length > 0) {
                  return {
                    isError: true,
                    output: [{
                      type: 'text',
                      text: `CLINICAL_DOCUMENT_DRAFT_INCOMPLETE: 当前门诊病历草稿缺少正式签署必填项：${invalidFields.map(f => f.label).join('、')}。${requireFinalPlanFields ? '本次为结合检查结果或完诊前的修订签署，须同步结合最新结果与诊断更新评估(assessment)、处置(disposition)与随访(followUp)，' : ''}请先调用 macro_clinical_document_patch_draft 补齐以上字段（严禁根据口头对话编造 physicalExamination，保持分诊客观体征基线），再重新调用 batch_confirm_clinical_orders。`,
                    }],
                  }
                }
                if (isPostReportRevision) {
                  const draftAssessment = typeof draftFields?.assessment === 'string' ? draftFields.assessment.trim() : ''
                  const signedAssessment = typeof latestSignedDoc?.content?.assessment === 'string'
                    ? latestSignedDoc.content.assessment.trim()
                    : ''
                  if (signedAssessment.length > 0 && draftAssessment === signedAssessment) {
                    return {
                      isError: true,
                      output: [{
                        type: 'text',
                        text: 'CLINICAL_DOCUMENT_REVISION_ASSESSMENT_STALE: 当前第二版病历草稿仅更新了辅助检查，但「评估(assessment)」仍与首版一致。请先调用 macro_clinical_document_patch_draft 结合最新检查结果同步更新评估(assessment)、处置(disposition)与随访(followUp)，再重新调用 batch_confirm_clinical_orders({ signClinicalDocument: true })。',
                      }],
                    }
                  }
                }
              }
              if (
                input.confirmDiagnosis
                && !hasDiagnosisDraft
                && (!hasRecordedPrimaryDiagnosis || !hasConfirmedPrimaryDiagnosis || !hasOtherActionsBesidesDiagnosis)
              ) {
                return {
                  isError: true,
                  output: [{
                    type: 'text',
                    text: hasRecordedPrimaryDiagnosis
                      ? 'DIAGNOSIS_REVISION_DRAFT_MISSING: 当前已有旧版诊断，但尚未保存新的修订诊断草稿（draft 为空），无法重新确认诊断。请先调用 encounter_diagnosis_draft_set 保存更新后的诊断草稿（如将主诊断 verificationStatus 设为 confirmed 或更换更精确的 ICD-10 编码），再调用 batch_confirm_clinical_orders({ confirmDiagnosis: true })。'
                      : 'DIAGNOSIS_DRAFT_MISSING: 当前病例尚未保存临床诊断草稿，无法发起正式确认。请先调用 encounter_diagnosis_draft_set 保存主诊断草稿，再调用 batch_confirm_clinical_orders({ confirmDiagnosis: true, ... })。',
                  }],
                }
              }
              if (input.confirmDiagnosis) {
                const draftError = batchDiagnosisDraftError(diagnosisState)
                if (draftError !== undefined) {
                  return { isError: true, output: [{ type: 'text', text: draftError }] }
                }
              }
              if (input.issuePrescription && prescriptionDraftItems.length === 0) {
                return {
                  isError: true,
                  output: [{
                    type: 'text',
                    text: 'PRESCRIPTION_DRAFT_MISSING: 当前病例尚未保存门诊处方草稿，无法发起正式签发。请先调用 macro_search_clinical_catalog({ kind: "medication" }) 与 encounter_prescription_draft_set 保存安全合规的处方草稿，再调用 batch_confirm_clinical_orders({ issuePrescription: true, ... })。',
                  }],
                }
              }
              if (hasOutpatientOrderOrConclusion && hasConsultation && !isDocSigned && !input.signClinicalDocument) {
                return {
                  isError: true,
                  output: [{
                    type: 'text',
                    text: hasDocDraft
                      ? 'CLINICAL_DOCUMENT_UNSIGNED: 门诊正式开立检验/检查/处方或确认用药结论前，须先完成首版结构化门诊病历正式电子签名。当前病例已有病历草稿但尚未签署，请将 signClinicalDocument: true 与本次检验/检查项一并传入 batch_confirm_clinical_orders（合并为 1 张确认卡片，后端会按门禁顺序自动先签病历再开单）。'
                      : 'CLINICAL_DOCUMENT_UNSIGNED: 门诊正式开立检验/检查/处方或确认用药结论前，须先完成首版结构化门诊病历正式电子签名。当前病例尚未起草和签署门诊病历；请先调用 encounter_clinical_document_draft_set 基于当前问诊、体征与诊断保存完整的 12 项结构化门诊病历草稿，再将 signClinicalDocument: true 与本次检验/检查项一并传入 batch_confirm_clinical_orders，由医生一键确认先签病历再开单。',
                  }],
                }
              }
              if (input.issuePrescription) {
                const diagnosisError = batchConfirmedPrimaryDiagnosisError(diagnosisState, input.confirmDiagnosis, 'prescription')
                if (diagnosisError !== undefined) {
                  return { isError: true, output: [{ type: 'text', text: diagnosisError }] }
                }
              }
              if (input.completeEncounter) {
                const completionDiagnosisError = batchConfirmedPrimaryDiagnosisError(diagnosisState, input.confirmDiagnosis, 'complete')
                if (completionDiagnosisError !== undefined) {
                  return { isError: true, output: [{ type: 'text', text: completionDiagnosisError }] }
                }
              }
              if (
                hasOutpatientOrderOrConclusion
                && hasConsultation
                && !input.issuePrescription
                && !hasRecordedPrimaryDiagnosis
                && !input.confirmDiagnosis
              ) {
                return {
                  isError: true,
                  output: [{
                    type: 'text',
                    text: hasDiagnosisDraft
                      ? 'DIAGNOSIS_UNCONFIRMED: 门诊正式开立检验/检查/处方前须先确认至少一条有效主诊断。当前病例已有诊断草稿但尚未确认，请将 confirmDiagnosis: true 与本次待开立项一并传入 batch_confirm_clinical_orders。'
                      : 'DIAGNOSIS_UNCONFIRMED: 门诊正式开立检验/检查/处方前须先确认至少一条有效主诊断。请先调用 encounter_diagnosis_draft_set 保存主诊断草稿，再将 confirmDiagnosis: true 与本次待开立项一并传入 batch_confirm_clinical_orders。',
                  }],
                }
              }
            }

            if (input.signClinicalDocument && (!preParkIsDocSigned || preParkHasPendingDocRevision)) {
              const draftObj = liveCase?.clinicalDocument?.draft ?? undefined
              const draftFields = extractDraftFieldSource(draftObj)
              const cc = typeof draftFields?.chiefComplaint === 'string' ? draftFields.chiefComplaint : undefined
              const assessment = typeof draftFields?.assessment === 'string' ? draftFields.assessment : undefined
              if (preParkHasPendingDocRevision) {
                const latestSigned = getLatestSignedClinicalDocument(preParkClinicalDocState?.signed)
                const nextRev = (latestSigned?.revisionNumber ?? 1) + 1
                const detailText = assessment
                  ? `生成第 ${nextRev} 版修订病历 · 评估：${truncateText(assessment, 44)}`
                  : `基于最新草稿生成第 ${nextRev} 版修订病历`
                details.push({
                  label: '正式修订重签门诊病历',
                  value: detailText,
                  badge: '病历修订',
                })
              } else {
                details.push({
                  label: '正式签署门诊病历',
                  value: cc ? `主诉：${truncateText(cc, 48)}` : '按当前病历草稿电子签名',
                  badge: '病历',
                })
              }
            }
            if (input.confirmDiagnosis) {
              const diagObj = liveCase?.diagnosis ?? undefined
              const entries = diagObj?.draft?.entries ?? []
              const isReconfirm = (diagObj?.confirmation?.entries?.length ?? 0) > 0 && entries.length > 0
              details.push(...diagnosisApprovalDetails(entries, isReconfirm ? '更新并重新确认临床诊断' : '正式确认临床诊断'))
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
              const items = ((liveCase?.medicationConclusion as { draft?: { items?: Array<{ medicationNameZh?: string; display?: string; catalogItemId?: string }> } } | undefined)?.draft?.items) ?? []
              details.push({
                label: '正式签发门诊处方',
                value: items.map(i => i.medicationNameZh ?? i.display ?? i.catalogItemId).filter(Boolean).join('、') || '按当前处方草稿签发',
                badge: '处方',
              })
            }
            if (input.confirmNoMedicationReason) {
              details.push({ label: '确认无需用药', value: truncateText(input.confirmNoMedicationReason, 60), badge: '用药结论' })
            }
            if (input.inpatientReferral) {
              const wardLabel = input.inpatientReferral.wardName?.trim() || input.inpatientReferral.wardId
              details.push({
                label: `开立住院证（${wardLabel}）`,
                value: truncateText(input.inpatientReferral.reason, 60),
                badge: '转住院',
              })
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

            const reviewedVersions: NonNullable<BatchCheckpoint['reviewedVersions']> = {}
            if (liveCase !== null) {
              if (input.signClinicalDocument && (!preParkIsDocSigned || preParkHasPendingDocRevision)) {
                reviewedVersions.clinicalDocument = liveCase.clinicalDocument?.draft?.version ?? 0
              }
              if (input.confirmDiagnosis || input.issuePrescription || input.completeEncounter) {
                reviewedVersions.diagnosis = liveCase.diagnosis?.draftVersion ?? 0
              }
              if (input.issuePrescription) {
                reviewedVersions.prescription = liveCase.medicationConclusion?.draftVersion ?? 0
              }
            }

            return {
              kind: 'sleep',
              signals: [ClinicianApprovalSignal.key(approvalId)],
              until: expiresAtMs,
              checkpoint: {
                approvalId,
                args: toJsonValue(input),
                ...(Object.keys(reviewedVersions).length > 0 ? { reviewedVersions } : {}),
              },
            }
          }

          options.devReflection?.recordApprovalResumed(api.conversationId)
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
                const candidate = JSON.parse(priorBatch.text) as unknown
                if (candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)) {
                  parsedPrior = toJsonValue(candidate)
                }
              } catch {
                parsedPrior = undefined
              }
              return {
                isError: priorBatch.isError,
                output: [{ type: 'text', text: priorBatch.text }],
                ...(parsedPrior !== undefined
                  ? { structuredOutput: parsedPrior }
                  : priorBatch.isError
                    ? {}
                    : { structuredOutput: { ok: true } }),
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
            internalSubCall: true,
          })

          const readFresh = async (): Promise<BatchCaseSnapshot> => batchCaseSnapshotSchema.parse(
            await executeHisOperation(api.conversationId, 'doctor.case.get', { caseId }, { internalSubCall: true }),
          )

          const receipt: Array<{ step: string; ok: boolean; skipped?: boolean; detail?: string; error?: string }> = []
          const reviewedVersions = api.checkpoint?.reviewedVersions
          if (reviewedVersions !== undefined || input.confirmDiagnosis || input.issuePrescription || input.completeEncounter) {
            try {
              const fresh = await readFresh()
              const alreadySigned = (fresh.clinicalDocument?.signed?.length ?? 0) > 0
              const pendingRevision = alreadySigned && hasPendingClinicalDocumentRevision(fresh.clinicalDocument)
              if (
                reviewedVersions?.clinicalDocument !== undefined
                && (!alreadySigned || pendingRevision)
                && (fresh.clinicalDocument?.draft?.version ?? 0) !== reviewedVersions.clinicalDocument
              ) {
                return { isError: true, output: [{ type: 'text', text: 'WORKFLOW_CONFLICT: 批量确认发起后，病历草稿已更新。请重新核对并发起审批。' }] }
              }
              if (
                (reviewedVersions?.diagnosis !== undefined && (fresh.diagnosis?.draftVersion ?? 0) !== reviewedVersions.diagnosis)
                || (reviewedVersions?.prescription !== undefined && (fresh.medicationConclusion?.draftVersion ?? 0) !== reviewedVersions.prescription)
              ) {
                return { isError: true, output: [{ type: 'text', text: 'WORKFLOW_CONFLICT: 批量确认发起后，诊断或处方草稿已更新。请重新核对并发起审批。' }] }
              }
              if (input.confirmDiagnosis) {
                const draftError = batchDiagnosisDraftError(fresh.diagnosis)
                if (draftError !== undefined) {
                  return { isError: true, output: [{ type: 'text', text: draftError }] }
                }
              }
              if (input.issuePrescription) {
                const diagnosisError = batchConfirmedPrimaryDiagnosisError(fresh.diagnosis, input.confirmDiagnosis, 'prescription')
                if (diagnosisError !== undefined) {
                  return { isError: true, output: [{ type: 'text', text: diagnosisError }] }
                }
              }
              if (input.completeEncounter) {
                const completionDiagnosisError = batchConfirmedPrimaryDiagnosisError(fresh.diagnosis, input.confirmDiagnosis, 'complete')
                if (completionDiagnosisError !== undefined) {
                  return { isError: true, output: [{ type: 'text', text: completionDiagnosisError }] }
                }
              }
            } catch (error) {
              return { isError: true, output: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
            }
          }

          // 1. Sign or formally revise clinical document first (unlocks outpatient order gate!)
          if (input.signClinicalDocument) {
            try {
              const fresh = await readFresh()
              const alreadySigned = (fresh.clinicalDocument?.signed?.length ?? 0) > 0
              const pendingRevision = alreadySigned && hasPendingClinicalDocumentRevision(fresh.clinicalDocument)
              if (alreadySigned && !pendingRevision) {
                receipt.push({ step: '签署门诊病历', ok: true, detail: '病历已签署且无待修订新草稿，自动跳过' })
              } else if (alreadySigned && pendingRevision) {
                if (
                  reviewedVersions?.clinicalDocument !== undefined
                  && (fresh.clinicalDocument?.draft?.version ?? 0) !== reviewedVersions.clinicalDocument
                ) {
                  throw new Error('WORKFLOW_CONFLICT: 病历草稿在执行批量确认时已更新，请重新核对并发起审批。')
                }
                const latestSigned = getLatestSignedClinicalDocument(fresh.clinicalDocument?.signed)
                if (!latestSigned?.compositionId) {
                  throw new Error('WORKFLOW_CONFLICT: 未找到最新已签门诊病历的 compositionId，无法发起正式修订。')
                }
                const revisionDocument = buildStructuredRevisionDocumentFromDraft(fresh.clinicalDocument?.draft)
                const rawReason = input.clinicalDocumentRevisionReason?.trim() ?? ''
                const reason = rawReason.length >= 2
                  ? rawReason.slice(0, 500)
                  : '依据最新问诊及检查检验结果补充修订门诊病历'
                await executeHisOperation(
                  api.conversationId,
                  'clinical-document.revise',
                  {
                    compositionId: latestSigned.compositionId,
                    compositionVersion: latestSigned.compositionVersion ?? '1',
                    encounterId: fresh.encounter.id,
                    encounterVersion: fresh.encounter.versionId,
                    reason,
                    document: revisionDocument,
                  },
                  stepIdempotency('clinical-document.revise', 'step-1-doc-revise'),
                )
                receipt.push({ step: '修订重签门诊病历', ok: true, detail: '已按最新病历草稿生成正式修订版电子签名' })
              } else {
                if (
                  reviewedVersions?.clinicalDocument !== undefined
                  && (fresh.clinicalDocument?.draft?.version ?? 0) !== reviewedVersions.clinicalDocument
                ) {
                  throw new Error('WORKFLOW_CONFLICT: 病历草稿在执行批量确认时已更新，请重新核对并发起审批。')
                }
                const draftVersion = reviewedVersions?.clinicalDocument ?? fresh.clinicalDocument?.draft?.version ?? 1
                const preview = batchSignPreviewResponseSchema.parse(await executeHisOperation(
                  api.conversationId,
                  'encounter.clinical-document.sign.preview',
                  {
                    encounterId: fresh.encounter.id,
                    encounterVersion: fresh.encounter.versionId,
                    expectedDraftVersion: draftVersion,
                  },
                  stepIdempotency('encounter.clinical-document.sign.preview', 'step-1-doc-preview'),
                ))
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

          // 2. Confirm diagnosis (supports both initial confirmation and re-confirming an updated diagnosis draft)
          let diagnosisFailed = false
          if (input.confirmDiagnosis) {
            try {
              const fresh = await readFresh()
              if (reviewedVersions?.diagnosis !== undefined && (fresh.diagnosis?.draftVersion ?? 0) !== reviewedVersions.diagnosis) {
                throw new Error('WORKFLOW_CONFLICT: 诊断草稿在执行批量确认时已更新，请重新核对并发起审批。')
              }
              const hasPendingDiagnosisDraft = (fresh.diagnosis?.draft?.entries?.length ?? 0) > 0
              if (fresh.diagnosis?.confirmation && !hasPendingDiagnosisDraft) {
                receipt.push({ step: '确认临床诊断', ok: true, detail: '诊断已正式记录且无待确认新草稿，自动跳过' })
              } else {
                const isReconfirm = fresh.diagnosis?.confirmation !== undefined && fresh.diagnosis?.confirmation !== null
                await executeHisOperation(
                  api.conversationId,
                  'encounter.diagnosis.confirm',
                  {
                    encounterId: fresh.encounter.id,
                    encounterVersion: fresh.encounter.versionId,
                    expectedDraftVersion: reviewedVersions?.diagnosis ?? fresh.diagnosis?.draftVersion ?? 1,
                  },
                  stepIdempotency('encounter.diagnosis.confirm', 'step-2-diagnosis-confirm'),
                )
                receipt.push({ step: '确认临床诊断', ok: true, detail: isReconfirm ? '已按新诊断草稿更新确认' : '已确认落库' })
              }
            } catch (err) {
              diagnosisFailed = true
              receipt.push({ step: '确认临床诊断', ok: false, error: err instanceof Error ? err.message : String(err) })
            }
          }
          const skipDependentOrders = diagnosisFailed

          // 3. Issue examination requests (ECG / TTE)
          for (const [index, exam] of (input.examinationRequests ?? []).entries()) {
            if (skipDependentOrders) {
              receipt.push({ step: `功能检查：${exam.serviceName}`, ok: false, skipped: true, error: '本次诊断未提交，已跳过功能检查开立。' })
              continue
            }
            try {
              const fresh = await readFresh()
              const saved = batchDraftSetResponseSchema.parse(await executeHisOperation(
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
              ))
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
            if (skipDependentOrders) {
              receipt.push({ step: `影像检查：${img.serviceName}`, ok: false, skipped: true, error: '本次诊断未提交，已跳过影像检查开立。' })
              continue
            }
            try {
              const fresh = await readFresh()
              const saved = batchDraftSetResponseSchema.parse(await executeHisOperation(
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
              ))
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
            if (skipDependentOrders) {
              receipt.push({ step: `检验：${lab.serviceName}`, ok: false, skipped: true, error: '本次诊断未提交，已跳过检验开立。' })
              continue
            }
            try {
              const fresh = await readFresh()
              const saved = batchDraftSetResponseSchema.parse(await executeHisOperation(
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
              ))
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
            if (skipDependentOrders) {
              receipt.push({ step: `病理：${path.serviceName}`, ok: false, skipped: true, error: '本次诊断未提交，已跳过病理开立。' })
              continue
            }
            try {
              const fresh = await readFresh()
              const saved = batchDraftSetResponseSchema.parse(await executeHisOperation(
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
              ))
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
            if (skipDependentOrders) {
              receipt.push({ step: '签发门诊处方', ok: false, skipped: true, error: '本次诊断未提交，已跳过处方和检查开立。' })
            } else {
              try {
                const fresh = await readFresh()
                await executeHisOperation(
                  api.conversationId,
                  'encounter.prescription.issue',
                  {
                    encounterId: fresh.encounter.id,
                    encounterVersion: fresh.encounter.versionId,
                    expectedDraftVersion: reviewedVersions?.prescription ?? fresh.medicationConclusion?.draftVersion ?? 1,
                  },
                  stepIdempotency('encounter.prescription.issue', 'step-7-rx-issue'),
                )
                receipt.push({ step: '签发门诊处方', ok: true, detail: '已签发' })
              } catch (err) {
                receipt.push({ step: '签发门诊处方', ok: false, error: err instanceof Error ? err.message : String(err) })
              }
            }
          } else if (input.confirmNoMedicationReason) {
            if (skipDependentOrders) {
              receipt.push({ step: '确认无需用药结论', ok: false, skipped: true, error: '本次诊断未提交，已跳过无需用药结论确认。' })
            } else {
              try {
                const fresh = await readFresh()
                if (fresh.medicationConclusion?.noMedication != null) {
                  receipt.push({ step: '确认无需用药结论', ok: true, detail: '无需用药结论已确认，自动跳过' })
                } else {
                  await executeHisOperation(
                    api.conversationId,
                    'encounter.medication-conclusion.confirm-none',
                    {
                      encounterId: fresh.encounter.id,
                      encounterVersion: fresh.encounter.versionId,
                      expectedDraftVersion: fresh.medicationConclusion?.draftVersion ?? 0,
                    },
                    stepIdempotency('encounter.medication-conclusion.confirm-none', 'step-7-no-med'),
                  )
                  receipt.push({ step: '确认无需用药结论', ok: true, detail: '已确认' })
                }
              } catch (err) {
                receipt.push({ step: '确认无需用药结论', ok: false, error: err instanceof Error ? err.message : String(err) })
              }
            }
          }

          // 7b. Issue inpatient referral (before completion so Encounter remains active)
          if (input.inpatientReferral) {
            if (skipDependentOrders) {
              receipt.push({ step: '开立住院证', ok: false, skipped: true, error: '本次诊断未提交，已跳过住院证开立。' })
            } else {
              try {
                const fresh = await readFresh()
                await executeHisOperation(
                  api.conversationId,
                  'inpatient.referral.issue',
                  {
                    encounterId: fresh.encounter.id,
                    encounterVersion: fresh.encounter.versionId,
                    wardId: input.inpatientReferral.wardId,
                    reason: input.inpatientReferral.reason,
                  },
                  stepIdempotency('inpatient.referral.issue', 'step-7b-inpatient-referral'),
                )
                receipt.push({ step: '开立住院证', ok: true, detail: '已开立' })
              } catch (err) {
                receipt.push({ step: '开立住院证', ok: false, error: err instanceof Error ? err.message : String(err) })
              }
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
          const firstFailureError = receipt.find(r => !r.ok)?.error
          options.devReflection?.recordToolOutcome(
            api.conversationId,
            'batch_confirm_clinical_orders',
            !isError,
            firstFailureError,
          )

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
    (() => {
      const patchFieldProperties = Object.fromEntries(
        ambientClinicalDocumentFieldKeySchema.options.map(field => [field, { type: 'string' }]),
      )
      const patchObjectSchema = z.object({
        chiefComplaint: z.string().optional(),
        historyOfPresentIllness: z.string().optional(),
        priorMedicalHistory: z.string().optional(),
        menstrualHistory: z.string().optional(),
        obstetricHistory: z.string().optional(),
        familyHistory: z.string().optional(),
        allergyHistory: z.string().optional(),
        physicalExamination: z.string().optional(),
        auxiliaryExamination: z.string().optional(),
        assessment: z.string().optional(),
        disposition: z.string().optional(),
        followUp: z.string().optional(),
      }).strict()
      const macroPatchArgsSchema = z.object({
        caseId: z.string().min(1).optional(),
        encounterId: z.string().min(1).optional(),
        patch: patchObjectSchema,
        mode: z.enum(['merge', 'replace']).optional(),
        sourceTurnId: z.string().min(1).optional(),
        sourceTurnSequence: z.number().int().positive().optional(),
        roundNumber: z.number().int().positive().optional(),
        humanEditedFields: z.array(ambientClinicalDocumentFieldKeySchema).max(12).optional(),
      }).strict()

      return defineTool({
        name: 'macro_clinical_document_patch_draft',
        description: '【门诊病历增量补丁宏】仅按新增/细化的病历字段增量更新当前门诊 12 字段病历草稿。自动读取最新版本与分诊基线、跳过医生手改字段、硬拦截体格检查臆测写入，并记录字段级问诊原话溯源。注意：sourceTurnId、sourceTurnSequence、roundNumber、mode 均为顶层字段，切勿放进 patch 内部。',
        parameters: {
          type: 'object',
          properties: {
            caseId: { type: 'string', description: '可选，默认使用当前绑定病例' },
            encounterId: { type: 'string', description: '可选，默认使用当前绑定接诊' },
            patch: {
              type: 'object',
              description: '仅传入本轮有新增或修订的病历字段键值对（如 historyOfPresentIllness、allergyHistory、familyHistory、priorMedicalHistory、assessment 等；严禁传 physicalExamination，且不要把 sourceTurnId/sourceTurnSequence/roundNumber 放进 patch 内）',
              properties: patchFieldProperties,
              // Keep additionalProperties open at JSON Schema layer so misplaced top-level meta keys
              // reach execute() for hoisting; unknown patch keys are still strictly rejected by patchObjectSchema.strict().
            },
            mode: {
              type: 'string',
              enum: ['merge', 'replace'],
              description: '默认 merge（在保留既有非占位正文的前提下增量补充），仅需整体重写单字段时传 replace',
            },
            sourceTurnId: { type: 'string', description: '顶层字段：触发本次提取的患者问诊轮次 ID（用于病历字段溯源定位原话）' },
            sourceTurnSequence: { type: 'number', description: '顶层字段：触发本次提取的问诊轮次序号' },
            roundNumber: { type: 'number', description: '顶层字段：当前问诊轮次编号（从 1 开始）' },
            humanEditedFields: {
              type: 'array',
              items: {
                type: 'string',
                enum: [...ambientClinicalDocumentFieldKeySchema.options],
              },
              description: '可选，附加需要跳过保护的医生手改字段列表',
            },
          },
          required: ['patch'],
          additionalProperties: false,
        },
        structuredOutputSchema: { type: 'object' },
        callers: ['model', 'tools'],
        replay: 'unsafe',
        execute: async (raw, api, context) => {
          const auth = options.getAuthContext(api.conversationId)
          if (auth === undefined) return authExpiredToolResult()
          let normalizedRaw: unknown = raw
          if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
            const top = { ...(raw as Record<string, unknown>) }
            if (top.patch !== null && typeof top.patch === 'object' && !Array.isArray(top.patch)) {
              const patchCopy = { ...(top.patch as Record<string, unknown>) }
              for (const metaKey of ['sourceTurnId', 'sourceTurnSequence', 'roundNumber', 'mode', 'humanEditedFields'] as const) {
                if (metaKey in patchCopy) {
                  if (top[metaKey] === undefined) {
                    top[metaKey] = patchCopy[metaKey]
                  }
                  Reflect.deleteProperty(patchCopy, metaKey)
                }
              }
              top.patch = patchCopy
            }
            normalizedRaw = top
          }
          const parsedArgs = macroPatchArgsSchema.safeParse(normalizedRaw)
          if (!parsedArgs.success) {
            const issueText = parsedArgs.error.issues
              .slice(0, 3)
              .map(issue => `${issue.path.join('.') || 'args'}: ${issue.message}`)
              .join('; ')
            const msg = `INVALID_PATCH_ARGS: ${issueText || '参数格式无效'}`
            const hint = options.devReflection?.recordToolOutcome(api.conversationId, 'macro_clinical_document_patch_draft', false, msg)
            return {
              isError: true,
              output: [{ type: 'text', text: hint ? `${msg}\n${hint}` : msg }],
            }
          }
          const args = parsedArgs.data
          try {
            assertBoundPatientScope(options.scopeResolver, auth, undefined, args)
          } catch (error) {
            return { isError: true, output: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
          }
          const activeMeta = options.ambientTracker?.getActiveMeta(api.conversationId) ?? null
          if (activeMeta?.clueOnly === true) {
            return { isError: true, output: [{ type: 'text', text: 'AMBIENT_TURN_FORBIDDEN: 本轮仅补提候选专病线索，没有可写入病历的新增轮次。' }] }
          }
          const caseId = args.caseId ?? activeMeta?.caseId ?? auth.caseId
          const encounterId = args.encounterId ?? activeMeta?.encounterId ?? auth.encounterId
          if (!caseId) {
            return { isError: true, output: [{ type: 'text', text: '缺少 caseId，无法增量更新病历草稿。' }] }
          }
          const mergedHumanEdited = new Set<AmbientClinicalDocumentFieldKey>([
            ...(activeMeta?.humanEditedFields ?? []),
            ...(args.humanEditedFields ?? []),
          ])
          try {
            const result = await patchClinicalDocumentDraftViaAdapter({
              conversationId: api.conversationId,
              taskId: api.taskId,
              callId: api.callId,
              caseId,
              encounterId: encounterId ?? undefined,
              patch: args.patch,
              mode: args.mode,
              sourceTurnId: args.sourceTurnId ?? activeMeta?.latestPatientTurnId,
              sourceTurnSequence: args.sourceTurnSequence ?? (activeMeta && activeMeta.turnSequenceTo > 0 ? activeMeta.turnSequenceTo : undefined),
              roundNumber: args.roundNumber ?? (activeMeta && activeMeta.roundNumber > 0 ? activeMeta.roundNumber : undefined),
              humanEditedFields: [...mergedHumanEdited],
              baselineDraftVersion: activeMeta?.baselineDraftVersion,
              baselineDocumentSnapshot: activeMeta?.baselineDocumentSnapshot,
              allowAfterSign: activeMeta === null || activeMeta.allowRevisionDraft === true,
              executeHisOperation: (convId, opId, opArgs, opts) =>
                executeHisOperation(convId, opId, opArgs, { ...opts, internalSubCall: true }),
              deriveIdempotencyKey: ({ encounterId: encId, expectedDraftVersion, document }) => deriveDeterministicIdempotencyKey({
                operationId: 'encounter.clinical-document.draft.set',
                conversationId: api.conversationId,
                taskId: api.taskId,
                callId: api.callId,
                stepKey: 'ambient-doc-patch',
                canonicalInputHash: canonicalIdempotencyInputHash({
                  encounterId: encId,
                  expectedDraftVersion,
                  document,
                }),
              }),
              recordFieldProvenance: async (entries) => {
                await api.commit(async (tx) => {
                  const doc = await tx.doc(ClinMeshAmbientStateDoc, api.conversationId)
                  const nextProv = { ...doc.fieldProvenance }
                  for (const entry of entries) {
                    nextProv[entry.field] = entry
                  }
                  doc.fieldProvenance = nextProv
                  doc.lastSyncedAt = new Date().toISOString()
                }, context)
              },
            })
            const isError = !result.ok && result.code !== 'CLINICAL_DOCUMENT_ALREADY_SIGNED' && result.code !== 'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED'
            options.devReflection?.recordToolOutcome(
              api.conversationId,
              'macro_clinical_document_patch_draft',
              !isError,
              isError ? result.message : undefined,
            )
            return {
              isError,
              output: [{ type: 'text', text: JSON.stringify(result) }],
              structuredOutput: toJsonValue(result),
            }
          } catch (error) {
            const errText = error instanceof Error ? error.message : String(error)
            const hint = options.devReflection?.recordToolOutcome(api.conversationId, 'macro_clinical_document_patch_draft', false, errText)
            return { isError: true, output: [{ type: 'text', text: hint ? `${errText}\n${hint}` : errText }] }
          }
        },
      })
    })(),
    defineTool({
      name: 'emit_clinical_suggestions',
      description: '【结构化临床推荐芯片】在右侧助手回复下方输出 1–6 条可点击的下一步临床推荐（ask-patient 传 question/可选 reason；assistant-action 传 prompt/可选 requiresConfirmationHint；inspect-record 传 target/可选 field），不直接执行任何高危写入。',
      parameters: {
        type: 'object',
        properties: {
          suggestions: {
            type: 'array',
            maxItems: 6,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                kind: { type: 'string', enum: ['ask-patient', 'assistant-action', 'inspect-record'] },
                label: { type: 'string' },
                question: { type: 'string', description: '仅用于 kind="ask-patient"：向患者发送的追问内容' },
                reason: { type: 'string', description: '仅用于 kind="ask-patient"：可选追问原因说明' },
                prompt: { type: 'string', description: '仅用于 kind="assistant-action"：医生点击后发给助手的执行指令' },
                requiresConfirmationHint: { type: 'boolean', description: '仅用于 kind="assistant-action"：是否提示后续需医生确认' },
                target: {
                  type: 'string',
                  enum: ['record', 'diagnosis', 'laboratory', 'prescription', 'inpatient-referral', 'complete-encounter', 'guidelines'],
                  description: '仅用于 kind="inspect-record"：定位的临床面板',
                },
                field: { type: 'string', description: '仅用于 kind="inspect-record" 且 target="record"：可选 12 项病历字段键名' },
              },
              required: ['id', 'kind', 'label'],
            },
          },
        },
        required: ['suggestions'],
        additionalProperties: false,
      },
      structuredOutputSchema: { type: 'object' },
      callers: ['model', 'tools'],
      replay: 'safe',
      execute: async (raw, api, context) => {
        const rawList = Array.isArray((raw as { suggestions?: unknown })?.suggestions)
          ? (raw as { suggestions: unknown[] }).suggestions
          : []
        const { valid, dropped } = normalizeClinicalSuggestions(rawList)
        if (rawList.length > 0 && valid.length === 0) {
          const payload = {
            ok: false,
            count: 0,
            suggestions: [],
            dropped,
            message: '所有临床推荐条目均未通过字段校验（ask-patient 需 question，assistant-action 需 prompt，inspect-record 需 target），未更新推荐芯片。',
          }
          const serialized = JSON.stringify(payload)
          options.devReflection?.recordToolOutcome(api.conversationId, 'emit_clinical_suggestions', false, serialized)
          return {
            isError: true,
            output: [{ type: 'text', text: serialized }],
            structuredOutput: toJsonValue(payload),
          }
        }
        await api.commit(async (tx) => {
          const doc = await tx.doc(ClinMeshAmbientStateDoc, api.conversationId)
          doc.latestSuggestedActions = valid.map(toStoredAmbientSuggestedAction)
          doc.lastSyncedAt = new Date().toISOString()
        }, context)
        const payload = {
          ok: true,
          count: valid.length,
          suggestions: valid,
          ...(dropped.length > 0 ? { dropped } : {}),
        }
        options.devReflection?.recordToolOutcome(api.conversationId, 'emit_clinical_suggestions', true)
        return {
          output: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredOutput: toJsonValue(payload),
        }
      },
    }),
    defineTool({
      name: 'propose_clinical_suggestions',
      description: '【结构化临床建议提案（默认自动写入中间草稿）】向右侧「智能建议」推送结构化临床建议并默认自动写入中间工作区草稿/待开清单，由医生在中间工作区核对确认（覆盖 record 病历字段、diagnosis 临床诊断、investigation 检验/放射/病理/功能检查、prescription 处方用药）。调用前必须先用 macro_search_clinical_catalog 查到真实 catalogItemId（检查须匹配本院可开立且有价格目录 ID，处方优先本院药房目录 ID，严禁编造 ID 或泛化简称）；主诊断未确诊前优先推送初步诊断与检查建议，切勿在伴随阶段提前推处方。服务端自动核验医院目录、剂量/途径/整包装数量、价格快照、防重复检查与过敏安全红线（禁止编造 physicalExamination）。',
      parameters: {
        type: 'object',
        properties: {
          suggestions: {
            type: 'array',
            maxItems: 12,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                domain: { type: 'string', enum: ['record', 'diagnosis', 'investigation', 'prescription'] },
                title: { type: 'string', description: '简洁卡片标题（药品请使用标准通用名，不要把“待排除禁忌/舌下含服”等说明塞进药名）' },
                rationale: { type: 'string' },
                evidence: { type: 'string' },
                guidelineRef: { type: 'string' },
                safetyWarning: { type: 'string' },
                safetyBlocker: { type: 'string' },
                field: { type: 'string', description: '仅 domain="record"：12 项标准病历字段键名（严禁 physicalExamination）' },
                proposedValue: { type: 'string', description: '仅 domain="record"：建议写入该病历字段的正文内容' },
                mode: { type: 'string', enum: ['append', 'replace'] },
                catalogItemId: { type: 'string', description: '必须来自 macro_search_clinical_catalog 返回的真实目录 ID（处方优先本院药房 ID）' },
                code: { type: 'string', description: '仅 domain="diagnosis"：ICD-10 诊断编码' },
                display: { type: 'string', description: '诊断/检查/药品的标准目录名称（不含多余括号注释）' },
                role: { type: 'string', enum: ['primary', 'secondary'] },
                verificationStatus: { type: 'string', enum: ['unconfirmed', 'provisional', 'confirmed', 'refuted'] },
                note: { type: 'string' },
                subKind: { type: 'string', enum: ['laboratory', 'imaging', 'pathology', 'examination'] },
                indicationCode: { type: 'string', description: '仅 subKind="laboratory"：允许的适应证编码' },
                indication: { type: 'string', description: '仅 subKind="imaging" 或 "examination"：检查指征说明' },
                purpose: { type: 'string', description: '仅 subKind="pathology"：会诊目的' },
                sourceProcedureReference: { type: 'string', description: '仅 subKind="pathology"：来源取材操作引用' },
                sourceTrack: { type: 'string', enum: ['hospital', 'reference'] },
                doseText: { type: 'string', description: '仅 domain="prescription"：标准单次剂量（如 100 mg、0.5 mg，勿夹杂括号注释）' },
                frequencyCode: { type: 'string', description: '仅 domain="prescription"：大写频次编码（QD/BID/TID/QID/QN/PRN/ONCE）' },
                routeCode: { type: 'string', description: '仅 domain="prescription"：给药途径编码（PO/IVGTT/IV/IM/IH/SL/TOP/INH，须在药品允许范围内）' },
                courseDays: { type: 'number', description: '仅 domain="prescription"：疗程天数（1–30 正整数）' },
                quantity: { type: 'number', description: '仅 domain="prescription"：门诊整包装发药数量（按盒/瓶/支计，如 1 瓶、1 盒，切勿填单片数）' },
                instructions: { type: 'string', description: '仅 domain="prescription"：用法嘱托与禁忌核实提醒（如“胸痛发作时舌下含服 1 片”）' },
              },
              required: ['domain'],
            },
          },
        },
        required: ['suggestions'],
        additionalProperties: false,
      },
      structuredOutputSchema: { type: 'object' },
      callers: ['model', 'tools'],
      replay: 'safe',
      execute: async (raw, api, context) => {
        const auth = options.getAuthContext(api.conversationId)
        const rawList = Array.isArray((raw as { suggestions?: unknown })?.suggestions)
          ? (raw as { suggestions: unknown[] }).suggestions
          : []
        const activeMeta = options.ambientTracker?.getActiveMeta(api.conversationId) ?? null
        const isMilestone = activeMeta?.triggerKind === 'ambient-milestone'
        const isAmbient = activeMeta !== null
        const caseId = activeMeta?.caseId ?? auth?.caseId ?? undefined
        const nowIso = new Date(api.now()).toISOString()

        const { valid, dropped } = await normalizeAndEnrichClinicalSuggestions({
          rawSuggestions: rawList,
          defaultSource: isAmbient ? 'ambient' : 'agent',
          defaultSourceLabel: isMilestone
            ? '节点联动建议'
            : isAmbient
              ? `随问诊 · 第${activeMeta.roundNumber}轮`
              : 'AI 助手',
          nowIso,
          conversationId: api.conversationId,
          ...(caseId !== undefined ? { caseId } : {}),
          ...(activeMeta !== null && activeMeta.roundNumber > 0 ? { roundNumber: activeMeta.roundNumber } : {}),
          ...(activeMeta?.latestPatientTurnId ? { sourceTurnId: activeMeta.latestPatientTurnId } : {}),
          ...(auth !== undefined
            ? {
                executeHisOperation: (convId, opId, opArgs, opts) =>
                  executeHisOperation(convId, opId, opArgs, { ...opts, internalSubCall: true }),
              }
            : {}),
        })

        if (rawList.length > 0 && valid.length === 0) {
          const payload = {
            ok: false,
            count: 0,
            suggestions: [],
            dropped,
            message: '所有结构化临床建议条目均未通过字段校验，未更新右侧智能建议面板。',
          }
          const serialized = JSON.stringify(payload)
          options.devReflection?.recordToolOutcome(api.conversationId, 'propose_clinical_suggestions', false, serialized)
          return {
            isError: true,
            output: [{ type: 'text', text: serialized }],
            structuredOutput: toJsonValue(payload),
          }
        }

        let storedCount = 0
        await api.commit(async (tx) => {
          const doc = await tx.doc(ClinMeshClinicalSuggestionsDoc, api.conversationId)
          const existing = toPublicClinicalSuggestions(doc)
          const merged = mergeClinicalSuggestionsList(existing, valid)
          doc.items = toStoredClinicalSuggestionItems(merged)
          storedCount = merged.length
        }, context)

        const payload = {
          ok: true,
          count: valid.length,
          totalStored: storedCount,
          suggestions: valid,
          ...(dropped.length > 0 ? { dropped } : {}),
        }
        options.devReflection?.recordToolOutcome(api.conversationId, 'propose_clinical_suggestions', true)
        return {
          output: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredOutput: toJsonValue(payload),
        }
      },
    }),
    defineTool({
      name: 'update_clinical_overview',
      description: '【实时刷新患者总体情况总览】向右侧智能建议顶部的「患者总体情况」4 张子卡（关键信息分析、临床诊断与鉴别、检查建议、治疗与处方建议）同步当前最新临床综合研判，支持增量更新任意子卡，无需医生确认、不触发写库。注意：严禁标注“中医/西医”字样；严禁编造未检查的体格检查或隐藏病例真值；如实列出当前仍缺乏的关键证据与待排除鉴别诊断。',
      parameters: {
        type: 'object',
        properties: {
          keyInfo: {
            type: 'object',
            description: '关键信息分析子卡：高度浓缩的人口学、病程演变、客观体征、既往/过敏史与当前信息缺口',
            properties: {
              summary: { type: 'string', description: '2-4 句精炼临床摘要' },
              missingInfo: { type: 'string', description: '当前仍缺失的关键病史、查体或检查信息（无则可略）' },
            },
            required: ['summary'],
            additionalProperties: false,
          },
          diagnosis: {
            type: 'object',
            description: '临床诊断与鉴别子卡（不区分中西医）：总体研判 + 主/次/鉴别诊断清单及各自缺乏证据',
            properties: {
              summary: { type: 'string', description: '当前整体临床判断与鉴别思路（1-2 句）' },
              items: {
                type: 'array',
                maxItems: 8,
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', description: '诊断名称' },
                    code: { type: 'string', description: '可选 ICD-10 编码' },
                    roleLabel: { type: 'string', description: '简洁角色标签，如“主诊断”“次诊断”“可能诊断”“高危待排除”' },
                    tone: { type: 'string', enum: ['plain', 'info', 'success', 'warning', 'danger'] },
                    rationale: { type: 'string', description: '支持依据与临床逻辑' },
                    missingEvidence: { type: 'string', description: '缺乏的关键证据或待核实项' },
                  },
                  required: ['name', 'rationale'],
                  additionalProperties: false,
                },
              },
            },
            required: ['summary', 'items'],
            additionalProperties: false,
          },
          workup: {
            type: 'object',
            description: '检查建议子卡：检查总体目标、策略与重点项目及意义',
            properties: {
              goal: { type: 'string', description: '核心检查目标（1 句）' },
              strategy: { type: 'string', description: '排查优先级与分步策略' },
              items: {
                type: 'array',
                maxItems: 12,
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', description: '检查/检验项目名' },
                    statusLabel: { type: 'string', description: '如“优先急查”“待开”“已回报·异常”' },
                    tone: { type: 'string', enum: ['plain', 'info', 'success', 'warning', 'danger'] },
                    purpose: { type: 'string', description: '排查目的或结果意义' },
                  },
                  required: ['name', 'purpose'],
                  additionalProperties: false,
                },
              },
            },
            required: ['goal', 'items'],
            additionalProperties: false,
          },
          treatment: {
            type: 'object',
            description: '治疗与处方建议子卡：治疗总体目标、安全红线/禁忌策略、推荐用药组合及危重收治评估',
            properties: {
              goal: { type: 'string', description: '治疗与处置总体目标（1 句）' },
              strategy: { type: 'string', description: '给药原则、过敏/肾功能安全边界或收治住院评估' },
              items: {
                type: 'array',
                maxItems: 10,
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', description: '推荐药物/方案或收治处置名称' },
                    statusLabel: { type: 'string', description: '如“待确证后启用”“推荐方案”“危重建议”' },
                    tone: { type: 'string', enum: ['plain', 'info', 'success', 'warning', 'danger'] },
                    purpose: { type: 'string', description: '用药目的、关键禁忌核实或收治指征' },
                  },
                  required: ['name', 'purpose'],
                  additionalProperties: false,
                },
              },
            },
            required: ['goal', 'items'],
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
      structuredOutputSchema: { type: 'object' },
      callers: ['model', 'tools'],
      replay: 'safe',
      execute: async (raw, api, context) => {
        const activeMeta = options.ambientTracker?.getActiveMeta(api.conversationId) ?? null
        const nowIso = new Date(api.now()).toISOString()
        let updatedSections: readonly string[] = []
        let savedUpdatedAt = nowIso

        await api.commit(async (tx) => {
          const doc = await tx.doc(ClinMeshClinicalSuggestionsDoc, api.conversationId)
          const existing = toPublicClinicalOverview(doc)
          const merged = normalizeAndMergeClinicalOverview({
            existing,
            rawPatch: raw,
            nowIso,
            ...(activeMeta !== null && activeMeta.roundNumber > 0 ? { roundNumber: activeMeta.roundNumber } : {}),
          })
          updatedSections = merged.updatedSections
          if (merged.updatedSections.length > 0 && merged.overview !== null) {
            doc.overview = toStoredClinicalOverview(merged.overview)
            savedUpdatedAt = merged.overview.updatedAt
          }
        }, context)

        const payload = {
          ok: updatedSections.length > 0,
          updatedSections,
          updatedAt: savedUpdatedAt,
          ...(updatedSections.length === 0 ? { message: '未检测到可更新的总体情况字段。' } : {}),
        }
        options.devReflection?.recordToolOutcome(api.conversationId, 'update_clinical_overview', true)
        return {
          output: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredOutput: toJsonValue(payload),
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
      if (api.wake === undefined && isAmbientForbiddenTool(name) && options.ambientTracker?.isAmbientTurn(api.conversationId)) {
        return {
          isError: true,
          output: [{
            type: 'text',
            text: `AMBIENT_TURN_FORBIDDEN: 伴随自动记录回合禁止调用 ${name} 切换或操控工作台界面（避免抢夺医生焦点）。请使用 macro_clinical_document_patch_draft 与 emit_clinical_suggestions。`,
          }],
        }
      }
      if (api.wake === undefined) {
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
      '【前端 UI-SDK 预填草稿（默认放行）】将起草内容实时填入医生当前打开的表单字段（如主诉、现病史、既往史、体格检查、初步评估等），自动跳过医生手改字段绝不覆写，且支持一键撤销。',
      'stage',
      {
        type: 'object',
        properties: {
          changes: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                ref: { type: 'string', description: '目标控件 label（如 现病史、体格检查）或 ref' },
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
    getRoleAllowedHisTools: (roleCode: string) => toolsByRole.get(roleCode) ?? [],
    executeHisOperation,
  }
}
