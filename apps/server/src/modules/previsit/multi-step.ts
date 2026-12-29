import { createHash } from 'node:crypto'
import { z } from 'zod'
import { recognitionSchema, type DocumentRecognition, type PrevisitRecord } from '@clinmesh/contracts/patient-channel'
import type { PrevisitTaskView } from '@clinmesh/contracts/previsit-task'
import type { PrevisitTurn, PrevisitWidget } from '@clinmesh/contracts/previsit-turn'
import { visitFactVocabulary, type VisitFact } from '@clinmesh/contracts/visit-facts'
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

const VOCABULARY_NO_Q_CONCEPTS: string[] = []
const VOCABULARY_WITH_Q_HINTS: string[] = []
for (const [concept, schema] of Object.entries(visitFactVocabulary.shape)) {
  const qKeys = Object.keys((schema as z.ZodObject<z.ZodRawShape>).shape)
  if (qKeys.length === 0) VOCABULARY_NO_Q_CONCEPTS.push(concept)
  else VOCABULARY_WITH_Q_HINTS.push(`${concept}(${qKeys.join(',')})`)
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map(issue => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('；')
}

const TURN_WORKFLOW_INSTRUCTION = [
  '[turn-workflow] 工具执行顺序与回复要求：',
  '- 若患者本轮提供新症状、既往史、用药、过敏史、主体或更正信息，先调用 stage_visit_fact 暂存。修订 visitFacts.facts 中已有记录必须传 factId（不要填进 candidateId）；仅修改本轮刚暂存草稿才填 candidateId。',
  `- 内置词表概念请省略 conceptName，词表外自定义概念才填中文 conceptName。以下词表概念严禁填 q：${VOCABULARY_NO_Q_CONCEPTS.join('、')}。允许填 q 的内置词表及字段：${VOCABULARY_WITH_Q_HINTS.join('；')}。`,
  '- 仅当患者明确提出希望转达给医生解答的具体疑问时调用 stage_patient_question；打招呼（如“你好”）、简单应答或症状陈述不要调用。',
  '- 结束工具阶段前必须且只能调用一个终结工具：优先选用结构化提问工具（ask_body_location / ask_timeline / ask_single_choice / ask_multi_choice / ask_scale / ask_number / ask_document / ask_conflict；ask_medication 仅存在授权院内处方记录时可用），仅在确实无法预设选项时才用 ask_free_text；中途答疑用 keep_question；收尾用 finish_intake。',
  '- 控件 title 仅写 2～16 字短标签（如“不适部位”“持续时间”），不要写完整问句。',
  '- 工具回执后，用 2～3 句温暖、自然、有引导性的口语回复（约 60～180 字，严守 500 字上限且每轮只问 1 个核心问题、不叠加第二个问题）：',
  '  1) 先用“您刚才提到……”自然承接确认新信息，让患者知道重点已记下；',
  '  2) 遇到抽象维度给 1 句生活化例子或标尺降低回忆门槛（严禁下诊断、给治疗建议或举例具体用药剂量如“一片/5mg”；询问慢性病或既往病史时优先用“血压偏高、血糖偏高、血脂偏高、心脏方面毛病”等通俗说法，避免提及具体专病包名称）；',
  '  3) 自然提出本轮唯一问题并轻引下方选项或控件（不要称作“卡片”，不机械复述控件标题或逐条念出全部选项）。',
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

function toPortableToolSchema(schema: z.ZodObject): Record<string, unknown> {
  const json = z.toJSONSchema(schema, {
    target: 'draft-7',
    reused: 'inline',
    override({ jsonSchema }) {
      delete jsonSchema.minLength
      delete jsonSchema.maxLength
      delete jsonSchema.minItems
      delete jsonSchema.maxItems
      delete jsonSchema.minimum
      delete jsonSchema.maximum
      delete jsonSchema.exclusiveMinimum
      delete jsonSchema.exclusiveMaximum
      delete jsonSchema.additionalProperties
      delete jsonSchema.format
      delete jsonSchema.pattern
      delete jsonSchema.propertyNames
    },
  }) as Record<string, unknown>
  delete json.$schema
  return json
}

function defineTool(def: {
  name: string
  description: string
  wireSchema: z.ZodObject
  terminal?: boolean
}): PrevisitMultiStepToolDef {
  return {
    name: def.name,
    description: def.description,
    parameters: toPortableToolSchema(def.wireSchema),
    ...(def.terminal ? { terminal: true } : {}),
  }
}

const QUALIFIER_WIRE_SHAPE = {
  trigger: z.string().describe('主要诱因（日常活动/用力填 exertion，体育锻炼填 exercise，情绪填 emotion，其余填简短中文）'),
  additionalTriggers: z.array(z.string()).describe('除主诱因 trigger 外的补充诱因（须先填 trigger 且不重复）'),
  relief: z.string().describe('缓解方式（停止活动或休息缓解填 rest，其余填简短中文）'),
  onset: z.string().describe('起病至今总时长（原话表述如“三天”“两周前”，不要填单次时长）'),
  episodeDuration: z.string().describe('单次发作持续时长（如“3～5分钟”，缓解方式不能算时长）'),
  frequency: z.string().describe('发作频率（如“每周2次”“每天一次”）'),
  character: z.string().describe('症状性质（发闷发紧填 tightness，压迫感填 pressure，疼痛填 pain，其余填简短中文）'),
  additionalCharacters: z.array(z.string()).describe('除主性质 character 外的补充性质（须先填 character 且不重复）'),
  severity: z.string().describe('严重程度或评分（如“6分”“中度”）'),
  context: z.string().describe('发生情境或体位（坐位填 sitting，其余填简短中文）'),
  location: z.string().describe('不适部位（如“胸骨后 / 心前区”“左耳”；左肩填 left-shoulder，右下腹填 right-lower-abdomen）'),
  timing: z.string().describe('发作时段（晨起填 morning，其余填简短中文）'),
  example: z.string().describe('活动能力受限举例（爬楼填 stairs，其余填简短中文）'),
  years: z.string().describe('病史、用药或行为持续年限（如“5年”“十余年”）'),
  medicationName: z.string().describe('患者明确说出的具体药名（不得推测未说出的药名）'),
  dose: z.string().describe('每次用药剂量（保留单位，如“5mg”“1片”）'),
  amount: z.string().describe('服用频次或每日用量（如“每日一次”“每天半包”）'),
  source: z.string().describe('信息来源（体检发现填 checkup，其余填简短中文）'),
  current: z.boolean().describe('行为史目前是否仍在持续（已戒除填 false）'),
  quitAgo: z.string().describe('戒除至今的时长（如“3年前”）'),
  adherence: z.string().describe('服药规律性（按时填 regular，不规律填 irregular）'),
  stoppedAgo: z.string().describe('停药至今的时长（如“两周前”）'),
} satisfies Record<keyof VisitFact['q'], z.ZodType>

const QUALIFIER_KEYS = Object.keys(QUALIFIER_WIRE_SHAPE) as [keyof VisitFact['q'], ...(keyof VisitFact['q'])[]]
const subjectEnumSchema = z.enum(['self', 'mother', 'father', 'brother', 'sister', 'spouse', 'child', 'relative'])
const SPECIFIC_RELATIVE_PATTERNS: Readonly<Record<Exclude<VisitFact['subject'], 'self' | 'relative'>, RegExp>> = {
  mother: /母|妈|老娘|娘亲|婆婆|岳母/u,
  father: /父|爸|爹|公公|岳父/u,
  spouse: /配偶|爱人|老伴|丈夫|老公|妻子|老婆|媳妇|先生|太太/u,
  child: /孩子|小孩|儿子|女儿|闺女|宝宝|娃|小朋友|男孩|女孩/u,
  brother: /兄弟|哥哥|弟弟|大哥|二哥|小弟|兄长/u,
  sister: /姐妹|姐姐|妹妹|大姐|二姐|小妹/u,
}

function resolveGroundedSubject(
  requested: VisitFact['subject'] | undefined,
  sessionText: string,
  groundedSubjects: ReadonlySet<VisitFact['subject']>,
): VisitFact['subject'] | undefined {
  if (requested === undefined || requested === 'self' || requested === 'relative') {
    return requested
  }
  if (groundedSubjects.has(requested) || SPECIFIC_RELATIVE_PATTERNS[requested].test(sessionText)) {
    return requested
  }
  return 'relative'
}
const unknownReasonEnumSchema = z.enum(['unsure', 'declined'])
const factStatusEnumSchema = z.enum(['present', 'absent', 'unknown', 'not-asked'])

const stageFactWireSchema = z.object({
  candidateId: z.string().optional().describe('修订本轮已有候选事实时填写其编号'),
  factId: z.string().optional().describe('修订既有就诊事实时填写其 UUID'),
  subject: subjectEnumSchema.optional().describe('事实归属主体（家属代填但未主动说明具体关系时直接填 relative 或省略，严禁自行猜测 mother/father 等具体亲属）'),
  concept: z.string().describe('标准临床概念键（如 symptom.chest-discomfort、med.antihypertensive）；词表外使用 symptom./history./behavior./med./allergy./procedure. 前缀'),
  conceptName: z.string().optional().describe('非内置 22 个词表概念（如耳科/消化/内分泌症状）必填中文名称；内置词表概念请省略'),
  status: factStatusEnumSchema.describe('事实状态'),
  unknownReason: unknownReasonEnumSchema.optional().describe('状态为 unknown 时的原因'),
  q: z.object(QUALIFIER_WIRE_SHAPE).partial().optional().describe('限定属性对象（按患者原话填写，仅填本概念允许的字段）'),
  clearQ: z.array(z.enum(QUALIFIER_KEYS)).optional().describe('修订既有事实时需要清空的限定属性键名列表'),
  time: z.string().optional().describe('患者原话中的时间表述（如“三天前”“昨天晚上”）；无时间信息时直接省略'),
  quote: z.string().describe('本轮患者原话连续引用片段'),
})

const stageFactArgsSchema = z.strictObject({
  candidateId: z.string().min(1).max(128).optional(),
  factId: z.string().min(1).max(128).optional(),
  subject: subjectEnumSchema.optional(),
  concept: z.string().min(1).max(128),
  conceptName: z.string().min(1).max(40).optional(),
  status: factStatusEnumSchema,
  unknownReason: unknownReasonEnumSchema.optional(),
  q: z.record(z.string(), z.unknown()).optional(),
  clearQ: z.array(z.string()).optional(),
  time: z.string().max(4000).nullable().optional(),
  quote: z.string().min(1).max(4000),
})

const removeCandidateArgsSchema = z.strictObject({
  candidateId: z.string().min(1).max(128).describe('待撤回的候选事实编号'),
})

const stageClueArgsSchema = z.strictObject({
  title: z.string().min(1).max(240).describe('资料名称'),
  quote: z.string().min(1).max(4000).describe('本轮患者原话连续引用'),
})

const suspectedRiskArgsSchema = z.strictObject({
  quote: z.string().min(1).max(4000).describe('本轮患者原话连续引用'),
  label: z.string().trim().min(1).max(120).describe('简短风险提示标签'),
})

const readKnowledgeArgsSchema = z.strictObject({
  collections: z.array(z.string().max(128)).max(32).optional().describe('要检索的采集集合标识列表'),
})

const stagePatientQuestionArgsSchema = z.strictObject({
  question: z.string().trim().min(1).max(4000).describe('本轮患者明确提出的具体疑问原话'),
})

const speakingForSchema = subjectEnumSchema
const intentSchema = z.enum(['intent.new-symptom', 'intent.refill', 'intent.follow-up', 'intent.report-review', 'intent.question'])
const optionRoleSchema = z.enum(['normal', 'deny', 'unknown', 'decline'])
const shortWidgetTitleSchema = z.string().trim().min(1).max(32)

const baseTurnMetaShape = {
  topic: z.string().trim().min(1).max(160).describe('本轮唯一追问主题键（如 symptom.chest.location、symptom.chest.duration）'),
  speakingFor: speakingForSchema.optional().describe('仅当对方明确说明或切换代填对象时填写；家属代填未说明具体关系时填 relative 或省略，无需追问具体关系'),
  chiefComplaint: z.string().trim().min(1).max(240).optional().describe('面向医生的简短主诉概括'),
  summary: z.string().trim().min(1).max(2000).optional().describe('面向医生的第三人称最新摘要'),
  departmentMismatch: z.string().trim().min(1).max(400).optional().describe('若症状与挂号科室明显不符则填写提示'),
  intents: z.array(intentSchema).max(5).optional().describe('本轮有效就诊意图列表'),
}

const simpleOptionWireSchema = z.object({
  label: z.string().trim().min(1).max(60).describe('选项文字'),
})

const choiceOptionWireSchema = z.object({
  label: z.string().trim().min(1).max(60).describe('简短自然中文选项文字'),
  description: z.string().trim().min(1).max(120).optional().describe('通常省略；生活化解释放在回复正文中，不要在选项里重复写说明'),
  role: optionRoleSchema.optional().describe('选项语义角色'),
})

const multiChoiceOptionWireSchema = z.object({
  label: z.string().trim().min(1).max(60).describe('简短自然中文选项文字'),
  description: z.string().trim().min(1).max(120).optional().describe('通常省略；生活化解释放在回复正文中，不要在选项里重复写说明'),
  role: optionRoleSchema.optional().describe('选项语义角色'),
  exclusive: z.boolean().optional().describe('是否为互斥项（如“以上都没有”）'),
})

const simpleOptionInputSchema = z.union([
  z.string().trim().min(1).max(60),
  z.strictObject({
    id: z.string().trim().min(1).max(64).optional(),
    label: simpleOptionWireSchema.shape.label,
  }),
])

const baseChoiceOptionInputSchema = z.union([
  z.string().trim().min(1).max(60),
  z.strictObject({
    id: z.string().trim().min(1).max(64).optional(),
    ...choiceOptionWireSchema.shape,
  }),
])

const multiChoiceOptionInputSchema = z.union([
  z.string().trim().min(1).max(60),
  z.strictObject({
    id: z.string().trim().min(1).max(64).optional(),
    ...multiChoiceOptionWireSchema.shape,
  }),
])

const askSingleChoiceWireSchema = z.object({
  ...baseTurnMetaShape,
  title: shortWidgetTitleSchema.describe('简短主题标签（2～16字，如“单次持续时长”），不要写完整问句'),
  options: z.array(choiceOptionWireSchema).describe('2～8个贴合问题的具体自然中文选项（建议包含“说不清”等角色）'),
})

const askSingleChoiceArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
  title: shortWidgetTitleSchema,
  options: z.array(baseChoiceOptionInputSchema).min(2).max(8),
})

const askMultiChoiceWireSchema = z.object({
  ...baseTurnMetaShape,
  title: shortWidgetTitleSchema.describe('简短主题标签（2～16字，如“伴随症状”），不要写完整问句'),
  options: z.array(multiChoiceOptionWireSchema).describe('2～10个可同时成立的简短中文选项'),
})

const askMultiChoiceArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
  title: shortWidgetTitleSchema,
  options: z.array(multiChoiceOptionInputSchema).min(2).max(10),
})

const askBodyLocationArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
  region: z.enum(['front', 'back', 'abdomen', 'ear', 'head']).describe('部位分区（胸前/全身正面选 front）'),
  title: shortWidgetTitleSchema.optional().describe('可选短标签（默认“不适部位”）'),
})

const askTimelineWireSchema = z.object({
  ...baseTurnMetaShape,
  title: shortWidgetTitleSchema.optional().describe('可选短标签（默认“起病时间”）'),
  options: z.array(simpleOptionWireSchema).optional().describe('可选 2～8 个时间选项；省略时使用服务端默认选项'),
  allowExactDate: z.boolean().optional().describe('是否允许选择具体日期（默认 true）'),
})

const askTimelineArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
  title: shortWidgetTitleSchema.optional(),
  options: z.array(simpleOptionInputSchema).min(2).max(8).optional(),
  allowExactDate: z.boolean().optional(),
})

const scaleTickSchema = z.strictObject({
  value: z.number().finite().describe('刻度数值'),
  label: z.string().trim().min(1).max(24).describe('刻度短标签'),
})

const askScaleArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
  scaleType: z.enum(['pain', 'symptom', 'severity', 'temperature']).describe('量表类型'),
  title: shortWidgetTitleSchema.optional().describe('可选短标签（省略时按类型自动生成）'),
  min: z.number().finite().optional().describe('可选下限'),
  max: z.number().finite().optional().describe('可选上限'),
  step: z.number().positive().finite().optional().describe('可选步长'),
  unit: z.string().trim().min(1).max(16).optional().describe('可选单位'),
  ticks: z.array(scaleTickSchema).max(12).optional().describe('可选刻度标签列表'),
})

const askNumberArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
  title: shortWidgetTitleSchema.describe('简短主题标签（2～16字）'),
  unit: z.string().trim().min(1).max(20).describe('单位（如 ℃、次/分、天）'),
  min: z.number().finite().optional().describe('可选下限'),
  max: z.number().finite().optional().describe('可选上限'),
  step: z.number().positive().finite().optional().describe('可选步长'),
  placeholder: z.string().trim().min(1).max(60).optional().describe('可选输入提示'),
})

const askMedicationArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
  title: shortWidgetTitleSchema.optional().describe('可选短标签（默认“当前用药核对”）'),
  prompt: z.string().trim().min(1).max(240).optional().describe('可选核对提示'),
  recordIds: z.array(z.string().trim().min(1).max(128)).max(32).optional().describe('可选授权处方记录 ID 列表'),
})

const askDocumentArgsSchema = z.strictObject({
  ...baseTurnMetaShape,
  title: shortWidgetTitleSchema.optional().describe('可选短标签（默认“上传相关资料”）'),
  prompt: z.string().trim().min(1).max(240).optional().describe('可选上传说明'),
  accept: z.array(z.enum(['image', 'pdf'])).min(1).max(2).optional().describe('允许的文件类型'),
})

const askConflictWireSchema = z.object({
  ...baseTurnMetaShape,
  title: shortWidgetTitleSchema.optional().describe('可选短标签（默认“核对前后差异”）'),
  factId: z.string().describe('冲突的既有就诊事实 UUID'),
  previousValue: z.string().trim().min(1).max(240).describe('之前记录的内容'),
  currentQuote: z.string().trim().min(1).max(400).describe('本轮患者原话'),
  options: z.array(simpleOptionWireSchema).describe('2～6 个确认选项'),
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
  placeholder: z.string().trim().min(1).max(60).optional().describe('可选底部输入框引导示例（不含诊断、具体药名或剂量数字，如“例如：写下药盒上的名称，记不清全名也可以写大概”）'),
})

const keepQuestionArgsSchema = z.strictObject({
  questions: z.array(z.string().trim().min(1).max(4000)).max(64).optional().describe('患者提问原话列表'),
  intents: z.array(intentSchema).max(5).optional().describe('本轮有效就诊意图列表'),
})

const finishIntakeArgsSchema = z.strictObject({
  closure: z.enum(['clear', 'low-yield', 'declined', 'calling']).optional().describe('收尾原因'),
  chiefComplaint: z.string().trim().min(1).max(240).optional().describe('面向医生的最终主诉概括'),
  summary: z.string().trim().min(1).max(2000).optional().describe('面向医生的最终第三人称摘要'),
})

const DEFAULT_TIMELINE_OPTIONS = ['今天', '昨天', '几天前', '1周以上', '说不清'] as const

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
  defineTool({
    name: 'read_knowledge',
    description: '按当前挂号与患者自述只读检索跨科采集参考，不含专病包名与未授权既往',
    wireSchema: readKnowledgeArgsSchema,
  }),
  defineTool({
    name: 'stage_visit_fact',
    description: '暂存本轮新增或修订的候选就诊事实（仅在整轮提交事务内正式落库）',
    wireSchema: stageFactWireSchema,
  }),
  defineTool({
    name: 'remove_candidate_fact',
    description: '撤回本轮误暂存的候选事实',
    wireSchema: removeCandidateArgsSchema,
  }),
  defineTool({
    name: 'stage_document_clue',
    description: '暂存患者口头提及但尚未上传的资料线索',
    wireSchema: stageClueArgsSchema,
  }),
  defineTool({
    name: 'mark_suspected_risk',
    description: '仅向医生端重点展示的疑似风险及原话引用，不触发患者告警或队列变更',
    wireSchema: suspectedRiskArgsSchema,
  }),
  defineTool({
    name: 'stage_patient_question',
    description: '仅当患者明确提出希望转达给医生解答的具体疑问时调用（如“需要做造影吗”“能吃什么药”）；打招呼（如“你好”）、简单应答或陈述症状时不要调用',
    wireSchema: stagePatientQuestionArgsSchema,
  }),
  defineTool({
    name: 'ask_single_choice',
    description: '提供快捷单选按钮追问本轮唯一问题（如单次持续时长、诱因、缓解方式、起病方式、过敏或慢病史）；选项标签保持简短直观，生活化解释写在回复正文里即可',
    wireSchema: askSingleChoiceWireSchema,
    terminal: true,
  }),
  defineTool({
    name: 'ask_multi_choice',
    description: '提供快捷多选按钮一次核对同类伴随症状或诱因（可附带 exclusive=true 的“以上都没有”）；选项标签保持简短直观，生活化解释写在回复正文里即可',
    wireSchema: askMultiChoiceWireSchema,
    terminal: true,
  }),
  defineTool({
    name: 'ask_body_location',
    description: '弹出人体图或分区定位卡供患者点选不适部位',
    wireSchema: askBodyLocationArgsSchema,
    terminal: true,
  }),
  defineTool({
    name: 'ask_timeline',
    description: '弹出起病时间线与可选日期选择器询问症状从何时开始（单次发作时长请用 ask_single_choice）',
    wireSchema: askTimelineWireSchema,
    terminal: true,
  }),
  defineTool({
    name: 'ask_scale',
    description: '弹出滑块量表自评疼痛、不适严重程度或实测体温',
    wireSchema: askScaleArgsSchema,
    terminal: true,
  }),
  defineTool({
    name: 'ask_number',
    description: '弹出带单位的数值输入框采集血压、体温、心率、次数等精确数值',
    wireSchema: askNumberArgsSchema,
    terminal: true,
  }),
  defineTool({
    name: 'ask_medication',
    description: '弹出用药核对卡核实患者当前实际是否在服用授权处方记录中的药物',
    wireSchema: askMedicationArgsSchema,
    terminal: true,
  }),
  defineTool({
    name: 'ask_document',
    description: '弹出资料上传卡请患者补充外院报告、检查单或药盒照片',
    wireSchema: askDocumentArgsSchema,
    terminal: true,
  }),
  defineTool({
    name: 'ask_conflict',
    description: '检测到前后描述矛盾时弹出冲突核对卡让患者确认最新情况',
    wireSchema: askConflictWireSchema,
    terminal: true,
  }),
  defineTool({
    name: 'ask_free_text',
    description: '仅在药名、具体经过等确实无法预设选项时使用；本轮不下发卡片，患者直接在输入框打字回复',
    wireSchema: askFreeTextArgsSchema,
    terminal: true,
  }),
  defineTool({
    name: 'keep_question',
    description: '中途答疑或解释填写方式，保留原问题与控件继续问诊',
    wireSchema: keepQuestionArgsSchema,
    terminal: true,
  }),
  defineTool({
    name: 'finish_intake',
    description: '收尾或应患者要求提前结束，生成 final_review 核对清单',
    wireSchema: finishIntakeArgsSchema,
    terminal: true,
  }),
]

export const PREVISIT_MULTI_STEP_TOOL_DEFS = TOOL_DEFS

function buildWidgetReplyInstruction(widget: PrevisitWidget): string {
  const basePrefix = '控件已在下方展示。接下来请用 2～3 句温暖、自然、有引导性的口语回复（先用“您刚才提到……”承接新信息，再提出这 1 个问题）：不要叠加第二个问题，不要复述控件标题。'
  switch (widget.kind) {
    case 'body_atlas':
      return widget.region === 'ear' || widget.region === 'head'
        ? `${basePrefix}轻引患者直接点选下方最贴近的位置选项，位置说不准也可以选不确定位置（不要说成“人体示意图”）。`
        : `${basePrefix}轻引患者在下方示意图中点选最不舒服的区域（可多选，位置说不准也可以选不确定）。`
    case 'scale':
      return widget.scaleType === 'temperature'
        ? `${basePrefix}请患者填写或拖动选择实测体温数值，没测过也可以直接说明。`
        : `${basePrefix}用一句话给出量表刻度对应的生活体感（0 分无不适、5 分明显影响日常活动、10 分难以忍受），引导患者拖动滑块选择大概程度。`
    case 'timeline':
      return `${basePrefix}结合生活参照帮患者回忆起病时间，提示可直接点下方时间选项或选择具体日期，记不清也可选说不清。`
    case 'single_choice':
      return `${basePrefix}用大白话举 1～2 个生活参照帮患者对照，轻引点选最接近的一项，拿不准可选不确定或说不清；不要逐条念出选项。`
    case 'multi_choice':
      return `${basePrefix}用大白话举 1～2 个生活参照帮患者对照，提示可同时勾选多项符合的情况，没有或拿不准也可点对应项；不要逐条念出选项。`
    case 'number':
      return `${basePrefix}温和说明填写这个数值的作用，提醒按平时记录或测量结果填写单位「${widget.unit}」即可，记不清可直接说明。`
    case 'medication':
      return `${basePrefix}温和说明核对目的，提示按实际情况勾选记录中的药物是否仍在服用，也提醒可补充平时常吃的慢病药或中成药。`
    case 'document':
      return `${basePrefix}温和说明补充资料会交给医生参考，引导点击下方上传相关照片或报告，暂时没有也可以先跳过。`
    case 'conflict':
      return `${basePrefix}温和说明前后记录有点不太一致、需要帮医生核实准确，轻引患者点选更符合现在情况的一项；不要带责备语气。`
    case 'free_text':
    case 'final_review':
      return `${basePrefix}用自然口语引导患者完成本轮回复。`
  }
}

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
  const hasAuthorizedPrescriptions = authorizedRecords.some(item => item.type === 'prescription')
  const activeTools = hasAuthorizedPrescriptions ? TOOL_DEFS : TOOL_DEFS.filter(tool => tool.name !== 'ask_medication')
  const hasMedicationBox = materialExcerpts.some(item => item.sourceKind === 'medication-box-packaging-unverified')
  const fullInstructions = `${instructions}\n${TURN_WORKFLOW_INSTRUCTION}\n${MATERIAL_CONTEXT_INSTRUCTION}`
  const visibleFactIds = new Set(view.visitFacts.facts.map(fact => fact.factId))
  const allPatientText = [text, ...view.messages.map(item => item.text)].join('\n')
  const groundedSubjects = new Set<VisitFact['subject']>([
    ...(view.speakingFor ? [view.speakingFor] : []),
    ...view.visitFacts.facts.map(fact => fact.subject),
  ])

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
      if (!parsed.success) {
        return { error: true, result: { error: `stage_visit_fact 参数无效：${formatZodIssues(parsed.error)}` } }
      }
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
      const groundedSubject = resolveGroundedSubject(parsed.data.subject, allPatientText, groundedSubjects)
      const receipt = workspace.stageChange({
        ...parsed.data,
        ...(groundedSubject !== undefined ? { subject: groundedSubject } : {}),
        time: parsed.data.time ?? null,
        q: parsed.data.q as VisitFact['q'] | undefined,
        clearQ: parsed.data.clearQ as readonly (keyof VisitFact['q'])[] | undefined,
      })
      if (!receipt.ok) {
        rejected.push('change')
        if (receipt.code === 'INVALID_FACT' && Object.hasOwn(visitFactVocabulary.shape, parsed.data.concept)) {
          const allowedQKeys = Object.keys(
            visitFactVocabulary.shape[parsed.data.concept as keyof typeof visitFactVocabulary.shape].shape,
          )
          const qHint = allowedQKeys.length > 0
            ? `该词表概念仅允许的 q 字段：${allowedQKeys.join('、')}`
            : '该词表概念不允许填写 q 字段，请省略 q'
          const nameHint = parsed.data.conceptName !== undefined ? '；词表内概念请省略 conceptName' : ''
          return {
            error: true,
            result: {
              ...receipt,
              allowedQKeys,
              message: `${receipt.message}（${qHint}${nameHint}）`,
            },
          }
        }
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
      speakingFor = resolveGroundedSubject(meta.speakingFor, allPatientText, groundedSubjects)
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
        topic: meta.topic,
      })
      if (!checked.ok) {
        rejected.push('widget')
        const detail = checked.detail ? `（${checked.detail}）` : ''
        return { error: true, result: { error: `控件校验失败：${checked.reason}${detail}` } }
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
          instruction: buildWidgetReplyInstruction(checked.widget),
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
      if (!hasAuthorizedPrescriptions) {
        rejected.push('widget')
        return {
          error: true,
          result: { error: '当前患者没有授权的院内处方记录，请改用 ask_single_choice、ask_multi_choice 或 ask_free_text 询问平时用药情况' },
        }
      }
      const parsed = askMedicationArgsSchema.safeParse(args)
      if (!parsed.success) {
        return { error: true, result: { error: `ask_medication 参数无效：${formatZodIssues(parsed.error)}` } }
      }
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
      if (parsed.data.placeholder !== undefined) {
        const snap = workspace.snapshot()
        const previewIds = new Set([...visibleFactIds, ...snap.previewFacts.map(item => item.factId)])
        const checked = validateAndBuildWidget(
          {
            kind: 'free_text',
            id: toWidgetId(parsed.data.topic, name),
            title: '补充说明',
            placeholder: parsed.data.placeholder,
          },
          {
            forbiddenTerms,
            authorizedRecords,
            visibleFactIds: previewIds,
          },
        )
        if (!checked.ok) {
          rejected.push('widget')
          return { error: true, result: { error: '输入框引导示例未通过安全或格式校验，请勿包含诊断、药名或剂量数字' } }
        }
        selectedWidget = checked.widget
      } else {
        selectedWidget = null
      }
      selectedTerminal = name
      applyTurnMeta(parsed.data)
      return {
        terminal: true,
        result: {
          selected: name,
          topic: selectedGap,
          widgetKind: selectedWidget?.kind ?? null,
          ...(selectedWidget?.kind === 'free_text' && selectedWidget.placeholder !== undefined
            ? { placeholder: selectedWidget.placeholder }
            : {}),
          instruction: '本轮不展示选择卡片，患者将直接在输入框文字回复。请用 2～3 句温暖、自然的口语回复：先用“您刚才提到……”承接新信息，再给一个贴近日常、好模仿的回答示范（严禁包含具体剂量数字或诊疗建议），最后只提出这 1 个问题，绝不连问多个问题。',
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
          instruction: '请用 2～3 句日常口语温和回应患者疑问（不提供诊断、用药或治疗建议），简短说明问这项信息的目的，再自然引导回到原问题。',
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
          instruction: '核对卡片已在下方展示。请用 2～3 句自然口语简短回顾已为医生整理好的核心要点（不含诊断或治疗建议），请患者核对下方清单后交给医生，并温和提醒如有外院报告、药盒照片或想当面问医生的问题也可继续补充。',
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

  const recentMessageOffset = Math.max(0, view.messages.length - 14)
  const payload = JSON.stringify({
    text,
    respondent,
    speakingFor: view.speakingFor,
    registration: context.registration ?? view.registration,
    records: authorizedRecords,
    materialExcerpts,
    visitFacts: view.visitFacts,
    tracking: initialTracking,
    messages: view.messages.slice(recentMessageOffset).map((msg, idx) => {
      const pairedTurn = view.turns[recentMessageOffset + idx]
      return {
        turn: msg.turn,
        text: msg.text,
        reply: pairedTurn?.reply,
        gap: pairedTurn?.gap,
      }
    }),
  })

  const outcome = await runtime.executePrevisitMultiStepTurn!({
    taskKey,
    requestId,
    workspaceId: session.workspaceId,
    epoch: session.epoch,
    sessionId: session.sessionId,
    instructions: fullInstructions,
    userPayload: payload,
    tools: activeTools,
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
    // 最终文案触发安全守卫且已选定终端工具时，替换为职责声明而非丢弃本轮事实；
    // 预览每帧已经过 validatePreview 过滤，因此即便已发预览也可由 complete 安全替换。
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
      const effectiveSpeakingFor = speakingFor ?? (respondent === 'family' && view.speakingFor === undefined ? 'relative' : undefined)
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
          ...(effectiveSpeakingFor !== undefined ? { speakingFor: effectiveSpeakingFor } : {}),
          ...(chiefComplaint !== undefined ? { chiefComplaint } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(questions.length > 0 ? { questions } : {}),
          ...(departmentMismatch !== undefined ? { departmentMismatch } : {}),
        },
      }
    }
    // 仅在首段预览前启用确定性降级。若已发预览则中断提交，绝不拼接第二套回答。
    if (outcome.previewEmitted) {
      throw new CommandConflictError('生成中断，已保留输入请重试')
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

  const effectiveSpeakingFor = speakingFor ?? (respondent === 'family' && view.speakingFor === undefined ? 'relative' : undefined)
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
      ...(effectiveSpeakingFor !== undefined ? { speakingFor: effectiveSpeakingFor } : {}),
      ...(chiefComplaint !== undefined ? { chiefComplaint } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(questions.length > 0 ? { questions } : {}),
      ...(departmentMismatch !== undefined ? { departmentMismatch } : {}),
    },
  }
}
