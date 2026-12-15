import { z } from 'zod'
import {
  previsitAssistResponseSchema,
  previsitWidgetSchema,
  type PrevisitAssistInput,
  type PrevisitAssistResponse,
  type PrevisitIntakeContext,
  type PrevisitSwatchTone,
  type PrevisitWidget,
  type PrevisitWidgetKind,
} from '@clinmesh/contracts/patient-channel'
import {
  PREVISIT_DURATIONS,
  PREVISIT_REVISIT_ADHERENCE,
  PREVISIT_REVISIT_NEEDS,
  PREVISIT_REVISIT_RED_FLAGS,
  PREVISIT_TIMINGS,
  explainPrevisitUserQuestion,
  resolvePrevisitBodyPartLabels,
  resolvePrevisitComplaintLabels,
  resolvePrevisitDepartmentBlueprint,
  resolvePrevisitQualityLabels,
} from '@clinmesh/contracts/previsit-visual-catalog'
import type {
  PrevisitClinicalContextSnapshot,
  PrevisitDiseasePackContextItem,
  PrevisitPackQuestionSpec,
} from '../ports.ts'
import { containsForbiddenClinicalAdvice } from './previsit-ai.ts'
import { mentionsEarSymptom, stripPrevisitNegations } from './previsit.ts'

export type PrevisitAgentTurnInput = Extract<PrevisitAssistInput, { readonly mode: 'turn' }>

const MAX_AGENT_TURNS = 5

const SWATCH_TONES: ReadonlySet<string> = new Set<PrevisitSwatchTone>([
  'clear',
  'white',
  'yellow',
  'green',
  'rust',
  'red',
  'black',
  'brown',
  'pale',
  'amber',
])

const SANITIZE_CHARS = /[<>`{}]/gu

function sanitizeText(value: string, maxLength: number): string {
  return value.replace(SANITIZE_CHARS, '').replace(/\s+/gu, ' ').trim().slice(0, maxLength)
}

function sanitizeId(value: string, fallback: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/gu, '_').slice(0, 48)
  return cleaned.length > 0 ? cleaned : fallback
}

// Flat OpenAI strict-mode compatible JSON schema: every property is explicitly listed in `required`
// so all OpenRouter / OpenAI / Qwen / DeepSeek / local CLI providers accept it without `oneOf` errors.
export const PREVISIT_AGENT_TURN_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'action',
    'assistantMessage',
    'clinicalFocus',
    'keepCurrentWidgets',
    'capturedNote',
    'positiveFindings',
    'deniedFindings',
    'inferredDuration',
    'widgets',
  ],
  properties: {
    action: { type: 'string', enum: ['ask', 'complete'] },
    assistantMessage: { type: 'string' },
    clinicalFocus: { type: 'string' },
    keepCurrentWidgets: { type: 'boolean' },
    capturedNote: { type: 'string' },
    positiveFindings: { type: 'array', items: { type: 'string' } },
    deniedFindings: { type: 'array', items: { type: 'string' } },
    inferredDuration: { type: 'string' },
    widgets: {
      type: 'array',
      maxItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'kind',
          'id',
          'title',
          'hint',
          'defaultView',
          'scaleType',
          'min',
          'max',
          'step',
          'unit',
          'defaultValue',
          'multi',
          'layout',
          'denyLabel',
          'deniedSummary',
          'durationOptions',
          'timingOptions',
          'options',
        ],
        properties: {
          kind: {
            type: 'string',
            enum: [
              'body_atlas',
              'scale_slider',
              'choice_cards',
              'timeline_pills',
              'swatch_select',
              'safety_confirm',
            ],
          },
          id: { type: 'string' },
          title: { type: 'string' },
          hint: { type: 'string' },
          defaultView: { type: 'string', enum: ['front', 'back', 'abdomen', ''] },
          scaleType: { type: 'string', enum: ['pain', 'temperature', 'symptom', ''] },
          min: { type: 'number' },
          max: { type: 'number' },
          step: { type: 'number' },
          unit: { type: 'string' },
          defaultValue: { type: 'number' },
          multi: { type: 'boolean' },
          layout: { type: 'string', enum: ['cards', 'capsules'] },
          denyLabel: { type: 'string' },
          deniedSummary: { type: 'string' },
          durationOptions: { type: 'array', items: { type: 'string' } },
          timingOptions: { type: 'array', items: { type: 'string' } },
          options: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'title', 'desc', 'swatch', 'familyHistory'],
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                desc: { type: 'string' },
                swatch: { type: 'string' },
                familyHistory: { type: 'boolean' },
              },
            },
          },
        },
      },
    },
  },
}

// Ultra-lean 3-field JSON schema dedicated to mid-turn patient questions / interjections
// (e.g. "慢病有哪些", "什么是绞痛") so LLMs reply quickly and specifically without widget overhead.
export const PREVISIT_INTERJECT_TURN_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['assistantMessage', 'capturedNote', 'keepCurrentWidgets'],
  properties: {
    assistantMessage: { type: 'string' },
    capturedNote: { type: 'string' },
    keepCurrentWidgets: { type: 'boolean' },
  },
}

const rawLlmWidgetSchema = z.strictObject({
  kind: z.enum([
    'body_atlas',
    'scale_slider',
    'choice_cards',
    'timeline_pills',
    'swatch_select',
    'safety_confirm',
  ]),
  id: z.string(),
  title: z.string(),
  hint: z.string(),
  defaultView: z.enum(['front', 'back', 'abdomen', '']),
  scaleType: z.enum(['pain', 'temperature', 'symptom', '']),
  min: z.number(),
  max: z.number(),
  step: z.number(),
  unit: z.string(),
  defaultValue: z.number(),
  multi: z.boolean(),
  layout: z.enum(['cards', 'capsules']),
  denyLabel: z.string(),
  deniedSummary: z.string(),
  durationOptions: z.array(z.string()),
  timingOptions: z.array(z.string()),
  options: z.array(
    z.strictObject({
      id: z.string(),
      title: z.string(),
      desc: z.string(),
      swatch: z.string(),
      familyHistory: z.boolean(),
    }),
  ),
})

const rawLlmAgentTurnOutputSchema = z.strictObject({
  action: z.enum(['ask', 'complete']),
  assistantMessage: z.string().trim().min(4).max(500),
  clinicalFocus: z.string().max(120),
  keepCurrentWidgets: z.boolean(),
  capturedNote: z.string().max(200),
  positiveFindings: z.array(z.string()).max(6),
  deniedFindings: z.array(z.string()).max(6),
  inferredDuration: z.string().max(64),
  widgets: z.array(rawLlmWidgetSchema).max(1),
})

const rawLlmInterjectTurnOutputSchema = z.strictObject({
  assistantMessage: z.string().trim().min(4).max(500),
  capturedNote: z.string().max(200),
  keepCurrentWidgets: z.boolean(),
})

export const PREVISIT_INTERJECT_TURN_SYSTEM_PROMPT = [
  '你是中国公立医院诊前预问诊 AI 医助。患者在填写预问诊卡片的过程中插话提出疑问或补充了一句说明。',
  '请针对患者的具体输入，用温暖清晰的大白话直接回答（例如问“慢病有哪些”就举例常见慢性病如高血压、糖尿病、冠心病、慢阻肺、高血脂等并引导怎么勾选；问某个医学词就用生活化语言解释清楚），严禁套用千篇一律的模板敷衍。',
  '硬性红线：',
  '1) 严禁给出疾病诊断结论、推测病因或开药/加药/停药/检查建议；',
  '2) 严禁索要姓名、身份证号、电话等隐私信息，也严禁泄露或念出患者院内既往诊断原文；',
  '3) 若患者是在提问/问名词含义（如“慢病有哪些”“什么是绞痛”“怎么选”），未陈述新的自身症状，capturedNote 必须输出空字符串 ""！只有患者明确说了新的客观症状或服药事实（如“我昨晚还发烧 38.5 度”“吃过降压药”），才把客观事实写入 capturedNote；',
  '4) keepCurrentWidgets 固定输出 true，方便患者看完回答后继续操作当前卡片；',
  '5) assistantMessage 简洁温和（不超过 180 字），只输出严格符合 JSON Schema 的纯 JSON。',
].join('\n')

export const PREVISIT_AGENT_TURN_SYSTEM_PROMPT = [
  '你是中国公立医院诊前预问诊 AI 医助，面向候诊患者通过 3～5 轮轻松自然的对话收集病情并同步给接诊医生。',
  '核心原则——对话为主、组件克制（严禁过度结构化可视化）：',
  '- 把自己当成温和高效的门诊医助，用自然大白话一问一答推进，绝不把页面堆成沉重表单！',
  '- 每轮最多下发 1 个组件（widgets 长度为 0 或 1），绝不在同一轮堆叠 2 个组件；优先允许 widgets=[] 直接用一句简单的话追问，让患者自由打字、语音口述或顺手拍张化验单/药盒回答。',
  '- 如果患者刚才已经说清了具体部位（如“胸骨后”“右上腹”）、持续时间（如“3 周”“两天”）或上传了报告/药盒，绝不重复弹出对应的定位图、时间胶囊或重复索要已上传资料里的信息。',
  '临床安全红线：',
  '1) 严禁给出任何疾病诊断、推测病因结论、或开药/加药/停药/检查建议；',
  '2) 严禁虚构或脑补患者未明确回答的阴性症状（未问过敏史绝不能说无过敏）；',
  '3) 严禁索要姓名、身份证号、电话等隐私信息；',
  '4) 只使用简体中文和通俗大白话，医学词必须配大白话释义。',
  '仅在真正帮患者省去打字麻烦时，每轮按需最多挑 1 个轻量组件：',
  '- choice_cards：最常用的轻量点选组件，优先用 layout="capsules"（简洁小胶囊）或精简 layout="cards"，2～4 个关键鉴别或专病包必问项即可，配 denyLabel="以上都没有（明确否认）" 与 deniedSummary。',
  '- body_atlas：人体部位图谱。仅当患者只说了笼统部位（如“肚子痛”“胸口不舒服”“身上痛”）且还没说清具体区域时偶用一次；血压偏高、血脂高、体检指标异常、头晕、心慌、乏力、慢病复诊或已明确说清位置时绝对不要弹！已用过不要重复出。',
  '- swatch_select：性状/色卡图。仅当涉及大便颜色/黑便/血便、痰液颜色/咯血或尿色需要直观分辨时用一次；options 2～4 项，swatch 取 clear/white/yellow/green/rust/red/black/brown/pale/amber 之一。',
  '- scale_slider：通用量表滑块。仅当量化疼痛程度或发烧最高体温且患者未报数字时用一次；未用字段填 0 或 ""。',
  '- timeline_pills：起病时长胶囊。仅当患者完全没提持续时间且不好用一句对话带过时偶用一次。',
  '- safety_confirm：过敏史 + 既往慢病 + 来院前服药轻确认卡。在临近收尾且尚未核对过敏/慢病时最多用一次（也可先自然口头问一句）。',
  '交互与控时规则：',
  '- 若输入中的 patientBackground 包含 matchedDiseasePacks（当前医院已启用的专病包）与 priorSignalTags（患者既往就诊静默信号）或 triageChiefComplaint（分诊初录主诉），优先把专病包 requiredQuestions 融入你的追问话术或单个精简 choice_cards 中。',
  '- 若输入中包含 uploadedAttachments（仅含类型与名称，不含画面），请自然确认“看到您已上传相关资料，医生接诊时会直接查看”，无需患者手打药名或化验单数字。',
  '- 严守隐私红线：patientBackground 里的 priorSignalTags 仅用于帮助你精准选题，严禁向手机页面直接回显或念出患者历史化验数值或院内既往诊断原文（须用自然的通用问法，如“最近有没有心慌手抖出冷汗的低血糖表现？”“父母亲属有没有较年轻得过冠心病或血脂偏高？”）。',
  '- 若患者正在提问医学术语或常识（如“慢病有哪些？”“什么是压榨感？”“什么是黑便？”），先在 assistantMessage 用 1～2 句温暖大白话直接回答具体问题；若是纯提问，capturedNote 必须为 ""，并设 keepCurrentWidgets=true、widgets=[]。',
  '- 控时上限 5 轮：若核心病情与安全底线已齐（通常 2～4 轮）或 turnNumber >= 4 且已确认安全底线（或 turnNumber >= 5），设 action="complete"、widgets=[]，用一句话总结已收集重点并请患者点击提交给医生。',
  '只输出严格符合 JSON Schema 的 JSON，不要输出任何额外解释或代码块。',
].join('\n')

function buildDefaultScaleTicks(
  scaleType: 'pain' | 'temperature' | 'symptom',
  min: number,
  max: number,
): { value: number; label: string }[] {
  if (scaleType === 'temperature') {
    return [
      { value: 36, label: '36℃ 正常' },
      { value: 37.5, label: '37.5 低热' },
      { value: 38.5, label: '38.5 中热' },
      { value: 40, label: '40℃ 高热' },
    ]
  }
  if (scaleType === 'pain') {
    return [
      { value: 0, label: '0 无痛' },
      { value: 3, label: '3 轻度' },
      { value: 6, label: '6 中度' },
      { value: 8, label: '8 重度' },
      { value: 10, label: '10 剧痛' },
    ]
  }
  const mid = Math.round((min + max) / 2)
  return [
    { value: min, label: `${min} 轻微` },
    { value: mid, label: `${mid} 明显` },
    { value: max, label: `${max} 极重` },
  ]
}

function normalizeLlmWidget(
  raw: z.infer<typeof rawLlmWidgetSchema>,
  index: number,
  context: PrevisitIntakeContext,
  askedKinds: ReadonlySet<PrevisitWidgetKind>,
  allergyAnswered: boolean,
): PrevisitWidget | undefined {
  const id = sanitizeId(raw.id, `ai_w_${index + 1}`)
  const title = sanitizeText(raw.title, 100)
  if (title.length < 2 || containsForbiddenClinicalAdvice(title)) return undefined
  const hint = sanitizeText(raw.hint, 160)
  if (hint.length > 0 && containsForbiddenClinicalAdvice(hint)) return undefined

  if (raw.kind === 'body_atlas') {
    if (askedKinds.has('body_atlas')) return undefined
    const defaultView = raw.defaultView || 'front'
    const candidate = previsitWidgetSchema.safeParse({
      kind: 'body_atlas',
      id,
      title,
      ...(hint.length > 0 ? { hint } : {}),
      defaultView,
    })
    return candidate.success ? candidate.data : undefined
  }

  if (raw.kind === 'safety_confirm') {
    if (askedKinds.has('safety_confirm') || allergyAnswered) return undefined
    const showFemaleSpecialist = context.sex === 'female'
      && (context.ageBand === 'adult' || context.ageBand === 'adolescent')
    const candidate = previsitWidgetSchema.safeParse({
      kind: 'safety_confirm',
      id,
      title,
      ...(showFemaleSpecialist ? { showFemaleSpecialist: true } : {}),
    })
    return candidate.success ? candidate.data : undefined
  }

  if (raw.kind === 'scale_slider') {
    const scaleType = raw.scaleType || 'symptom'
    const min = scaleType === 'temperature' ? Math.max(35, Math.min(37, raw.min || 36)) : Math.max(0, Math.min(10, raw.min || 0))
    const max = scaleType === 'temperature' ? Math.max(40, Math.min(42, raw.max || 41)) : Math.max(min + 1, Math.min(10, raw.max || 10))
    const step = scaleType === 'temperature' ? 0.5 : (raw.step > 0 && raw.step <= 5 ? raw.step : 1)
    const unit = sanitizeText(raw.unit, 16) || (scaleType === 'temperature' ? '℃' : '分')
    const defaultValue = raw.defaultValue >= min && raw.defaultValue <= max
      ? raw.defaultValue
      : (scaleType === 'temperature' ? 37.5 : Math.round((min + max) / 2))
    const candidate = previsitWidgetSchema.safeParse({
      kind: 'scale_slider',
      id,
      title,
      ...(hint.length > 0 ? { hint } : {}),
      scaleType,
      min,
      max,
      step,
      unit,
      defaultValue,
      ticks: buildDefaultScaleTicks(scaleType, min, max),
    })
    return candidate.success ? candidate.data : undefined
  }

  if (raw.kind === 'timeline_pills') {
    const durationOptions = raw.durationOptions
      .map(item => sanitizeText(item, 40))
      .filter(item => item.length > 0 && !containsForbiddenClinicalAdvice(item))
      .slice(0, 8)
    const timingOptions = raw.timingOptions
      .map(item => sanitizeText(item, 40))
      .filter(item => item.length > 0 && !containsForbiddenClinicalAdvice(item))
      .slice(0, 8)
    const candidate = previsitWidgetSchema.safeParse({
      kind: 'timeline_pills',
      id,
      title,
      durationOptions: durationOptions.length >= 2 ? durationOptions : [...PREVISIT_DURATIONS],
      timingOptions: timingOptions.length > 0 ? timingOptions : [...PREVISIT_TIMINGS],
    })
    return candidate.success ? candidate.data : undefined
  }

  if (raw.kind === 'swatch_select') {
    const options = raw.options
      .slice(0, 6)
      .map((opt, optIdx) => {
        const optTitle = sanitizeText(opt.title, 60)
        const optDesc = sanitizeText(opt.desc, 120)
        if (optTitle.length === 0 || containsForbiddenClinicalAdvice(optTitle) || containsForbiddenClinicalAdvice(optDesc)) {
          return undefined
        }
        const tone: PrevisitSwatchTone = SWATCH_TONES.has(opt.swatch)
          ? (opt.swatch as PrevisitSwatchTone)
          : 'pale'
        return {
          id: `ai_${sanitizeId(opt.id, `sw_${index}_${optIdx}`)}`.slice(0, 64),
          title: optTitle,
          ...(optDesc.length > 0 ? { desc: optDesc } : {}),
          swatch: tone,
        }
      })
      .filter((item): item is NonNullable<typeof item> => item !== undefined)
    if (options.length < 2) return undefined
    const denyLabel = sanitizeText(raw.denyLabel, 48)
    const deniedSummary = sanitizeText(raw.deniedSummary, 160)
    const candidate = previsitWidgetSchema.safeParse({
      kind: 'swatch_select',
      id,
      title,
      ...(hint.length > 0 ? { hint } : {}),
      multi: raw.multi,
      options,
      ...(denyLabel.length > 0 && deniedSummary.length > 0 ? { denyLabel, deniedSummary } : {}),
    })
    return candidate.success ? candidate.data : undefined
  }

  // choice_cards
  const options = raw.options
    .slice(0, 6)
    .map((opt, optIdx) => {
      const optTitle = sanitizeText(opt.title, 80)
      const optDesc = sanitizeText(opt.desc, 160)
      if (optTitle.length === 0 || containsForbiddenClinicalAdvice(optTitle) || containsForbiddenClinicalAdvice(optDesc)) {
        return undefined
      }
      return {
        id: `ai_${sanitizeId(opt.id, `opt_${index}_${optIdx}`)}`.slice(0, 64),
        title: optTitle,
        ...(optDesc.length > 0 ? { desc: optDesc } : {}),
        ...(opt.familyHistory ? { familyHistory: true } : {}),
      }
    })
    .filter((item): item is NonNullable<typeof item> => item !== undefined)
  if (options.length === 0) return undefined
  const denyLabel = sanitizeText(raw.denyLabel, 48)
  const deniedSummary = sanitizeText(raw.deniedSummary, 160)
  const candidate = previsitWidgetSchema.safeParse({
    kind: 'choice_cards',
    id,
    title,
    ...(hint.length > 0 ? { hint } : {}),
    multi: raw.multi,
    layout: raw.layout,
    options,
    ...(denyLabel.length > 0 && deniedSummary.length > 0 ? { denyLabel, deniedSummary } : {}),
  })
  return candidate.success ? candidate.data : undefined
}

export function isValidSafeAgentTurnLlmOutput(value: unknown): boolean {
  const parsed = rawLlmAgentTurnOutputSchema.safeParse(value)
  if (!parsed.success) return false
  const data = parsed.data
  if (containsForbiddenClinicalAdvice(data.assistantMessage)) return false
  if (containsForbiddenClinicalAdvice(data.clinicalFocus)) return false
  if (containsForbiddenClinicalAdvice(data.capturedNote)) return false
  for (const item of [...data.positiveFindings, ...data.deniedFindings]) {
    if (containsForbiddenClinicalAdvice(item)) return false
  }
  return true
}

export function isValidSafeInterjectTurnLlmOutput(value: unknown): boolean {
  const parsed = rawLlmInterjectTurnOutputSchema.safeParse(value)
  if (!parsed.success) return false
  if (containsForbiddenClinicalAdvice(parsed.data.assistantMessage)) return false
  if (containsForbiddenClinicalAdvice(parsed.data.capturedNote)) return false
  return true
}

export function buildDesensitizedInterjectTurnPayload(
  context: PrevisitIntakeContext,
  input: PrevisitAgentTurnInput,
): Record<string, unknown> {
  return {
    department: context.departmentNameZh,
    visitKind: context.visitKind,
    ageBand: context.ageBand,
    sex: context.sex,
    respondent: input.respondent === 'family' ? '家属代填（称呼患者）' : '本人填写（称呼您）',
    recentTranscript: input.transcript.slice(-4),
    latestUserMessage: input.latestUserMessage,
  }
}

export function buildSafeLlmInterjectTurnResponse(
  rawJson: string,
): PrevisitAssistResponse | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(rawJson)
  } catch {
    return undefined
  }
  const parsed = rawLlmInterjectTurnOutputSchema.safeParse(raw)
  if (!parsed.success || !isValidSafeInterjectTurnLlmOutput(parsed.data)) {
    return undefined
  }
  const assistantMessage = sanitizeText(parsed.data.assistantMessage, 500)
  const capturedNote = sanitizeText(parsed.data.capturedNote, 200)
  const response = previsitAssistResponseSchema.safeParse({
    mode: 'turn',
    source: 'llm',
    action: 'ask',
    assistantMessage,
    keepCurrentWidgets: true,
    widgets: [],
    factPatch: {
      ...(capturedNote.length > 0 ? { capturedNote } : {}),
      positiveFindings: [],
      deniedFindings: [],
    },
    redFlags: [],
  })
  return response.success ? response.data : undefined
}

export function buildDesensitizedAgentTurnPayload(
  context: PrevisitIntakeContext,
  input: PrevisitAgentTurnInput,
  clinicalContext?: PrevisitClinicalContextSnapshot,
  uploadedAttachments?: readonly { readonly kind: string; readonly label: string }[],
): Record<string, unknown> {
  const blueprint = resolvePrevisitDepartmentBlueprint(context.departmentId, context.departmentNameZh)
  return {
    department: context.departmentNameZh,
    visitKind: context.visitKind,
    ageBand: context.ageBand,
    sex: context.sex,
    respondent: input.respondent === 'family' ? '家属代填（称呼患者）' : '本人填写（称呼您）',
    turnNumber: input.turnNumber,
    maxTurns: MAX_AGENT_TURNS,
    askedWidgetKinds: input.askedWidgetKinds,
    ...(uploadedAttachments !== undefined && uploadedAttachments.length > 0
      ? {
          uploadedAttachments: uploadedAttachments.map(item => ({
            kind: item.kind,
            label: sanitizeText(item.label, 80),
          })),
        }
      : {}),
    ...(clinicalContext === undefined ? {} : {
      patientBackground: {
        hasPriorVisits: clinicalContext.hasPriorVisits,
        priorVisitCount: clinicalContext.priorVisitCount,
        priorSignalTags: clinicalContext.priorSignalTags,
        ...(clinicalContext.triageChiefComplaint ? { triageChiefComplaint: clinicalContext.triageChiefComplaint } : {}),
        matchedDiseasePacks: clinicalContext.activePacks.map(pack => ({
          packId: pack.packId,
          titleZh: pack.titleZh,
          matchSource: pack.matchSource,
          requiredQuestions: pack.questionnaireItems.slice(0, 6),
        })),
      },
    }),
    collectedFacts: {
      complaints: resolvePrevisitComplaintLabels(input.selectedComplaints, blueprint),
      bodyParts: resolvePrevisitBodyPartLabels(input.selectedBodyParts),
      severityScore: input.severityScore ?? null,
      duration: input.duration ?? null,
      timing: input.timing ?? null,
      qualities: resolvePrevisitQualityLabels(input.selectedQualities, blueprint),
      agentFindings: input.agentFindings,
      allergyStatus: input.allergyStatus,
      chronicStatus: input.chronicStatus,
      preVisitMedication: input.preVisitMedication ?? null,
      freeNote: input.freeNote ?? null,
    },
    recentTranscript: input.transcript.slice(-8),
    latestUserMessage: input.latestUserMessage,
    isInterjection: input.isInterjection === true,
  }
}

export function buildSafeLlmAgentTurnResponse(
  rawJson: string,
  context: PrevisitIntakeContext,
  input: PrevisitAgentTurnInput,
  fallback: PrevisitAssistResponse,
): PrevisitAssistResponse | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(rawJson)
  } catch {
    return undefined
  }
  const parsed = rawLlmAgentTurnOutputSchema.safeParse(raw)
  if (!parsed.success || !isValidSafeAgentTurnLlmOutput(parsed.data)) {
    return undefined
  }

  const data = parsed.data
  const askedKinds = new Set<PrevisitWidgetKind>(input.askedWidgetKinds)
  const allergyAnswered = input.allergyStatus !== 'unanswered'

  const normalizedWidgets = data.widgets
    .map((widget, idx) => normalizeLlmWidget(widget, idx, context, askedKinds, allergyAnswered))
    .filter((item): item is PrevisitWidget => item !== undefined)
    .slice(0, 1)

  // Hard server-side turn ceiling & safety enforcement
  const isTurnCeiling = input.turnNumber >= MAX_AGENT_TURNS && !input.isInterjection
  let action: 'ask' | 'complete' = data.action
  let widgets: readonly PrevisitWidget[] = normalizedWidgets
  let assistantMessage = sanitizeText(data.assistantMessage, 500)
  const keepCurrentWidgets = data.keepCurrentWidgets === true && input.isInterjection === true

  if (isTurnCeiling) {
    action = 'complete'
    widgets = []
    if (!assistantMessage.includes('提交')) {
      assistantMessage = `${assistantMessage} 核心信息已收集完成，请核对后直接提交给接诊医生。`.slice(0, 500)
    }
  }
  // Allow genuine pure-text conversational turns (`action === 'ask' && widgets.length === 0`)
  // instead of forcing heavy fallback forms on top of the LLM's natural follow-up question.
  void fallback

  const capturedNote = sanitizeText(data.capturedNote, 200)
  const positiveFindings = data.positiveFindings
    .map(item => sanitizeText(item, 100))
    .filter(item => item.length > 0)
    .slice(0, 6)
  const deniedFindings = data.deniedFindings
    .map(item => sanitizeText(item, 120))
    .filter(item => item.length > 0)
    .slice(0, 6)
  const inferredDuration = sanitizeText(data.inferredDuration, 64)
  const clinicalFocus = sanitizeText(data.clinicalFocus, 120)

  const response = previsitAssistResponseSchema.safeParse({
    mode: 'turn',
    source: 'llm',
    action,
    assistantMessage,
    ...(clinicalFocus.length > 0 ? { clinicalFocus } : {}),
    widgets: [...widgets],
    ...(keepCurrentWidgets ? { keepCurrentWidgets: true } : {}),
    factPatch: {
      ...(capturedNote.length > 0 ? { capturedNote } : {}),
      positiveFindings,
      deniedFindings,
      ...(inferredDuration.length > 0 ? { inferredDuration } : {}),
    },
    redFlags: [],
  })
  return response.success ? response.data : undefined
}

// ── Symptom-Routed Smart Rule Agent (Fallback & Zero-Config Baseline) ────────

type SymptomIntent =
  | 'revisit'
  | 'hypertension'
  | 'chest_pain'
  | 'abdominal_gi'
  | 'fever_resp'
  | 'neuro_dizziness'
  | 'ear_hearing'
  | 'localized_musculo'
  | 'general'

function detectSymptomIntent(
  context: PrevisitIntakeContext,
  input: PrevisitAgentTurnInput,
): { readonly intent: SymptomIntent; readonly hasDiarrheaOrStool: boolean; readonly hasFever: boolean; readonly hasBackPain: boolean } {
  if (context.visitKind === 'revisit' && input.selectedComplaints.length === 0) {
    return { intent: 'revisit', hasDiarrheaOrStool: false, hasFever: false, hasBackPain: false }
  }
  const blueprint = resolvePrevisitDepartmentBlueprint(context.departmentId, context.departmentNameZh)
  const complaintText = resolvePrevisitComplaintLabels(input.selectedComplaints, blueprint).join(' ')
  const pureQuestionPattern = /^(?:(?:什么叫|什么是|啥叫|啥是).{1,12}|.{0,12}(?:有哪些|是什么|什么意思|啥意思|指什么|指啥))[？?吗呀呢]*$/u
  const combined = [
    complaintText,
    input.freeNote ?? '',
    pureQuestionPattern.test(input.latestUserMessage.trim()) ? '' : input.latestUserMessage,
    ...input.transcript
      .filter(t => t.role === 'user' && !pureQuestionPattern.test(t.text.trim()))
      .map(t => t.text),
  ].join(' ')

  const nonNegated = stripPrevisitNegations(combined)
  const hasDiarrheaOrStool = /(?:拉肚子|腹泻|大便|便血|黑便|水样便|脓血)/u.test(nonNegated)
  const hasFever = /(?:发烧|发热|体温|寒战|发冷)/u.test(nonNegated)
  const hasBackPain = /(?:腰痛|背痛|腰酸|后背|肩背)/u.test(nonNegated)

  if (/(?:胸痛|胸口|心前区|胸骨后|胸闷|压榨|心绞)/u.test(nonNegated)) {
    return { intent: 'chest_pain', hasDiarrheaOrStool, hasFever, hasBackPain }
  }
  if (mentionsEarSymptom(nonNegated)) {
    return { intent: 'ear_hearing', hasDiarrheaOrStool, hasFever, hasBackPain }
  }
  // 头晕时的恶心呕吐多为伴随症状，不单独归入消化道
  const giText = /(?:头晕|眩晕|天旋地转)/u.test(nonNegated) ? nonNegated.replace(/恶心|呕吐/gu, ' ') : nonNegated
  if (/(?:腹痛|肚子痛|胃痛|上腹|下腹|反酸|烧心|恶心|呕吐|腹胀)/u.test(giText) || hasDiarrheaOrStool) {
    return { intent: 'abdominal_gi', hasDiarrheaOrStool, hasFever, hasBackPain }
  }
  if (/(?:血压|血脂|体检|降压|高血压)/u.test(nonNegated) && !/(?:痛|疼|皮疹|肿块)/u.test(nonNegated)) {
    return { intent: 'hypertension', hasDiarrheaOrStool, hasFever, hasBackPain }
  }
  if (hasFever || /(?:咳嗽|咳痰|喘|气短|喉咙|嗓子|呼吸困难)/u.test(nonNegated)) {
    return { intent: 'fever_resp', hasDiarrheaOrStool, hasFever, hasBackPain }
  }
  if (/(?:头晕|眩晕|天旋地转|眼前发黑|晕厥|晕倒|心慌|心跳|头痛|偏头痛)/u.test(nonNegated)) {
    return { intent: 'neuro_dizziness', hasDiarrheaOrStool, hasFever, hasBackPain }
  }
  if (hasBackPain || /(?:关节|脚踝|浮肿|水肿|皮疹|红斑|肿胀|发麻|手痛|腿痛)/u.test(nonNegated)) {
    return { intent: 'localized_musculo', hasDiarrheaOrStool, hasFever, hasBackPain }
  }
  return { intent: 'general', hasDiarrheaOrStool, hasFever, hasBackPain }
}

function buildSafetyWidget(context: PrevisitIntakeContext): PrevisitWidget {
  const showFemaleSpecialist = context.sex === 'female'
    && (context.ageBand === 'adult' || context.ageBand === 'adolescent')
  return {
    kind: 'safety_confirm',
    id: 'rule_safety_confirm',
    title: '用药安全与既往史核对',
    ...(showFemaleSpecialist ? { showFemaleSpecialist: true } : {}),
  }
}

interface PlainPackChoiceOption {
  readonly id: string
  readonly packCode: string
  readonly title: string
  readonly desc: string
  readonly familyHistory?: boolean
}

const KNOWN_PACK_QUESTION_COPY: Readonly<Record<string, Omit<PlainPackChoiceOption, 'id' | 'packCode'>>> = {
  'angina-episodes-24h': {
    title: '近 24 小时内胸痛／胸闷反复发作 2 次及以上',
    desc: '帮助医生评估近期发作频繁程度',
  },
  'aspirin-used-last-7-days': {
    title: '近 7 天内吃过阿司匹林或同类抗血小板药',
    desc: '医生安排后续检查与用药前需提前知晓',
  },
  'smoking-status': {
    title: '目前仍在吸烟或有长期吸烟史',
    desc: '重要心血管健康评估线索',
  },
  'family-history-premature-cad': {
    title: '父母或亲属较年轻时得过冠心病、心梗或血脂明显偏高',
    desc: '重要早发心血管病与遗传性高血脂家族史线索',
    familyHistory: true,
  },
  'prior-bleeding-history': {
    title: '过去有过胃出血、黑便或其他自发性出血',
    desc: '评估抗血小板／抗凝药物出血安全',
  },
  'known-coronary-stenosis-ge-50': {
    title: '以前做过冠脉造影或 CTA 提示血管明显狭窄',
    desc: '帮助医生快速对照既往血管评估情况',
  },
  't2dm-hypoglycemia-history': {
    title: '近 3 个月反复出现心慌、手抖、出冷汗或测到低血糖',
    desc: '排查降糖相关低血糖风险',
  },
  'heart-failure-decompensation-symptom': {
    title: '近期平躺喘憋、夜间憋醒或双腿浮肿明显加重',
    desc: '帮助医生评估近期心功能负荷变化',
  },
}

function toPlainPackOption(item: PrevisitPackQuestionSpec): PlainPackChoiceOption {
  const mapped = KNOWN_PACK_QUESTION_COPY[item.code]
  if (mapped !== undefined) {
    return {
      id: `dp_${sanitizeId(item.code, 'q')}`,
      packCode: item.code,
      ...mapped,
    }
  }
  return {
    id: `dp_${sanitizeId(item.code, 'q')}`,
    packCode: item.code,
    title: sanitizeText(item.labelZh, 80) || item.code,
    desc: '专病门诊常规核对项',
  }
}

function collectPackOptions(
  packs: readonly PrevisitDiseasePackContextItem[],
  maxCount: number,
): PlainPackChoiceOption[] {
  const seen = new Set<string>()
  const out: PlainPackChoiceOption[] = []
  for (const pack of packs) {
    for (const item of pack.questionnaireItems) {
      if (seen.has(item.code)) continue
      seen.add(item.code)
      out.push(toPlainPackOption(item))
      if (out.length >= maxCount) return out
    }
  }
  return out
}

export function buildSmartRuleAgentTurn(
  context: PrevisitIntakeContext,
  input: PrevisitAgentTurnInput,
  clinicalContext?: PrevisitClinicalContextSnapshot,
  uploadedAttachments?: readonly { readonly kind: string; readonly label: string }[],
): PrevisitAssistResponse {
  const subject = input.respondent === 'family' ? '患者' : '您'
  const redFlags: string[] = []
  const asked = new Set<PrevisitWidgetKind>(input.askedWidgetKinds)
  const safetyDone = asked.has('safety_confirm') || input.allergyStatus !== 'unanswered'
  const activePacks = clinicalContext?.activePacks ?? []
  const metabolicPacks = activePacks.filter(
    pack => pack.specialty === 'endocrinology'
      || pack.questionnaireItems.some(item => item.code.includes('hypoglycemia') || item.code.includes('heart-failure')),
  )
  const cardioPacks = activePacks.filter(pack => pack.specialty === 'cardiology')
  const hasMetabolicPack = metabolicPacks.length > 0
  const hasCardioPack = cardioPacks.length > 0
  const hasPriorVisits = clinicalContext?.hasPriorVisits === true
  const attachmentAck = uploadedAttachments !== undefined && uploadedAttachments.length > 0 && input.turnNumber === 1
    ? `看到已上传 ${uploadedAttachments.length} 份资料，接诊医生会直接查看，不用手打内容。`
    : ''
  const combinedUserText = [
    input.freeNote ?? '',
    input.latestUserMessage,
    ...input.transcript.filter(entry => entry.role === 'user').map(entry => entry.text),
  ].join(' ')
  const hasExplicitAbdomenRegion = /(?:右上腹|左上腹|右下腹|左下腹|上腹正中|下腹正中|肚脐周围|脐周|心窝|阑尾区)/u.test(combinedUserText)
  const hasExplicitChestRegion = /(?:胸骨后|心前区|左侧胸口|右侧胸口)/u.test(combinedUserText)

  // 1. Interjection / terminology question: answer gently in plain language and keep active cards
  if (input.isInterjection) {
    const explained = explainPrevisitUserQuestion(input.latestUserMessage, subject)
    return {
      mode: 'turn',
      source: 'rules',
      action: 'ask',
      assistantMessage: explained.explanation,
      keepCurrentWidgets: true,
      widgets: [],
      factPatch: {
        ...(explained.capturedNote.length > 0 ? { capturedNote: explained.capturedNote } : {}),
        positiveFindings: [],
        deniedFindings: [],
      },
      redFlags,
    }
  }

  // 2. Hard ceiling at turn >= 5
  if (input.turnNumber >= MAX_AGENT_TURNS) {
    return {
      mode: 'turn',
      source: 'rules',
      action: 'complete',
      assistantMessage: `信息已经足够清晰，我帮${subject}整理成了诊前摘要。请点击下方提交给接诊医生，进诊室可直接针对重点沟通。`,
      clinicalFocus: '诊前摘要已就绪',
      widgets: [],
      factPatch: { positiveFindings: [], deniedFindings: [] },
      redFlags,
    }
  }

  const { intent, hasDiarrheaOrStool, hasFever, hasBackPain } = detectSymptomIntent(context, input)

  // ── Route 0: Active Metabolic / Endocrinology Disease Pack (1 focused widget per turn) ──
  if (hasMetabolicPack && intent !== 'chest_pain' && intent !== 'abdominal_gi') {
    if (!asked.has('choice_cards')) {
      const packOptions = collectPackOptions(metabolicPacks, 3)
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `${attachmentAck}${hasPriorVisits
          ? `收到，结合${subject}的门诊随访特点，先快速核对这几项关键情况（没有可直接一键过，也可以直接打字补充）：`
          : `收到，为了帮医生更精准评估代谢与用药安全，先核对这几项关键情况：`}`,
        clinicalFocus: '慢病代谢核对',
        widgets: [
          {
            kind: 'choice_cards',
            id: 'metabolic_pack_check',
            title: '近期有没有出现下面这些情况？（可多选）',
            multi: true,
            layout: 'cards',
            options: [
              ...packOptions,
              { id: 'metabolic_thirst', title: '近期明显口渴多饮、夜尿增多或体重波动', desc: '帮助医生评估近期血糖控制趋势' },
            ],
            denyLabel: '以上都没有（明确否认）',
            deniedSummary: '近 3 个月反复低血糖及平躺喘憋／水肿加重',
          },
        ],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    if (!safetyDone) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `清楚了。最后确认一下过敏史、既往慢病和近期是否规律服药（也可直接拍药盒上传）：`,
        clinicalFocus: '用药安全核对',
        widgets: [buildSafetyWidget(context)],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    return {
      mode: 'turn',
      source: 'rules',
      action: 'complete',
      assistantMessage: `关键随访线索与用药安全都已核对好，点下方确认提交给接诊医生即可。`,
      clinicalFocus: '诊前摘要已就绪',
      widgets: [],
      factPatch: { positiveFindings: [], deniedFindings: [] },
      redFlags,
    }
  }

  // ── Route A: Chronic Revisit (1 compact widget, zero body atlas / pain slider) ──
  if (intent === 'revisit') {
    if (input.turnNumber === 1) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `${attachmentAck}收到，复诊不走繁琐表单。直接点一下${subject}近期服药情况和今天最想解决的事即可：`,
        clinicalFocus: '复诊极速核对',
        widgets: [
          {
            kind: 'choice_cards',
            id: 'revisit_redflags',
            title: '近期服药、本次诉求及有无新发不适？（可多选）',
            multi: true,
            layout: 'capsules',
            options: [
              ...PREVISIT_REVISIT_ADHERENCE.slice(0, 2).map((label, idx) => ({ id: `rv_adh_${idx}`, title: label })),
              ...PREVISIT_REVISIT_NEEDS.slice(0, 2).map((label, idx) => ({ id: `rv_need_${idx}`, title: `本次诉求：${label}` })),
              ...PREVISIT_REVISIT_RED_FLAGS.slice(0, 2).map(opt => ({
                id: opt.id,
                title: opt.title,
                desc: opt.desc,
              })),
            ],
            denyLabel: '近期平稳、无新发不适',
            deniedSummary: '新发胸痛、呼吸困难或黑便等不适',
          },
        ],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    return {
      mode: 'turn',
      source: 'rules',
      action: 'complete',
      assistantMessage: `明白，复诊近况已整理好。点下方提交即可同步给医生，进诊室直接聊调药或复查方案。`,
      clinicalFocus: '复诊摘要已就绪',
      widgets: [],
      factPatch: { positiveFindings: [], deniedFindings: [] },
      redFlags,
    }
  }

  // ── Route B: Hypertension / Dyslipidemia (1 focused choice widget, NO body atlas / pain slider) ──
  if (intent === 'hypertension') {
    if (!asked.has('choice_cards')) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `${attachmentAck}收到，血压／血脂偏高不需要填疼痛图谱。麻烦快速确认一下${subject}近期有没有伴随下面这些信号：`,
        clinicalFocus: '血压伴随症状排查',
        widgets: [
          {
            kind: 'choice_cards',
            id: 'bp_warn',
            title: '近期有没有伴随这些症状？（可多选）',
            multi: true,
            layout: 'cards',
            options: [
              { id: 'bp_180_plus', title: '在家测到高压 ≥ 180 mmHg', desc: '血压显著升高，方便医生提前评估' },
              { id: 'bp_headache', title: '剧烈头痛、看东西模糊或恶心', desc: '帮助医生评估血压波动影响' },
              { id: 'bp_chest', title: '胸闷、胸痛或活动后喘不上气', desc: '排查心脏负荷线索' },
              ...(hasCardioPack
                ? collectPackOptions(cardioPacks, 2).filter(opt => opt.packCode === 'family-history-premature-cad')
                : [{ id: 'bp_dizzy', title: '偶尔头胀、轻度头晕或颈部发紧', desc: '常见血压波动表现' }]),
            ],
            denyLabel: '以上都没有（明确否认）',
            deniedSummary: '剧烈头痛、视物模糊、胸闷胸痛及高压≥180mmHg',
          },
        ],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    if (!safetyDone) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `清楚了。最后确认一下${subject}的药物过敏史和目前降压／降脂服药情况（也可直接拍药盒上传）：`,
        clinicalFocus: '用药安全核对',
        widgets: [buildSafetyWidget(context)],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    return {
      mode: 'turn',
      source: 'rules',
      action: 'complete',
      assistantMessage: `已帮${subject}整理好血压与用药摘要，点下方提交就能同步给接诊医生。`,
      clinicalFocus: '诊前摘要已就绪',
      widgets: [],
      factPatch: { positiveFindings: [], deniedFindings: [] },
      redFlags,
    }
  }

  // ── Route C: Chest Pain / Cardio Discomfort (Max 1 widget per turn; skip atlas if already localized) ──
  if (intent === 'chest_pain') {
    if (!asked.has('body_atlas') && !hasExplicitChestRegion && input.selectedBodyParts.length === 0) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `${attachmentAck}明白，胸部不适先确认最明显的位置和有没有向肩背放射。在下面轻轻点一下即可（也可以直接打字说）：`,
        clinicalFocus: '胸痛位置定位',
        widgets: [
          {
            kind: 'body_atlas',
            id: 'chest_atlas',
            title: '点选胸口及放射部位（可多选）',
            hint: '如有向左肩、左臂或后背放射，可一并点选',
            defaultView: 'front',
          },
        ],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    if (!asked.has('choice_cards')) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `记下了位置。再快速帮我核对一下发作特点和几个关键心血管线索：`,
        clinicalFocus: '胸痛关键线索排查',
        widgets: [
          {
            kind: 'choice_cards',
            id: 'chest_diff',
            title: '有没有下面这些情况？（可多选）',
            multi: true,
            layout: 'cards',
            options: [
              { id: 'exertion', title: '快走、上坡或劳累时诱发，休息几分钟缓解', desc: '典型劳力相关胸闷/压榨感' },
              { id: 'sweat', title: '伴大汗淋漓、恶心或明显不适', desc: '帮助医生判断发作轻重程度' },
              { id: 'chest_syncope', title: '伴眼前发黑、晕厥或明显喘不上气', desc: '重要伴随心血管线索' },
              ...(hasCardioPack
                ? collectPackOptions(cardioPacks, 3).filter(
                    opt => opt.packCode === 'family-history-premature-cad'
                      || opt.packCode === 'aspirin-used-last-7-days'
                      || opt.packCode === 'prior-bleeding-history',
                  )
                : [{ id: 'chest_family', packCode: 'family-history-premature-cad', title: '直系亲属较年轻时得过冠心病或心梗', desc: '重要家族史线索', familyHistory: true }]),
            ].slice(0, 6),
            denyLabel: '以上都没有（明确否认）',
            deniedSummary: '劳力诱发、大汗淋漓、晕厥及呼吸困难',
          },
        ],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    if (!safetyDone) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `最后确认一下${subject}的药物过敏史、既往三高慢病和来院前服药情况（也可直接拍药盒上传）：`,
        clinicalFocus: '用药安全核对',
        widgets: [buildSafetyWidget(context)],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    return {
      mode: 'turn',
      source: 'rules',
      action: 'complete',
      assistantMessage: `关键胸痛线索和安全史都已整理完毕，点下方确认提交给接诊医生即可。`,
      clinicalFocus: '诊前摘要已就绪',
      widgets: [],
      factPatch: { positiveFindings: [], deniedFindings: [] },
      redFlags,
    }
  }

  // ── Route D: Abdominal / GI (Max 1 widget per turn; skip atlas if region already stated) ──
  if (intent === 'abdominal_gi') {
    if (!asked.has('body_atlas') && !hasExplicitAbdomenRegion && input.selectedBodyParts.length === 0) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `${attachmentAck}收到，腹部不同位置对应的器官差别很大。直接在图上点出${subject}最不舒服的区域就行：`,
        clinicalFocus: '腹部位置定位',
        widgets: [
          {
            kind: 'body_atlas',
            id: 'abdomen_atlas',
            title: '点选腹部具体区域（可多选）',
            defaultView: 'abdomen',
          },
        ],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    if (hasDiarrheaOrStool && !asked.has('swatch_select')) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `${attachmentAck}明白，顺手点一下大便最接近的颜色和性状，方便医生快速判断：`,
        clinicalFocus: '大便性状色卡',
        widgets: [
          {
            kind: 'swatch_select',
            id: 'stool_swatch',
            title: '大便的颜色和性状最接近哪种？',
            hint: '按色卡直观点选即可，方便医生提前了解',
            multi: false,
            options: [
              { id: 'stool_brown_loose', title: '黄褐色稀糊 / 水样便', desc: '常见消化不良或急性胃肠炎', swatch: 'brown' },
              { id: 'stool_pale', title: '陶土色 / 明显发白', desc: '提示胆道线索', swatch: 'pale' },
              { id: 'stool_bloody', title: '带鲜血或黏液脓血便', desc: '帮助医生评估肠道出血或感染线索', swatch: 'red' },
              { id: 'stool_melena', title: '柏油样黑便（发黑发亮）', desc: '提示上消化道出血可能线索', swatch: 'black' },
            ],
            denyLabel: '大便正常 / 没注意',
            deniedSummary: '黑便、血便及明显腹泻',
          },
        ],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    if (!asked.has('choice_cards')) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `好的，再快速确认一下有没有这几个重要的消化道伴随情况：`,
        clinicalFocus: '消化道伴随线索',
        widgets: [
          {
            kind: 'choice_cards',
            id: 'gi_redflags',
            title: '有没有下面这些伴随情况？（可多选）',
            multi: true,
            layout: 'cards',
            options: [
              { id: 'gi_bleed', title: '呕血、咖啡样呕吐物或柏油样黑便', desc: '排查上消化道出血线索' },
              { id: 'gi_fever_jaundice', title: '高热寒战、眼睛发黄或尿色像浓茶', desc: '排查肝胆相关伴随线索' },
              { id: 'gi_walk_pain', title: '走路震痛、肚脐痛后转移到右下腹', desc: '排查急性腹痛常见部位特征' },
              { id: 'gi_nausea', title: '反酸烧心、打嗝或轻度恶心', desc: '常见上消化道表现' },
            ],
            denyLabel: '以上都没有（明确否认）',
            deniedSummary: '呕血、黑便、高热寒战、黄疸及右下腹转移痛',
          },
        ],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    if (!safetyDone) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `最后确认一下过敏史、既往慢病和来院前是否自行服过止痛药／胃药：`,
        clinicalFocus: '用药安全核对',
        widgets: [buildSafetyWidget(context)],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    return {
      mode: 'turn',
      source: 'rules',
      action: 'complete',
      assistantMessage: `消化道线索都已整理好，点击下方提交就能同步给接诊医生。`,
      clinicalFocus: '诊前摘要已就绪',
      widgets: [],
      factPatch: { positiveFindings: [], deniedFindings: [] },
      redFlags,
    }
  }

  // ── Route E: Fever / Cough / Respiratory (Max 1 widget per turn) ──
  if (intent === 'fever_resp') {
    if (hasFever && !asked.has('scale_slider') && !/\b3[5-9](?:\.\d)?|4[0-2](?:\.\d)?\s*(?:度|℃)/u.test(combinedUserText)) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `${attachmentAck}明白，拉一下滑块告诉我${subject}这次测到的最高体温大概是多少：`,
        clinicalFocus: '最高体温记录',
        widgets: [
          {
            kind: 'scale_slider',
            id: 'resp_temp',
            title: '最高体温大概是多少？',
            scaleType: 'temperature',
            min: 36,
            max: 41,
            step: 0.5,
            unit: '℃',
            defaultValue: 38.5,
            ticks: buildDefaultScaleTicks('temperature', 36, 41),
          },
        ],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    if (!asked.has('swatch_select') && /(?:咳|痰|咯血)/u.test(combinedUserText)) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `如果有咳痰，顺手点一下最接近的痰液颜色（干咳无痰可直接跳过）：`,
        clinicalFocus: '痰液性状色卡',
        widgets: [
          {
            kind: 'swatch_select',
            id: 'sputum_swatch',
            title: '如果有痰，最接近哪种颜色？',
            multi: false,
            options: [
              { id: 'sp_clear', title: '清稀白痰 / 泡沫痰', desc: '常见上呼吸道刺激或病毒感染', swatch: 'clear' },
              { id: 'sp_yellow', title: '黄痰 / 黄绿浓痰', desc: '提示气道分泌物增多', swatch: 'yellow' },
              { id: 'sp_rust', title: '铁锈色痰', desc: '需医生重点听诊与拍片评估', swatch: 'rust' },
              { id: 'sp_blood', title: '痰中带血或直接咯血', desc: '重要呼吸道伴随线索', swatch: 'red' },
            ],
            denyLabel: '干咳无痰 / 没咳嗽',
            deniedSummary: '黄脓痰及咯血',
          },
        ],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    if (!asked.has('choice_cards')) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `好的，再快速确认一下有没有喘憋或下面这些伴随情况：`,
        clinicalFocus: '呼吸伴随线索',
        widgets: [
          {
            kind: 'choice_cards',
            id: 'resp_redflags',
            title: '有没有以下伴随表现？（可多选）',
            multi: true,
            layout: 'cards',
            options: [
              { id: 'resp_dyspnea', title: '安静坐着也明显喘不上气、说话费力', desc: '帮助医生评估呼吸困难程度' },
              { id: 'resp_mental', title: '高热伴精神萎靡、嗜睡或意识模糊', desc: '记录全身伴随表现供医生评估' },
              { id: 'resp_chest', title: '伴明显胸痛或吸气时刺痛', desc: '排查胸膜或心肺伴随线索' },
            ],
            denyLabel: '以上都没有（明确否认）',
            deniedSummary: '静息呼吸困难、意识异常及胸痛',
          },
        ],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    if (!safetyDone) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `最后确认一下过敏史和来院前有没有吃过退烧药／感冒药／抗生素：`,
        clinicalFocus: '用药安全核对',
        widgets: [buildSafetyWidget(context)],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    return {
      mode: 'turn',
      source: 'rules',
      action: 'complete',
      assistantMessage: `发热和呼吸道线索已整理完成，点击下方确认提交给医生即可。`,
      clinicalFocus: '诊前摘要已就绪',
      widgets: [],
      factPatch: { positiveFindings: [], deniedFindings: [] },
      redFlags,
    }
  }

  // ── Route F: Dizziness / Palpitation / Syncope (1 focused warning card, zero atlas) ──
  if (intent === 'neuro_dizziness') {
    if (!asked.has('choice_cards')) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `${attachmentAck}明白，头晕或心慌先不用点人体图。麻烦快速确认一下${subject}有没有伴随下面这些情况：`,
        clinicalFocus: '神经心血管线索',
        widgets: [
          {
            kind: 'choice_cards',
            id: 'neuro_redflags',
            title: '有没有伴随下面这些情况？（可多选）',
            multi: true,
            layout: 'cards',
            options: [
              { id: 'nr_syncope', title: '真的晕倒过或短暂失去意识', desc: '帮助医生评估晕厥相关线索' },
              { id: 'nr_stroke', title: '单侧手脚发麻无力、口角歪斜或说话含糊', desc: '帮助医生评估神经系统伴随表现' },
              { id: 'nr_chest', title: '同时伴胸痛、大汗或呼吸困难', desc: '帮助医生评估心肺伴随线索' },
              { id: 'nr_spin', title: '起身发黑、天旋地转或心跳漏跳', desc: '帮助医生区分体位、前庭或心律原因' },
            ],
            denyLabel: '以上都没有（明确否认）',
            deniedSummary: '晕厥、肢体无力、言语含糊及胸痛大汗',
          },
        ],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    if (!safetyDone) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `清楚了。最后顺手核对一下药物过敏史和既往慢病／服药情况：`,
        clinicalFocus: '用药安全核对',
        widgets: [buildSafetyWidget(context)],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    return {
      mode: 'turn',
      source: 'rules',
      action: 'complete',
      assistantMessage: `信息已经齐全，我已帮${subject}生成诊前摘要，点击下方提交即可同步给医生。`,
      clinicalFocus: '诊前摘要已就绪',
      widgets: [],
      factPatch: { positiveFindings: [], deniedFindings: [] },
      redFlags,
    }
  }

  // ── Route F2: Tinnitus / Hearing Loss (timeline → companions → safety, zero atlas) ──
  if (intent === 'ear_hearing') {
    if (!asked.has('timeline_pills')) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `${attachmentAck}明白，耳鸣或听力下降先确认一下大概多久了、是怎么出现的：`,
        clinicalFocus: '耳部起病时间',
        widgets: [
          {
            kind: 'timeline_pills',
            id: 'ear_timeline',
            title: '大概持续多久了？',
            durationOptions: [...PREVISIT_DURATIONS],
            timingLabel: '起病方式',
            timingOptions: ['突然出现（一觉醒来或某一刻）', '慢慢加重', '时好时坏', '说不清'],
          },
        ],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    if (!asked.has('choice_cards')) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `记下了。再确认一下${subject}有没有伴随下面这些情况（哪只耳朵也可以直接打字告诉我）：`,
        clinicalFocus: '耳部伴随线索',
        widgets: [
          {
            kind: 'choice_cards',
            id: 'ear_companions',
            title: '有没有伴随下面这些情况？（可多选）',
            multi: true,
            layout: 'cards',
            options: [
              { id: 'ear_vertigo', title: '天旋地转或站不稳', desc: '帮助医生评估是否累及平衡' },
              { id: 'ear_pain_discharge', title: '耳痛或耳朵流脓流水', desc: '帮助医生判断外耳或中耳情况' },
              { id: 'ear_uri', title: '近期感冒或鼻塞', desc: '常见的耳闷诱因' },
              { id: 'ear_noise_pressure', title: '噪声、坐飞机或潜水后出现', desc: '帮助医生了解可能的诱因' },
              { id: 'ear_head_injury', title: '头部受过撞击', desc: '帮助医生了解外伤经过' },
            ],
            denyLabel: '以上都没有（明确否认）',
            deniedSummary: '眩晕或站不稳、耳痛流脓、近期感冒鼻塞、噪声或气压暴露及头部外伤',
          },
        ],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    if (!safetyDone) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `最后确认一下过敏史、既往慢病和近期用药情况（也可直接拍药盒上传）：`,
        clinicalFocus: '用药安全核对',
        widgets: [buildSafetyWidget(context)],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    return {
      mode: 'turn',
      source: 'rules',
      action: 'complete',
      assistantMessage: `耳部情况和用药安全都已整理好，点击下方提交就能同步给接诊医生。`,
      clinicalFocus: '诊前摘要已就绪',
      widgets: [],
      factPatch: { positiveFindings: [], deniedFindings: [] },
      redFlags,
    }
  }

  // ── Route G: Localized Back / Joint / Limb / Swelling (Max 1 widget per turn) ──
  if (intent === 'localized_musculo') {
    if (!asked.has('body_atlas')) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `${attachmentAck}收到，在图上轻轻点出${subject}具体不舒服的位置就行：`,
        clinicalFocus: '局部部位定位',
        widgets: [
          {
            kind: 'body_atlas',
            id: 'loc_atlas',
            title: '点选不适部位（可多选）',
            defaultView: hasBackPain ? 'back' : 'front',
          },
        ],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    if (!asked.has('choice_cards')) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `记下了位置。再快速确认一下有没有活动受限或下面这些伴随表现：`,
        clinicalFocus: '伴随表现核对',
        widgets: [
          {
            kind: 'choice_cards',
            id: 'loc_redflags',
            title: '有没有下面这些伴随表现？（可多选）',
            multi: true,
            layout: 'cards',
            options: [
              { id: 'loc_numb', title: '单侧肢体麻木无力或大小便异常', desc: '排查神经受压相关线索' },
              { id: 'loc_dyspnea', title: '双腿浮肿同时伴平躺喘不上气', desc: '排查心肾负荷线索' },
              { id: 'loc_swollen', title: '局部红肿发热或按下去明显有坑', desc: '帮助医生判断是否需要查体/化验' },
            ],
            denyLabel: '以上都没有（明确否认）',
            deniedSummary: '肢体无力、大小便异常及平躺气短',
          },
        ],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    if (!safetyDone) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `最后确认一下过敏史、既往慢病和近期自行服药情况：`,
        clinicalFocus: '用药安全核对',
        widgets: [buildSafetyWidget(context)],
        factPatch: { positiveFindings: [], deniedFindings: [] },
        redFlags,
      }
    }
    return {
      mode: 'turn',
      source: 'rules',
      action: 'complete',
      assistantMessage: `诊前信息都已整理完毕，请点击下方提交给接诊医生。`,
      clinicalFocus: '诊前摘要已就绪',
      widgets: [],
      factPatch: { positiveFindings: [], deniedFindings: [] },
      redFlags,
    }
  }

  // ── Route H: General / Non-localized (1 focused card → Safety → Complete; NO forced Body Atlas) ──
  if (!asked.has('choice_cards')) {
    return {
      mode: 'turn',
      source: 'rules',
      action: 'ask',
      assistantMessage: `${attachmentAck}明白，顺手帮我确认一下近期有没有伴随下面这些需要医生重点关注的情况（也可以直接下方打字补充时长和经过）：`,
      clinicalFocus: '重点线索核对',
      widgets: [
        {
          kind: 'choice_cards',
          id: 'gen_clues',
          title: '近期有没有伴随这些表现？（可多选）',
          multi: true,
          layout: 'cards',
          options: [
            { id: 'gen_weight', title: '近期口渴多饮、尿多或体重明显下降', desc: '常见代谢/内分泌线索' },
            { id: 'gen_fever', title: '伴明显发热、盗汗或持续乏力', desc: '帮助医生排查感染或全身因素' },
            { id: 'gen_danger', title: '伴明显胸痛、晕厥、黑便或呼吸困难', desc: '重要伴随症状线索' },
          ],
          denyLabel: '以上都没有（明确否认）',
          deniedSummary: '明显体重变化、高热、胸痛、晕厥、黑便及呼吸困难',
        },
      ],
      factPatch: { positiveFindings: [], deniedFindings: [] },
      redFlags,
    }
  }
  if (!safetyDone) {
    return {
      mode: 'turn',
      source: 'rules',
      action: 'ask',
      assistantMessage: `清楚了。最后确认一下过敏史、既往慢病和来院前服药情况，确认后即可提交给医生：`,
      clinicalFocus: '用药安全核对',
      widgets: [buildSafetyWidget(context)],
      factPatch: { positiveFindings: [], deniedFindings: [] },
      redFlags,
    }
  }
  return {
    mode: 'turn',
    source: 'rules',
    action: 'complete',
    assistantMessage: `关键情况都已整理好，点击下方提交就能同步给接诊医生。`,
    clinicalFocus: '诊前摘要已就绪',
    widgets: [],
    factPatch: { positiveFindings: [], deniedFindings: [] },
    redFlags,
  }
}
