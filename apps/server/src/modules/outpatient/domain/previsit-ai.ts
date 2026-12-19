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

export const PREVISIT_SCOPE_RULE = [
  '你是公立医院候诊区的预问诊医助，帮助患者整理自述，便于接诊医生核实。用通俗的语言交流，把诊断、检查和用药决定留给医生。',
  '尊重患者意愿，涉及上传时提醒只分享有权提供的合成或已脱敏资料。不要代替患者授权、索取身份信息或复述院内隐私。没有回答的内容保持未知。',
].join('\n')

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

// Read printed strengths and package counts, never a dosing schedule.
const drugMeasure = /^(?:每(?:片|粒|袋|支|瓶|毫升)(?:含|装))?\d{1,6}(?:\.\d{1,6})?(?:[μu]?g|mg|mcg|mL|L|IU|%|克|毫克|毫升|微克|万?单位|cm|mm|喷|揿|片|粒|支|丸|袋|贴|板|瓶|盒|包)$/iu

function printedStrength(value: string): boolean {
  const normalized = value.normalize('NFKC').trim().replace(/^规格\s*:\s*/u, '')
    .replace(/\(([^()]+)\)$/u, '×$1').replace(/\s*([×x*:+/])\s*/giu, '$1')
  if (/^每(?:片|粒|袋|支|瓶)含/u.test(normalized) && normalized.includes('、')) {
    return normalized.slice(3).split('、').every(entry => {
      const match = /^[A-Za-zα-ωΑ-Ω\p{Script=Han}]{1,16}\s*(\d.*)$/u.exec(entry.trim())
      return match && drugMeasure.test(match[1]!.replace(/\s/gu, ''))
    })
  }
  const parts = normalized.split(/[×x*:+/]|\s+(?=\d)/iu)
  return parts.every((part, index) => {
    const token = part.replace(/\s/gu, '')
    return drugMeasure.test(token) || (index > 0 && /^(?:喷|揿|片|粒|袋|支|板|瓶|盒|包|mL|g)$/iu.test(token))
  })
}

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
  n: '正常',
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

function extractVisionJsonPayload(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    // Fallback to fenced or object-sliced JSON when the provider adds surrounding prose.
  }
  const fenced = /```(?:json)?\s*\n?([\s\S]+?)\n?```/iu.exec(trimmed)
  if (fenced) {
    try {
      return JSON.parse(fenced[1]!.trim())
    } catch {
      return undefined
    }
  }
  const startIdx = trimmed.indexOf('{')
  const endIdx = trimmed.lastIndexOf('}')
  if (startIdx >= 0 && endIdx > startIdx) {
    try {
      return JSON.parse(trimmed.slice(startIdx, endIdx + 1))
    } catch {
      return undefined
    }
  }
  return undefined
}

const reportFieldNames = new Map([
  ['项目', 'name'], ['项目名称', 'name'], ['item', 'name'], ['结果', 'value'], ['result', 'value'],
  ['检验项目', 'name'], ['检测项目', 'name'], ['itemName', 'name'], ['item_name', 'name'],
  ['检验结果', 'value'], ['检测结果', 'value'], ['结果值', 'value'], ['resultValue', 'value'], ['result_value', 'value'],
  ['单位', 'unit'], ['参考范围', 'reference'], ['参考值', 'reference'], ['referenceRange', 'reference'],
  ['reference_range', 'reference'], ['标记', 'flag'],
])

// Some providers render the requested fields as a table. Require explicit column headings.
function readReportTable(raw: string) {
  const lines = raw.trim().split(/\r?\n/u).filter(line => line.trim())
  const header = lines.shift()
  if (!header || !header.includes('|') || /[{}]/u.test(raw)) return undefined
  const cells = (line: string) => line.trim().replace(/^\||\|$/gu, '').split('|').map(cell => cell.trim())
  const columns = cells(header)
  const fields = columns.map(key => reportFieldNames.get(key) ?? key)
  if (!fields.includes('name') || !fields.includes('value') || new Set(fields).size !== fields.length) return undefined
  const items = []
  for (const line of lines) {
    const values = cells(line)
    if (values.length !== fields.length || values.every(cell => /^:?-+:?$/u.test(cell))) continue
    items.push(Object.fromEntries(fields.map((key, index) => [key, values[index]])))
  }
  return { items }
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

export type VisionRejection = 'invalid-json' | 'invalid-shape' | 'empty-items' | 'no-readable-items' | 'missing-drug-name' | 'too-deep'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function exceedsVisionDepth(data: unknown): boolean {
  const pending = [{ current: data, depth: 0 }]
  while (pending.length) {
    const { current, depth } = pending.pop()!
    if (depth > 8) return true
    if (current && typeof current === 'object') {
      for (const value of Object.values(current)) pending.push({ current: value, depth: depth + 1 })
    }
  }
  return false
}

export interface MedicationParseStats {
  rawItemCount: number
  acceptedItemCount: number
  missingName: number
  reportRow: number
  invalidSpecification: number
  missingSpecification: number
  duplicateOrLimited: number
}

function medicationField(raw: unknown): string | undefined {
  const text = normalizeVisionOptionalText(raw, true)
  return typeof text === 'string' && !/^(?:药名|药品名称|未知|不详|看不清|未标明|未识别|无|null|unknown)$/iu.test(text)
    ? text : undefined
}

function medicationSpecification(item: Record<string, unknown>, stats: MedicationParseStats): string | undefined {
  const specs = [item.specificationRaw, item.specification, item.spec, item['药品规格'], item['规格'], item.value, item.strength]
    .map(medicationField).filter(value => value !== undefined)
  let value = specs[0]
  if (!value) {
    stats.missingSpecification++
    return undefined
  }
  const units = [item.unit, item['单位']].map(medicationField).filter(unit => unit !== undefined)
  const unit = units[0]
  if (unit && /^\d+(?:\.\d+)?$/u.test(value)) value += ' ' + unit
  const firstUnit = /^\d+(?:\.\d+)?\s*([a-zμµ%]+|[\p{Script=Han}]+)/iu.exec(value)?.[1]
  if (new Set(specs).size > 1 || new Set(units).size > 1 || (unit && firstUnit && firstUnit !== unit)
      || value.length > 64 || !printedStrength(value)) {
    stats.invalidSpecification++
    return undefined
  }
  return value
}

function medicationExcerpt(
  data: Record<string, unknown>,
  reject: (reason: VisionRejection) => undefined,
  onStats?: (stats: MedicationParseStats) => void,
): PrevisitRecognized | undefined {
  const body = isRecord(data.data) ? data.data : data
  for (const { kind } of [data, body]) {
    if (kind && !['medication-box', 'medication', 'drug', 'medicine', '药盒'].includes(String(kind))) return reject('invalid-shape')
  }
  const items = body.items ?? body.medications ?? body.drugs ?? body['药品信息'] ?? [body]
  if (!Array.isArray(items)) return reject('invalid-shape')
  const stats: MedicationParseStats = {
    rawItemCount: items.length, acceptedItemCount: 0, missingName: 0, reportRow: 0, invalidSpecification: 0,
    missingSpecification: 0, duplicateOrLimited: 0,
  }
  const lines = new Set<string>()
  for (const item of items) {
    const names = isRecord(item) ? [
      item.genericName, item['通用名称'], item['通用名'], item.drugName, item.name, item['药品名称'], item['药名'],
      item.brandName, item.tradeName, item['商品名'], item['商品名称'],
    ] : []
    const name = names.map(medicationField).map(value => visionNameField.safeParse(value).data)
      .find(value => value && /[\p{Script=Han}A-Za-z]/u.test(value))
    if (isRecord(item) && medicationField(item.reference) && /mol\/L|10\^?\d+\/L/iu.test(String(item.unit))) {
      stats.reportRow++
      continue
    }
    if (!name || !isRecord(item)) {
      stats.missingName++
      continue
    }
    const value = medicationSpecification(item, stats)
    const line = value ? name + ' ' + value : name + '（规格待核对）'
    if (lines.size < 5 && [...lines, line].join('；').length <= 230) lines.add(line)
  }
  stats.acceptedItemCount = lines.size
  stats.duplicateOrLimited = items.length - stats.missingName - stats.reportRow - lines.size
  onStats?.(stats)
  if (!items.length) return reject('empty-items')
  if (!lines.size) return reject(stats.reportRow ? 'invalid-shape' : 'missing-drug-name')
  return { status: 'recognized', text: '药盒摘录：' + [...lines].join('；') }
}

function readReportItem(row: Record<string, unknown>) {
  const fields = new Map<string, unknown>()
  for (const [key, value] of Object.entries(row)) {
    const field = reportFieldNames.get(key) ?? key
    if (fields.has(field) && fields.get(field) !== value) return undefined
    fields.set(field, value)
  }
  const raw = fields.get('value')
  const value = typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : raw
  const unitText = normalizeVisionOptionalText(fields.get('unit'))
  const unit = unitText === '/' || unitText === '／' ? undefined : unitText
  const reference = normalizeVisionOptionalText(fields.get('reference'), true)
  const flag = normalizeVisionFlag(fields.get('flag'))
  const reading = { name: fields.get('name'), value, unit }
  const result = recognitionItemSchema.safeParse({ ...reading, reference, flag })
  if (result.success) return result.data
  // A malformed annotation cannot justify a normal/abnormal interpretation.
  return recognitionItemSchema.safeParse(reading).data
}

export interface ReportParseStats {
  rawRows: number
  invalidFields: number
  invalidUnits: number
  invalidValues: number
  conflictingFlags: number
  acceptedRows: number
}

// Distinct fields keep a report row from being accepted as a drug without a strength.
const combinedMedicationSchema = z.strictObject({
  kind: z.literal('medication-box'),
  items: z.array(z.object({
    drugName: z.string(), strength: z.union([z.string(), z.number()]).nullish(), unit: z.string().nullish(),
    reference: z.never().optional(), flag: z.never().optional(),
  })).min(1),
})

export function parsePrevisitRecognition(
  raw: string,
  kind: PrevisitAttachmentKind,
  onRejected?: (reason: VisionRejection) => void,
  onMedicationStats?: (stats: MedicationParseStats) => void,
  onReportStats?: (stats: ReportParseStats) => void,
): PrevisitRecognized | undefined {
  const reject = (reason: VisionRejection) => {
    onRejected?.(reason)
    return undefined
  }
  const combined = kind === 'report-or-medication'
  if (raw.length > 16_384 || (!combined && kind !== 'lab-report' && kind !== 'medication-box')) return reject('invalid-shape')
  const reportInput = kind === 'lab-report'
  const extracted = extractVisionJsonPayload(raw) ?? (reportInput ? readReportTable(raw) : undefined)
  if (extracted === undefined) return reject('invalid-json')
  if (exceedsVisionDepth(extracted)) return reject('too-deep')
  const data = Array.isArray(extracted) ? { items: extracted } : extracted
  if (!isRecord(data)) return reject('invalid-shape')
  if (combined) {
    if (data.kind === 'medication-box') {
      const medication = combinedMedicationSchema.safeParse(data)
      if (!medication.success) return reject('no-readable-items')
      return medicationExcerpt(medication.data, reject, onMedicationStats)
    }
    if (data.kind !== 'lab' && data.kind !== 'exam') return reject('no-readable-items')
    if (!Array.isArray(data.items) || data.items.some(row => isRecord(row) && ('drugName' in row || 'strength' in row))) {
      return reject('no-readable-items')
    }
  } else if (!reportInput) {
    return medicationExcerpt(data, reject, onMedicationStats)
  }
  const items = data.items ?? data.results ?? data['项目']
  if (!Array.isArray(items)) return reject('invalid-shape')
  if (!items.length) return reject('empty-items')
  const reportKind = data.kind === 'exam' || data.kind === '检查' ? 'exam' : 'lab'
  const candidates: Array<{ readonly line: string; readonly row: Omit<PrevisitReportItem, 'status' | 'explanation'> }> = []
  const stats: ReportParseStats = {
    rawRows: items.length, invalidFields: 0, invalidUnits: 0, invalidValues: 0, conflictingFlags: 0, acceptedRows: 0,
  }
  for (const row of items) {
    const item = isRecord(row) ? readReportItem(row) : undefined
    if (!item) {
      stats.invalidFields++
      continue
    }
    const arrow = item.value.match(/^[↑↓]|[↑↓]$/u)?.[0]
    const rawValue = item.value.replace(/^[↑↓]|[↑↓]$/u, '').trim()
    if (arrow && item.value.startsWith(arrow) && /[↑↓]$/u.test(item.value)) {
      stats.conflictingFlags++
      continue
    }
    const inlineUnit = /^[<>≤≥+-]?\d+(?:\.\d+)?\s*(.*)$/u.exec(rawValue)?.[1]?.trim()
    const repeatedUnit = item.unit && inlineUnit?.normalize('NFKC') === item.unit.normalize('NFKC')
    if (item.unit && (!isLabUnit(item.unit) || (inlineUnit && isLabUnit(inlineUnit) && !repeatedUnit))) {
      stats.invalidUnits++
      continue
    }
    const value = item.unit && !repeatedUnit ? rawValue + ' ' + item.unit : rawValue
    const line = `${item.name} ${value}${arrow ? ' ' + arrow : ''}`
    const observation = /^(?:[ABC][sd]?\s*型|通过|未通过|未见明显异常|未见异常|正常|窦性心律|回声均匀|回声不均匀|回声增强|回声减低|听阈升高|未引出|可引出)$/iu.test(value)
    if (!rawValue || value.length > 64 || (!observation && !isLabResult(value))) {
      stats.invalidValues++
      continue
    }
    const flag = item.flag ?? (arrow === '↑' || arrow === '↓' ? arrow : undefined)
    if (arrow && item.flag && !(arrow === '↑' ? ['↑', 'H', '偏高'] : ['↓', 'L', '偏低']).includes(item.flag)) {
      stats.conflictingFlags++
      continue
    }
    candidates.push({
      line,
      row: {
        name: item.name,
        value,
        ...(item.reference ? { reference: item.reference } : {}),
        ...(flag ? { flag } : {}),
      },
    })
  }

  stats.acceptedRows = candidates.length
  onReportStats?.(stats)
  let selected = candidates
  if (candidates.length > 24) {
    const abnormal = candidates.filter(entry => entry.row.flag && entry.row.flag !== '正常')
    const others = candidates.filter(entry => !entry.row.flag || entry.row.flag === '正常')
    selected = [...abnormal, ...others].slice(0, 24)
  }

  const lines = new Set<string>()
  const rows: Omit<PrevisitReportItem, 'status' | 'explanation'>[] = []
  for (const entry of selected) {
    lines.add(entry.line)
    rows.push(entry.row)
  }
  const excerpt = [...lines].join('；')
  if (!excerpt) return reject('no-readable-items')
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
  '根据患者的主诉和已提供的信息，选择有帮助的追问，给出易懂的选项和说明，家族史选项用 familyHistory 标识。',
].join('\n')

export const PREVISIT_INTERJECT_SYSTEM_PROMPT = [
  PREVISIT_SCOPE_RULE,
  '简短回答患者的问题。capturedNote 只记录患者新补充的事实，纯提问留空。',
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
    const sanitizedOptions = []
    for (const option of group.options) {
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
  return checked.data
}

export function isValidLlmFollowUpOutput(value: unknown): boolean {
  return sanitizeValidatedFollowUpGroups(value) !== undefined
}

export function isValidLlmInterjectOutput(value: unknown): boolean {
  return sanitizeValidatedInterject(value) !== undefined
}

export function buildLlmFollowUpsResponse(
  rawJson: string,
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

export function buildLlmInterjectResponse(
  rawJson: string,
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
