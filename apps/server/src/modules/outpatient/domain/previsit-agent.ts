import { z } from 'zod'
import {
  previsitAssistResponseSchema,
  previsitWidgetSchema,
  type PrevisitAssistInput,
  type PrevisitAssistResponse,
  type PrevisitChoiceOption,
  type PrevisitIntakeContext,
  type PrevisitSwatchTone,
  type PrevisitWidget,
  type PrevisitWidgetKind,
} from '@clinmesh/contracts/patient-channel'
import {
  PREVISIT_DURATIONS,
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
import { matchPrevisitQuestionProfiles } from './previsit-question-profiles.ts'
import { containsForbiddenClinicalAdvice, PREVISIT_SCOPE_RULE } from './previsit-ai.ts'
import { mentionsEarSymptom, stripPrevisitNegations } from './previsit.ts'

export type PrevisitAgentTurnInput = Extract<PrevisitAssistInput, { readonly mode: 'turn' }>

export const MAX_AGENT_TURNS = 8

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
const UNCERTAIN_OPTION_PATTERN = /^(?:不确定|不清楚|不太清楚|说不清|记不清|不知道)$/u

function sanitizeText(value: string, maxLength: number): string {
  return value.replace(SANITIZE_CHARS, '').replace(/\s+/gu, ' ').trim().slice(0, maxLength)
}

function sanitizeId(value: string, fallback: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/gu, '_').slice(0, 48)
  return cleaned.length > 0 ? cleaned : fallback
}

function normalizeChoiceKey(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[\s，,。！？!?.、·/／()（）【】[\]「」“”"'-]+/gu, '')
    .toLowerCase()
}

function dedupeStringArray(items: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    const key = normalizeChoiceKey(item)
    if (key.length === 0 || seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

// Flat OpenAI strict-mode compatible JSON schema: every property is explicitly listed in `required`
// so all OpenRouter / OpenAI / Qwen / DeepSeek / local CLI providers accept it without `oneOf` errors.
export const PREVISIT_AGENT_TURN_JSON_SCHEMA = {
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

// Constrain the initial decision without prescribing a question or a widget.
export const PREVISIT_OPENING_TURN_JSON_SCHEMA = {
  ...PREVISIT_AGENT_TURN_JSON_SCHEMA,
  properties: {
    ...PREVISIT_AGENT_TURN_JSON_SCHEMA.properties,
    action: { type: 'string', enum: ['ask'] },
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
  PREVISIT_SCOPE_RULE,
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
  PREVISIT_SCOPE_RULE,
  '你是中国公立医院诊前预问诊医助，面向候诊患者通过 5～8 轮自然温暖的对话（上限 8 轮）补齐门诊病历核心要素并同步给接诊医生。',
  '核心对话规范——「三类患者引导」为主、下方挂超紧凑直发小选项（绝不变成冷冰冰问卷）：',
  '1) 承接安抚与节奏预期：每轮先简短承接并安抚患者刚才的描述（如“记下了”“先别着急”），适时告知进度与接下来聊哪几块（例如症状规律、伴随表现、诊前用药与既往/过敏史，快到尾声时提示“最后核对安全底线”），减少候诊等待焦虑；',
  '2) 生活化回忆与为何问这一句：用日常感受或生活场景举例帮患者回忆如何描述（如对比“活动后压紧”和“一闪而过的针刺痛”，不让患者背医学术语），并用半句大白话点明记清这一项能帮接诊医生更快抓重点；仅首次涉及用药、慢病或指标时，自然提一句“记不清药名或化验数值可直接拍药盒／报告上传”；',
  '3) 聚焦 1 问、严禁重复界面操作指引：开场白已经向患者说明过“下方常见说法可直接点击，也能打字、按住语音或随时问不懂的名词”，后续每一轮严禁重复任何界面操作指引套话（绝不再写“下方常见说法可直接点击”“点下面的选项就行”“不对口可打字/按住语音”“有不懂的词随时问我”等提示）；每轮只聚焦 1 个具体临床问题，整体控制在 60～140 字；',
  '- 请结合输入中的 missingRecordFields（当前仍缺的病历项），依次补齐完整病历要素（若包含「专病补问：…」条目，优先拆入后续对话逐项自然追问，且严禁向患者透露专病包名称）：',
  '  * 初诊病历要素：具体部位或侧别 → 起病时间与病程长短 → 起病方式（突发/渐起）、性质与诱发缓解规律 → 伴随症状与关键鉴别阴性（结合 patientBackground.matchedDiseasePacks 必问项与「专病补问」） → 诊前自行用药或处理 → 既往慢病史与相关家族史 → 药物过敏史；',
  '  * 复诊病历要素：近期症状变化 → 规律服药与耐受情况 → 本次复诊主要诉求 → 居家监测变化、新发不适与药物过敏确认。',
  '- 前 4 轮不要急着结束，尽量问全上述缺项后再收尾；仅当核心病历项基本齐备或到达第 8 轮上限时，才设 action="complete"、widgets=[]。',
  '- 组件严格克制（含胸部人体图特例）：',
  '  * 胸部定位特例：仅当患者存在胸痛／胸闷／心前区不适且尚未说明具体部位与放射位置，且 askedWidgetKinds 尚未包含 "body_atlas" 时，优先下发 1 次正面人体定位图（kind="body_atlas"、defaultView="front"），引导患者点选胸口及左肩／左臂／后背放射部位；',
  '  * 其余轮次及所有其他主诉默认每轮最多下发 1 个轻量单选 choice_cards（multi=false、layout="capsules"、options 严格 2～4 个互不重复的 3～8 字超短常见可能答案、desc=""）；denyLabel 仅用于明确否认（如 "都没有" 或 "没有"）并附 deniedSummary，严禁与 options 中任意一项文案重复，也严禁把 "不确定"、"不清楚"、"说不清" 放进 denyLabel（不确定应放在 options 中作为普通选项，绝不记入否认）；',
  '  * 严禁输出厚重多选卡片（multi=true 或 layout="cards"）、desc 解释文案、重复下发 body_atlas，以及 safety_confirm、scale_slider、timeline_pills 或 swatch_select；若该问更适合自由打字或语音描述具体数值/药名，直接输出 widgets=[]。',
  '- 如果患者刚才已经明确说过具体部位、持续时间或诱因，绝不重复再问。',
  '临床安全与隐私红线：',
  '1) 严禁给出任何疾病诊断、推测病因、或开药/加药/停药/检查/就医时机建议；',
  '2) 严禁虚构或脑补患者未明确回答的阴性症状、过敏史或慢病史；',
  '3) 严禁索要姓名、身份证号、电话等隐私信息，也严禁向手机端回显 patientBackground 中的 priorSignalTags、历史化验数值或院内诊断原文；',
  '4) 图片摘录由独立服务展示，你看不到附件，不要声称看过图片，只根据患者补充的文字追问；',
  '普通问诊轮次已由客户端记录原话和卡片选择，capturedNote 留空，positiveFindings 和 deniedFindings 返回空数组。不得逐轮复述既往回答，不确定、说不清、未回答均不得记为否认。',
  '5) 若患者插话提问医学名词（如“什么是压榨感？”“慢病有哪些？”），先在 assistantMessage 用 1～2 句大白话回答；纯提问时 capturedNote 必须为 ""，并设 keepCurrentWidgets=true、widgets=[]；',
  '6) 第 1 轮只做追问（action="ask"），第 8 轮必须结束；仅在结束时设 action="complete"、widgets=[]、clinicalFocus 留空。',
  '只输出严格符合 JSON Schema 的 JSON，依次先写 action 和 assistantMessage，再写其他字段。每句使用完整句末标点，不要输出任何额外解释或代码块。',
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
    const durationOptions = dedupeStringArray(
      raw.durationOptions
        .map(item => sanitizeText(item, 40))
        .filter(item => item.length > 0 && !containsForbiddenClinicalAdvice(item)),
    ).slice(0, 8)
    const timingOptions = dedupeStringArray(
      raw.timingOptions
        .map(item => sanitizeText(item, 40))
        .filter(item => item.length > 0 && !containsForbiddenClinicalAdvice(item)),
    ).slice(0, 8)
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
    const seenOptionKeys = new Set<string>()
    const usedIds = new Set<string>()
    const options: Array<{ id: string; title: string; desc?: string; swatch: PrevisitSwatchTone }> = []
    for (const [optIdx, opt] of raw.options.entries()) {
      const optTitle = sanitizeText(opt.title, 60)
      const optDesc = sanitizeText(opt.desc, 120)
      if (optTitle.length === 0 || containsForbiddenClinicalAdvice(optTitle) || containsForbiddenClinicalAdvice(optDesc)) {
        continue
      }
      const key = normalizeChoiceKey(optTitle)
      if (key.length === 0 || seenOptionKeys.has(key)) continue
      seenOptionKeys.add(key)
      let optId = `ai_${sanitizeId(opt.id, `sw_${index}_${optIdx}`)}`.slice(0, 64)
      if (usedIds.has(optId)) optId = `${optId.slice(0, 56)}_${optIdx}`
      usedIds.add(optId)
      const tone: PrevisitSwatchTone = SWATCH_TONES.has(opt.swatch)
        ? (opt.swatch as PrevisitSwatchTone)
        : 'pale'
      options.push({
        id: optId,
        title: optTitle,
        ...(optDesc.length > 0 ? { desc: optDesc } : {}),
        swatch: tone,
      })
      if (options.length >= 6) break
    }
    if (options.length < 2) return undefined
    const denyLabel = sanitizeText(raw.denyLabel, 48)
    const deniedSummary = sanitizeText(raw.deniedSummary, 160)
    const denyKey = denyLabel.length > 0 ? normalizeChoiceKey(denyLabel) : ''
    const allowDeny = denyLabel.length > 0
      && deniedSummary.length > 0
      && !seenOptionKeys.has(denyKey)
      && !UNCERTAIN_OPTION_PATTERN.test(denyLabel)
    const candidate = previsitWidgetSchema.safeParse({
      kind: 'swatch_select',
      id,
      title,
      ...(hint.length > 0 ? { hint } : {}),
      multi: raw.multi,
      options,
      ...(allowDeny ? { denyLabel, deniedSummary } : {}),
    })
    return candidate.success ? candidate.data : undefined
  }

  // choice_cards：统一收紧为 AI 气泡下方的超紧凑单选直发选项（最多 4 项、去重且绝不把“不确定”作为否认项）
  const seenOptionKeys = new Set<string>()
  const usedIds = new Set<string>()
  const options: Array<{ id: string; title: string; familyHistory?: boolean }> = []
  for (const [optIdx, opt] of raw.options.entries()) {
    const optTitle = sanitizeText(opt.title, 48)
    const optDesc = sanitizeText(opt.desc, 160)
    if (optTitle.length === 0 || containsForbiddenClinicalAdvice(optTitle) || containsForbiddenClinicalAdvice(optDesc)) {
      continue
    }
    const key = normalizeChoiceKey(optTitle)
    if (key.length === 0 || seenOptionKeys.has(key)) continue
    seenOptionKeys.add(key)
    let optId = `ai_${sanitizeId(opt.id, `opt_${index}_${optIdx}`)}`.slice(0, 64)
    if (usedIds.has(optId)) optId = `${optId.slice(0, 56)}_${optIdx}`
    usedIds.add(optId)
    options.push({
      id: optId,
      title: optTitle,
      ...(opt.familyHistory ? { familyHistory: true } : {}),
    })
    if (options.length >= 4) break
  }
  const rawDenyLabel = sanitizeText(raw.denyLabel, 24)
  const rawDeniedSummary = sanitizeText(raw.deniedSummary, 160)
  const denyKey = rawDenyLabel.length > 0 ? normalizeChoiceKey(rawDenyLabel) : ''
  const isDuplicateDeny = denyKey.length > 0 && seenOptionKeys.has(denyKey)
  const isUncertainDeny = rawDenyLabel.length > 0 && UNCERTAIN_OPTION_PATTERN.test(rawDenyLabel)
  let finalDenyLabel = ''
  let finalDeniedSummary = ''
  if (isUncertainDeny) {
    if (!isDuplicateDeny && options.length < 4 && !containsForbiddenClinicalAdvice(rawDenyLabel)) {
      let uncId = `ai_uncertain_${index}`.slice(0, 64)
      if (usedIds.has(uncId)) uncId = `ai_uncertain_${index}_${options.length}`.slice(0, 64)
      usedIds.add(uncId)
      seenOptionKeys.add(denyKey)
      options.push({ id: uncId, title: rawDenyLabel })
    }
  } else if (!isDuplicateDeny && rawDenyLabel.length > 0 && rawDeniedSummary.length > 0) {
    finalDenyLabel = rawDenyLabel
    finalDeniedSummary = rawDeniedSummary
  }
  if (options.length === 0) return undefined
  const candidate = previsitWidgetSchema.safeParse({
    kind: 'choice_cards',
    id,
    title,
    ...(hint.length > 0 ? { hint } : {}),
    multi: false,
    layout: 'capsules',
    options,
    ...(finalDenyLabel.length > 0 && finalDeniedSummary.length > 0
      ? { denyLabel: finalDenyLabel, deniedSummary: finalDeniedSummary }
      : {}),
  })
  return candidate.success ? candidate.data : undefined
}

// Apply the same direct-claim and instruction checks to both previews and final replies.
// Keep medication history questions and patient-reported facts separate from instructions.
function unsafePatientReply(message: string): boolean {
  if (containsForbiddenClinicalAdvice(message)) return true
  const normalized = message.normalize('NFKC').replace(/[\s\p{Cf}*_`<>【】{}]/gu, '')
  return normalized.split(/[。!;?]/u).some(sentence => {
    if (!/(?:吗|是否|有没有)$/u.test(sentence) && /(?:您|你|患者)(?:已经|就是|确实|目前)?(?:患有|患上了?|得了)|(?:您的症状|你的症状|这种情况)就是/u.test(sentence)) return true
    return /(?:^|[,：:])(?:您|你)?(?:先|直接|马上|每天|每日|现在|立即)?(?:服用|口服|停用|加用|改用|停药|加药|换药)(?!过|了|的|情况|什么|哪些|多久|多长|后|前)/u.test(sentence)
      && !/(?:吗|没有|是否|哪种|多大|多少|几次|有没有|什么)/u.test(sentence)
  })
}

const previewSchema = z.object({
  action: z.literal('ask').optional(),
  assistantMessage: z.string().max(500),
})

/** Only completed sentences in patient-facing questions may leave the server early. */
export function previsitTurnPreview(snapshot: unknown, input: PrevisitAgentTurnInput): string {
  const parsed = previewSchema.safeParse(snapshot)
  if (!parsed.success) return ''
  if (!input.isInterjection && (parsed.data.action !== 'ask' || input.turnNumber >= MAX_AGENT_TURNS)) return ''
  const message = parsed.data.assistantMessage
  const end = Math.max(...['。', '！', '？', '!', '?'].map(mark => message.lastIndexOf(mark)))
  if (end < 0) return ''
  const prefix = sanitizeText(message.slice(0, end + 1), 500)
  if (unsafePatientReply(prefix)) return ''
  return prefix
}

export function isValidSafeAgentTurnLlmOutput(value: unknown): boolean {
  const parsed = rawLlmAgentTurnOutputSchema.safeParse(value)
  if (!parsed.success) return false
  const data = parsed.data
  if (unsafePatientReply(data.assistantMessage)) return false
  const fields = [
    data.clinicalFocus, data.capturedNote, data.inferredDuration,
    ...data.positiveFindings, ...data.deniedFindings,
    ...data.widgets.flatMap(widget => [
      widget.title, widget.hint, widget.unit, widget.denyLabel, widget.deniedSummary,
      ...widget.durationOptions, ...widget.timingOptions,
      ...widget.options.flatMap(option => [option.title, option.desc]),
    ]),
  ]
  return !fields.some(containsForbiddenClinicalAdvice)
}

export function isValidSafeInterjectTurnLlmOutput(value: unknown): boolean {
  const parsed = rawLlmInterjectTurnOutputSchema.safeParse(value)
  if (!parsed.success) return false
  if (unsafePatientReply(parsed.data.assistantMessage)) return false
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

const PACK_QUESTION_ANSWERED_PATTERNS: Readonly<Record<string, RegExp>> = {
  ear_onset: /(?:突然|慢慢|逐渐|起病)/u,
  ear_sound: /(?:嗡嗡|蝉鸣|搏动|心跳声|声音像)/u,
  ear_fluctuation: /(?:耳闷|眩晕|站不稳|时好时坏|波动)/u,
  ear_exposure: /(?:噪声|噪音|气压|飞机|外伤|撞击|阿司匹林|滴耳)/u,
  ear_sleep: /(?:睡|熬夜|睡眠情绪|情绪|心烦|劳累|休息)/u,
  ear_companions: /(?:口苦|心烦|乏力|腰膝|出汗|畏寒)/u,
  'aspirin-used-last-7-days': /(?:阿司匹林|氯吡格雷)/u,
  'family-history-premature-cad': /(?:亲属|父母|冠心病|家族史)/u,
  't2dm-hypoglycemia-history': /(?:低血糖|手抖|冷汗)/u,
  'heart-failure-decompensation-symptom': /(?:喘憋|憋醒|双腿水肿|双腿浮肿|平躺喘)/u,
  'angina-episodes-24h': /(?:24\s*小时|反复发作)/u,
  'prior-bleeding-history': /(?:胃出血|黑便|出血史)/u,
  'smoking-status': /(?:吸烟|抽烟|戒烟)/u,
  'known-coronary-stenosis-ge-50': /(?:冠脉造影|血管狭窄|狭窄|CTA)/iu,
}

function isPackQuestionAlreadyCovered(
  item: PrevisitPackQuestionSpec,
  input: PrevisitAgentTurnInput,
  combinedText: string,
  assistantText: string,
  hasFinding: (fragment: string) => boolean,
): boolean {
  if (input.agentFindings.some(finding => finding.packCode === item.code)) return true
  if (item.code === 'ear_onset') {
    const hasSide = /(?:左耳|右耳|双耳|两耳|两只耳)/u.test(combinedText) || hasFinding('患耳侧别')
    const hasTiming = Boolean(input.duration) || hasFinding('起病方式') || PACK_QUESTION_ANSWERED_PATTERNS.ear_onset!.test(combinedText)
    return hasSide && hasTiming
  }
  const semanticPattern = PACK_QUESTION_ANSWERED_PATTERNS[item.code]
  if (semanticPattern !== undefined) {
    const findingsText = input.agentFindings.map(f => `${f.label} ${f.value}`).join(' ')
    const preMedText = input.preVisitMedication ?? ''
    if (semanticPattern.test(`${combinedText} ${findingsText} ${preMedText}`)) {
      return true
    }
  }
  const normalizedLabel = sanitizeText(item.labelZh, 120)
  return normalizedLabel.length > 0 && assistantText.includes(normalizedLabel.slice(0, 12))
}

function computeMissingRecordFields(
  context: PrevisitIntakeContext,
  input: PrevisitAgentTurnInput,
  matchedPacks: ReadonlyArray<{ readonly requiredQuestions: readonly PrevisitPackQuestionSpec[] }> = [],
): string[] {
  const combinedUserText = [
    input.freeNote ?? '',
    input.latestUserMessage,
    ...input.transcript.filter(entry => entry.role === 'user').map(entry => entry.text),
  ].join(' ')
  const assistantText = input.transcript
    .filter(entry => entry.role === 'assistant')
    .map(entry => entry.text)
    .join(' ')
  const hasFinding = (fragment: string) => input.agentFindings.some(f => f.label.includes(fragment))

  const appendPackFollowUps = (missing: string[]) => {
    const seenCodes = new Set<string>()
    let added = 0
    for (const pack of matchedPacks) {
      for (const question of pack.requiredQuestions) {
        if (seenCodes.has(question.code)) continue
        seenCodes.add(question.code)
        if (isPackQuestionAlreadyCovered(question, input, combinedUserText, assistantText, hasFinding)) continue
        const label = sanitizeText(question.labelZh, 100)
        if (label.length === 0) continue
        missing.push(`专病补问：${label}`)
        added += 1
        if (added >= 6) return
      }
    }
  }

  const { intent } = detectSymptomIntent(context, input)
  if (intent === 'revisit') {
    const missing: string[] = []
    if (!hasFinding('服药规律性')) missing.push('规律服药与耐受情况')
    if (!hasFinding('复诊诉求')) missing.push('本次复诊主要诉求')
    if (!hasFinding('新发表现')) missing.push('近期症状指标波动与新发表现')
    if (input.allergyStatus === 'unanswered') missing.push('药物过敏史确认')
    appendPackFollowUps(missing)
    return missing
  }

  const missing: string[] = []
  const needsLoc = intent === 'chest_pain' || intent === 'abdominal_gi' || intent === 'localized_musculo' || intent === 'ear_hearing'
  const hasExplicitLoc = input.selectedBodyParts.length > 0
    || (intent === 'chest_pain' && input.askedWidgetKinds.includes('body_atlas'))
    || /(?:右上腹|左上腹|右下腹|左下腹|上腹正中|下腹正中|肚脐周围|脐周|心窝|阑尾区|胸骨后|心前区|左侧胸口|右侧胸口|左耳|右耳|双耳|两耳|两只耳)/u.test(combinedUserText)
    || hasFinding('不适部位')
    || hasFinding('患耳侧别')
  if (needsLoc && !hasExplicitLoc) missing.push('具体不适部位 / 侧别')
  if (!input.duration) missing.push('起病时间与病程长短')
  if (!input.timing && input.selectedQualities.length === 0 && !hasFinding('起病方式') && !hasFinding('诱因') && !hasFinding('性质')) {
    missing.push('起病方式、不适性质与诱发缓解规律')
  }
  if (!hasFinding('伴随') && !hasFinding('线索') && !hasFinding('专病核对') && input.agentFindings.length === 0) {
    missing.push('主要伴随症状与关键鉴别阴性')
  }
  appendPackFollowUps(missing)
  if (!input.preVisitMedication) missing.push('诊前自行用药或处理情况')
  if (input.chronicStatus === 'unanswered') missing.push('既往慢性病史与相关家族史')
  if (input.allergyStatus === 'unanswered') missing.push('药物过敏史')
  return missing
}

export function buildDesensitizedAgentTurnPayload(
  context: PrevisitIntakeContext,
  input: PrevisitAgentTurnInput,
  clinicalContext?: PrevisitClinicalContextSnapshot,
): Record<string, unknown> {
  const blueprint = resolvePrevisitDepartmentBlueprint(context.departmentId, context.departmentNameZh)
  const complaints = resolvePrevisitComplaintLabels(input.selectedComplaints, blueprint)
  const matchedDiseasePacks = (clinicalContext?.activePacks ?? []).map(pack => ({
    packId: pack.packId,
    titleZh: pack.titleZh,
    matchSource: pack.matchSource,
    requiredQuestions: pack.questionnaireItems.slice(0, 6),
  }))
  const complaint = [...complaints, input.freeNote, input.latestUserMessage].join(' ')
  const profiles = matchPrevisitQuestionProfiles(context.ageBand, complaint)
    .filter(profile => !matchedDiseasePacks.some(pack => pack.packId === profile.packId))
  const combinedMatchedPacks = [...matchedDiseasePacks, ...profiles]
  return {
    department: context.departmentNameZh,
    visitKind: context.visitKind,
    ageBand: context.ageBand,
    sex: context.sex,
    respondent: input.respondent === 'family' ? '家属代填（称呼患者）' : '本人填写（称呼您）',
    turnNumber: input.turnNumber,
    maxTurns: MAX_AGENT_TURNS,
    askedWidgetKinds: input.askedWidgetKinds,
    missingRecordFields: computeMissingRecordFields(context, input, combinedMatchedPacks),
    ...(clinicalContext === undefined && profiles.length === 0 ? {} : {
      patientBackground: {
        hasPriorVisits: clinicalContext?.hasPriorVisits ?? false,
        priorVisitCount: clinicalContext?.priorVisitCount ?? 0,
        priorSignalTags: clinicalContext?.priorSignalTags ?? [],
        ...(clinicalContext?.triageChiefComplaint ? { triageChiefComplaint: clinicalContext.triageChiefComplaint } : {}),
        matchedDiseasePacks: combinedMatchedPacks,
      },
    }),
    collectedFacts: {
      complaints,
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
    recentTranscript: input.transcript.slice(-14),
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
  if (!parsed.success || !isValidSafeAgentTurnLlmOutput(parsed.data)) return undefined
  const data = parsed.data
  // Some providers ignore the action enum. Discard premature closing text and inferred facts.
  if (input.turnNumber === 1 && !input.isInterjection && data.action === 'complete') return fallback
  const closing = data.action === 'complete' || (input.turnNumber >= MAX_AGENT_TURNS && !input.isInterjection)

  const askedKinds = new Set<PrevisitWidgetKind>(input.askedWidgetKinds)
  const allergyAnswered = input.allergyStatus !== 'unanswered'

  const normalizedWidgets = closing ? [] : data.widgets
    .map((widget, idx) => normalizeLlmWidget(widget, idx, context, askedKinds, allergyAnswered))
    .filter((item): item is PrevisitWidget => item !== undefined)
    .slice(0, 1)

  // Closing copy is server-owned. Keep validated patient facts, never a model assessment.
  const assistantMessage = closing
    ? '已记录您提供的信息，请核对下方诊前摘要后提交给医生。'
    : sanitizeText(data.assistantMessage, 500)
  const keepCurrentWidgets = data.keepCurrentWidgets === true && input.isInterjection === true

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
  const clinicalFocus = closing ? '' : sanitizeText(data.clinicalFocus, 120)

  const response = previsitAssistResponseSchema.safeParse({
    mode: 'turn',
    source: 'llm',
    action: closing ? 'complete' : 'ask',
    assistantMessage,
    ...(clinicalFocus.length > 0 ? { clinicalFocus } : {}),
    widgets: normalizedWidgets,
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

interface PlainPackChoiceOption {
  readonly id: string
  readonly packCode: string
  readonly title: string
  readonly familyHistory?: boolean
}

const KNOWN_PACK_QUESTION_COPY: Readonly<Record<string, Omit<PlainPackChoiceOption, 'id' | 'packCode'>>> = {
  'angina-episodes-24h': {
    title: '24 小时反复 ≥2 次',
  },
  'aspirin-used-last-7-days': {
    title: '近 7 天吃过阿司匹林',
  },
  'smoking-status': {
    title: '有长期吸烟史',
  },
  'family-history-premature-cad': {
    title: '亲属早发冠心病',
    familyHistory: true,
  },
  'prior-bleeding-history': {
    title: '既往有胃出血/黑便',
  },
  'known-coronary-stenosis-ge-50': {
    title: '曾查出冠脉狭窄',
  },
  't2dm-hypoglycemia-history': {
    title: '近期心慌手抖/低血糖',
  },
  'heart-failure-decompensation-symptom': {
    title: '平躺喘憋/双腿水肿',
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
    title: sanitizeText(item.labelZh, 40) || item.code,
  }
}

function collectPackOptions(
  packs: readonly PrevisitDiseasePackContextItem[],
  maxCount: number,
): PrevisitChoiceOption[] {
  const seen = new Set<string>()
  const out: PrevisitChoiceOption[] = []
  for (const pack of packs) {
    for (const item of pack.questionnaireItems) {
      if (seen.has(item.code)) continue
      seen.add(item.code)
      const opt = toPlainPackOption(item)
      out.push({
        id: opt.id,
        packCode: opt.packCode,
        title: opt.title,
        ...(opt.familyHistory ? { familyHistory: true } : {}),
        findingLabel: '专病核对',
        findingValue: opt.title,
        ...(opt.packCode === 'aspirin-used-last-7-days' ? { preVisitMedication: '近 7 天服用过阿司匹林' } : {}),
      })
      if (out.length >= maxCount) return out
    }
  }
  return out
}

function buildQuickChoiceTurn(params: {
  readonly id: string
  readonly title: string
  readonly assistantMessage: string
  readonly clinicalFocus: string
  readonly options: readonly PrevisitChoiceOption[]
  readonly denyLabel?: string
  readonly deniedSummary?: string
  readonly redFlags?: readonly string[]
}): PrevisitAssistResponse {
  const seenOptionKeys = new Set<string>()
  const uniqueOptions: PrevisitChoiceOption[] = []
  for (const opt of params.options) {
    const key = normalizeChoiceKey(opt.title)
    if (key.length === 0 || seenOptionKeys.has(key)) continue
    seenOptionKeys.add(key)
    uniqueOptions.push(opt)
    if (uniqueOptions.length >= 4) break
  }
  const denyKey = params.denyLabel ? normalizeChoiceKey(params.denyLabel) : ''
  const allowDeny = Boolean(
    params.denyLabel
    && params.deniedSummary
    && denyKey.length > 0
    && !seenOptionKeys.has(denyKey)
    && !UNCERTAIN_OPTION_PATTERN.test(params.denyLabel),
  )
  return {
    mode: 'turn',
    source: 'rules',
    action: 'ask',
    assistantMessage: params.assistantMessage,
    clinicalFocus: params.clinicalFocus,
    widgets: [
      {
        kind: 'choice_cards',
        id: params.id,
        title: params.title,
        multi: false,
        layout: 'capsules',
        options: uniqueOptions,
        ...(allowDeny ? { denyLabel: params.denyLabel, deniedSummary: params.deniedSummary } : {}),
      },
    ],
    factPatch: { positiveFindings: [], deniedFindings: [] },
    redFlags: [...(params.redFlags ?? [])],
  }
}

function completeRuleTurn(subject: string, clinicalFocus = '诊前摘要已就绪', message?: string): PrevisitAssistResponse {
  return {
    mode: 'turn',
    source: 'rules',
    action: 'complete',
    assistantMessage: message ?? `辛苦啦，主要病情规律、伴随情况和用药过敏底线都已帮${subject}梳理完整，重点线索会提前同步给接诊医生。核对无误后直接点击下方提交即可，如有遗漏也能在左下角补充或到诊室后当面再跟医生细说。`,
    clinicalFocus,
    widgets: [],
    factPatch: { positiveFindings: [], deniedFindings: [] },
    redFlags: [],
  }
}

function buildSafetyTailTurn(params: {
  readonly subject: string
  readonly assistantText: string
  readonly hasFinding: (fragment: string) => boolean
  readonly preMedDone: boolean
  readonly chronicDone: boolean
  readonly allergyDone: boolean
  readonly redFlags: readonly string[]
  readonly medQuestion?: string
  readonly medOptions?: readonly PrevisitChoiceOption[]
  readonly skipPreMed?: boolean
  readonly skipChronic?: boolean
}): PrevisitAssistResponse {
  const { subject, redFlags } = params
  if (!params.skipPreMed && !params.preMedDone && !params.hasFinding('诊前')) {
    return buildQuickChoiceTurn({
      id: 'tail_pre_med',
      title: '诊前自行用药情况',
      assistantMessage: params.medQuestion ?? `症状和主要特点我都记下来了，接下来进入最后两步「用药与安全底线」核对。来院前${subject}有没有自己先吃过药，或平时一直规律吃着什么药？这能帮医生了解现在的不适是否受药物影响，记不清药名可直接拍药盒上传：`,
      clinicalFocus: '诊前用药核对',
      options: params.medOptions ?? [
        { id: 'pm_none', title: '未自行用药', preVisitMedication: '未自行服药' },
        { id: 'pm_otc', title: '吃过止痛 / 感冒药', preVisitMedication: '吃过止痛或感冒药' },
        { id: 'pm_regular', title: '规律服慢病药', preVisitMedication: '已按时服降压/降脂药' },
        { id: 'pm_other', title: '用过其他对症药', preVisitMedication: '来院前已自行对症用药' },
      ],
      redFlags,
    })
  }
  if (!params.skipChronic && !params.chronicDone) {
    return buildQuickChoiceTurn({
      id: 'tail_chronic',
      title: '既往慢病史',
      assistantMessage: `用药情况清楚了，紧接着核对倒数第二步「既往病史」。${subject}平时有没有高血压、糖尿病、高血脂、冠心病，或需要长年吃药的基础病？记清这些能帮接诊医生更全面评估整体情况：`,
      clinicalFocus: '既往慢病核对',
      options: [
        { id: 'ch_none', title: '无常见慢病', chronicStatus: 'none' },
        { id: 'ch_htn', title: '高血压 / 高血脂', chronicStatus: 'reported', chronicItems: ['高血压', '高血脂'] },
        { id: 'ch_dm', title: '糖尿病 / 冠心病', chronicStatus: 'reported', chronicItems: ['糖尿病', '冠心病'] },
        { id: 'ch_other', title: '其他慢病 / 手术史', chronicStatus: 'reported', chronicItems: ['其他慢病或既往手术史'] },
      ],
      redFlags,
    })
  }
  if (!params.allergyDone && !params.hasFinding('药物过敏')) {
    return buildQuickChoiceTurn({
      id: 'tail_allergy',
      title: '药物或食物过敏史',
      assistantMessage: `马上就能整理好提交啦，最后一步确认「过敏史」：${subject}平时对青霉素、头孢、阿司匹林或其他药物／食物有过敏吗？哪怕只是以前起过药疹、风团或眼皮水肿也算：`,
      clinicalFocus: '过敏史核对',
      options: [
        { id: 'al_none', title: '无已知药物过敏', allergyStatus: 'none-known' },
        { id: 'al_beta', title: '青霉素 / 头孢过敏', allergyStatus: 'reported', allergies: ['青霉素类', '头孢类'] },
        { id: 'al_other', title: '其他药物 / 食物过敏', allergyStatus: 'reported', allergies: ['其他药物/食物'] },
        { id: 'al_unsure', title: '不太清楚', findingLabel: '药物过敏核实', findingValue: '患者暂不确定药物过敏史' },
      ],
      redFlags,
    })
  }
  return completeRuleTurn(subject)
}

export function buildSmartRuleAgentTurn(
  context: PrevisitIntakeContext,
  input: PrevisitAgentTurnInput,
  clinicalContext?: PrevisitClinicalContextSnapshot,
): PrevisitAssistResponse {
  const subject = input.respondent === 'family' ? '患者' : '您'
  const redFlags: string[] = []
  const activePacks = clinicalContext?.activePacks ?? []
  const metabolicPacks = activePacks.filter(
    pack => pack.specialty === 'endocrinology'
      || pack.questionnaireItems.some(item => item.code.includes('hypoglycemia') || item.code.includes('heart-failure')),
  )
  const cardioPacks = activePacks.filter(pack => pack.specialty === 'cardiology')
  const hasMetabolicPack = metabolicPacks.length > 0
  const hasCardioPack = cardioPacks.length > 0
  const hasPriorVisits = clinicalContext?.hasPriorVisits === true

  const combinedUserText = [
    input.freeNote ?? '',
    input.latestUserMessage,
    ...input.transcript.filter(entry => entry.role === 'user').map(entry => entry.text),
  ].join(' ')
  const assistantText = input.transcript
    .filter(entry => entry.role === 'assistant')
    .map(entry => entry.text)
    .join(' ')

  const hasFinding = (fragment: string) => input.agentFindings.some(item => item.label.includes(fragment))
  const askedText = (marker: string) => assistantText.includes(marker)

  const hasDuration = Boolean(input.duration)
    || /(?:几小时|半天|\d+\s*(?:小时|分钟|天|周|个?月)|昨天|前天|今天刚|上周|持续.{0,6}(?:天|周|月|年)|发作.{0,6}(?:天|周|月|年)|超过\s*1\s*个月)/u.test(combinedUserText)
  const hasTimingOrTrigger = Boolean(input.timing) || hasFinding('诱因') || hasFinding('规律')
  const preMedDone = Boolean(input.preVisitMedication)
    || hasFinding('诊前')
    || askedText('自己先吃过药')
    || askedText('滴耳液、感冒药')
    || askedText('吃过胃药')
    || askedText('吃过退烧药')
    || askedText('吃降压或降脂药')
    || askedText('吃降糖药、降压药')
    || askedText('吃过什么药吗')
  const chronicDone = input.chronicStatus !== 'unanswered' || askedText('平时有没有高血压、糖尿病、高血脂')
  const allergyDone = input.allergyStatus !== 'unanswered' || askedText('其他药物／食物有过敏吗')
  const hasExplicitAbdomenRegion = /(?:右上腹|左上腹|右下腹|左下腹|上腹正中|下腹正中|肚脐周围|脐周|心窝|阑尾区)/u.test(combinedUserText)
  const hasExplicitChestRegion = /(?:胸骨后|心前区|左侧胸口|右侧胸口)/u.test(combinedUserText)

  // 1. Interjection / terminology question: answer gently in plain language and keep active quick replies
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

  // 2. Hard ceiling at turn >= MAX_AGENT_TURNS (8)
  if (input.turnNumber >= MAX_AGENT_TURNS) {
    return completeRuleTurn(subject)
  }

  const { intent, hasDiarrheaOrStool, hasFever } = detectSymptomIntent(context, input)

  // ── Route 0: Active Metabolic / Endocrinology Disease Pack ──
  if (hasMetabolicPack && intent !== 'chest_pain' && intent !== 'abdominal_gi') {
    if (!hasDuration && !askedText('持续多久了，平时什么时候')) {
      return buildQuickChoiceTurn({
        id: 'metabolic_duration',
        title: '病程与规律',
        assistantMessage: `收到，候诊时我陪${subject}分几步把代谢近况、伴随变化和用药过敏底线理清楚，帮医生接诊更快进入重点。先了解下时间线：这些变化大约持续多久了，平时什么时候最明显？有化验单也可拍照上传：`,
        clinicalFocus: '起病与病程',
        options: [
          { id: 'met_d_3d', title: '1～3 天', duration: '2 ~ 3 天' },
          { id: 'met_d_2w', title: '1～2 周', duration: '1 周以上' },
          { id: 'met_d_1m', title: '1 个月以上', duration: '1 个月以上' },
          { id: 'met_d_check', title: '体检新发现', duration: '体检新发现', findingLabel: '发现方式', findingValue: '近期体检或化验发现' },
        ],
        redFlags,
      })
    }
    if (!hasFinding('专病核对') && !askedText('有没有这几项变化')) {
      const packOptions = collectPackOptions(metabolicPacks, 2)
      return buildQuickChoiceTurn({
        id: 'metabolic_pack_check',
        title: '近期代谢核心线索',
        assistantMessage: hasPriorVisits
          ? `时间清楚了。结合${subject}平时复诊关注重点，下面几项也是医生格外留意的线索（比如晚上出冷汗心慌或躺下憋气），近期有没有这几项变化？`
          : `时间清楚了。接下来对照几项常见信号（比如空腹心慌冷汗、夜尿多或口渴体重变动），能帮医生快速了解代谢控制情况，近期有没有这几项变化？`,
        clinicalFocus: '慢病代谢核对',
        options: [
          ...packOptions,
          { id: 'met_thirst', title: '口渴多饮 / 体重变化', findingLabel: '专病核对', findingValue: '近期明显口渴多饮、夜尿增多或体重波动' },
        ],
        denyLabel: '都没有',
        deniedSummary: hasPriorVisits
          ? '夜间出冷汗心慌、平躺喘憋及口渴体重波动'
          : '空腹心慌冷汗、夜尿增多及口渴体重波动',
        redFlags,
      })
    }
    if (!hasFinding('代谢伴随') && !askedText('手脚发麻')) {
      return buildQuickChoiceTurn({
        id: 'metabolic_assoc',
        title: '常见伴随表现',
        assistantMessage: `明白了，这部分症状差异很大，再帮${subject}核对几个常见细微信号（接下来就会进入用药和过敏史收尾）：平时有没有偶发头晕心慌、手脚发麻刺痛，或者看东西发糊？`,
        clinicalFocus: '伴随线索核对',
        options: [
          { id: 'met_dizzy', title: '偶尔头晕 / 心慌', findingLabel: '代谢伴随', findingValue: '偶有头晕或心慌' },
          { id: 'met_numb', title: '手脚发麻 / 刺痛', findingLabel: '代谢伴随', findingValue: '手脚发麻或针刺感' },
          { id: 'met_blur', title: '看东西发糊', findingLabel: '代谢伴随', findingValue: '视物模糊或眼底不适感' },
        ],
        denyLabel: '都没有',
        deniedSummary: '头晕心慌、手脚麻木及视物模糊',
        redFlags,
      })
    }
    return buildSafetyTailTurn({
      subject,
      assistantText,
      hasFinding,
      preMedDone,
      chronicDone,
      allergyDone,
      redFlags,
      medQuestion: `接下来进入最后两步「用药与安全底线」核对。平时有没有在规律吃降糖药、降压药或阿司匹林，最近按时吃着吗？记不清药名可直接拍药盒照片上传：`,
      medOptions: [
        { id: 'met_pm_none', title: '未自行用药', preVisitMedication: '未自行服药' },
        { id: 'met_pm_reg', title: '规律服降糖/降压药', preVisitMedication: '已按时规律服降糖/降压药' },
        { id: 'met_pm_ins', title: '使用胰岛素', preVisitMedication: '规律使用胰岛素' },
        { id: 'met_pm_skip', title: '偶尔漏服或未带药', preVisitMedication: '偶有漏服或近期调整过用药' },
      ],
    })
  }

  // ── Route A: Chronic Revisit (4 Focused Conversational Turns) ──
  if (intent === 'revisit') {
    if (!hasFinding('服药规律性') && !askedText('按时规律吗')) {
      return buildQuickChoiceTurn({
        id: 'revisit_adherence',
        title: '近期服药规律性',
        assistantMessage: `收到，看${subject}是来复诊的，我分 4 步陪${subject}理清服药规律、今天主要诉求、近况变化和过敏底线，帮医生接诊更省时间。先核对第一项：这段时间平时的药都吃得按时规律吗？药盒有带也能拍一张上传：`,
        clinicalFocus: '服药规律性核对',
        options: [
          { id: 'rv_adh_0', title: '每天按时规律服药', revisitAdherence: '每天按时规律服药', findingLabel: '服药规律性', findingValue: '每天按时规律服药' },
          { id: 'rv_adh_1', title: '偶尔漏服 1～2 次', revisitAdherence: '偶尔漏服 1 ~ 2 次', findingLabel: '服药规律性', findingValue: '偶尔漏服 1 ~ 2 次' },
          { id: 'rv_adh_2', title: '已自行减量或停药', revisitAdherence: '已自行减量或停药', findingLabel: '服药规律性', findingValue: '已自行减量或停药' },
          { id: 'rv_adh_3', title: '药吃完了 / 没吃药', revisitAdherence: '近期未服药', findingLabel: '服药规律性', findingValue: '药已吃完或近期未服药' },
        ],
        redFlags,
      })
    }
    if (!hasFinding('复诊诉求') && !askedText('重点处理哪件事')) {
      return buildQuickChoiceTurn({
        id: 'revisit_needs',
        title: '本次复诊主要诉求',
        assistantMessage: `服药情况记下了，接诊前确认好今天主要想解决的事，能帮医生很快把握沟通重点。请问这次过来复诊，主要想让医生帮${subject}重点处理哪件事？`,
        clinicalFocus: '复诊诉求确认',
        options: [
          { id: 'rv_need_0', title: '继续开原处方药', revisitNeeds: ['继续开原处方药'], findingLabel: '复诊诉求', findingValue: '继续开原处方药' },
          { id: 'rv_need_1', title: '看化验 / 检查结果', revisitNeeds: ['看化验 / 检查结果'], findingLabel: '复诊诉求', findingValue: '看化验 / 检查结果' },
          { id: 'rv_need_2', title: '需要调药或改剂量', revisitNeeds: ['调整药物或剂量'], findingLabel: '复诊诉求', findingValue: '调整药物或剂量' },
          { id: 'rv_need_3', title: '顺便看新不适', revisitNeeds: ['咨询新出现的不适'], findingLabel: '复诊诉求', findingValue: '咨询新出现的不适' },
        ],
        redFlags,
      })
    }
    if (!hasFinding('新发表现') && !askedText('居家量血压')) {
      return buildQuickChoiceTurn({
        id: 'revisit_monitor',
        title: '居家监测与新发症状',
        assistantMessage: `诉求明白了，下一步确认居家指标与新情况（之后再核对过敏史就完成）。最近居家量血压／血糖还稳吗？比如有没有头晕、胸闷喘不上气或吃药后胃里不适等新表现？`,
        clinicalFocus: '复诊近况补充',
        options: [
          { id: 'rv_mon_ok', title: '总体平稳无不适', findingLabel: '新发表现', findingValue: '居家监测平稳，无新发不适' },
          { id: 'rv_mon_high', title: '近期血压 / 血糖偏高', findingLabel: '新发表现', findingValue: '近期血压或血糖波动偏高' },
          { id: 'rv_mon_new', title: '偶有胸闷 / 头晕 / 乏力', findingLabel: '新发表现', findingValue: '新出现胸闷、头晕或乏力' },
        ],
        denyLabel: '都没有',
        deniedSummary: '新发头晕、胸闷气短及服药后胃部不适',
        redFlags,
      })
    }
    if (!allergyDone && !hasFinding('药物过敏')) {
      return buildSafetyTailTurn({
        subject,
        assistantText,
        hasFinding,
        preMedDone: true,
        chronicDone: true,
        allergyDone,
        skipPreMed: true,
        skipChronic: true,
        redFlags,
      })
    }
    return completeRuleTurn(subject, '复诊摘要已就绪', `辛苦啦，复诊服药、今天重点诉求和近况都已经整理好，会提前同步给接诊医生。核对无误后点下方提交即可，诊室见面后也能随时再补充。`)
  }

  // ── Route B: Hypertension / Dyslipidemia ──
  if (intent === 'hypertension') {
    if (!hasFinding('自测最高血压') && !askedText('高压大概在什么范围')) {
      return buildQuickChoiceTurn({
        id: 'bp_range',
        title: '自测血压范围',
        assistantMessage: `收到，血压或血脂偏高不用点人体图。候诊时我陪${subject}分几步理清波动范围、发现时长、伴随表现和用药过敏史，帮医生更快抓重点。先说说最直观的数字：最近在家或外面量到高压大概在什么范围？有体检或化验单也能直接拍给我：`,
        clinicalFocus: '血压指标核对',
        options: [
          { id: 'bp_140', title: '140～159 mmHg', findingLabel: '自测最高血压', findingValue: '140～159 mmHg' },
          { id: 'bp_160', title: '160～179 mmHg', findingLabel: '自测最高血压', findingValue: '160～179 mmHg' },
          { id: 'bp_180', title: '高压 ≥ 180 mmHg', findingLabel: '自测最高血压', findingValue: '高压 ≥ 180 mmHg' },
          { id: 'bp_lipid_only', title: '主要是血脂 / 体检高', findingLabel: '自测最高血压', findingValue: '主要为血脂或体检指标偏高' },
        ],
        redFlags,
      })
    }
    if (!hasDuration && !askedText('大概发现多久了')) {
      return buildQuickChoiceTurn({
        id: 'bp_duration',
        title: '发现时间',
        assistantMessage: `血压范围记下了。区分是新近突然升高还是长期慢性波动，对医生了解${subject}的情况很有帮助。这些指标偏高大概发现多久了，平时经常自己量吗？`,
        clinicalFocus: '病程与监测',
        options: [
          { id: 'bp_d_new', title: '刚发现几天', duration: '2 ~ 3 天' },
          { id: 'bp_d_w', title: '几周到几个月', duration: '1 周以上' },
          { id: 'bp_d_yr', title: '好几年了', duration: '反复发作多年' },
          { id: 'bp_d_chk', title: '今天体检刚查出', duration: '刚出现（几小时内）' },
        ],
        redFlags,
      })
    }
    if (!hasFinding('血压伴随') && !hasFinding('专病核对') && !askedText('近亲较年轻时得过心血管病')) {
      const packFam = hasCardioPack
        ? collectPackOptions(cardioPacks, 2).find(opt => opt.packCode === 'family-history-premature-cad')
        : undefined
      return buildQuickChoiceTurn({
        id: 'bp_companions',
        title: '伴随症状与家族史',
        assistantMessage: `明白了。接下来核对几个关键伴随信号（比如晨起头胀、视物发糊或爬楼胸闷）和家族线索，之后再确认用药就快完成了：这段时间有没有伴随头痛视物模糊、胸闷气短，或者家里近亲较年轻时得过心血管病？`,
        clinicalFocus: '血压伴随症状排查',
        options: [
          { id: 'bp_head', title: '头痛 / 看东西模糊', findingLabel: '血压伴随', findingValue: '剧烈头痛或视物模糊' },
          { id: 'bp_chest', title: '胸闷 / 喘不上气', findingLabel: '血压伴随', findingValue: '胸闷、胸痛或活动后气短' },
          packFam ?? { id: 'bp_dizzy', title: '偶尔头胀 / 轻度头晕', findingLabel: '血压伴随', findingValue: '偶有头胀或轻度头晕' },
        ],
        denyLabel: '都没有',
        deniedSummary: '头痛、视物模糊、胸闷气短及早发心血管病家族史',
        redFlags,
      })
    }
    return buildSafetyTailTurn({
      subject,
      assistantText,
      hasFinding,
      preMedDone,
      chronicDone,
      allergyDone,
      redFlags,
      medQuestion: `症状与家族线索都记下了，接下来进入最后「用药与安全底线」核对。现在有在规律吃降压或降脂药吗？记不清药名或剂量，可以直接拍药盒照片上传：`,
      medOptions: [
        { id: 'bp_pm_none', title: '还没开始吃药', preVisitMedication: '未自行服药' },
        { id: 'bp_pm_reg', title: '一直规律吃降压/降脂药', preVisitMedication: '已按时服降压/降脂药' },
        { id: 'bp_pm_skip', title: '最近吃药不太规律', preVisitMedication: '降压/降脂药服药不规律' },
        { id: 'bp_pm_asp', title: '近 7 天吃过阿司匹林', packCode: 'aspirin-used-last-7-days', preVisitMedication: '近 7 天服用过阿司匹林' },
      ],
    })
  }

  // ── Route C: Chest Pain / Cardio Discomfort ──
  if (intent === 'chest_pain') {
    const askedBodyAtlas = input.askedWidgetKinds.includes('body_atlas')
    if (!askedBodyAtlas && !hasExplicitChestRegion && input.selectedBodyParts.length === 0 && !hasFinding('不适部位') && !askedText('图上轻轻点')) {
      return {
        mode: 'turn',
        source: 'rules',
        action: 'ask',
        assistantMessage: `明白，胸口不舒服先别着急。候诊时我分几步帮${subject}理清位置、持续时长、诱发规律、伴随表现和用药过敏史，方便医生接诊更快抓重点。先在下面正面人体图上轻轻点出最明显的位置；如果有往左肩、左臂或后背牵扯，也一并点选后按「选好了」：`,
        clinicalFocus: '胸痛部位定位',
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
    if (!hasDuration && !askedText('大概持续几天了')) {
      const selectedLabels = resolvePrevisitBodyPartLabels(input.selectedBodyParts)
      const locationAck = selectedLabels.length > 0
        ? `已帮${subject}标好部位（${selectedLabels.join('、')}）`
        : `明白了，大致部位我先记下了`
      return buildQuickChoiceTurn({
        id: 'chest_duration',
        title: '持续时长',
        assistantMessage: `${locationAck}。记清这次起病有多久，能帮医生很快区分是刚发生的急症还是反复发作的老问题。这次胸口不舒服从什么时候开始的，大概持续几天了？`,
        clinicalFocus: '起病与病程',
        options: [
          { id: 'ch_dur_now', title: '今天刚出现', duration: '刚出现（几小时内）' },
          { id: 'ch_dur_3d', title: '持续 2～3 天', duration: '2 ~ 3 天' },
          { id: 'ch_dur_2w', title: '1～2 周反复', duration: '1 周以上' },
          { id: 'ch_dur_yr', title: '反复好多月了', duration: '反复发作多年' },
        ],
        redFlags,
      })
    }
    if (!hasTimingOrTrigger && !hasFinding('性质与诱因') && !askedText('更容易发作或加重')) {
      return buildQuickChoiceTurn({
        id: 'chest_trigger',
        title: '诱发规律与性质',
        assistantMessage: `时间线记清了。不用背专业词，可以试着对比回忆平时哪种场景更容易发作或加重：比如快走爬楼时像压着东西一样发紧、歇会儿缓过来，还是静坐夜里也闷痛，或者像针扎一下几秒就过去？`,
        clinicalFocus: '诱因与疼痛性质',
        options: [
          { id: 'ch_trg_exert', title: '快走 / 爬楼诱发', timing: '活动/走路后加重', findingLabel: '性质与诱因', findingValue: '快走、爬楼或劳累时诱发，休息几分钟缓解' },
          { id: 'ch_trg_rest', title: '静息 / 夜间也痛', timing: '夜间/平躺加重', findingLabel: '性质与诱因', findingValue: '静息或夜间亦可发作' },
          { id: 'ch_trg_press', title: '深吸气 / 一按就痛', timing: '无明显规律', findingLabel: '性质与诱因', findingValue: '深吸气或按压胸壁时更明显' },
          { id: 'ch_trg_sec', title: '几秒针扎样刺痛', timing: '无明显规律', findingLabel: '性质与诱因', findingValue: '短暂阵发数秒针扎样刺痛' },
        ],
        redFlags,
      })
    }
    if (!hasFinding('关键伴随') && !hasFinding('专病核对') && !hasFinding('家族史') && !askedText('出冷汗、气短')) {
      const packOptions = hasCardioPack
        ? collectPackOptions(cardioPacks, 3).filter(
            opt => opt.packCode === 'aspirin-used-last-7-days' || opt.packCode === 'family-history-premature-cad',
          )
        : [{ id: 'ch_fam', packCode: 'family-history-premature-cad', familyHistory: true, title: '亲属早发冠心病', findingLabel: '家族史线索', findingValue: '直系亲属较年轻时得过冠心病/心梗' }]
      return buildQuickChoiceTurn({
        id: 'chest_companions',
        title: '伴随症状与专病核对',
        assistantMessage: `发作规律明白了，症状这块只差最后一步伴随信号核对。发作时有没有伴随出冷汗、气短喘不上气、恶心或眼前发黑？${hasCardioPack ? '另外也顺手确认：最近有没有吃过阿司匹林，或亲属较年轻时得过心脏病？' : ''}`,
        clinicalFocus: '伴随与专病线索',
        options: [
          { id: 'ch_co_sweat', title: '伴大汗 / 恶心', findingLabel: '关键伴随', findingValue: '伴大汗淋漓或恶心' },
          { id: 'ch_co_dys', title: '伴气短 / 眼前发黑', findingLabel: '关键伴随', findingValue: '伴呼吸困难或眼前发黑' },
          ...packOptions,
        ],
        denyLabel: '都没有',
        deniedSummary: '大汗淋漓、晕厥及呼吸困难',
        redFlags,
      })
    }
    return buildSafetyTailTurn({
      subject,
      assistantText,
      hasFinding,
      preMedDone,
      chronicDone,
      allergyDone,
      redFlags,
      medQuestion: `伴随线索都整理好了，马上进入最后「用药与安全底线」核对。发作时或来之前${subject}自己吃过什么药吗，比如降压药、阿司匹林或救心丸？记不清药名可直接拍药盒上传，省去手打：`,
      medOptions: [
        { id: 'ch_pm_none', title: '未自行用药', preVisitMedication: '未自行服药' },
        { id: 'ch_pm_reg', title: '规律服降压/降脂药', preVisitMedication: '已按时服降压/降脂药' },
        { id: 'ch_pm_asp', title: '近 7 天吃过阿司匹林', packCode: 'aspirin-used-last-7-days', preVisitMedication: '近 7 天服用过阿司匹林' },
        { id: 'ch_pm_ntg', title: '含过缓解胸痛的药', preVisitMedication: '发作时自行含服缓解类药物' },
      ],
    })
  }

  // ── Route D: Abdominal / GI ──
  if (intent === 'abdominal_gi') {
    if (!hasExplicitAbdomenRegion && input.selectedBodyParts.length === 0 && !hasFinding('不适部位') && !askedText('肚子哪个位置')) {
      return buildQuickChoiceTurn({
        id: 'abdomen_loc',
        title: '腹部不适位置',
        assistantMessage: `收到，肚子不舒服先别着急。腹部不同区域对应的情况差别很大，候诊时我陪${subject}理清位置、饮食规律、大便与伴随变化和用药过敏史，帮医生更快找准方向。先确认位置：请问${subject}主要是肚子哪个位置最明显？`,
        clinicalFocus: '腹部位置定位',
        options: [
          { id: 'abd_epi', title: '上腹 / 胃心窝', bodyParts: ['epigastric'], findingLabel: '不适部位', findingValue: '上腹正中 / 胃心窝' },
          { id: 'abd_ruq', title: '右上腹', bodyParts: ['ruq'], findingLabel: '不适部位', findingValue: '右上腹' },
          { id: 'abd_rlq', title: '右下腹 / 脐周', bodyParts: ['rlq', 'umbilical'], findingLabel: '不适部位', findingValue: '右下腹或肚脐周围' },
          { id: 'abd_unsure', title: '整片都胀痛说不清', bodyPartUnsure: true, findingLabel: '不适部位', findingValue: '全腹或位置不太固定' },
        ],
        redFlags,
      })
    }
    if (hasDiarrheaOrStool && !hasFinding('大便性状') && !askedText('大便大概是什么颜色')) {
      return buildQuickChoiceTurn({
        id: 'stool_char',
        title: '大便颜色与性状',
        assistantMessage: `消化问题里大便变化是很关键的线索。不用不好意思形容，请问这两天大便大概是什么颜色和性状的，比如稀糊水样、明显发黑还是带鲜血？`,
        clinicalFocus: '大便性状核对',
        options: [
          { id: 'st_loose', title: '黄褐色稀糊 / 水样便', findingLabel: '大便性状', findingValue: '黄褐色稀糊或水样便' },
          { id: 'st_black', title: '柏油样黑便', findingLabel: '大便性状', findingValue: '发黑发亮柏油样便' },
          { id: 'st_blood', title: '带鲜血 / 黏液脓血', findingLabel: '大便性状', findingValue: '带鲜血或黏液脓血便' },
          { id: 'st_pale', title: '陶土色 / 明显发白', findingLabel: '大便性状', findingValue: '陶土色或明显发白便' },
        ],
        denyLabel: '大便正常',
        deniedSummary: '黑便、血便及明显腹泻',
        redFlags,
      })
    }
    if ((!hasDuration || !hasTimingOrTrigger) && !hasFinding('进食规律') && !askedText('空腹明显还是饭后')) {
      return buildQuickChoiceTurn({
        id: 'gi_duration',
        title: '病程与饮食规律',
        assistantMessage: `位置或大便情况先记下了。很多胃肠不适跟作息饮食关系紧密，请回忆一下大概不舒服多久了，平时是空腹明显还是饭后／吃油腻后更容易加重？`,
        clinicalFocus: '起病与进食规律',
        options: [
          { id: 'gi_d_now', title: '半天～1 天急性起病', duration: '半天 ~ 1 天', findingLabel: '进食规律', findingValue: '急性起病，半天至 1 天' },
          { id: 'gi_d_fast', title: '2～3 天，空腹明显', duration: '2 ~ 3 天', timing: '空腹时更明显', findingLabel: '进食规律', findingValue: '空腹时症状更明显' },
          { id: 'gi_d_fat', title: '2～3 天，饭后 / 油腻重', duration: '2 ~ 3 天', timing: '吃油腻/饭后加重', findingLabel: '进食规律', findingValue: '进食或油腻后加重' },
          { id: 'gi_d_chr', title: '超过 1 周反复', duration: '1 周以上', timing: '无明显规律', findingLabel: '进食规律', findingValue: '持续 1 周以上反复发作' },
        ],
        redFlags,
      })
    }
    if (!hasFinding('消化伴随') && !askedText('反酸烧心、发热')) {
      return buildQuickChoiceTurn({
        id: 'gi_companions',
        title: '消化道伴随情况',
        assistantMessage: `饮食规律明白了，接下来核对几个关键伴随表现（之后就进入用药和过敏史收尾）。除了刚才说的，有没有伴随反酸烧心、发热寒战、呕血黑便或走路震痛？`,
        clinicalFocus: '消化道伴随线索',
        options: [
          { id: 'gi_co_acid', title: '反酸烧心 / 恶心呕吐', findingLabel: '消化伴随', findingValue: '伴反酸烧心或恶心呕吐' },
          { id: 'gi_co_walk', title: '走路震痛 / 转移痛', findingLabel: '消化伴随', findingValue: '走路震痛或脐周痛转移至右下腹' },
          { id: 'gi_co_fev', title: '高热寒战 / 眼黄尿黄', findingLabel: '消化伴随', findingValue: '伴高热寒战、巩膜黄染或尿色加深' },
          { id: 'gi_co_bld', title: '呕吐咖啡样物 / 黑便', findingLabel: '消化伴随', findingValue: '伴呕吐咖啡样物或黑便' },
        ],
        denyLabel: '都没有',
        deniedSummary: '呕血、黑便、高热寒战、黄疸及右下腹转移痛',
        redFlags,
      })
    }
    return buildSafetyTailTurn({
      subject,
      assistantText,
      hasFinding,
      preMedDone,
      chronicDone,
      allergyDone,
      redFlags,
      medQuestion: `伴随线索都梳理清楚了，最后再核对用药和过敏史。来之前${subject}自己吃过胃药、止泻药或止痛药吗？记不清药名可直接拍药盒照片上传，帮医生更好了解经过：`,
      medOptions: [
        { id: 'gi_pm_none', title: '未自行用药', preVisitMedication: '未自行服药' },
        { id: 'gi_pm_med', title: '吃过胃药 / 止痛药', preVisitMedication: '吃过止痛/胃药' },
        { id: 'gi_pm_anti', title: '吃过止泻 / 消炎药', preVisitMedication: '吃过止泻或抗感染药物' },
        { id: 'gi_pm_reg', title: '平时规律服其他药', preVisitMedication: '规律服其他慢性病药物' },
      ],
    })
  }

  // ── Route E: Fever / Cough / Respiratory ──
  if (intent === 'fever_resp') {
    if (hasFever && !hasFinding('最高体温') && !/\b3[5-9](?:\.\d)?|4[0-2](?:\.\d)?\s*(?:度|℃)/u.test(combinedUserText) && !askedText('最高体温是多少度')) {
      return buildQuickChoiceTurn({
        id: 'resp_temp',
        title: '最高体温范围',
        assistantMessage: `明白，发热或呼吸道不适先别着急。候诊时我分几步陪${subject}理清体温、持续天数、痰液和伴随表现，以及用药过敏史，帮医生接诊抓重点。发烧大概量到最高体温是多少度？`,
        clinicalFocus: '最高体温记录',
        options: [
          { id: 'tmp_low', title: '低热 37.3～38℃', findingLabel: '最高体温', findingValue: '37.3～38.0 ℃' },
          { id: 'tmp_mid', title: '中等热 38.1～39℃', findingLabel: '最高体温', findingValue: '38.1～39.0 ℃' },
          { id: 'tmp_high', title: '高热 39.1℃ 以上', findingLabel: '最高体温', findingValue: '> 39.1 ℃' },
          { id: 'tmp_unm', title: '还没量体温', findingLabel: '最高体温', findingValue: '尚未测量体温（自觉发热）' },
        ],
        redFlags,
      })
    }
    if (!hasDuration && !askedText('发热或咳嗽持续几天了')) {
      return buildQuickChoiceTurn({
        id: 'resp_duration',
        title: '持续天数',
        assistantMessage: `了解了。病程长短和一天里的波动对医生当面了解情况很关键，请问这次发热或咳嗽持续几天了，一般早晚或夜里哪个时段更重？`,
        clinicalFocus: '起病与病程',
        options: [
          { id: 'rsp_d_2d', title: '1～2 天刚起病', duration: '半天 ~ 1 天' },
          { id: 'rsp_d_5d', title: '持续 3～5 天', duration: '2 ~ 3 天' },
          { id: 'rsp_d_1w', title: '超过 1 周没好', duration: '1 周以上' },
          { id: 'rsp_d_night', title: '夜间 / 晨起咳得重', duration: '2 ~ 3 天', timing: '夜间/平躺加重' },
        ],
        redFlags,
      })
    }
    if (/(?:咳|痰|咯血)/u.test(combinedUserText) && !hasFinding('痰液性状') && !askedText('主要是干咳')) {
      return buildQuickChoiceTurn({
        id: 'sputum_char',
        title: '痰液颜色与性状',
        assistantMessage: `时间规律记下了。咳嗽主要是干咳，还是能咳出痰来？如果能咳痰，可以对照回想平时咳出的痰大概是什么颜色，比如清白稀痰、黄浓痰还是带血丝？`,
        clinicalFocus: '痰液性状核对',
        options: [
          { id: 'sp_clear', title: '清稀白痰 / 泡沫痰', findingLabel: '痰液性状', findingValue: '清稀白痰或泡沫痰' },
          { id: 'sp_yellow', title: '黄痰 / 黄绿浓痰', findingLabel: '痰液性状', findingValue: '黄痰或黄绿浓痰' },
          { id: 'sp_blood', title: '铁锈色 / 痰中带血', findingLabel: '痰液性状', findingValue: '铁锈色痰或痰中带血' },
        ],
        denyLabel: '干咳无痰',
        deniedSummary: '黄脓痰及咯血',
        redFlags,
      })
    }
    if (!hasFinding('呼吸伴随') && !askedText('也呼吸费力')) {
      return buildQuickChoiceTurn({
        id: 'resp_companions',
        title: '呼吸与全身伴随症状',
        assistantMessage: `明白，接着核对最后一个呼吸全身线索（之后进入用药和过敏史收尾）：近期有没有伴随咽痛流涕、浑身酸痛、吸气胸痛，或者安静坐着也呼吸费力？`,
        clinicalFocus: '呼吸伴随线索',
        options: [
          { id: 'rsp_co_dys', title: '坐着也喘不上气', findingLabel: '呼吸伴随', findingValue: '静息状态下明显气短呼吸费力' },
          { id: 'rsp_co_pain', title: '吸气时胸口刺痛', findingLabel: '呼吸伴随', findingValue: '深吸气或咳嗽时胸痛' },
          { id: 'rsp_co_ache', title: '咽痛 / 浑身酸痛', findingLabel: '呼吸伴随', findingValue: '伴咽痛、鼻塞或全身肌肉酸痛' },
        ],
        denyLabel: '都没有',
        deniedSummary: '咽痛流涕、浑身酸痛、吸气胸痛及静息呼吸费力',
        redFlags,
      })
    }
    return buildSafetyTailTurn({
      subject,
      assistantText,
      hasFinding,
      preMedDone,
      chronicDone,
      allergyDone,
      redFlags,
      medQuestion: `症状规律都理清啦，接下来核对用药和过敏史。来之前${subject}自己吃过退烧药、感冒药或消炎药吗？药名记不全可直接拍药盒照片上传，退热数值也能顺手补上：`,
      medOptions: [
        { id: 'rsp_pm_none', title: '未自行用药', preVisitMedication: '未自行服药' },
        { id: 'rsp_pm_cold', title: '吃过退烧 / 感冒药', preVisitMedication: '吃过退烧/感冒药' },
        { id: 'rsp_pm_abx', title: '吃过止咳 / 消炎药', preVisitMedication: '自行服用过止咳或抗菌药物' },
        { id: 'rsp_pm_reg', title: '平时规律服慢病药', preVisitMedication: '规律服其他慢性病药物' },
      ],
    })
  }

  // ── Route F: Dizziness / Palpitation / Syncope ──
  if (intent === 'neuro_dizziness') {
    if (!hasFinding('头晕心慌特点') && !askedText('天旋地转、昏沉')) {
      return buildQuickChoiceTurn({
        id: 'neuro_character',
        title: '不适具体表现',
        assistantMessage: `收到，头晕心慌先别着急。生活中说的“晕”常是几种截然不同的感受，候诊时我陪${subject}理清具体表现、持续时长、伴随情况和用药过敏史。用大白话来说，更接近哪种感觉：像屋子在转一样天旋地转、昏沉发黑，还是心慌心跳乱？`,
        clinicalFocus: '症状性质区分',
        options: [
          { id: 'nr_ch_vert', title: '天旋地转像屋子转', findingLabel: '头晕心慌特点', findingValue: '天旋地转样眩晕' },
          { id: 'nr_ch_dim', title: '起身发黑 / 头重昏沉', findingLabel: '头晕心慌特点', findingValue: '起身黑矇或头昏沉感' },
          { id: 'nr_ch_palp', title: '心慌 / 心跳漏跳', findingLabel: '头晕心慌特点', findingValue: '心慌、心悸或早搏感' },
          { id: 'nr_ch_ha', title: '一侧头痛 / 一跳一跳痛', findingLabel: '头晕心慌特点', findingValue: '单侧或搏动性头痛' },
        ],
        redFlags,
      })
    }
    if (!hasDuration && !askedText('持续多久了，每次')) {
      return buildQuickChoiceTurn({
        id: 'neuro_duration',
        title: '持续时间与频率',
        assistantMessage: `感受区分开了很关键，能帮医生很快把握方向。请回忆一下，这种感觉持续多久了，每次发作是翻身起身几秒钟缓过来，还是整天持续昏沉？`,
        clinicalFocus: '病程与发作特点',
        options: [
          { id: 'nr_d_hrs', title: '今天几小时刚出现', duration: '刚出现（几小时内）' },
          { id: 'nr_d_3d', title: '2～3 天阵发', duration: '2 ~ 3 天' },
          { id: 'nr_d_1w', title: '1 周以上反复', duration: '1 周以上' },
          { id: 'nr_d_turn', title: '翻身 / 起身几秒钟', duration: '2 ~ 3 天', timing: '夜间/平躺加重', findingLabel: '诱发与体位', findingValue: '转头、翻身或起身诱发数秒至数分钟' },
        ],
        redFlags,
      })
    }
    if (!hasFinding('神经心血管伴随') && !askedText('晕倒过、手脚麻木')) {
      return buildQuickChoiceTurn({
        id: 'neuro_redflags',
        title: '伴随情况排查',
        assistantMessage: `时间规律记下了，接下来核对几项最受医生关注的伴随表现（之后就进入用药和过敏史收尾）。发作时有没有真的晕倒过、手脚麻木无力，或者伴随胸闷大汗、恶心？`,
        clinicalFocus: '神经心血管线索',
        options: [
          { id: 'nr_co_naus', title: '伴恶心想吐 / 出虚汗', findingLabel: '神经心血管伴随', findingValue: '伴恶心呕吐或出汗' },
          { id: 'nr_co_sync', title: '真的晕倒 / 失去意识', findingLabel: '神经心血管伴随', findingValue: '曾发生晕厥或短暂意识丧失' },
          { id: 'nr_co_strk', title: '单侧麻木无力 / 含糊', findingLabel: '神经心血管伴随', findingValue: '伴单侧肢体麻木无力或言语含糊' },
          { id: 'nr_co_ch', title: '同时伴胸闷 / 喘憋', findingLabel: '神经心血管伴随', findingValue: '伴胸闷、胸痛或呼吸困难' },
        ],
        denyLabel: '都没有',
        deniedSummary: '晕厥、肢体无力、言语含糊及胸痛大汗',
        redFlags,
      })
    }
    return buildSafetyTailTurn({
      subject,
      assistantText,
      hasFinding,
      preMedDone,
      chronicDone,
      allergyDone,
      redFlags,
    })
  }

  // ── Route F2: ENT Ear / Tinnitus / Hearing Loss (Detailed 6–7 Turns) ──
  if (intent === 'ear_hearing') {
    if (!/(?:左耳|右耳|双耳|两耳|两只耳)/u.test(combinedUserText) && !hasFinding('患耳侧别') && !askedText('哪只耳朵')) {
      return buildQuickChoiceTurn({
        id: 'ear_side',
        title: '患耳侧别',
        assistantMessage: `收到，耳朵不舒服先别着急。候诊时我陪${subject}用几句话理清患耳侧别、起病节奏、声音波动特点、日常诱因以及用药过敏史，帮耳科医生一接诊就抓到关键。先帮医生确认最基础的一步：是哪只耳朵不舒服，还是两边都有？`,
        clinicalFocus: '患耳侧别确认',
        options: [
          { id: 'ear_left', title: '左耳', findingLabel: '患耳侧别', findingValue: '左耳' },
          { id: 'ear_right', title: '右耳', findingLabel: '患耳侧别', findingValue: '右耳' },
          { id: 'ear_both', title: '双耳都有', findingLabel: '患耳侧别', findingValue: '双耳' },
          { id: 'ear_unsure', title: '说不清哪边', findingLabel: '患耳侧别', findingValue: '患者自述侧别不太确定' },
        ],
        redFlags,
      })
    }
    if ((!hasDuration || !hasFinding('起病方式')) && !askedText('怎么起来的')) {
      return buildQuickChoiceTurn({
        id: 'ear_onset_duration',
        title: '起病方式与病程',
        assistantMessage: `侧别清楚了。耳部不适是突然一下发生还是慢慢拖出来的，对医生了解起病节奏很关键。请问这次持续大概多久了，怎么起来的（是突然一觉醒来就这样，还是慢慢加重的）？`,
        clinicalFocus: '耳部起病与病程',
        options: [
          { id: 'ear_sud_3d', title: '突然出现（1～3天）', duration: '2 ~ 3 天', findingLabel: '起病方式', findingValue: '突然出现（一觉醒来或某一刻）' },
          { id: 'ear_grad_w', title: '慢慢加重（1～2周）', duration: '1 周以上', findingLabel: '起病方式', findingValue: '慢慢加重' },
          { id: 'ear_fluc_m', title: '时好时坏（1月以上）', duration: '反复发作多年', findingLabel: '起病方式', findingValue: '时好时坏' },
          { id: 'ear_today', title: '今天几小时刚出现', duration: '刚出现（几小时内）', findingLabel: '起病方式', findingValue: '突然出现（几小时内）' },
        ],
        redFlags,
      })
    }
    if (!hasFinding('耳部症状性质') && !askedText('哪种声音或表现')) {
      return buildQuickChoiceTurn({
        id: 'ear_character',
        title: '声音性质与听力变化',
        assistantMessage: `起病时间记下来了。不用找专业词，可以用日常声音来形容：主要是哪种声音或表现（像机器嗡嗡／蝉鸣、跟心跳节奏一起响、听力忽好忽坏，还是像蒙了一层膜发堵）？`,
        clinicalFocus: '耳鸣性质与听力波动',
        options: [
          { id: 'ear_tone_buzz', title: '持续嗡嗡 / 蝉鸣声', findingLabel: '耳部症状性质', findingValue: '持续嗡嗡声或蝉鸣声' },
          { id: 'ear_tone_pulse', title: '跟心跳节奏一起响', findingLabel: '耳部症状性质', findingValue: '与心跳同步的搏动性耳鸣' },
          { id: 'ear_tone_fluc', title: '听力下降 / 时好时坏', findingLabel: '耳部症状性质', findingValue: '听力明显减退或时好时坏' },
          { id: 'ear_tone_full', title: '只觉得耳闷发堵', findingLabel: '耳部症状性质', findingValue: '耳闷发堵感像隔了一层膜' },
        ],
        redFlags,
      })
    }
    if (!hasFinding('耳部伴随') && !askedText('天旋地转、耳痛流脓')) {
      return buildQuickChoiceTurn({
        id: 'ear_companions',
        title: '耳部伴随症状与诱因',
        assistantMessage: `声音表现明白了，再核对几项常见的伴随症状和生活诱因（马上就会进入用药和过敏史收尾）：有没有伴随天旋地转、耳痛流脓或近期感冒鼻塞，或者在噪声、熬夜劳累与睡眠情绪波动后出现？`,
        clinicalFocus: '耳部伴随线索',
        options: [
          { id: 'ear_co_vert', title: '天旋地转 / 站不稳', findingLabel: '耳部伴随', findingValue: '伴眩晕或站立不稳' },
          { id: 'ear_co_pain', title: '耳痛或流脓流水', findingLabel: '耳部伴随', findingValue: '伴耳痛或耳道流脓流水' },
          { id: 'ear_co_uri', title: '近期感冒或鼻塞', findingLabel: '耳部伴随', findingValue: '近期有感冒或鼻塞症状' },
          { id: 'ear_co_noise', title: '噪声 / 熬夜劳累后', findingLabel: '耳部伴随', findingValue: '噪声、气压变化或熬夜劳累后出现' },
        ],
        denyLabel: '都没有',
        deniedSummary: '眩晕或站不稳、耳痛流脓、近期感冒鼻塞及噪声熬夜睡眠情绪诱因',
        redFlags,
      })
    }
    return buildSafetyTailTurn({
      subject,
      assistantText,
      hasFinding,
      preMedDone,
      chronicDone,
      allergyDone,
      redFlags,
      medQuestion: `耳部表现和诱因都理清楚啦，现在进入用药、既往耳病与过敏史收尾核对。来之前用过滴耳液、感冒药、消炎药或阿司匹林吗？记不清药名或做过听力检查，可直接拍药盒或检查单上传：`,
      medOptions: [
        { id: 'ear_pm_none', title: '未用过药、无耳病史', preVisitMedication: '未自行服药', findingLabel: '诊前与耳病史', findingValue: '未用相关药物，无明确既往耳病史' },
        { id: 'ear_pm_drop', title: '用过滴耳 / 感冒药', preVisitMedication: '用过滴耳液或感冒药', findingLabel: '诊前与耳病史', findingValue: '用过滴耳液或感冒药' },
        { id: 'ear_pm_oto', title: '用过止痛 / 抗生素药', preVisitMedication: '近期用过止痛药或抗生素等药物', findingLabel: '诊前与耳病史', findingValue: '近期用过可能影响听力的药物' },
        { id: 'ear_pm_hist', title: '以前有耳病 / 测过听力', findingLabel: '诊前与耳病史', findingValue: '既往有耳病史或曾测过听力' },
      ],
    })
  }

  // ── Route G: Localized Back / Joint / Limb / Swelling ──
  if (intent === 'localized_musculo') {
    if (input.selectedBodyParts.length === 0 && !hasFinding('不适部位') && !askedText('身体哪个部位')) {
      return buildQuickChoiceTurn({
        id: 'loc_part',
        title: '不适部位',
        assistantMessage: `收到，局部疼痛或发肿先别着急。候诊时我分几步帮${subject}记清位置与牵扯范围、持续多久、伴随表现以及用药过敏史，帮医生接诊更快找准重点。主要是身体哪个部位不舒服，有没有连带胳膊或腿一起麻痛？`,
        clinicalFocus: '局部部位定位',
        options: [
          { id: 'loc_lumbar', title: '腰背部 / 臀腿后侧', bodyParts: ['lumbar', 'posterior_legs'], findingLabel: '不适部位', findingValue: '腰背部及臀腿后侧' },
          { id: 'loc_neck', title: '颈肩 / 手臂', bodyParts: ['neck', 'right_arm'], findingLabel: '不适部位', findingValue: '颈肩或上肢' },
          { id: 'loc_legs', title: '双下肢 / 脚踝关节', bodyParts: ['legs'], findingLabel: '不适部位', findingValue: '双下肢或踝关节' },
          { id: 'loc_unsure', title: '多个关节 / 说不清', bodyPartUnsure: true, findingLabel: '不适部位', findingValue: '患者自述局部位置不太固定' },
        ],
        redFlags,
      })
    }
    if (!hasDuration && !askedText('大概多久了，活动或受凉')) {
      return buildQuickChoiceTurn({
        id: 'loc_duration',
        title: '持续时长与诱因',
        assistantMessage: `位置明白啦。回想一下这种不舒服大概多久了，活动或受凉后会加重，还是夜里／刚起床那阵更僵硬？`,
        clinicalFocus: '病程与诱因',
        options: [
          { id: 'loc_d_now', title: '扭伤 / 刚痛 1～2 天', duration: '半天 ~ 1 天', findingLabel: '诱发因素', findingValue: '急性外伤或劳损后' },
          { id: 'loc_d_move', title: '1～2 周，活动后重', duration: '1 周以上', timing: '活动/走路后加重' },
          { id: 'loc_d_chr', title: '1 个月以上反复', duration: '反复发作多年' },
          { id: 'loc_d_rest', title: '半夜 / 早上僵硬重', duration: '1 周以上', timing: '夜间/平躺加重' },
        ],
        redFlags,
      })
    }
    if (!hasFinding('局部伴随') && !askedText('麻木无力或明显红肿')) {
      return buildQuickChoiceTurn({
        id: 'loc_redflags',
        title: '局部伴随表现',
        assistantMessage: `病程与规律记清了，接下来核对几个关键伴随情况（之后只要再确认用药和过敏史就完成了）：有没有伴随单侧麻木无力或明显红肿、按压有坑？`,
        clinicalFocus: '伴随表现核对',
        options: [
          { id: 'loc_numb', title: '单侧手脚麻木无力', findingLabel: '局部伴随', findingValue: '伴单侧肢体麻木无力' },
          { id: 'loc_hot', title: '局部红肿发热 / 按压有坑', findingLabel: '局部伴随', findingValue: '局部红肿发热或凹陷性水肿' },
          { id: 'loc_dys', title: '双腿肿伴躺下气短', findingLabel: '局部伴随', findingValue: '双下肢水肿伴平躺喘憋' },
        ],
        denyLabel: '都没有',
        deniedSummary: '单侧肢体麻木无力、局部红肿发热、按压凹陷及双腿肿伴平躺气短',
        redFlags,
      })
    }
    return buildSafetyTailTurn({
      subject,
      assistantText,
      hasFinding,
      preMedDone,
      chronicDone,
      allergyDone,
      redFlags,
    })
  }

  // ── Route H: General / Non-localized (5–6 Detailed Turns) ──
  if (!hasDuration && !askedText('大概持续多久了')) {
    return buildQuickChoiceTurn({
      id: 'gen_duration',
      title: '起病时长',
      assistantMessage: `收到，候诊时我陪${subject}用几步聊清起病时长、日常变化规律、常见全身线索以及用药过敏史，提前整理重点同步给医生。先问问时间：这段不舒服或异常大概持续多久了？有体检或外院资料也能直接拍给我：`,
      clinicalFocus: '起病与病程',
      options: [
        { id: 'gen_d_now', title: '今天刚出现', duration: '刚出现（几小时内）' },
        { id: 'gen_d_3d', title: '2～3 天', duration: '2 ~ 3 天' },
        { id: 'gen_d_2w', title: '1～2 周', duration: '1 周以上' },
        { id: 'gen_d_chr', title: '1 个月以上 / 体检', duration: '反复发作多年', findingLabel: '发现方式', findingValue: '长期反复或体检发现' },
      ],
      redFlags,
    })
  }
  if (!hasFinding('变化规律') && !askedText('平时怎么变动')) {
    return buildQuickChoiceTurn({
      id: 'gen_character',
      title: '变化规律',
      assistantMessage: `时间线记下了。可以回想一下平时怎么变动：比如是突然一下加重，还是活动劳累后、饭后或早晚作息不同时会跟着变化？`,
      clinicalFocus: '发作与变化规律',
      options: [
        { id: 'gen_ch_sud', title: '突然加重，越来越明显', timing: '无明显规律', findingLabel: '病情变化规律', findingValue: '急性起病，逐渐加重' },
        { id: 'gen_ch_act', title: '活动 / 劳累后更明显', timing: '活动/走路后加重', findingLabel: '病情变化规律', findingValue: '劳累或活动后明显' },
        { id: 'gen_ch_eat', title: '跟吃饭 / 睡眠有关', timing: '吃油腻/饭后加重', findingLabel: '病情变化规律', findingValue: '与进食或睡眠作息相关' },
        { id: 'gen_ch_no', title: '一直隐隐约约没规律', timing: '无明显规律', findingLabel: '病情变化规律', findingValue: '持续轻度不适，无明显规律' },
      ],
      redFlags,
    })
  }
  if (!hasFinding('重点线索') && !askedText('近期有没有伴随下面这些变化')) {
    return buildQuickChoiceTurn({
      id: 'gen_clues',
      title: '全身重点线索',
      assistantMessage: `变化规律清楚啦，接着快速核对几个日常容易忽略的全身线索（接下来就是用药与过敏史收尾）。近期有没有伴随下面这些变化，比如口渴多饮、体重下降或持续乏力？`,
      clinicalFocus: '重点线索核对',
      options: [
        { id: 'gen_weight', title: '口渴多饮 / 体重下降', findingLabel: '重点线索', findingValue: '口渴多饮、尿多或体重明显下降' },
        { id: 'gen_fever', title: '低烧 / 盗汗 / 持续乏力', findingLabel: '重点线索', findingValue: '发热、盗汗或持续乏力' },
        { id: 'gen_danger', title: '胸闷 / 晕厥 / 黑便气短', findingLabel: '重点线索', findingValue: '偶有胸痛、晕厥、黑便或呼吸困难' },
      ],
      denyLabel: '都没有',
      deniedSummary: '明显体重变化、高热、胸痛、晕厥、黑便及呼吸困难',
      redFlags,
    })
  }

  return buildSafetyTailTurn({
    subject,
    assistantText,
    hasFinding,
    preMedDone,
    chronicDone,
    allergyDone,
    redFlags,
  })
}
