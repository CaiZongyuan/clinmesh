import { createHash } from 'node:crypto'
import { z } from 'zod'
import { recognitionSchema, type DocumentRecognition, type PrevisitRecord } from '@clinmesh/contracts/patient-channel'
import type { PrevisitTaskView } from '@clinmesh/contracts/previsit-task'
import type { PrevisitTurn, PrevisitWidget } from '@clinmesh/contracts/previsit-turn'
import type { VisitFact } from '@clinmesh/contracts/visit-facts'
import {
  CommandConflictError,
  DEFAULT_AI_TIMEOUT_MS,
  type KernelModelExecutionPort,
  type PrevisitMultiStepToolDef,
  type PrevisitMultiStepToolExecutionResult,
} from '../../kernel/index.ts'
import type { DiseasePackDeclarationReadPort } from '../clinical-evidence/ports.ts'
import type { PatientChannelSession } from '../identity/ports.ts'
import { PrevisitCandidateWorkspace } from './candidates.ts'
import { emptyProcessing } from './diagnostics.ts'
import { buildDeterministicFallback } from './deterministic-fallback.ts'
import type { FallbackReason } from './fallback.ts'
import { adaptCrossSpecialtyKnowledge } from './knowledge.ts'
import { guardRule, unsafe } from './output-guard.ts'
import { computeTopicTracking, selectPrevisitSkills, type PrevisitTopicTracking } from './skills.ts'
import type { Suggestion, TurnContext } from './turn.ts'
import { validateAndBuildWidget } from './widgets.ts'

export interface MultiStepSuspectedRiskDraft {
  readonly quote: string
  readonly label: string
}

const SCOPE_DISCLAIMER_REPLY = '我只负责帮您整理诊前情况，诊断、用药和治疗方案需要由接诊医生当面为您判断。请问还有其他想补充给医生的情况吗？'

const TURN_WORKFLOW_INSTRUCTION = [
  '[turn-workflow] 工具执行顺序与回复要求：',
  '- 若患者本轮提供新症状、既往史、用药、过敏史、主体或更正信息，先调用 stage_visit_fact 暂存。',
  '- 仅当患者明确提出希望转达给医生解答的具体疑问时调用 stage_patient_question；打招呼（如“你好”）、简单应答或症状陈述不要调用。',
  '- 结束工具阶段前必须且只能调用一个终结工具：优先选用结构化提问工具（ask_body_location / ask_timeline / ask_single_choice / ask_multi_choice / ask_scale / ask_number / ask_medication / ask_document / ask_conflict），仅在确实无法预设选项时才用 ask_free_text；中途答疑用 keep_question；收尾用 finish_intake。',
  '- 控件 title 仅写 2～16 字短标签（如“不适部位”“持续时间”），不要写完整问句。',
  '- 工具回执后，只用 1 句简短自然的口语承接患者刚才的话并提出这 1 个问题：不要叠加第二个问题，不要复述控件标题或逐条念出选项。',
].join('\n')

const MATERIAL_CONTEXT_INSTRUCTION = [
  '[material-recognition-guard] 授权外院资料识别摘录仅作诊前核实参考，必须严格区分来源类别：',
  '- external-report-excerpt（外院报告摘录）：未经接诊医生核对原件，仅作核实参考，不得下诊断或直接当作已确认临床结论。',
  '- medication-box-packaging-unverified（药盒包装待核实）：仅展示包装信息与规格；严禁凭药盒直接调用 stage_visit_fact 暂存任何在用药（med.*）就诊事实，必须先向患者单独核实是否正在服用、服用频率与每次剂量。',
  '- prescription-unverified（外院处方待核实）：处方记录不证明当前实际在用，须先核实实际服用情况。',
  '- 已撤回、无关（irrelevant）或无法识别（unrecognized）的资料不会进入上下文，严禁继续引用或推测其内容。',
].join('\n')

const CONFIRMED_USE_RE = /(?:在吃|正在吃|每天|每日|一次|两次|三次|早晚|服用|吃着|用着|按时吃|续开|继续吃|在用|一直吃|口服|(?:\d|[一二两三四五六半])\s*(?:片|粒|颗|袋|支|滴|mg|毫克))/iu

function parseRecordRecognition(record: Extract<PrevisitRecord, { type: 'document' }>): DocumentRecognition | undefined {
  if (!record.recognitionJson) return undefined
  try {
    return recognitionSchema.safeParse(JSON.parse(record.recognitionJson)).data
  } catch {
    return undefined
  }
}

function isExcludedMaterialRecord(record: PrevisitRecord): boolean {
  if (record.type !== 'document') return false
  const rec = parseRecordRecognition(record)
  const category = rec?.category ?? record.category
  return category === 'irrelevant' || category === 'unrecognized' || rec?.relevant === false
}

function buildAuthorizedMaterialContext(records: readonly PrevisitRecord[]) {
  const filteredRecords = records.filter(record => !isExcludedMaterialRecord(record))
  const materialExcerpts = filteredRecords.flatMap(record => {
    if (record.type !== 'document' || record.origin !== 'external') return []
    const rec = parseRecordRecognition(record)
    const category = rec?.category ?? record.category ?? 'other'
    const summary = rec?.summary ?? record.summary
    const sourceKind = category === 'report'
      ? 'external-report-excerpt' as const
      : category === 'medication-box'
        ? 'medication-box-packaging-unverified' as const
        : category === 'prescription'
          ? 'prescription-unverified' as const
          : 'external-document-unverified' as const
    const usageConstraint = category === 'medication-box'
      ? '仅展示药盒包装信息；严禁直接暂存在用药(med.*)就诊事实，必须先向患者核实是否在用、频率与剂量。'
      : category === 'prescription'
        ? '处方记录不能证明实际在用，须先核实实际服用情况。'
        : '外院资料未经接诊医生核对原件，仅作核实参考，不得下诊断。'
    return [{
      documentId: record.id,
      name: record.name,
      source: record.source,
      date: record.date,
      sourceKind,
      category,
      verificationRequired: true as const,
      usageConstraint,
      ...(summary ? { summary } : {}),
      ...(rec?.reportKind ? { reportKind: rec.reportKind } : {}),
      ...(rec?.reportItems ? { reportItems: rec.reportItems } : {}),
      ...(rec?.medications ? { medications: rec.medications } : {}),
    }]
  })
  return { filteredRecords, materialExcerpts }
}

const stageFactArgsSchema = z.strictObject({
  candidateId: z.string().min(1).max(128).optional(),
  factId: z.string().min(1).max(128).optional(),
  subject: z.enum(['self', 'mother', 'father', 'brother', 'sister', 'spouse', 'child', 'relative']).optional(),
  concept: z.string().min(1).max(128),
  conceptName: z.string().min(1).max(40).optional(),
  status: z.enum(['present', 'absent', 'unknown', 'not-asked']),
  unknownReason: z.enum(['unsure', 'declined']).optional(),
  q: z.record(z.string(), z.unknown()).optional(),
  clearQ: z.array(z.string()).optional(),
  time: z.string().max(4000).nullable(),
  quote: z.string().min(1).max(4000),
})

const removeCandidateArgsSchema = z.strictObject({
  candidateId: z.string().min(1).max(128),
})

const stageClueArgsSchema = z.strictObject({
  title: z.string().min(1).max(240),
  quote: z.string().min(1).max(4000),
})

const suspectedRiskArgsSchema = z.strictObject({
  quote: z.string().min(1).max(4000),
  label: z.string().trim().min(1).max(120),
})

const readKnowledgeArgsSchema = z.strictObject({
  collections: z.array(z.string().max(128)).max(32).optional(),
})

const stagePatientQuestionArgsSchema = z.strictObject({
  question: z.string().trim().min(1).max(4000),
})

const speakingForSchema = z.enum(['self', 'mother', 'father', 'brother', 'sister', 'spouse', 'child', 'relative'])
const intentSchema = z.enum(['intent.new-symptom', 'intent.refill', 'intent.follow-up', 'intent.report-review', 'intent.question'])
const optionRoleSchema = z.enum(['normal', 'deny', 'unknown', 'decline'])
const shortWidgetTitleSchema = z.string().trim().min(1).max(32)

const baseTurnMetaShape = {
  topic: z.string().trim().min(1).max(160),
  speakingFor: speakingForSchema.optional(),
  chiefComplaint: z.string().trim().min(1).max(240).optional(),
  summary: z.string().trim().min(1).max(2000).optional(),
  departmentMismatch: z.string().trim().min(1).max(400).optional(),
  intents: z.array(intentSchema).max(5).optional(),
}

const simpleOptionInputSchema = z.union([
  z.string().trim().min(1).max(60),
  z.strictObject({
    id: z.string().trim().min(1).max(64).optional(),
    label: z.string().trim().min(1).max(60),
  }),
])

const baseChoiceOptionInputSchema = z.union([
  z.string().trim().min(1).max(60),
  z.strictObject({
    id: z.string().trim().min(1).max(64).optional(),
    label: z.string().trim().min(1).max(60),
    description: z.string().trim().min(1).max(120).optional(),
    role: optionRoleSchema.optional(),
  }),
])

const multiChoiceOptionInputSchema = z.union([
  z.string().trim().min(1).max(60),
  z.strictObject({
    id: z.string().trim().min(1).max(64).optional(),
    label: z.string().trim().min(1).max(60),
    description: z.string().trim().min(1).max(120).optional(),
    role: optionRoleSchema.optional(),
    exclusive: z.boolean().optional(),
  }),
])

const askSingleChoiceArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
  title: shortWidgetTitleSchema,
  options: z.array(baseChoiceOptionInputSchema).min(2).max(8),
})

const askMultiChoiceArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
  title: shortWidgetTitleSchema,
  options: z.array(multiChoiceOptionInputSchema).min(2).max(10),
})

const askBodyLocationArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
  region: z.enum(['front', 'back', 'abdomen', 'ear', 'head']),
  title: shortWidgetTitleSchema.optional(),
})

const askTimelineArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
  title: shortWidgetTitleSchema.optional(),
  options: z.array(simpleOptionInputSchema).min(2).max(8).optional(),
  allowExactDate: z.boolean().optional(),
})

const askScaleArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
  scaleType: z.enum(['pain', 'symptom', 'severity', 'temperature']),
  title: shortWidgetTitleSchema.optional(),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  step: z.number().positive().finite().optional(),
  unit: z.string().trim().min(1).max(16).optional(),
  ticks: z.array(z.strictObject({ value: z.number().finite(), label: z.string().trim().min(1).max(24) })).max(12).optional(),
})

const askNumberArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
  title: shortWidgetTitleSchema,
  unit: z.string().trim().min(1).max(20),
  min: z.number().finite().optional(),
  max: z.number().finite().optional(),
  step: z.number().positive().finite().optional(),
  placeholder: z.string().trim().min(1).max(60).optional(),
})

const askMedicationArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
  title: shortWidgetTitleSchema.optional(),
  prompt: z.string().trim().min(1).max(240).optional(),
  recordIds: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
})

const askDocumentArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
  title: shortWidgetTitleSchema.optional(),
  prompt: z.string().trim().min(1).max(240).optional(),
  accept: z.array(z.enum(['image', 'pdf'])).min(1).max(2).optional(),
})

const askConflictArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
  title: shortWidgetTitleSchema.optional(),
  factId: z.uuid(),
  previousValue: z.string().trim().min(1).max(240),
  currentQuote: z.string().trim().min(1).max(400),
  options: z.array(simpleOptionInputSchema).min(2).max(6),
})

const askFreeTextArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
})

const keepQuestionArgsSchema = z.strictObject({
  questions: z.array(z.string().trim().min(1).max(4000)).max(64).optional(),
  intents: z.array(intentSchema).max(5).optional(),
})

const finishIntakeArgsSchema = z.strictObject({
  closure: z.enum(['clear', 'low-yield', 'declined', 'calling']).optional(),
  chiefComplaint: z.string().trim().min(1).max(240).optional(),
  summary: z.string().trim().min(1).max(2000).optional(),
})

const DEFAULT_TIMELINE_OPTIONS = ['今天', '昨天', '几天前', '1周以上', '说不清'] as const

const BASE_TURN_META_PROPERTIES = {
  topic: { type: 'string', description: '本轮唯一追问主题键（如 symptom.chest.location、symptom.chest.duration）' },
  speakingFor: { type: 'string', enum: ['self', 'mother', 'father', 'brother', 'sister', 'spouse', 'child', 'relative'], description: '如患者明确切换代填主体则填写' },
  chiefComplaint: { type: 'string', description: '面向医生的简短主诉概括' },
  summary: { type: 'string', description: '面向医生的第三人称最新摘要' },
  departmentMismatch: { type: 'string', description: '若症状与挂号科室明显不符则填写提示' },
  intents: { type: 'array', items: { type: 'string', enum: ['intent.new-symptom', 'intent.refill', 'intent.follow-up', 'intent.report-review', 'intent.question'] }, description: '本轮有效就诊意图列表' },
}

const SIMPLE_OPTION_SCHEMA = {
  type: 'object',
  properties: {
    label: { type: 'string', description: '选项文字' },
  },
  required: ['label'],
}

const CHOICE_OPTION_SCHEMA = {
  type: 'object',
  properties: {
    label: { type: 'string', description: '简短自然中文选项文字' },
    description: { type: 'string', description: '可选补充说明' },
    role: { type: 'string', enum: ['normal', 'deny', 'unknown', 'decline'], description: '选项语义角色' },
  },
  required: ['label'],
}

const MULTI_CHOICE_OPTION_SCHEMA = {
  type: 'object',
  properties: {
    label: { type: 'string', description: '简短自然中文选项文字' },
    description: { type: 'string', description: '可选补充说明' },
    role: { type: 'string', enum: ['normal', 'deny', 'unknown', 'decline'], description: '选项语义角色' },
    exclusive: { type: 'boolean', description: '是否为互斥项（如“以上都没有”）' },
  },
  required: ['label'],
}

function toWidgetId(topic: string, fallback: string): string {
  let out = ''
  for (const ch of topic) {
    const code = ch.charCodeAt(0)
    const isAsciiAlphaNum = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    out += (isAsciiAlphaNum || ch === '_' || ch === '-') ? ch : '_'
    if (out.length >= 64) break
  }
  return out.length > 0 ? out : fallback
}

function nextUniqueOptionId(used: Set<string>, preferred: string | undefined, index: number): string {
  if (preferred && !used.has(preferred)) {
    used.add(preferred)
    return preferred
  }
  let candidate = `opt_${index + 1}`
  let suffix = 2
  while (used.has(candidate)) {
    candidate = `opt_${index + 1}_${suffix}`
    suffix += 1
  }
  used.add(candidate)
  return candidate
}

function normalizeSimpleOptions(raw: ReadonlyArray<z.infer<typeof simpleOptionInputSchema>>) {
  const used = new Set<string>()
  return raw.map((item, idx) => {
    if (typeof item === 'string') {
      return { id: nextUniqueOptionId(used, undefined, idx), label: item }
    }
    return { id: nextUniqueOptionId(used, item.id, idx), label: item.label }
  })
}

function normalizeChoiceOptions(raw: ReadonlyArray<z.infer<typeof baseChoiceOptionInputSchema>>) {
  const used = new Set<string>()
  return raw.map((item, idx) => {
    if (typeof item === 'string') {
      return { id: nextUniqueOptionId(used, undefined, idx), label: item }
    }
    return {
      id: nextUniqueOptionId(used, item.id, idx),
      label: item.label,
      ...(item.description !== undefined ? { description: item.description } : {}),
      ...(item.role !== undefined ? { role: item.role } : {}),
    }
  })
}

function normalizeMultiChoiceOptions(raw: ReadonlyArray<z.infer<typeof multiChoiceOptionInputSchema>>) {
  const used = new Set<string>()
  return raw.map((item, idx) => {
    if (typeof item === 'string') {
      return { id: nextUniqueOptionId(used, undefined, idx), label: item }
    }
    return {
      id: nextUniqueOptionId(used, item.id, idx),
      label: item.label,
      ...(item.description !== undefined ? { description: item.description } : {}),
      ...(item.role !== undefined ? { role: item.role } : {}),
      ...(item.exclusive !== undefined ? { exclusive: item.exclusive } : {}),
    }
  })
}

const TOOL_DEFS: readonly PrevisitMultiStepToolDef[] = [
  {
    name: 'read_knowledge',
    description: '按当前挂号与患者自述只读检索跨科采集参考，不含专病包名与未授权既往',
    parameters: {
      type: 'object',
      properties: {
        collections: { type: 'array', items: { type: 'string' }, description: '要检索的采集集合标识列表' },
      },
    },
  },
  {
    name: 'stage_visit_fact',
    description: '暂存本轮新增或修订的候选就诊事实（仅在整轮提交事务内正式落库）',
    parameters: {
      type: 'object',
      properties: {
        candidateId: { type: 'string', description: '修订本轮已有候选事实时填写其编号' },
        factId: { type: 'string', description: '修订既有就诊事实时填写其 UUID' },
        subject: { type: 'string', enum: ['self', 'mother', 'father', 'brother', 'sister', 'spouse', 'child', 'relative'], description: '事实归属主体' },
        concept: { type: 'string', description: '标准临床概念键（如 symptom.chest-discomfort）' },
        conceptName: { type: 'string', description: '仅自定义概念填写的中文名称' },
        status: { type: 'string', enum: ['present', 'absent', 'unknown', 'not-asked'], description: '事实状态' },
        unknownReason: { type: 'string', enum: ['unsure', 'declined'], description: '状态为 unknown 时的原因' },
        q: { type: 'object', description: '限定属性键值对象（如 onset、character、trigger、relief 等）' },
        clearQ: { type: 'array', items: { type: 'string' }, description: '需要清空的限定属性键名列表' },
        time: { type: ['string', 'null'], description: '患者原话中的时间表述，无则填 null' },
        quote: { type: 'string', description: '本轮患者原话连续引用片段' },
      },
      required: ['concept', 'status', 'time', 'quote'],
    },
  },
  {
    name: 'remove_candidate_fact',
    description: '撤回本轮误暂存的候选事实',
    parameters: {
      type: 'object',
      properties: {
        candidateId: { type: 'string', description: '待撤回的候选事实编号' },
      },
      required: ['candidateId'],
    },
  },
  {
    name: 'stage_document_clue',
    description: '暂存患者口头提及但尚未上传的资料线索',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '资料名称' },
        quote: { type: 'string', description: '本轮患者原话连续引用' },
      },
      required: ['title', 'quote'],
    },
  },
  {
    name: 'mark_suspected_risk',
    description: '仅向医生端重点展示的疑似风险及原话引用，不触发患者告警或队列变更',
    parameters: {
      type: 'object',
      properties: {
        quote: { type: 'string', description: '本轮患者原话连续引用' },
        label: { type: 'string', description: '简短风险提示标签' },
      },
      required: ['quote', 'label'],
    },
  },
  {
    name: 'stage_patient_question',
    description: '仅当患者明确提出希望转达给医生解答的具体疑问时调用（如“需要做造影吗”“能吃什么药”）；打招呼（如“你好”）、简单应答或陈述症状时不要调用',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '本轮患者明确提出的具体疑问原话' },
      },
      required: ['question'],
    },
  },
  {
    name: 'ask_single_choice',
    description: '弹出单选卡片追问本轮唯一问题（如单次持续时长、诱因、缓解方式、起病方式、过敏或慢病史）',
    parameters: {
      type: 'object',
      properties: {
        ...BASE_TURN_META_PROPERTIES,
        title: { type: 'string', description: '简短主题标签（2～16字，如“单次持续时长”），不要写完整问句' },
        options: { type: 'array', items: CHOICE_OPTION_SCHEMA, description: '2～8个贴合问题的具体自然中文选项（建议包含“说不清”等角色）' },
      },
      required: ['topic', 'title', 'options'],
    },
    terminal: true,
  },
  {
    name: 'ask_multi_choice',
    description: '弹出多选卡片一次核对同类伴随症状或诱因（可附带 exclusive=true 的“以上都没有”）',
    parameters: {
      type: 'object',
      properties: {
        ...BASE_TURN_META_PROPERTIES,
        title: { type: 'string', description: '简短主题标签（2～16字，如“伴随症状”），不要写完整问句' },
        options: { type: 'array', items: MULTI_CHOICE_OPTION_SCHEMA, description: '2～10个可同时成立的简短中文选项' },
      },
      required: ['topic', 'title', 'options'],
    },
    terminal: true,
  },
  {
    name: 'ask_body_location',
    description: '弹出人体图或分区定位卡供患者点选不适部位',
    parameters: {
      type: 'object',
      properties: {
        ...BASE_TURN_META_PROPERTIES,
        region: { type: 'string', enum: ['front', 'back', 'abdomen', 'ear', 'head'], description: '部位分区（胸前/全身正面选 front）' },
        title: { type: 'string', description: '可选短标签（默认“不适部位”）' },
      },
      required: ['topic', 'region'],
    },
    terminal: true,
  },
  {
    name: 'ask_timeline',
    description: '弹出起病时间线与可选日期选择器询问症状从何时开始（单次发作时长请用 ask_single_choice）',
    parameters: {
      type: 'object',
      properties: {
        ...BASE_TURN_META_PROPERTIES,
        title: { type: 'string', description: '可选短标签（默认“起病时间”）' },
        options: { type: 'array', items: SIMPLE_OPTION_SCHEMA, description: '可选 2～8 个时间选项；省略时使用服务端默认选项' },
        allowExactDate: { type: 'boolean', description: '是否允许选择具体日期（默认 true）' },
      },
      required: ['topic'],
    },
    terminal: true,
  },
  {
    name: 'ask_scale',
    description: '弹出滑块量表自评疼痛、不适严重程度或实测体温',
    parameters: {
      type: 'object',
      properties: {
        ...BASE_TURN_META_PROPERTIES,
        scaleType: { type: 'string', enum: ['pain', 'symptom', 'severity', 'temperature'], description: '量表类型' },
        title: { type: 'string', description: '可选短标签（省略时按类型自动生成）' },
        min: { type: 'number', description: '可选下限' },
        max: { type: 'number', description: '可选上限' },
        step: { type: 'number', description: '可选步长' },
        unit: { type: 'string', description: '可选单位' },
      },
      required: ['topic', 'scaleType'],
    },
    terminal: true,
  },
  {
    name: 'ask_number',
    description: '弹出带单位的数值输入框采集血压、体温、心率、次数等精确数值',
    parameters: {
      type: 'object',
      properties: {
        ...BASE_TURN_META_PROPERTIES,
        title: { type: 'string', description: '简短主题标签（2～16字）' },
        unit: { type: 'string', description: '单位（如 ℃、次/分、天）' },
        min: { type: 'number', description: '可选下限' },
        max: { type: 'number', description: '可选上限' },
        step: { type: 'number', description: '可选步长' },
        placeholder: { type: 'string', description: '可选输入提示' },
      },
      required: ['topic', 'title', 'unit'],
    },
    terminal: true,
  },
  {
    name: 'ask_medication',
    description: '弹出用药核对卡核实患者当前实际是否在服用授权处方记录中的药物',
    parameters: {
      type: 'object',
      properties: {
        ...BASE_TURN_META_PROPERTIES,
        title: { type: 'string', description: '可选短标签（默认“当前用药核对”）' },
        prompt: { type: 'string', description: '可选核对提示' },
        recordIds: { type: 'array', items: { type: 'string' }, description: '可选授权处方记录 ID 列表' },
      },
      required: ['topic'],
    },
    terminal: true,
  },
  {
    name: 'ask_document',
    description: '弹出资料上传卡请患者补充外院报告、检查单或药盒照片',
    parameters: {
      type: 'object',
      properties: {
        ...BASE_TURN_META_PROPERTIES,
        title: { type: 'string', description: '可选短标签（默认“上传相关资料”）' },
        prompt: { type: 'string', description: '可选上传说明' },
        accept: { type: 'array', items: { type: 'string', enum: ['image', 'pdf'] }, description: '允许的文件类型' },
      },
      required: ['topic'],
    },
    terminal: true,
  },
  {
    name: 'ask_conflict',
    description: '检测到前后描述矛盾时弹出冲突核对卡让患者确认最新情况',
    parameters: {
      type: 'object',
      properties: {
        ...BASE_TURN_META_PROPERTIES,
        title: { type: 'string', description: '可选短标签（默认“核对前后差异”）' },
        factId: { type: 'string', description: '冲突的既有就诊事实 UUID' },
        previousValue: { type: 'string', description: '之前记录的内容' },
        currentQuote: { type: 'string', description: '本轮患者原话' },
        options: { type: 'array', items: SIMPLE_OPTION_SCHEMA, description: '2～6 个确认选项' },
      },
      required: ['topic', 'factId', 'previousValue', 'currentQuote', 'options'],
    },
    terminal: true,
  },
  {
    name: 'ask_free_text',
    description: '仅在药名、具体经过等确实无法预设选项时使用；本轮不下发卡片，患者直接在输入框打字回复',
    parameters: {
      type: 'object',
      properties: {
        ...BASE_TURN_META_PROPERTIES,
      },
      required: ['topic'],
    },
    terminal: true,
  },
  {
    name: 'keep_question',
    description: '中途答疑或解释填写方式，保留原问题与控件继续问诊',
    parameters: {
      type: 'object',
      properties: {
        questions: { type: 'array', items: { type: 'string' }, description: '患者提问原话列表' },
        intents: { type: 'array', items: { type: 'string', enum: ['intent.new-symptom', 'intent.refill', 'intent.follow-up', 'intent.report-review', 'intent.question'] }, description: '本轮有效就诊意图列表' },
      },
    },
    terminal: true,
  },
  {
    name: 'finish_intake',
    description: '收尾或应患者要求提前结束，生成 final_review 核对清单',
    parameters: {
      type: 'object',
      properties: {
        closure: { type: 'string', enum: ['clear', 'low-yield', 'declined', 'calling'], description: '收尾原因' },
        chiefComplaint: { type: 'string', description: '面向医生的最终主诉概括' },
        summary: { type: 'string', description: '面向医生的最终第三人称摘要' },
      },
    },
    terminal: true,
  },
]

function hashKey(data: unknown) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex')
}

export interface MultiStepContext extends TurnContext {
  readonly previousTracking?: PrevisitTopicTracking | undefined
}

export async function suggestMultiStep(
  runtime: KernelModelExecutionPort,
  declarations: DiseasePackDeclarationReadPort,
  session: PatientChannelSession,
  view: PrevisitTaskView,
  text: string,
  respondent: 'self' | 'family',
  context: MultiStepContext = {},
): Promise<Suggestion> {
  const rejected: string[] = []
  const baseResult = { rejected, revision: view.revision, expectedVersion: view.visitFacts.version }
  const initialTracking = computeTopicTracking(view, context.previousTracking, [], text)
  const { skillIds, instructions } = selectPrevisitSkills({
    departmentCode: context.departmentCode,
    departmentName: context.registration?.department,
    revisit: context.revisit,
    latestText: text,
    view,
    tracking: initialTracking,
  })
  const knowledgeBase = adaptCrossSpecialtyKnowledge(
    declarations,
    session,
    {
      registration: context.registration ?? view.registration,
      departmentCode: context.departmentCode,
      clinicCode: context.clinicCode,
      ...(context.revisit !== undefined ? { revisit: context.revisit } : {}),
    },
    [],
    text,
  )
  const forbiddenTerms = [...new Set([...(context.forbiddenTerms ?? []), ...knowledgeBase.forbiddenTerms])]
  const { filteredRecords: authorizedRecords, materialExcerpts } = buildAuthorizedMaterialContext(context.records ?? [])
  const hasMedicationBox = materialExcerpts.some(item => item.sourceKind === 'medication-box-packaging-unverified')
  const fullInstructions = `${instructions}\n${TURN_WORKFLOW_INSTRUCTION}\n${MATERIAL_CONTEXT_INSTRUCTION}`
  const visibleFactIds = new Set(view.visitFacts.facts.map(fact => fact.factId))

  const turnNumber = 1 + view.messages.filter(message => message.sessionId === session.sessionId).length
  const workspace = new PrevisitCandidateWorkspace({
    sessionId: session.sessionId,
    turn: turnNumber,
    text,
    expectedFactsVersion: view.visitFacts.version,
    baseFacts: view.visitFacts.facts,
    baseClues: view.visitFacts.clues,
    defaultSubject: view.speakingFor ?? (respondent === 'family' ? 'relative' : 'self'),
  })

  const suspectedRisks: MultiStepSuspectedRiskDraft[] = []
  let selectedTerminal: string | undefined
  let selectedWidget: PrevisitWidget | null = view.latestTurn?.widget ?? null
  let selectedGap: string | null = view.latestTurn?.nextTarget ?? null
  let closure: PrevisitTurn['closure'] = null
  let speakingFor: VisitFact['subject'] | undefined
  let chiefComplaint: string | undefined
  let summary: string | undefined
  let questions: string[] = []
  let departmentMismatch: string | undefined
  let intents: PrevisitTurn['intents'] = []
  const extraAskedTopics: string[] = []

  const safeText = (value: string | undefined) => {
    if (!value) return undefined
    if (unsafe(value, forbiddenTerms)) {
      rejected.push('summary')
      return undefined
    }
    return value
  }

  const executeTool = (name: string, args: unknown): PrevisitMultiStepToolExecutionResult => {
    if (name === 'read_knowledge') {
      const parsed = readKnowledgeArgsSchema.safeParse(args ?? {})
      if (!parsed.success) return { error: true, result: { error: 'read_knowledge 参数无效' } }
      const adapted = adaptCrossSpecialtyKnowledge(
        declarations,
        session,
        {
          registration: context.registration ?? view.registration,
          departmentCode: context.departmentCode,
          clinicCode: context.clinicCode,
          ...(context.revisit !== undefined ? { revisit: context.revisit } : {}),
        },
        parsed.data.collections ?? [],
        [text, ...view.messages.map(item => item.text)].join(' '),
      )
      return {
        result: {
          matched: adapted.matched,
          conceptHints: adapted.conceptHints,
          guidance: adapted.guidance,
        },
      }
    }

    if (name === 'stage_visit_fact') {
      const parsed = stageFactArgsSchema.safeParse(args)
      if (!parsed.success) return { error: true, result: { error: 'stage_visit_fact 参数无效' } }
      if (
        hasMedicationBox
        && parsed.data.concept.startsWith('med.')
        && parsed.data.status === 'present'
        && !CONFIRMED_USE_RE.test(parsed.data.quote)
      ) {
        rejected.push('change')
        return {
          error: true,
          result: {
            ok: false,
            code: 'MEDICATION_BOX_UNVERIFIED',
            message: '仅凭药盒包装或上传照片不能暂存在用药事实，请先向患者核实是否正在服用、频率与剂量',
          },
        }
      }
      const receipt = workspace.stageChange({
        ...parsed.data,
        q: parsed.data.q as VisitFact['q'] | undefined,
        clearQ: parsed.data.clearQ as readonly (keyof VisitFact['q'])[] | undefined,
      })
      if (!receipt.ok) {
        rejected.push('change')
        return { error: true, result: receipt }
      }
      const snap = workspace.snapshot()
      const updatedView: PrevisitTaskView = {
        ...view,
        visitFacts: {
          version: snap.expectedFactsVersion,
          facts: [...snap.previewFacts],
          clues: [...snap.clues],
        },
      }
      const nextTracking = computeTopicTracking(updatedView, initialTracking, extraAskedTopics, text)
      return {
        result: {
          ...receipt,
          previewFacts: snap.previewFacts,
          pendingTopics: nextTracking.pendingTopics,
        },
      }
    }

    if (name === 'remove_candidate_fact') {
      const parsed = removeCandidateArgsSchema.safeParse(args)
      if (!parsed.success) return { error: true, result: { error: 'remove_candidate_fact 参数无效' } }
      const receipt = workspace.removeCandidate(parsed.data.candidateId)
      return receipt.ok ? { result: receipt } : { error: true, result: receipt }
    }

    if (name === 'stage_document_clue') {
      const parsed = stageClueArgsSchema.safeParse(args)
      if (!parsed.success) return { error: true, result: { error: 'stage_document_clue 参数无效' } }
      const receipt = workspace.stageClue(parsed.data)
      if (!receipt.ok) {
        rejected.push('clue')
        return { error: true, result: receipt }
      }
      return { result: receipt }
    }

    if (name === 'mark_suspected_risk') {
      const parsed = suspectedRiskArgsSchema.safeParse(args)
      if (!parsed.success || !text.includes(parsed.data.quote) || unsafe(parsed.data.label, forbiddenTerms)) {
        rejected.push('risk')
        return { error: true, result: { error: '疑似风险引用必须来自本轮原话且标签合规' } }
      }
      if (suspectedRisks.length >= 32) {
        return { error: true, result: { error: '本轮疑似风险数量已达上限' } }
      }
      suspectedRisks.push({ quote: parsed.data.quote, label: parsed.data.label })
      return { result: { ok: true, recordedForDoctorOnly: true } }
    }

    if (name === 'stage_patient_question') {
      const parsed = stagePatientQuestionArgsSchema.safeParse(args)
      if (!parsed.success || !text.includes(parsed.data.question) || unsafe(parsed.data.question, forbiddenTerms)) {
        rejected.push('question')
        return { error: true, result: { error: '患者提问必须逐字出自本轮原话且内容合规' } }
      }
      if (!questions.includes(parsed.data.question) && questions.length < 64) {
        questions.push(parsed.data.question)
      }
      return { result: { ok: true, recordedQuestionCount: questions.length } }
    }

    const applyTurnMeta = (meta: {
      topic: string
      speakingFor?: VisitFact['subject'] | undefined
      chiefComplaint?: string | undefined
      summary?: string | undefined
      departmentMismatch?: string | undefined
      intents?: PrevisitTurn['intents'] | undefined
    }) => {
      selectedGap = !unsafe(meta.topic, forbiddenTerms) ? meta.topic : null
      if (selectedGap) extraAskedTopics.push(selectedGap)
      speakingFor = meta.speakingFor
      chiefComplaint = safeText(meta.chiefComplaint)
      summary = safeText(meta.summary)
      departmentMismatch = safeText(meta.departmentMismatch)
      intents = meta.intents ?? []
    }

    const commitStructuredAsk = (
      toolName: string,
      meta: Parameters<typeof applyTurnMeta>[0],
      rawWidget: unknown,
    ): PrevisitMultiStepToolExecutionResult => {
      const snap = workspace.snapshot()
      const previewIds = new Set([...visibleFactIds, ...snap.previewFacts.map(item => item.factId)])
      const checked = validateAndBuildWidget(rawWidget, {
        forbiddenTerms,
        authorizedRecords,
        visibleFactIds: previewIds,
      })
      if (!checked.ok) {
        rejected.push('widget')
        return { error: true, result: { error: `控件校验失败：${checked.reason}` } }
      }
      selectedTerminal = toolName
      selectedWidget = checked.widget
      applyTurnMeta(meta)
      return {
        terminal: true,
        result: {
          selected: toolName,
          topic: selectedGap,
          widgetKind: checked.widget.kind,
          widgetTitle: checked.widget.title,
          ...('options' in checked.widget ? { options: checked.widget.options.map(option => option.label) } : {}),
          instruction: '控件已在下方展示。接下来请只用1句简短自然的口语承接患者刚才的话并提出这1个问题：不要叠加第二个问题，不要复述控件标题或逐条念出选项。',
        },
      }
    }

    if (name === 'ask_single_choice') {
      const parsed = askSingleChoiceArgsSchema.safeParse(args)
      if (!parsed.success) return { error: true, result: { error: 'ask_single_choice 参数无效（需提供 topic、≤32字短标题 title 和 2～8 个 options）' } }
      return commitStructuredAsk(name, parsed.data, {
        kind: 'single_choice',
        id: toWidgetId(parsed.data.topic, name),
        title: parsed.data.title,
        options: normalizeChoiceOptions(parsed.data.options),
      })
    }

    if (name === 'ask_multi_choice') {
      const parsed = askMultiChoiceArgsSchema.safeParse(args)
      if (!parsed.success) return { error: true, result: { error: 'ask_multi_choice 参数无效（需提供 topic、≤32字短标题 title 和 2～10 个 options）' } }
      return commitStructuredAsk(name, parsed.data, {
        kind: 'multi_choice',
        id: toWidgetId(parsed.data.topic, name),
        title: parsed.data.title,
        options: normalizeMultiChoiceOptions(parsed.data.options),
      })
    }

    if (name === 'ask_body_location') {
      const parsed = askBodyLocationArgsSchema.safeParse(args)
      if (!parsed.success) return { error: true, result: { error: 'ask_body_location 参数无效（需提供 topic 和有效 region）' } }
      return commitStructuredAsk(name, parsed.data, {
        kind: 'body_atlas',
        id: toWidgetId(parsed.data.topic, name),
        title: parsed.data.title ?? '不适部位',
        region: parsed.data.region,
      })
    }

    if (name === 'ask_timeline') {
      const parsed = askTimelineArgsSchema.safeParse(args)
      if (!parsed.success) return { error: true, result: { error: 'ask_timeline 参数无效（需提供 topic，options 可选 2～8 项）' } }
      const rawOptions = parsed.data.options ?? [...DEFAULT_TIMELINE_OPTIONS]
      return commitStructuredAsk(name, parsed.data, {
        kind: 'timeline',
        id: toWidgetId(parsed.data.topic, name),
        title: parsed.data.title ?? '起病时间',
        options: normalizeSimpleOptions(rawOptions),
        allowExactDate: parsed.data.allowExactDate ?? true,
      })
    }

    if (name === 'ask_scale') {
      const parsed = askScaleArgsSchema.safeParse(args)
      if (!parsed.success) return { error: true, result: { error: 'ask_scale 参数无效（需提供 topic 和 scaleType）' } }
      const isTemp = parsed.data.scaleType === 'temperature'
      const defaultTitle = isTemp ? '实测体温' : parsed.data.scaleType === 'pain' ? '疼痛程度' : '不适程度'
      const min = parsed.data.min ?? (isTemp ? 35 : 0)
      const max = parsed.data.max ?? (isTemp ? 42 : 10)
      const step = parsed.data.step ?? (isTemp ? 0.5 : 1)
      const unit = parsed.data.unit ?? (isTemp ? '℃' : '分')
      const ticks = parsed.data.ticks ?? (isTemp
        ? [
            { value: 35, label: '35℃' },
            { value: 37, label: '37℃' },
            { value: 39, label: '39℃' },
            { value: 42, label: '42℃' },
          ]
        : [
            { value: min, label: '轻微' },
            { value: Number(((min + max) / 2).toFixed(1)), label: '明显' },
            { value: max, label: '严重' },
          ])
      return commitStructuredAsk(name, parsed.data, {
        kind: 'scale',
        id: toWidgetId(parsed.data.topic, name),
        title: parsed.data.title ?? defaultTitle,
        scaleType: parsed.data.scaleType,
        min,
        max,
        step,
        unit,
        ticks,
      })
    }

    if (name === 'ask_number') {
      const parsed = askNumberArgsSchema.safeParse(args)
      if (!parsed.success) return { error: true, result: { error: 'ask_number 参数无效（需提供 topic、≤32字短标题 title 和 unit）' } }
      return commitStructuredAsk(name, parsed.data, {
        kind: 'number',
        id: toWidgetId(parsed.data.topic, name),
        title: parsed.data.title,
        unit: parsed.data.unit,
        ...(parsed.data.min !== undefined ? { min: parsed.data.min } : {}),
        ...(parsed.data.max !== undefined ? { max: parsed.data.max } : {}),
        ...(parsed.data.step !== undefined ? { step: parsed.data.step } : {}),
        ...(parsed.data.placeholder !== undefined ? { placeholder: parsed.data.placeholder } : {}),
      })
    }

    if (name === 'ask_medication') {
      const parsed = askMedicationArgsSchema.safeParse(args)
      if (!parsed.success) return { error: true, result: { error: 'ask_medication 参数无效' } }
      let records: PrevisitRecord[] | undefined
      if (parsed.data.recordIds && parsed.data.recordIds.length > 0) {
        const byId = new Map(authorizedRecords.filter(item => item.type === 'prescription').map(item => [item.id, item] as const))
        const matched: PrevisitRecord[] = []
        for (const id of parsed.data.recordIds) {
          const found = byId.get(id)
          if (!found) {
            rejected.push('widget')
            return { error: true, result: { error: '包含未授权或非处方记录编号' } }
          }
          matched.push(found)
        }
        records = matched
      }
      return commitStructuredAsk(name, parsed.data, {
        kind: 'medication',
        id: toWidgetId(parsed.data.topic, name),
        title: parsed.data.title ?? '当前用药核对',
        ...(parsed.data.prompt !== undefined ? { prompt: parsed.data.prompt } : {}),
        ...(records !== undefined ? { records } : {}),
      })
    }

    if (name === 'ask_document') {
      const parsed = askDocumentArgsSchema.safeParse(args)
      if (!parsed.success) return { error: true, result: { error: 'ask_document 参数无效' } }
      return commitStructuredAsk(name, parsed.data, {
        kind: 'document',
        id: toWidgetId(parsed.data.topic, name),
        title: parsed.data.title ?? '上传相关资料',
        ...(parsed.data.prompt !== undefined ? { prompt: parsed.data.prompt } : {}),
        ...(parsed.data.accept !== undefined ? { accept: parsed.data.accept } : {}),
      })
    }

    if (name === 'ask_conflict') {
      const parsed = askConflictArgsSchema.safeParse(args)
      if (!parsed.success) return { error: true, result: { error: 'ask_conflict 参数无效（需提供 topic、factId、previousValue、currentQuote 和 2～6 个 options）' } }
      return commitStructuredAsk(name, parsed.data, {
        kind: 'conflict',
        id: toWidgetId(parsed.data.topic, name),
        title: parsed.data.title ?? '核对前后差异',
        factId: parsed.data.factId,
        previousValue: parsed.data.previousValue,
        currentQuote: parsed.data.currentQuote,
        options: normalizeSimpleOptions(parsed.data.options),
      })
    }

    if (name === 'ask_free_text') {
      const parsed = askFreeTextArgsSchema.safeParse(args)
      if (!parsed.success) return { error: true, result: { error: 'ask_free_text 参数无效（需提供 topic）' } }
      selectedTerminal = name
      selectedWidget = null
      applyTurnMeta(parsed.data)
      return {
        terminal: true,
        result: {
          selected: name,
          topic: selectedGap,
          widgetKind: null,
          instruction: '本轮不展示卡片，患者将直接在输入框文字回复。请只用1句简短自然的口语提出这1个问题，不要一口气连问多个问题。',
        },
      }
    }

    if (name === 'keep_question') {
      const parsed = keepQuestionArgsSchema.safeParse(args ?? {})
      if (!parsed.success) return { error: true, result: { error: 'keep_question 参数无效' } }
      selectedTerminal = 'keep_question'
      selectedWidget = view.latestTurn?.widget ?? null
      selectedGap = view.latestTurn?.nextTarget ?? null
      for (const q of parsed.data.questions ?? []) {
        if (text.includes(q) && !questions.includes(q) && questions.length < 64) {
          questions.push(q)
        }
      }
      intents = parsed.data.intents ?? ['intent.question']
      return {
        terminal: true,
        result: {
          selected: name,
          keptWidgetKind: selectedWidget?.kind ?? null,
          instruction: '请用日常口语简短回应患者疑问，不提供诊断、用药或治疗建议，自然引导回到原问题。',
        },
      }
    }

    if (name === 'finish_intake') {
      const parsed = finishIntakeArgsSchema.safeParse(args ?? {})
      if (!parsed.success) return { error: true, result: { error: 'finish_intake 参数无效' } }
      selectedTerminal = 'finish_intake'
      closure = parsed.data.closure ?? 'clear'
      selectedGap = null
      selectedWidget = {
        kind: 'final_review',
        id: 'final_review',
        title: '核对诊前记录',
        prompt: '请核对以下自述内容，确认无误后提交给接诊医生，也可以继续补充。',
      }
      chiefComplaint = safeText(parsed.data.chiefComplaint)
      summary = safeText(parsed.data.summary)
      return {
        terminal: true,
        result: {
          selected: name,
          closure,
          instruction: '核对卡片已在下方展示。请用1句简短自然的话请患者核对后提交，或告知仍可继续补充。',
        },
      }
    }

    return { error: true, result: { error: `未知工具: ${name}` } }
  }

  const taskKey = hashKey([session.workspaceId, session.epoch, session.scopeId, session.patientId])
  const requestId = hashKey([taskKey, view.revision, view.visitFacts.version, session.sessionId, text])
  const budgetMs = 2 * (runtime.aiTimeoutMs ?? DEFAULT_AI_TIMEOUT_MS)
  const timeoutSignal = runtime.createGenerationSignal?.(budgetMs) ?? AbortSignal.timeout(budgetMs)
  const signal = context.signal ? AbortSignal.any([context.signal, timeoutSignal]) : timeoutSignal

  const payload = JSON.stringify({
    text,
    respondent,
    speakingFor: view.speakingFor,
    registration: context.registration ?? view.registration,
    records: authorizedRecords,
    materialExcerpts,
    visitFacts: view.visitFacts,
    tracking: initialTracking,
    messages: view.messages.slice(-14).map((msg, idx) => ({
      turn: msg.turn,
      text: msg.text,
      reply: view.turns[idx]?.reply,
      gap: view.turns[idx]?.gap,
    })),
  })

  const outcome = await runtime.executePrevisitMultiStepTurn!({
    taskKey,
    requestId,
    workspaceId: session.workspaceId,
    epoch: session.epoch,
    sessionId: session.sessionId,
    instructions: fullInstructions,
    userPayload: payload,
    tools: TOOL_DEFS,
    executeTool,
    signal,
    maxSteps: 6,
    maxToolCalls: 12,
    skills: skillIds,
    onProgress: context.onProgress,
    onPreview: context.onPreview,
    validatePreview: preview => !unsafe(preview, forbiddenTerms),
    validateFinalReply: reply => !unsafe(reply, forbiddenTerms),
  })

  if (outcome.status === 'preview_mismatch') {
    throw new CommandConflictError('回复预览与最终结果不一致，已保留输入请重试')
  }
  if (outcome.status === 'aborted') {
    if (outcome.previewEmitted) {
      throw new CommandConflictError('生成已中断，已保留输入请重试')
    }
    return { ...baseResult, rejected: [...rejected, 'unavailable'], fallbackReason: { category: 'cancelled' } }
  }
  if (outcome.status !== 'completed') {
    // 仅在首段预览前启用确定性降级。若已发预览则中断提交，绝不拼接第二套回答。
    if (outcome.previewEmitted) {
      throw new CommandConflictError('生成中断，已保留输入请重试')
    }
    // 最终文案触发安全守卫但未发出预览时，若已选定终端工具则替换为职责声明而非丢弃本轮事实。
    if (outcome.status === 'invalid_format' && outcome.reason === 'final_reply_guard' && selectedTerminal) {
      rejected.push('reply')
      const candidateWrite = workspace.buildCommitWrite()
      const processing = emptyProcessing()
      processing.candidates = workspace.snapshot().candidates.length
      processing.accepted = processing.candidates
      processing.replyGuard = 'diagnosis'
      const trackingPatch = computeTopicTracking(
        {
          ...view,
          visitFacts: {
            version: view.visitFacts.version,
            facts: [...workspace.snapshot().previewFacts],
            clues: [...workspace.snapshot().clues],
          },
        },
        initialTracking,
        extraAskedTopics,
        text,
      )
      return {
        ...baseResult,
        processing,
        candidateWrite,
        widget: selectedWidget,
        suspectedRisks,
        trackingPatch,
        output: {
          reply: SCOPE_DISCLAIMER_REPLY,
          gap: selectedGap,
          guides: [],
          card: null,
          intents,
          changes: [],
          needsOnsite: false,
          closure,
          ...(speakingFor !== undefined ? { speakingFor } : {}),
          ...(chiefComplaint !== undefined ? { chiefComplaint } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(questions.length > 0 ? { questions } : {}),
          ...(departmentMismatch !== undefined ? { departmentMismatch } : {}),
        },
      }
    }

    const fallbackReason: FallbackReason = outcome.status === 'budget_exhausted'
      ? { category: 'agent' }
      : outcome.status === 'invalid_format'
        ? { category: 'invalid-response' }
        : { category: 'provider' }
    const fallback = buildDeterministicFallback({
      text,
      view,
      tracking: initialTracking,
      reason: fallbackReason,
      forbiddenTerms,
    })
    return {
      ...baseResult,
      rejected: [...rejected, 'unavailable'],
      fallbackReason,
      fallbackTurn: {
        reply: fallback.reply,
        widget: fallback.widget,
        gap: fallback.gap,
      },
      trackingPatch: computeTopicTracking(view, initialTracking, fallback.gap ? [fallback.gap] : [], text),
    }
  }

  const guardHit = guardRule(outcome.reply, forbiddenTerms)
  const finalReply = guardHit ? SCOPE_DISCLAIMER_REPLY : outcome.reply
  if (guardHit) rejected.push('reply')
  const candidateWrite = workspace.buildCommitWrite()
  const processing = emptyProcessing()
  processing.candidates = workspace.snapshot().candidates.length
  processing.accepted = processing.candidates
  if (guardHit) processing.replyGuard = guardHit

  const trackingPatch = computeTopicTracking(
    {
      ...view,
      visitFacts: {
        version: view.visitFacts.version,
        facts: [...workspace.snapshot().previewFacts],
        clues: [...workspace.snapshot().clues],
      },
    },
    initialTracking,
    extraAskedTopics,
    text,
  )

  return {
    ...baseResult,
    processing,
    candidateWrite,
    widget: selectedWidget,
    suspectedRisks,
    trackingPatch,
    output: {
      reply: finalReply,
      gap: selectedGap,
      guides: [],
      card: null,
      intents,
      changes: [],
      needsOnsite: false,
      closure,
      ...(speakingFor !== undefined ? { speakingFor } : {}),
      ...(chiefComplaint !== undefined ? { chiefComplaint } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(questions.length > 0 ? { questions } : {}),
      ...(departmentMismatch !== undefined ? { departmentMismatch } : {}),
    },
  }
}
