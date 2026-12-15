import {
  ambientClinicalDocumentFieldKeySchema,
  ambientSuggestedActionSchema,
  ambientTriggerMetaSchema,
  type AmbientClinicalDocumentFieldKey,
  type AmbientSuggestedAction,
  type AmbientTriggerMeta,
} from '@clinmesh/contracts/agent-sessions'
import { z } from 'zod'

export const AMBIENT_EVENT_MARKER_PREFIX = '<!--CLINMESH_AMBIENT_EVENT:'
export const AMBIENT_EVENT_MARKER_SUFFIX = '-->'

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
  clinicalDocument: z.object({
    draft: partialClinicalDocumentSchema.extend({
      version: z.number().optional(),
    }).optional(),
    signed: z.array(z.object({
      content: partialClinicalDocumentSchema.optional(),
    }).passthrough()).optional(),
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
  meta: AmbientTriggerMeta
  prompt: string
} {
  const clueOnly = input.newTurns.length === 0
  const firstTurn = input.newTurns[0] ?? input.clueTurns[0] ?? input.latestPatientTurn
  const previewText = (clueOnly ? '补提候选专病线索' : input.latestPatientTurn.messageText).trim().replace(/\s+/g, ' ').slice(0, 120)

  const meta: AmbientTriggerMeta = {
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
        '1. 首版病历已正式电子签名，**禁止直接自动覆写已签病历草稿**，请结合最新问诊轮次、已回报的检验/检查结果与专病信息给出精炼临床提醒。',
        '2. 如已有新检查结果或病情更新，先用 `macro_search_clinical_catalog` 检索精确 ICD-10 诊断与本院药房可用药品，再调用 `propose_clinical_suggestions` 推送可由医生审阅采纳入**病历修订草稿**的建议（如 `auxiliaryExamination`/`assessment`/`disposition`/`followUp`）、将主诊断更新为 `confirmed`（或更精确编码）的诊断建议，以及确认主诊断后的本院合规处方提案；并调用 `emit_clinical_suggestions` 输出 2–4 条下一步操作芯片（如更新修订病历、更新/确证主诊断、开具处方或追问）。',
        '3. 严禁自动发起高危写入审批或代发患者提问。',
      ]
    : [
        '【伴随自动记录指令】',
        '1. 仅根据下方**新增医患对话轮次**，如提取到明确临床新事实，**立即单步调用 `macro_clinical_document_patch_draft`** 增量更新对应病历字段（仅传有新增或细化的字段，勿重复原样重写未变字段；病史脉络清晰时可同步起草初步 `assessment`、`disposition`、`followUp` 便于后续一键签署；**严禁编造或写入 `physicalExamination` 体格检查**；自动跳过医生手改字段）。',
        '2. 当主诉与核心现病史已明确且尚无诊断记录时，**主动先用 `macro_search_clinical_catalog` 检索真实诊断与本院检验/检查目录**，并调用 `propose_clinical_suggestions` 向右侧「智能建议」面板推送**初步主诊断**（`role: "primary"`, `verificationStatus: "provisional"`）及关键首查检验/检查提案（主诊断未确诊前**切勿提前推送门诊处方**）；同时调用 `emit_clinical_suggestions` 给出 2–4 条精炼可执行建议：若关键病史尚不完整，给出 `ask-patient` 推荐追问；若核心病史已较清晰且病历尚未签署，**优先包含 1 条清晰的 `assistant-action` 芯片**（例如「核对病历并打包初步诊断与检查清单」，其 `prompt` 明确要求核对补齐病历草稿与初步主诊断草稿，并通过 `batch_confirm_clinical_orders` 一次性打包签署病历、记录初步诊断与开立所需检验检查待医生确认），另可附 `inspect-record` 定位病历或指南。',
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
