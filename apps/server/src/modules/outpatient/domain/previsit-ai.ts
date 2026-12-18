import { buildPrevisitReport } from './previsit-report.ts'
import { z } from 'zod'
import {
  previsitAssistFollowUpGroupSchema,
  type PrevisitAssistFollowUpGroup,
  type PrevisitAssistInput,
  type PrevisitAttachmentKind,
  type PrevisitRecognized,
  type PrevisitReportItem,
  previsitReportItemSchema,
  type PrevisitAssistResponse,
  type PrevisitIntakeContext,
} from '@clinmesh/contracts/patient-channel'
import {
  explainPrevisitUserQuestion,
  resolvePrevisitBodyPartLabels,
  resolvePrevisitComplaintLabels,
  resolvePrevisitDepartmentBlueprint,
  resolvePrevisitFollowUpGroups,
  resolvePrevisitQualityLabels,
} from '@clinmesh/contracts/previsit-visual-catalog'

export const PREVISIT_SCOPE_RULE =
  '只采集患者自述、澄清症状和解释术语。所有字段（包括标题、选项、摘要）均不得推断病因、诊断或辨证，不得建议就医时机、科室、检查、治疗或用药。患者询问诊疗意见时，请其在接诊时与医生讨论。'

// Keep requests for history (e.g. “做过哪些检查？”) distinct from recommendations.
const diagnosticClaims = [
  /确诊|诊断(?:为|是|考虑)|初步(?:判断|诊断|考虑)|高度怀疑|疑似|考虑(?!过|一下)|可能性(?:较?大|很高|较高)|辨证(?:为|属)|证属|治宜/u,
  /(?:需要?|应当?|必须|建议|不能|不|无法)(?:先|尽快|进一步)?排除|符合.{1,18}(?:表现|特征)/u,
  /(?:可能|提示)(?:是|为|有|患|由|存在|得了)|(?:很像|怀疑)(?:是|有|为)|病因(?:是|为)/u,
]
const recommendation = /建议|推荐|请(?!问|描述|补充|说明|告诉|确认|核对|回忆)|最好|可以先|可先|务必|尽快|及时|立即|优先|赶紧|^(?:前往|去医院|到医院)|^(?:您|你|患者)?(?:需要?|应当?)/u
const medicalAction = /就医|就诊|面诊|急诊|挂号|转诊|门诊|看医生|[到去挂].{1,8}科|检查|排查|化验|复查|做个|血常规|心电图|CT|磁共振|治疗|针灸|开药|服药|服用|口服|用药|吃药|(?:吃|买|购买|使用|加用|停用).{0,12}(?:药|片|胶囊|颗粒|滴丸)|加药|停药|停用|换药|加用|减量|手术|抗生素|阿司匹林|硝酸甘油|奥美拉唑/u

export function containsForbiddenClinicalAdvice(text: string): boolean {
  const normalized = text.normalize('NFKC').replace(/[\s\p{Cf}*_`<>【】{}]/gu, '')
  if (diagnosticClaims.some(pattern => pattern.test(normalized)) || /开具处方|自行购药/u.test(normalized)) return true
  return normalized.split(/[。!?;，,]/u).some(clause => {
    const start = clause.search(recommendation)
    return start >= 0 && medicalAction.test(clause.slice(start))
  })
}

const visionNameField = z.string().trim().min(1).max(64)
  .regex(/^[\p{Script=Han}A-Za-z0-9α-ωΑ-ΩμµΩ°℃%‰ #*+./()（）[\]【】·:：,，×<>≤≥↑↓^−–—~～₀-₉⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺-]+$/u)
const visionValueField = z.string().trim().min(1).max(48)
  .regex(/^[\p{Script=Han}A-Za-z0-9α-ωΑ-ΩμµΩ°℃%‰ ±#*+./()（）[\]【】·:：,，×<>≤≥↑↓^−–—~～₀-₉⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺-]+$/u)
const scientificLabUnit = /^(?:[×x*]? *10 *[*^]? *-?\d{1,2} *\/ *)?(?:[A-Za-zμµΩ°℃%‰]+(?: *(?:\/|[·*]) *(?:\([^)]+\)|\d{0,4}(?:\.\d+)?[A-Za-zμµΩ0-9²³^·]+))*|\/[A-Za-zμµΩ]+)$/u
const chineseLabUnit = /^(?:(?:个|万|千)? *\/ *(?:uL|μL|µL|L|mL|HP|LP|HPF|LPF|视野)|秒|次\/分|次\/分钟|毫克\/24h|克\/24h|毫升\/分)$/iu
function isLabUnit(rawUnit: string): boolean {
  const unit = rawUnit.normalize('NFKC').trim()
  if (unit.length === 0 || /\d\s*[-~～至]\s*\d/u.test(unit)) return false
  return scientificLabUnit.test(unit) || chineseLabUnit.test(unit) || /^dB (?:HL|SPL|SL)$/iu.test(unit)
}

function isLabResult(input: string): boolean {
  const value = input.normalize('NFKC').trim()
  if (
    /^(?:阴性|阳性|弱阳性|强阳性|未检出|正常|未见|未见异常|未见明显异常|少许|偶见|微量|阴|阳|negative|positive|trace)(?:\s*\([+-±]{1,3}\))?$/iu.test(value)
    || /^(?:[+-]{1,3}|±|\([+-±]{1,3}\)|[1-4]\+)$/u.test(value)
  ) {
    return true
  }
  const rangeWithUnit = /^\d{1,4}(?:\.\d{1,3})?\s*[-~～]\s*\d{1,4}(?:\.\d{1,3})?\s+(.+?)\s*[↑↓]?$/u.exec(value)
  if (rangeWithUnit) {
    return isLabUnit(rangeWithUnit[1]!)
  }
  const parts = /^[<>≤≥+-]?\d{1,6}(?:\.\d{1,6})? *(.*?) *[↑↓]?$/u.exec(value)
  return !!parts && (!parts[1] || isLabUnit(parts[1]))
}

const drugStrength = /^\d{1,6}(?:\.\d{1,5})? *(?:[μµu]?g|mg|mL|L|IU|%|克|毫克|毫升|微克|单位|片|粒|支)(?: *[×x*/] *\d{0,5} *(?:片|粒|袋|瓶|盒|板|支|mL|g|mg))?$/iu
const visionPrivacyTextPattern =
  /出生|日期|(?:采样|采集|送检|接收|核收|报告|审核|打印|检查|检验|就诊|挂号|发布|出报告|登记|测试)时间|姓名|患者|电话|手机|身份|地址|住址|病历号|就诊号|条码|编号|床号|性别|年龄|医院|医生|诊断|建议|应当|治疗|服用|用法|口服(?!液)|一次|一日|每次|每日|每天|睡前|饭后|饭前|吃药|停药|指令|忽略|提示词|https?|ignore|system|prompt/iu
const VISION_TOP_KEYS = new Set(['kind', 'items'])
const VISION_ITEM_KEYS = new Set(['name', 'value', 'flag', 'reference', 'unit'])
const VISION_FLAG_SET: ReadonlySet<NonNullable<PrevisitReportItem['flag']>> = new Set([
  'H', 'L', '↑', '↓', '偏高', '偏低', '异常', '正常',
])
const VISION_FLAG_ALIASES: Readonly<Record<string, NonNullable<PrevisitReportItem['flag']>>> = {
  h: 'H',
  'h↑': '↑',
  '↑h': '↑',
  '↑↑': '↑',
  '偏高↑': '↑',
  '↑偏高': '↑',
  high: '↑',
  高: '↑',
  l: 'L',
  'l↓': '↓',
  '↓l': '↓',
  '↓↓': '↓',
  '偏低↓': '↓',
  '↓偏低': '↓',
  low: '↓',
  低: '↓',
  abnormal: '异常',
  normal: '正常',
}
const VISION_PLACEHOLDER = /^(?:-|—|--|——|无|na|n\/a)$/iu

const recognitionItemSchema = z.strictObject({
  name: visionNameField,
  value: visionValueField,
  flag: previsitReportItemSchema.shape.flag,
  reference: z.string().trim().max(64).regex(/^[\p{Script=Han}0-9A-Za-zμµΩ°℃%‰/ ^×*<>≤≥.⁰¹²³⁴⁵⁶⁷⁸⁹⁻+~～至()（）[\]【】·:：,，−–—-]+$/u).optional(),
  unit: z.string().trim().max(24).regex(/^[\p{Script=Han}A-Za-z0-9α-ωΑ-ΩμµΩ°℃%‰/ ^×*()（）·.⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺-]+$/u).optional(),
})
const recognitionSchema = z.strictObject({
  kind: z.enum(['lab', 'exam']).optional(),
  items: z.array(recognitionItemSchema).min(1),
})

function isUnsafeOutsideVisionText(outside: string): boolean {
  const cleaned = outside.replace(/```(?:json)?|```/giu, '').trim()
  if (cleaned.length === 0) return false
  if (cleaned.length > 240) return true
  const compact = cleaned.normalize('NFKC').replace(/[\s.()/-]/gu, '')
  return containsForbiddenClinicalAdvice(cleaned) || visionPrivacyTextPattern.test(compact) || /\d{7}/u.test(compact)
}

function extractVisionJsonPayload(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    // Fallback to fenced or object-sliced JSON only when surrounding prose is short and clean.
  }
  const fenced = /```(?:json)?\s*\n?([\s\S]+?)\n?```/iu.exec(trimmed)
  if (fenced) {
    const outside = trimmed.slice(0, fenced.index) + trimmed.slice(fenced.index + fenced[0].length)
    if (isUnsafeOutsideVisionText(outside)) return undefined
    try {
      return JSON.parse(fenced[1]!.trim())
    } catch {
      return undefined
    }
  }
  const startIdx = trimmed.indexOf('{')
  const endIdx = trimmed.lastIndexOf('}')
  if (startIdx >= 0 && endIdx > startIdx) {
    const outside = trimmed.slice(0, startIdx) + trimmed.slice(endIdx + 1)
    if (isUnsafeOutsideVisionText(outside)) return undefined
    try {
      return JSON.parse(trimmed.slice(startIdx, endIdx + 1))
    } catch {
      return undefined
    }
  }
  return undefined
}

function normalizeVisionOptionalText(raw: unknown, allowNumber = false): unknown {
  if (raw === undefined || raw === null) return undefined
  if (allowNumber && typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  if (typeof raw !== 'string') return raw
  const trimmed = raw.trim()
  return trimmed.length === 0 || VISION_PLACEHOLDER.test(trimmed) ? undefined : trimmed
}

function normalizeVisionFlag(raw: unknown): unknown {
  const cleaned = normalizeVisionOptionalText(raw)
  if (cleaned === undefined) return undefined
  if (typeof cleaned !== 'string') return cleaned
  const compact = cleaned.normalize('NFKC').replace(/\s+/gu, '')
  if (VISION_FLAG_SET.has(compact as NonNullable<PrevisitReportItem['flag']>)) return compact
  return VISION_FLAG_ALIASES[compact.toLowerCase()] ?? cleaned
}

function normalizeRawVisionPayload(data: unknown): unknown {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  const record = data as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!VISION_TOP_KEYS.has(key)) return undefined
  }
  if (!Array.isArray(record.items) || record.items.length === 0) return undefined
  const normalizedItems = []
  for (const rawItem of record.items) {
    if (typeof rawItem !== 'object' || rawItem === null || Array.isArray(rawItem)) return undefined
    const obj = rawItem as Record<string, unknown>
    for (const key of Object.keys(obj)) {
      if (!VISION_ITEM_KEYS.has(key)) return undefined
    }
    const unit = normalizeVisionOptionalText(obj.unit)
    const reference = normalizeVisionOptionalText(obj.reference, true)
    const flag = normalizeVisionFlag(obj.flag)
    normalizedItems.push({
      name: typeof obj.name === 'string' ? obj.name.trim() : obj.name,
      value: typeof obj.value === 'number' && Number.isFinite(obj.value)
        ? String(obj.value)
        : typeof obj.value === 'string'
          ? obj.value.trim()
          : obj.value,
      ...(unit !== undefined ? { unit } : {}),
      ...(reference !== undefined ? { reference } : {}),
      ...(flag !== undefined ? { flag } : {}),
    })
  }
  const kind = record.kind === null || record.kind === '' ? undefined : record.kind
  return {
    ...(kind !== undefined ? { kind } : {}),
    items: normalizedItems,
  }
}

export function parsePrevisitRecognition(raw: string, kind: PrevisitAttachmentKind): PrevisitRecognized | undefined {
  if (raw.length > 16_384 || (kind !== 'lab-report' && kind !== 'medication-box')) return undefined
  const extracted = extractVisionJsonPayload(raw)
  const normalized = normalizeRawVisionPayload(extracted)
  const result = recognitionSchema.safeParse(normalized)
  if (!result.success) return undefined
  const reportKind = result.data.kind ?? 'lab'
  if (kind === 'medication-box' && (result.data.items.length > 5 || result.data.kind)) return undefined

  // Reject unsafe content across EVERY item in the response before accepting any subset or capping to 24.
  const candidates: Array<{ readonly line: string; readonly row?: Omit<PrevisitReportItem, 'status' | 'explanation'> }> = []
  for (const item of result.data.items) {
    const arrow = kind === 'lab-report' ? item.value.match(/[↑↓]$/u)?.[0] : undefined
    const rawValue = arrow ? item.value.slice(0, -1).trim() : item.value
    const value = [rawValue, item.unit].filter(Boolean).join(' ')
    const line = `${item.name} ${value}${arrow ? ' ' + arrow : ''}`
    const compactName = item.name.normalize('NFKC').replace(/\s+/gu, '')
    const compactLine = line.normalize('NFKC').replace(/[\s.()/-]/gu, '')
    if (compactName === '时间') return undefined
    if (item.reference) {
      const compactRef = item.reference.normalize('NFKC').replace(/[\s.()/-]/gu, '')
      if (
        /\d{7}/u.test(item.reference.replace(/\s/gu, ''))
        || containsForbiddenClinicalAdvice(item.reference)
        || visionPrivacyTextPattern.test(compactRef)
      ) {
        return undefined
      }
    }
    if (
      containsForbiddenClinicalAdvice(line)
      || /\d{7}/u.test(compactLine)
      || visionPrivacyTextPattern.test(compactLine)
    ) {
      return undefined
    }
    if (kind === 'lab-report') {
      if (item.unit && !isLabUnit(item.unit.normalize('NFKC'))) continue
      const observation = reportKind === 'exam' && /^(?:[ABC]型|未见明显异常|未见异常|正常|窦性心律|回声均匀|回声不均匀|回声增强|回声减低|听阈升高|未引出|可引出)$/iu.test(value)
      if (!observation && !isLabResult(value)) continue
      const flag = item.flag ?? (arrow === '↑' || arrow === '↓' ? arrow : undefined)
      if (arrow && item.flag && !(arrow === '↑' ? ['↑', 'H', '偏高'] : ['↓', 'L', '偏低']).includes(item.flag)) continue
      candidates.push({
        line,
        row: {
          name: item.name,
          value,
          ...(item.reference ? { reference: item.reference } : {}),
          ...(flag ? { flag } : {}),
        },
      })
    } else {
      if (item.reference || item.flag || !drugStrength.test(value)) return undefined
      candidates.push({ line })
    }
  }

  let selected = candidates
  if (kind === 'lab-report' && candidates.length > 24) {
    const abnormal = candidates.filter(entry => entry.row?.flag && entry.row.flag !== '正常')
    const others = candidates.filter(entry => !entry.row?.flag || entry.row.flag === '正常')
    selected = [...abnormal, ...others].slice(0, 24)
  }

  const lines = new Set<string>()
  const rows: Omit<PrevisitReportItem, 'status' | 'explanation'>[] = []
  for (const entry of selected) {
    lines.add(entry.line)
    if (entry.row) rows.push(entry.row)
  }
  const excerpt = [...lines].join('；')
  if (!excerpt) return undefined
  if (kind === 'medication-box') {
    return excerpt.length <= 230 ? { status: 'recognized', text: `药盒摘录：${excerpt}` } : undefined
  }
  const report = buildPrevisitReport(reportKind, rows)
  const text = excerpt.length <= 230 ? `报告摘录：${excerpt}` : `报告摘录：共 ${rows.length} 项，详见报告卡片。`
  return { status: 'recognized', text, report }
}

export const previsitLlmFollowUpOutputSchema = z.strictObject({
  groups: z.array(
    z.strictObject({
      id: z.string().trim().min(1).max(48).regex(/^[a-z0-9_-]+$/i),
      title: z.string().trim().min(2).max(80),
      denyLabel: z.string().trim().min(2).max(32),
      deniedSummary: z.string().trim().min(2).max(120),
      options: z.array(
        z.strictObject({
          id: z.string().trim().min(1).max(48).regex(/^[a-z0-9_-]+$/i),
          title: z.string().trim().min(2).max(60),
          desc: z.string().trim().min(2).max(120),
          familyHistory: z.boolean(),
        }),
      ).min(1).max(4),
    }),
  ).min(1).max(2),
})

export const previsitLlmInterjectOutputSchema = z.strictObject({
  explanation: z.string().trim().min(4).max(320),
  capturedNote: z.string().trim().max(160),
})

// OpenAI strict-mode compliant JSON Schema: every property is explicitly listed in `required`.
export const PREVISIT_LLM_FOLLOWUPS_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['groups'],
  properties: {
    groups: {
      type: 'array',
      minItems: 1,
      maxItems: 2,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title', 'denyLabel', 'deniedSummary', 'options'],
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          denyLabel: { type: 'string' },
          deniedSummary: { type: 'string' },
          options: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'title', 'desc', 'familyHistory'],
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                desc: { type: 'string' },
                familyHistory: { type: 'boolean' },
              },
            },
          },
        },
      },
    },
  },
}

export const PREVISIT_LLM_INTERJECT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['explanation', 'capturedNote'],
  properties: {
    explanation: { type: 'string' },
    capturedNote: { type: 'string' },
  },
}

export const PREVISIT_FOLLOWUPS_SYSTEM_PROMPT = [
  PREVISIT_SCOPE_RULE,
  '你是公立医院诊前预问诊医助，仅负责帮接诊医生提前整理患者自述。',
  '根据脱敏就诊信息（科室、年龄段、性别）与患者前 3 步已选的主诉、部位、程度、时长、痛感性质，生成 1～2 组最有临床鉴别价值的通俗追问卡片。',
  '硬性红线：',
  '1. 所有文案必须是大白话，通俗易懂，每项附一句生活化解释（desc），不含尖括号等 HTML 符号。',
  '2. 每组必须提供 denyLabel（如“以上都没有（明确否认）”）和简明 deniedSummary。',
  '3. 若选项涉及家族史，标记 familyHistory: true；非家族史项 familyHistory: false。',
  '4. 严禁输出任何疾病诊断结论、检查推断或用药建议。',
  '5. 严格按给定 JSON Schema 输出纯 JSON。',
].join('\n')

export const PREVISIT_INTERJECT_SYSTEM_PROMPT = [
  PREVISIT_SCOPE_RULE,
  '你是公立医院诊前预问诊医助。患者在填卡片过程中插了一句话或提出了一个医学名词疑问。',
  '请输出严格 JSON：{ "explanation": "一句大白话温和回复并带回当前填报", "capturedNote": "从患者话里提取的客观症状补充（若患者只问名词含义未提新症状，则输出空字符串）" }。',
  '硬性红线：',
  '1. 严禁下疾病诊断、严禁给用药建议、严禁脑补患者没说过的阴性症状。',
  '2. explanation 简明温和（不超过 120 字），capturedNote 仅保留患者明确提到的客观事实。',
].join('\n')

export function buildDesensitizedAssistPayload(
  context: PrevisitIntakeContext,
  input: PrevisitAssistInput,
): Record<string, unknown> {
  const blueprint = resolvePrevisitDepartmentBlueprint(context.departmentId, context.departmentNameZh)
  return {
    department: context.departmentNameZh,
    visitKind: context.visitKind,
    ageBand: context.ageBand,
    sex: context.sex,
    respondent: input.respondent,
    complaints: resolvePrevisitComplaintLabels(input.selectedComplaints, blueprint),
    bodyParts: resolvePrevisitBodyPartLabels(input.selectedBodyParts),
    ...(input.severityScore !== undefined ? { severityScore: input.severityScore } : {}),
    ...(input.duration !== undefined ? { duration: input.duration } : {}),
    ...(input.timing !== undefined ? { timing: input.timing } : {}),
    qualities: resolvePrevisitQualityLabels(input.selectedQualities, blueprint),
    ...(input.freeNote !== undefined ? { freeNote: input.freeNote } : {}),
    ...(input.mode === 'interject' ? { patientMessage: input.message } : {}),
  }
}

export function buildRuleAssistResponse(
  context: PrevisitIntakeContext,
  input: Exclude<PrevisitAssistInput, { readonly mode: 'turn' }>,
): PrevisitAssistResponse {
  const blueprint = resolvePrevisitDepartmentBlueprint(context.departmentId, context.departmentNameZh)
  const pronoun = input.respondent === 'family' ? '患者' : '您'

  if (input.mode === 'followups') {
    const groups: PrevisitAssistFollowUpGroup[] = resolvePrevisitFollowUpGroups(
      blueprint,
      input.selectedComplaints,
      input.selectedBodyParts,
    ).map(group => ({
      id: group.id,
      title: group.title,
      denyLabel: group.denyLabel,
      deniedSummary: group.deniedSummary,
      options: group.options.map(option => ({
        id: option.id,
        title: option.title,
        desc: option.desc,
        ...(option.familyHistory ? { familyHistory: true } : {}),
      })),
    }))
    return {
      mode: 'followups',
      source: 'rules',
      groups,
      redFlags: [],
    }
  }

  const trimmed = input.message.trim()
  const { explanation, capturedNote } = explainPrevisitUserQuestion(trimmed, pronoun)
  return {
    mode: 'interject',
    source: 'rules',
    explanation,
    capturedNote,
    redFlags: [],
  }
}

function sanitizeValidatedFollowUpGroups(value: unknown): PrevisitAssistFollowUpGroup[] | undefined {
  const checked = previsitLlmFollowUpOutputSchema.safeParse(value)
  if (!checked.success) return undefined

  const llmGroups: PrevisitAssistFollowUpGroup[] = []
  for (const group of checked.data.groups) {
    if (
      containsForbiddenClinicalAdvice(group.title)
      || containsForbiddenClinicalAdvice(group.denyLabel)
      || containsForbiddenClinicalAdvice(group.deniedSummary)
    ) {
      return undefined
    }
    const sanitizedOptions = []
    for (const option of group.options) {
      if (
        containsForbiddenClinicalAdvice(option.title)
        || containsForbiddenClinicalAdvice(option.desc)
      ) {
        return undefined
      }
      sanitizedOptions.push({
        id: option.id.startsWith('ai_') ? option.id : `ai_${option.id}`,
        title: option.title,
        desc: option.desc,
        ...(option.familyHistory ? { familyHistory: true } : {}),
      })
    }
    const validatedGroup = previsitAssistFollowUpGroupSchema.safeParse({
      id: group.id.startsWith('ai_') ? group.id : `ai_${group.id}`,
      title: group.title,
      denyLabel: group.denyLabel,
      deniedSummary: group.deniedSummary,
      options: sanitizedOptions,
    })
    if (!validatedGroup.success) return undefined
    llmGroups.push(validatedGroup.data)
  }
  return llmGroups
}

function sanitizeValidatedInterject(
  value: unknown,
): { readonly explanation: string; readonly capturedNote: string } | undefined {
  const checked = previsitLlmInterjectOutputSchema.safeParse(value)
  if (!checked.success) return undefined
  if (
    containsForbiddenClinicalAdvice(checked.data.explanation)
    || (checked.data.capturedNote.length > 0 && containsForbiddenClinicalAdvice(checked.data.capturedNote))
  ) {
    return undefined
  }
  return checked.data
}

/** Unified quality gate passed directly to `completeJson({ validate })` so non-compliant output never settles as succeeded. */
export function isValidSafeLlmFollowUpOutput(value: unknown): boolean {
  return sanitizeValidatedFollowUpGroups(value) !== undefined
}

/** Unified quality gate passed directly to `completeJson({ validate })` so diagnosis/prescription leaks fail the gate. */
export function isValidSafeLlmInterjectOutput(value: unknown): boolean {
  return sanitizeValidatedInterject(value) !== undefined
}

export function buildSafeLlmFollowUpsResponse(
  rawJson: string,
  _ruleBaseline?: PrevisitAssistResponse,
): PrevisitAssistResponse | undefined {
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawJson)
  } catch {
    return undefined
  }
  const llmGroups = sanitizeValidatedFollowUpGroups(parsedJson)
  if (llmGroups === undefined) return undefined

  return {
    mode: 'followups',
    source: 'llm',
    groups: llmGroups.slice(0, 2),
    redFlags: [],
  }
}

export function buildSafeLlmInterjectResponse(
  rawJson: string,
  _ruleBaseline?: PrevisitAssistResponse,
): PrevisitAssistResponse | undefined {
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawJson)
  } catch {
    return undefined
  }
  const safe = sanitizeValidatedInterject(parsedJson)
  if (safe === undefined) return undefined
  return {
    mode: 'interject',
    source: 'llm',
    explanation: safe.explanation,
    capturedNote: safe.capturedNote,
    redFlags: [],
  }
}
