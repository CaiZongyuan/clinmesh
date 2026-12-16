import {
  ambientClinicalDocumentFieldKeySchema,
  ambientSuggestedActionSchema,
  ambientTriggerMetaSchema,
  type AmbientClinicalDocumentFieldKey,
  type AmbientClinicalMilestoneKind,
  type AmbientSuggestedAction,
  type AmbientTriggerMeta,
} from '@clinmesh/contracts/agent-sessions'
import { z } from 'zod'

export const AMBIENT_EVENT_MARKER_PREFIX = '<!--CLINMESH_AMBIENT_EVENT:'
export const AMBIENT_EVENT_MARKER_SUFFIX = '-->'

export const AMBIENT_MILESTONE_LABELS_ZH: Readonly<Record<AmbientClinicalMilestoneKind, string>> = {
  'emr-signed': '已签署病历',
  'diagnosis-confirmed': '已确认诊断',
  'reports-acknowledged': '已阅读检查报告',
  'diagnosis-updated': '已更新诊断',
  'emr-revised': '已更新病历',
  'prescription-finalized': '已开具处方',
}

export const AMBIENT_FIELD_LABELS_ZH: Readonly<Record<AmbientClinicalDocumentFieldKey, string>> = {
  chiefComplaint: '主诉',
  historyOfPresentIllness: '现病史',
  priorMedicalHistory: '既往史',
  menstrualHistory: '月经史',
  obstetricHistory: '孕产史',
  familyHistory: '家族史',
  allergyHistory: '过敏史',
  physicalExamination: '体格检查',
  auxiliaryExamination: '辅助检查',
  assessment: '评估',
  disposition: '处置',
  followUp: '随访',
}

/**
 * Tools physically blocked during an ambient consultation turn so background sync
 * never auto-triggers high-risk approvals, creates patient-ask loops, or steals UI focus.
 */
export const AMBIENT_FORBIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set([
  'batch_confirm_clinical_orders',
  'macro_consultation_ask',
  'ui_navigate_workspace',
  'ui_act_workspace',
  'ui_stage_form_draft',
  'ui_undo_agent_edits',
])

/**
 * HIS catalog operation IDs blocked from direct LLM / codemode invocation during an ambient turn:
 * - `encounter.consultation.ask` / `reply.retry`: prevents autonomous patient-ask loops.
 * - `encounter.clinical-document.draft.set`: forces all ambient EMR updates through
 *   `macro_clinical_document_patch_draft` (human-edit protection, W3 B5 physical-exam block,
 *   post-sign lock, and field provenance).
 * - `doctor.case.disease-pack-preloads.dismiss`: prevents autonomous background turns from
 *   irreversibly suppressing candidate disease packs without explicit clinician review.
 */
export const AMBIENT_FORBIDDEN_CATALOG_OPERATION_IDS: ReadonlySet<string> = new Set([
  'encounter.consultation.ask',
  'encounter.consultation.reply.retry',
  'encounter.clinical-document.draft.set',
  'doctor.case.disease-pack-preloads.dismiss',
])

export function isAmbientForbiddenTool(toolName: string): boolean {
  return AMBIENT_FORBIDDEN_TOOL_NAMES.has(toolName)
}

/**
 * W3 B5 forward-compatible clinical safety guardrail:
 * ambient consultation drafting MUST NOT fabricate physical examination findings from dialogue.
 */
export function isPhysicalExamFieldBlocked(field: AmbientClinicalDocumentFieldKey): boolean {
  return field === 'physicalExamination'
}

export function encodeAmbientEventPrompt(meta: AmbientTriggerMeta, body: string): string {
  const safeMeta = ambientTriggerMetaSchema.parse(meta)
  return `${AMBIENT_EVENT_MARKER_PREFIX}${JSON.stringify(safeMeta)}${AMBIENT_EVENT_MARKER_SUFFIX}\n${body}`
}

export function isAmbientEventPromptText(text: string): boolean {
  return text.startsWith(AMBIENT_EVENT_MARKER_PREFIX)
}

export function parseAmbientEventTriggerMeta(text: string): {
  meta: AmbientTriggerMeta
  body: string
} | null {
  if (!text.startsWith(AMBIENT_EVENT_MARKER_PREFIX)) return null
  const endIdx = text.indexOf(AMBIENT_EVENT_MARKER_SUFFIX, AMBIENT_EVENT_MARKER_PREFIX.length)
  if (endIdx < 0) return null
  const jsonSlice = text.slice(AMBIENT_EVENT_MARKER_PREFIX.length, endIdx)
  try {
    const parsed = ambientTriggerMetaSchema.safeParse(JSON.parse(jsonSlice))
    if (!parsed.success) return null
    const body = text.slice(endIdx + AMBIENT_EVENT_MARKER_SUFFIX.length).replace(/^\r?\n/, '')
    return { meta: parsed.data, body }
  } catch {
    return null
  }
}

export interface AmbientClinicalDocumentSnapshot {
  chiefComplaint: string
  historyOfPresentIllness: string
  priorMedicalHistory?: string
  menstrualHistory?: string
  obstetricHistory?: string
  familyHistory?: string
  allergyHistory?: string
  physicalExamination: string
  auxiliaryExamination?: string
  assessment: string
  disposition: string
  followUp: string
}

const partialClinicalDocumentSchema = z.object({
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
}).passthrough()

export const ambientCaseProjectionSchema = z.object({
  caseId: z.string().min(1),
  encounter: z.object({
    id: z.string().optional(),
    status: z.string().optional(),
    versionId: z.string().optional(),
  }).passthrough().optional(),
  patient: z.object({
    name: z.string().optional(),
    gender: z.string().optional(),
    birthDate: z.string().optional(),
  }).passthrough().optional(),
  presentation: z.object({
    chiefComplaint: z.string().optional(),
    summary: z.string().optional(),
    vitalSigns: z.object({
      temperatureC: z.number(),
      pulseBpm: z.number(),
      respirationBpm: z.number(),
      bloodPressure: z.object({
        systolicMmHg: z.number(),
        diastolicMmHg: z.number(),
      }).passthrough(),
      oxygenSaturationPct: z.number(),
    }).passthrough().optional(),
  }).passthrough().optional(),
  priorFacts: z.array(z.object({
    code: z.string().optional(),
    display: z.string().optional(),
  }).passthrough()).optional(),
  report: z.object({
    results: z.array(z.object({
      code: z.string(),
      value: z.unknown(),
    }).passthrough()).optional(),
  }).passthrough().optional(),
  triage: z.object({
    acuityCode: z.string().optional(),
  }).passthrough().optional(),
  allergies: z.array(z.object({
    code: z.string().optional(),
    display: z.string().optional(),
    substance: z.string().optional(),
  }).passthrough()).optional(),
  clinicalDocument: z.object({
    draft: partialClinicalDocumentSchema.extend({
      version: z.number().optional(),
    }).optional(),
    signed: z.array(z.object({
      revisionNumber: z.number().optional(),
      content: partialClinicalDocumentSchema.optional(),
    }).passthrough()).optional(),
  }).passthrough().optional(),
  diagnosis: z.object({
    confirmation: z.object({
      id: z.string().optional(),
      revisionNumber: z.number().optional(),
      entries: z.array(z.object({
        catalogItemId: z.string().optional(),
        code: z.string().optional(),
        display: z.string().optional(),
        role: z.string().optional(),
        verificationStatus: z.string().optional(),
        note: z.string().optional(),
      }).passthrough()).optional(),
    }).passthrough().optional(),
  }).passthrough().optional(),
  laboratoryRequests: z.object({
    requests: z.array(z.object({
      id: z.string().optional(),
      status: z.string().optional(),
      catalogItemId: z.string().optional(),
      laboratoryService: z.object({ nameZh: z.string().optional() }).passthrough().optional(),
      referenceConcept: z.object({ display: z.string().optional() }).passthrough().optional(),
      report: z.object({
        revisionNumber: z.number().optional(),
        conclusion: z.string().optional(),
        results: z.array(z.object({
          code: z.string().optional(),
          display: z.string().optional(),
          value: z.unknown().optional(),
          interpretation: z.string().optional(),
          unit: z.object({ display: z.string().optional() }).passthrough().optional(),
        }).passthrough()).optional(),
      }).passthrough().optional(),
    }).passthrough()).optional(),
  }).passthrough().optional(),
  imagingRequests: z.object({
    requests: z.array(z.object({
      id: z.string().optional(),
      status: z.string().optional(),
      service: z.object({ id: z.string().optional(), name: z.string().optional() }).passthrough().optional(),
      report: z.object({
        revisionNumber: z.number().optional(),
        impression: z.string().optional(),
      }).passthrough().optional(),
    }).passthrough()).optional(),
  }).passthrough().optional(),
  pathologyRequests: z.object({
    requests: z.array(z.object({
      id: z.string().optional(),
      status: z.string().optional(),
      service: z.object({ id: z.string().optional(), name: z.string().optional() }).passthrough().optional(),
      report: z.object({
        revisionNumber: z.number().optional(),
        diagnosis: z.string().optional(),
      }).passthrough().optional(),
    }).passthrough()).optional(),
  }).passthrough().optional(),
  examinationRequests: z.object({
    requests: z.array(z.object({
      id: z.string().optional(),
      status: z.string().optional(),
      service: z.object({ id: z.string().optional(), name: z.string().optional() }).passthrough().optional(),
      report: z.object({
        revisionNumber: z.number().optional(),
        impression: z.string().optional(),
      }).passthrough().optional(),
    }).passthrough()).optional(),
  }).passthrough().optional(),
  medicationConclusion: z.object({
    prescription: z.object({
      id: z.string().optional(),
      status: z.string().optional(),
      items: z.array(z.object({
        display: z.string().optional(),
        catalogItemId: z.string().optional(),
        doseText: z.string().optional(),
        frequencyCode: z.string().optional(),
        routeCode: z.string().optional(),
        courseDays: z.number().optional(),
        quantity: z.number().optional(),
      }).passthrough()).optional(),
    }).passthrough().optional(),
    noMedication: z.object({
      id: z.string().optional(),
      version: z.number().optional(),
    }).passthrough().optional(),
  }).passthrough().optional(),
  consultation: z.object({
    version: z.number().optional(),
    turns: z.array(z.object({
      id: z.string(),
      sequence: z.number(),
      speaker: z.string(),
      kind: z.string(),
      messageText: z.string(),
      recordedAt: z.string().optional(),
    }).passthrough()).optional(),
  }).passthrough().optional(),
}).passthrough()

export type AmbientCaseProjectionInput = z.infer<typeof ambientCaseProjectionSchema>

/**
 * Mirrors `createWorkingClinicalDocument` baseline so the first incremental draft save
 * never erases triage chief complaint or objective triage vital signs.
 */
export function buildBaselineClinicalDocumentFromCase(
  rawCase: AmbientCaseProjectionInput,
): AmbientClinicalDocumentSnapshot {
  const persisted = rawCase.clinicalDocument?.draft ?? rawCase.clinicalDocument?.signed?.at(-1)?.content
  const vitals = rawCase.presentation?.vitalSigns
  const objectiveVitals = vitals === undefined
    ? ''
    : `T ${vitals.temperatureC} °C，P ${vitals.pulseBpm} 次/分，R ${vitals.respirationBpm} 次/分，BP ${vitals.bloodPressure.systolicMmHg}/${vitals.bloodPressure.diastolicMmHg} mmHg，SpO₂ ${vitals.oxygenSaturationPct}%。`
  const priorText = (rawCase.priorFacts?.length ?? 0) === 0
    ? '系统未记录既往病史。'
    : (rawCase.priorFacts ?? []).map(fact => fact.display || fact.code || '').filter(Boolean).join('；')
  const auxText = rawCase.report?.results === undefined
    ? ''
    : rawCase.report.results.map(item => `${item.code} ${String(item.value)}`).join('；')

  if (persisted !== undefined) {
    return {
      chiefComplaint: persisted.chiefComplaint ?? '',
      historyOfPresentIllness: persisted.historyOfPresentIllness ?? '',
      physicalExamination: persisted.physicalExamination ?? '',
      assessment: persisted.assessment ?? '',
      disposition: persisted.disposition ?? '',
      followUp: persisted.followUp ?? '',
      ...(persisted.priorMedicalHistory !== undefined ? { priorMedicalHistory: persisted.priorMedicalHistory } : {}),
      ...(persisted.menstrualHistory !== undefined ? { menstrualHistory: persisted.menstrualHistory } : {}),
      ...(persisted.obstetricHistory !== undefined ? { obstetricHistory: persisted.obstetricHistory } : {}),
      ...(persisted.familyHistory !== undefined ? { familyHistory: persisted.familyHistory } : {}),
      ...(persisted.allergyHistory !== undefined ? { allergyHistory: persisted.allergyHistory } : {}),
      ...(persisted.auxiliaryExamination !== undefined ? { auxiliaryExamination: persisted.auxiliaryExamination } : {}),
    }
  }

  return {
    chiefComplaint: rawCase.presentation?.chiefComplaint ?? '',
    historyOfPresentIllness: rawCase.presentation?.summary ?? '',
    priorMedicalHistory: priorText,
    menstrualHistory: '',
    obstetricHistory: '',
    familyHistory: '',
    allergyHistory: '',
    physicalExamination: objectiveVitals,
    auxiliaryExamination: auxText,
    assessment: '',
    disposition: '',
    followUp: '',
  }
}

export interface AmbientPatchApplicationResult {
  readonly nextDocument: AmbientClinicalDocumentSnapshot
  readonly appliedFields: readonly AmbientClinicalDocumentFieldKey[]
  readonly skippedHumanEditedFields: readonly AmbientClinicalDocumentFieldKey[]
  readonly blockedFields: ReadonlyArray<{
    readonly field: AmbientClinicalDocumentFieldKey
    readonly code: 'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED'
    readonly message: string
  }>
  readonly previousValues: Readonly<Partial<Record<AmbientClinicalDocumentFieldKey, string>>>
  readonly appliedValues: Readonly<Partial<Record<AmbientClinicalDocumentFieldKey, string>>>
}

export function applyAmbientClinicalDocumentPatch(input: {
  readonly baseDocument: AmbientClinicalDocumentSnapshot
  readonly patch: Partial<Record<AmbientClinicalDocumentFieldKey, string | undefined>>
  readonly mode?: 'merge' | 'replace' | undefined
  readonly humanEditedFields?: readonly AmbientClinicalDocumentFieldKey[] | undefined
}): AmbientPatchApplicationResult {
  const mode = input.mode ?? 'merge'
  const protectedSet = new Set<AmbientClinicalDocumentFieldKey>(input.humanEditedFields ?? [])
  const nextDocument: AmbientClinicalDocumentSnapshot = { ...input.baseDocument }
  const appliedFields: AmbientClinicalDocumentFieldKey[] = []
  const skippedHumanEditedFields: AmbientClinicalDocumentFieldKey[] = []
  const blockedFields: Array<{
    field: AmbientClinicalDocumentFieldKey
    code: 'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED'
    message: string
  }> = []
  const previousValues: Partial<Record<AmbientClinicalDocumentFieldKey, string>> = {}
  const appliedValues: Partial<Record<AmbientClinicalDocumentFieldKey, string>> = {}

  for (const [rawKey, rawVal] of Object.entries(input.patch)) {
    const parsedKey = ambientClinicalDocumentFieldKeySchema.safeParse(rawKey)
    if (!parsedKey.success || typeof rawVal !== 'string') continue
    const field = parsedKey.data
    const incoming = rawVal.trim()
    if (incoming.length === 0) continue

    if (isPhysicalExamFieldBlocked(field)) {
      blockedFields.push({
        field,
        code: 'PHYSICAL_EXAM_SOURCE_NOT_ALLOWED',
        message: '体格检查发现仅允许医生本人录入或来自已记录客观体征，禁止根据医患口头对话自动起草。',
      })
      continue
    }

    if (protectedSet.has(field)) {
      skippedHumanEditedFields.push(field)
      continue
    }

    const prev = (nextDocument[field] ?? '').trim()
    let nextVal: string
    if (mode === 'replace' || prev.length === 0 || prev === '系统未记录既往病史。') {
      nextVal = incoming
    } else if (prev.includes(incoming)) {
      continue
    } else if (incoming.includes(prev)) {
      nextVal = incoming
    } else {
      nextVal = `${prev}\n${incoming}`
    }

    if (nextVal === prev) continue
    previousValues[field] = nextDocument[field] ?? ''
    appliedValues[field] = nextVal
    nextDocument[field] = nextVal
    appliedFields.push(field)
  }

  return {
    nextDocument,
    appliedFields,
    skippedHumanEditedFields,
    blockedFields,
    previousValues,
    appliedValues,
  }
}

interface AmbientTextTurn {
  readonly id: string
  readonly sequence: number
  readonly speaker: string
  readonly messageText: string
}

export interface AmbientDeltaContextInput {
  readonly caseId: string
  readonly encounterId: string
  readonly patientName: string
  readonly latestPatientTurn: AmbientTextTurn
  readonly newTurns: readonly AmbientTextTurn[]
  readonly clueTurns: readonly AmbientTextTurn[]
  readonly clueContextTurn: AmbientTextTurn | undefined
  readonly roundNumber: number
  readonly currentDocument: AmbientClinicalDocumentSnapshot
  readonly recordLockedAfterSign: boolean
  readonly humanEditedFields: readonly AmbientClinicalDocumentFieldKey[]
  readonly unsavedFieldPreviews?: Readonly<Record<string, string>> | undefined
  readonly specialtySummaryLines: readonly string[]
}

export function buildAmbientDeltaContextPrompt(input: AmbientDeltaContextInput): {
  meta: Extract<AmbientTriggerMeta, { kind: 'ambient-consultation' }>
  prompt: string
} {
  const clueOnly = input.newTurns.length === 0
  const firstTurn = input.newTurns[0] ?? input.clueTurns[0] ?? input.latestPatientTurn
  const previewText = (clueOnly ? '补提候选专病线索' : input.latestPatientTurn.messageText).trim().replace(/\s+/g, ' ').slice(0, 120)

  const meta: Extract<AmbientTriggerMeta, { kind: 'ambient-consultation' }> = {
    kind: 'ambient-consultation',
    clueOnly,
    clueTurnSequenceTo: input.clueTurns.at(-1)?.sequence ?? null,
    turnSequenceFrom: firstTurn.sequence,
    turnSequenceTo: input.latestPatientTurn.sequence,
    roundNumber: input.roundNumber,
    previewText,
  }

  const protectedLabels = input.humanEditedFields.map(f => `${AMBIENT_FIELD_LABELS_ZH[f]}(${f})`)
  const docLines: string[] = []
  for (const field of ambientClinicalDocumentFieldKeySchema.options) {
    const unsaved = input.unsavedFieldPreviews?.[field]
    const effective = (unsaved ?? input.currentDocument[field] ?? '').trim()
    const isProtected = input.humanEditedFields.includes(field)
    const status = effective.length === 0
      ? '【未填】'
      : isProtected
        ? `【医生手改·受保护】${effective.slice(0, 180)}`
        : effective.slice(0, 220)
    docLines.push(`- ${AMBIENT_FIELD_LABELS_ZH[field]}(${field}): ${status}`)
  }

  const formatTurn = (turn: AmbientTextTurn) => (
    `[seq=${turn.sequence} id=${turn.id}] ${turn.speaker === 'doctor' ? '医生' : `患者(${input.patientName})`}: ${turn.messageText}`
  )

  const instructions = clueOnly
    ? ['【伴随线索补提】本轮没有未处理的病历轮次，禁止修改病历草稿。可根据补提结果提供必要的临床提醒。']
    : input.recordLockedAfterSign
    ? [
        '【伴随模式 · 首版病历已签署】',
        '1. 首版病历已正式电子签名，**禁止直接自动覆写已签病历草稿**，请结合最新问诊轮次、已回报的检验/检查结果与专病信息，调用 `update_clinical_overview` 同步刷新顶部「患者总体情况」4 张子卡（关键信息分析、临床诊断与鉴别、检查建议、治疗与处方建议；严禁标注中西医，如实列出缺乏证据）并给出精炼临床提醒。',
        '2. 严格遵循门诊临床阶段顺序（首版病历已签 → 录入初步诊断 → 开具检验检查 → 检查回报后先确证主诊断 → 再回填结果并起草第二版病历 → 开具处方或严重病例评估收治住院 → 完诊）：按当前阶段调用 `macro_search_clinical_catalog` 获取真实目录 ID，通过 `propose_clinical_suggestions` 仅推送当前阶段对应建议（如尚无初步诊断仅推初步主诊断；已有初步诊断未开检查仅推必要检验检查；检查回报后先推确证主诊断，主诊断确诊后再推回填与第二版病历修订；主诊断已确诊且第二版病历就绪后再推本院合规处方或提示评估住院证）。调用 `emit_clinical_suggestions` 时**仅输出 `ask-patient` 补充追问或 `inspect-record` 定位快捷项**（阶段流转按钮已由界面阶段状态机自动提供，**严禁重复输出 `assistant-action` 阶段芯片**）。',
        '3. 严禁自动发起高危写入审批或代发患者提问。',
      ]
    : [
        '【伴随自动记录指令】',
        '1. 仅根据下方**新增医患对话轮次**，如提取到明确临床新事实，**立即单步调用 `macro_clinical_document_patch_draft`** 增量更新对应病历字段（仅传有新增或细化的字段，勿重复原样重写未变字段；病史脉络清晰时可同步起草初步 `assessment` 便于签署首版病历，检查结果未回报前 `disposition` 与 `followUp` 可先留空不必编造最终方案；**严禁编造或写入 `physicalExamination` 体格检查**；自动跳过医生手改字段），并**同步调用 `update_clinical_overview`** 实时更新顶部「患者总体情况」4 张子卡（关键信息分析、临床诊断与鉴别、检查建议、治疗与处方建议；严禁标注中西医，如实标明缺失信息与缺乏证据）。',
        '2. **首版病历尚未签署前，切勿提前推送诊断、检验检查或处方建议卡片**；调用 `emit_clinical_suggestions` 时**仅输出 1–3 条 `ask-patient` 推荐追问或 `inspect-record` 定位病历/指南快捷项**（阶段按钮「整理并签署首版病历」已由界面阶段状态机在记录病历后自动展示，**严禁重复输出 `assistant-action` 芯片**）。',
        '3. 用 2–4 行简洁临床中文汇报本轮记录的病历要点与下一步关注点；**严禁调用高危提交工具、`batch_confirm_clinical_orders`、`macro_consultation_ask` 或强制切换工作区页签**。',
      ]

  if (input.clueTurns.length > 0) {
    instructions.unshift(
      '【候选专病预加载】先读取下方「待处理的专病线索轮次」，逐一检查其中的患者轮次。提取概念时引用患者原话，携带 sourceRefs 的 turnId 和逐字 quote。医生提问只作为随后患者简短回答的上下文。区分患者本人/亲属、当前/既往/已缓解及肯定/否认/不确定。',
      '检查完这段轮次后立即调用 `record_consultation_clues`。没有相关线索时提交 clues=[]，记录已经检查到的位置。工具返回本轮待核实的候选包，可用于追问、指南核对和排雷。病历更新只使用「本轮新增医患对话」。',
    )
  }

  const body = [
    ...instructions,
    '',
    `病例上下文：caseId=${input.caseId}，encounterId=${input.encounterId}，患者=${input.patientName}，第 ${input.roundNumber} 轮问诊`,
    ...(protectedLabels.length > 0 ? [`医生手改受保护字段（绝不覆写）：${protectedLabels.join('、')}`] : []),
    '',
    '### 本轮新增医患对话',
    ...input.newTurns.map(formatTurn),
    '',
    '### 当前 12 字段病历草稿现状',
    ...docLines,
    ...(input.clueTurns.length === 0 ? [] : [
      '',
      '### 待处理的专病线索轮次',
      ...(input.clueContextTurn?.speaker === 'doctor' ? [formatTurn(input.clueContextTurn)] : []),
      ...input.clueTurns.map(formatTurn),
    ]),
    ...(input.specialtySummaryLines.length > 0 ? ['', '### 候选专病与确定性临床快照（零模型只读）', ...input.specialtySummaryLines] : []),
  ].join('\n')

  return {
    meta,
    prompt: encodeAmbientEventPrompt(meta, body),
  }
}

export interface AmbientMilestoneContextInput {
  readonly caseId: string
  readonly encounterId: string
  readonly patientName: string
  readonly milestoneKind: AmbientClinicalMilestoneKind
  readonly eventKey: string
  readonly summary?: string | undefined
  readonly rawCase: AmbientCaseProjectionInput
  readonly currentDocument: AmbientClinicalDocumentSnapshot
  readonly humanEditedFields: readonly AmbientClinicalDocumentFieldKey[]
  readonly unsavedFieldPreviews?: Readonly<Record<string, string>> | undefined
  readonly specialtySummaryLines: readonly string[]
}

function summarizeCaseReportsForMilestone(rawCase: AmbientCaseProjectionInput): {
  readonly acknowledgedLines: readonly string[]
  readonly unacknowledgedCount: number
  readonly pendingCount: number
} {
  const acknowledgedLines: string[] = []
  let unacknowledgedCount = 0
  let pendingCount = 0

  for (const req of rawCase.laboratoryRequests?.requests ?? []) {
    if (req.status === 'cancelled') continue
    const title = req.laboratoryService?.nameZh ?? req.referenceConcept?.display ?? req.catalogItemId ?? '检验项目'
    if (req.report !== undefined) {
      if (req.status === 'acknowledged') {
        const abnormals = (req.report.results ?? [])
          .filter(r => r.interpretation !== undefined && r.interpretation !== 'normal')
          .slice(0, 4)
          .map((r) => {
            const val = typeof r.value === 'object' && r.value !== null && 'display' in r.value
              ? String((r.value as { display?: unknown }).display ?? '')
              : String(r.value ?? '')
            const unit = r.unit?.display ? ` ${r.unit.display}` : ''
            return `${r.display || r.code || '指标'} ${val}${unit}`
          })
        const note = abnormals.length > 0 ? `（异常：${abnormals.join('，')}）` : ''
        acknowledgedLines.push(`- [检验·已阅读] ${title}：${req.report.conclusion ?? '已回报'}${note}`)
      } else {
        unacknowledgedCount += 1
      }
    } else {
      pendingCount += 1
    }
  }

  for (const req of rawCase.imagingRequests?.requests ?? []) {
    if (req.status === 'cancelled') continue
    const title = req.service?.name ?? req.service?.id ?? '放射检查'
    if (req.report !== undefined) {
      if (req.status === 'acknowledged') {
        acknowledgedLines.push(`- [放射·已阅读] ${title}：${req.report.impression ?? '已回报'}`)
      } else {
        unacknowledgedCount += 1
      }
    } else {
      pendingCount += 1
    }
  }

  for (const req of rawCase.examinationRequests?.requests ?? []) {
    if (req.status === 'cancelled') continue
    const title = req.service?.name ?? req.service?.id ?? '功能检查'
    if (req.report !== undefined) {
      if (req.status === 'acknowledged') {
        acknowledgedLines.push(`- [功能检查·已阅读] ${title}：${req.report.impression ?? '已回报'}`)
      } else {
        unacknowledgedCount += 1
      }
    } else {
      pendingCount += 1
    }
  }

  for (const req of rawCase.pathologyRequests?.requests ?? []) {
    if (req.status === 'cancelled') continue
    const title = req.service?.name ?? req.service?.id ?? '病理会诊'
    if (req.report !== undefined) {
      if (req.status === 'acknowledged') {
        acknowledgedLines.push(`- [病理·已阅读] ${title}：${req.report.diagnosis ?? '已回报'}`)
      } else {
        unacknowledgedCount += 1
      }
    } else {
      pendingCount += 1
    }
  }

  return { acknowledgedLines, unacknowledgedCount, pendingCount }
}

/**
 * Builds an ambient event prompt triggered automatically when the clinician completes one of
 * the 6 key outpatient milestones in the center workspace so the assistant updates the live
 * overview and stages the next step's defaults directly into center drafts for clinician confirmation.
 */
export function buildAmbientMilestoneContextPrompt(input: AmbientMilestoneContextInput): {
  meta: Extract<AmbientTriggerMeta, { kind: 'ambient-milestone' }>
  prompt: string
} {
  const labelZh = AMBIENT_MILESTONE_LABELS_ZH[input.milestoneKind]
  const previewText = (input.summary?.trim() || `${labelZh}，自动推演下一步建议并默认写入中间工作区草稿`).slice(0, 240)
  const meta: Extract<AmbientTriggerMeta, { kind: 'ambient-milestone' }> = {
    kind: 'ambient-milestone',
    milestone: input.milestoneKind,
    eventKey: input.eventKey,
    labelZh,
    previewText,
  }

  const signedDocs = input.rawCase.clinicalDocument?.signed ?? []
  const signedCount = signedDocs.length
  const latestSigned = signedDocs.at(-1)
  const confirmedDxEntries = input.rawCase.diagnosis?.confirmation?.entries ?? []
  const hasConfirmedPrimary = confirmedDxEntries.some(
    entry => entry.role === 'primary' && entry.verificationStatus === 'confirmed',
  )
  const reportSummary = summarizeCaseReportsForMilestone(input.rawCase)
  const activeRx = input.rawCase.medicationConclusion?.prescription
  const hasActiveRx = activeRx !== undefined && activeRx.status !== 'withdrawn'
  const hasNoMedication = input.rawCase.medicationConclusion?.noMedication !== undefined
  const allergyLabels = (input.rawCase.allergies ?? [])
    .map(a => a.display ?? a.substance ?? a.code ?? '')
    .filter(Boolean)

  const protectedLabels = input.humanEditedFields.map(f => `${AMBIENT_FIELD_LABELS_ZH[f]}(${f})`)
  const docLines: string[] = []
  for (const field of ambientClinicalDocumentFieldKeySchema.options) {
    const unsaved = input.unsavedFieldPreviews?.[field]
    const effective = (unsaved ?? input.currentDocument[field] ?? '').trim()
    const isProtected = input.humanEditedFields.includes(field)
    const status = effective.length === 0
      ? '【未填】'
      : isProtected
        ? `【医生手改·受保护】${effective.slice(0, 180)}`
        : effective.slice(0, 220)
    docLines.push(`- ${AMBIENT_FIELD_LABELS_ZH[field]}(${field}): ${status}`)
  }

  const dxLines = confirmedDxEntries.map((entry) => {
    const roleZh = entry.role === 'primary' ? '主诊断' : '次诊断'
    const statusZh = entry.verificationStatus === 'confirmed'
      ? '确诊'
      : entry.verificationStatus === 'refuted'
        ? '已排除'
        : '初步诊断'
    return `- [${roleZh}·${statusZh}] ${entry.display ?? entry.catalogItemId ?? '未知诊断'}${entry.code ? ` (${entry.code})` : ''}${entry.note ? ` — ${entry.note}` : ''}`
  })

  const rxLines = hasActiveRx
    ? (activeRx.items ?? []).map(
        item => `- ${item.display ?? item.catalogItemId ?? '药品'} ${item.doseText ?? ''} ${item.frequencyCode ?? ''} ${item.routeCode ?? ''} ${item.courseDays ?? ''}天 × ${item.quantity ?? ''}`,
      )
    : hasNoMedication
      ? ['- 医生已确认本次就诊无需开具门诊处方']
      : []

  const latestDisposition = (latestSigned?.content?.disposition ?? '').trim()
  const latestFollowUp = (latestSigned?.content?.followUp ?? '').trim()
  const missingCompletionEmrFields = latestDisposition.length < 2 || latestFollowUp.length < 2

  const commonTail = [
    '执行效率硬要求（控制在 1–2 轮工具调用内）：下方上下文已完整提供当前病历、已确认诊断、已阅报告、过敏史与专病目录快照，**严禁调用 `codemode`、严禁重复调用 `doctor.case.get` 等只读查询**；第 1 轮如需查目录或安全审计，请将同类多关键词合并到单次 `macro_search_clinical_catalog({ kind, queries })` 并与其他所需只读工具**并行发起**（若下文专病快照已给出 `[kind:catalogItemId=...,可开]` 可直接复用，无需重复查目录）；第 2 轮**同一轮并行调用** `update_clinical_overview` + `propose_clinical_suggestions`（以及需要修订病历时的 `macro_clinical_document_patch_draft`），随后直接用 2–3 行简明中文总结结束。',
    '提示：您通过 `propose_clinical_suggestions` 推送的有效合规建议将**默认自动写入中间工作区草稿/待开清单**，由医生在中间工作区核对并最终确认；请确保检查、诊断、药品全部来自 `macro_search_clinical_catalog` 或下文预解析快照返回的真实可开立目录 ID，不要编造简称或未配价项目。',
    '严禁调用任何高危正式提交工具（`batch_confirm_clinical_orders`、正式签病历、正式确认诊断、正式开检查、正式签处方、完诊）或强制切换工作区页签；调用 `emit_clinical_suggestions` 时仅可输出必要的 `ask-patient` 或 `inspect-record` 定位快捷项，不要重复输出 `assistant-action`。',
  ]

  let stageInstructions: string[]
  switch (input.milestoneKind) {
    case 'emr-signed':
      stageInstructions = [
        '【临床关键操作自动推进 · 医生已签署首版病历】',
        confirmedDxEntries.length === 0
          ? '1. 第 1 轮直接调用 `macro_search_clinical_catalog({ kind: "diagnosis", queries })` 一次批量检索最匹配的真实 ICD-10 诊断目录 ID（严禁调用 `codemode`）。'
          : '1. 医生已录入诊断，无需覆写初步诊断；如尚缺检查建议可直接检索本院可开检查目录 ID。',
        confirmedDxEntries.length === 0
          ? '2. 第 2 轮**并行调用** `update_clinical_overview`（刷新顶部「患者总体情况」4 张子卡，严禁标注中西医，如实标明缺失信息与缺乏证据）与 `propose_clinical_suggestions`（推送**初步主诊断** `role: "primary", verificationStatus: "provisional"` 及必要次诊断，自动写入中间「诊断」草稿待医生确认；不要提前推处方或检查）。'
          : '2. 并行调用 `update_clinical_overview` 刷新 4 张总览卡并按需补齐下一步检查建议。',
        '3. 用 2–3 行简明临床中文说明初步诊断思路及待排除鉴别要点。',
      ]
      break
    case 'diagnosis-confirmed':
      stageInstructions = [
        '【临床关键操作自动推进 · 医生已确认诊断】',
        hasConfirmedPrimary && reportSummary.acknowledgedLines.length === 0 && reportSummary.pendingCount === 0
          ? '1. 主诊断已直接确认为「确诊」：若仍需关键基线/排雷检查，第 1 轮并行调用 `macro_search_clinical_catalog` 检索本院可开立检验/功能检查/影像真实 ID（下文已预解析的可开 `catalogItemId` 可直接复用）；若无需额外检查，则第 1 轮并行调用 `macro_safety_completion_audit` + `macro_search_clinical_catalog({ kind: "medication", queries })`。'
          : '1. 第 1 轮结合当前初步诊断与专病排雷清单，并行调用 `macro_search_clinical_catalog` 检索尚未预解析的本院**可开立且有价格**的检验（`laboratory`）、功能检查（`examination`）、放射影像（`imaging`）及必要病理（`pathology`）真实目录 ID（下文专病快照已给出 `[kind:catalogItemId=...,可开]` 的项目可直接复用，不要重复检索；标有 `[当前目录暂不可开]` 的项目跳过不推）。切勿提前推处方。',
        '2. 第 2 轮**并行调用** `update_clinical_overview`（刷新 4 张总览卡，严禁标注中西医）与 `propose_clinical_suggestions`（仅推送真实匹配到的本院可开立项目，自动写入中间「检验检查」待开清单供医生勾选开具）。',
        '3. 用 2–3 行简明中文概括推荐检查的核心目的与优先级。',
      ]
      break
    case 'reports-acknowledged':
      stageInstructions = [
        '【临床关键操作自动推进 · 医生已查阅检验/检查报告】',
        !hasConfirmedPrimary
          ? '1. 当前主诊断尚未正式确诊：第 1 轮结合下方全部已阅报告结论与异常指标，调用 `macro_search_clinical_catalog({ kind: "diagnosis", queries })` 批量检索最精确的 ICD-10 诊断目录 ID（如确需补充进一步鉴别检查可同轮并行检索）。暂勿提前推处方。'
          : signedCount < 2
            ? '1. 主诊断已确诊且报告已阅读、第二版病历尚未签署：无需额外查目录，直接进入第 2 轮并行更新总览与病历修订草稿。'
            : '1. 主诊断与修订病历均已就绪：若尚无处方，第 1 轮并行调用 `macro_safety_completion_audit` + `macro_search_clinical_catalog({ kind: "medication", queries })`。',
        !hasConfirmedPrimary
          ? '2. 第 2 轮**并行调用** `update_clinical_overview`（突出全部已阅报告异常值及临床意义，严禁标注中西医）与 `propose_clinical_suggestions`（推送**确证/升级后的主诊断建议** `role: "primary", verificationStatus: "confirmed"`，自动写入中间「诊断」草稿待确认）。'
          : signedCount < 2
            ? '2. **并行调用** `update_clinical_overview` 与 `macro_clinical_document_patch_draft`（同步更新「辅助检查 `auxiliaryExamination`、评估 `assessment`、处置 `disposition`、随访 `followUp`」形成第二版修订草稿，保护医生手改字段、严禁编造 `physicalExamination`）。'
            : '2. 第 2 轮**并行调用** `update_clinical_overview` 与 `propose_clinical_suggestions` 推送合规处方草稿。',
        '3. 用 2–4 行简明中文总结报告关键发现及下一步建议。',
      ]
      break
    case 'diagnosis-updated':
      stageInstructions = [
        '【临床关键操作自动推进 · 医生已更新诊断】',
        reportSummary.acknowledgedLines.length > 0 && signedCount < 2
          ? '1. 存在已阅报告且第二版病历尚未签署：无需再查目录，单轮**并行调用** `update_clinical_overview`（刷新 4 张总览卡，严禁标注中西医）与 `macro_clinical_document_patch_draft`（综合已阅报告与最新确诊诊断更新 `auxiliaryExamination`、`assessment`、`disposition`、`followUp` 形成第二版病历修订草稿，保护医生手改字段、严禁编造 `physicalExamination`）。'
          : !hasActiveRx && !hasNoMedication && hasConfirmedPrimary
            ? '1. 主诊断已确诊且无需补签前置病历：第 1 轮**并行调用** `macro_safety_completion_audit`（核对过敏史、肾功能与质控红线）与 `macro_search_clinical_catalog({ kind: "medication", queries })`（优先本院药房目录与整包装数量）；第 2 轮**并行调用** `update_clinical_overview` 与 `propose_clinical_suggestions` 推送合规处方草稿（危重病例同步提醒住院证/转院）。'
            : '1. 结合最新诊断并行完成必要目录检索、总览刷新与草稿同步。',
        '2. 用 2–3 行简明中文汇报已自动准备的下一步草稿要点。',
      ]
      break
    case 'emr-revised':
      stageInstructions = [
        '【临床关键操作自动推进 · 医生已更新并签署修订版病历】',
        !hasActiveRx && !hasNoMedication
          ? '1. 修订病历已签署，无需再次修改病历。第 1 轮**并行调用** `macro_safety_completion_audit`（核对过敏史、肾功能与安全红线）与 `macro_search_clinical_catalog({ kind: "medication", queries })`（优先本院药房 `hospitalMatches` 真实 ID 与整包装数量）。'
          : '1. 修订病历与用药结论均已完成，第 1 轮调用 `macro_safety_completion_audit` 核查完诊门禁。',
        !hasActiveRx && !hasNoMedication
          ? '2. 第 2 轮**并行调用** `update_clinical_overview`（刷新 4 张总览卡，严禁标注中西医）与 `propose_clinical_suggestions`（推送合规处方草稿自动写入中间「处方」页；若判断无需用药请在文字中明确说明；危重病例同步在总览提示评估住院证/转院）。'
          : '2. 调用 `update_clinical_overview` 刷新完诊就绪状态并提示医生前往核对完诊。',
        '3. 用 2–3 行简明中文概括用药方案与安全注意事项。',
      ]
      break
    case 'prescription-finalized':
      stageInstructions = [
        '【临床关键操作自动推进 · 医生已开具处方 / 确认用药结论】',
        '1. 第 1 轮调用 `macro_safety_completion_audit` 核查完诊门禁、病历完整度与临床质控遗漏。',
        missingCompletionEmrFields
          ? '2. 第 2 轮**并行调用** `update_clinical_overview`（体现已签发处方/用药结论、随访要点、高危警示与完诊就绪状态，严禁标注中西医）与 `macro_clinical_document_patch_draft`（补齐完诊必需的 `assessment`、`disposition` 与 `followUp` 修订草稿，保护医生手改、严禁编造 `physicalExamination`）。'
          : '2. 第 2 轮调用 `update_clinical_overview` 刷新 4 张总览卡（病历与处方均已齐备，无需再改病历或重开处方），并在总结中给出完诊核对要点、用药宣教与复诊指征（危重病例附住院/转院提醒）。',
        '3. 用 2–3 行简明中文给出完诊与随访交待建议。',
      ]
      break
  }

  const body = [
    ...stageInstructions,
    ...commonTail,
    '',
    `病例上下文：caseId=${input.caseId}，encounterId=${input.encounterId}，患者=${input.patientName}，已签病历=${signedCount} 版，触发节点=${labelZh} (${input.milestoneKind})`,
    ...(input.rawCase.triage?.acuityCode ? [`分诊分级：${input.rawCase.triage.acuityCode}`] : []),
    ...(allergyLabels.length > 0 ? [`已知过敏史（严格拦截过敏冲突）：${allergyLabels.join('、')}`] : []),
    ...(protectedLabels.length > 0 ? [`医生手改受保护字段（绝不覆写）：${protectedLabels.join('、')}`] : []),
    '',
    '### 当前已确认诊断',
    ...(dxLines.length > 0 ? dxLines : ['- 暂未确认诊断']),
    '',
    '### 检验/检查与已阅读报告现状',
    ...(reportSummary.acknowledgedLines.length > 0
      ? reportSummary.acknowledgedLines
      : ['- 暂无已阅读报告']),
    ...(reportSummary.pendingCount > 0 ? [`- 另有 ${reportSummary.pendingCount} 项已开具检查等待出报告`] : []),
    ...(rxLines.length > 0 ? ['', '### 当前正式用药结论', ...rxLines] : []),
    '',
    '### 当前 12 字段病历现状',
    ...docLines,
    ...(input.specialtySummaryLines.length > 0 ? ['', '### 专病路径与确定性临床快照（零模型只读）', ...input.specialtySummaryLines] : []),
  ].join('\n')

  return {
    meta,
    prompt: encodeAmbientEventPrompt(meta, body),
  }
}

const suggestedActionsEnvelopeSchema = z.object({
  suggestions: z.array(z.unknown()),
})

export function extractSuggestedActionsFromToolOutput(outputText: string | undefined): AmbientSuggestedAction[] {
  if (!outputText) return []
  try {
    const parsed = JSON.parse(outputText) as unknown
    const envelope = suggestedActionsEnvelopeSchema.safeParse(parsed)
    if (!envelope.success) return []
    const valid: AmbientSuggestedAction[] = []
    for (const item of envelope.data.suggestions) {
      if (valid.length >= 6) break
      const parsedItem = ambientSuggestedActionSchema.safeParse(item)
      if (parsedItem.success) valid.push(parsedItem.data)
    }
    return valid
  } catch {
    return []
  }
}
