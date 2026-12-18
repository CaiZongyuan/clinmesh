import {
  previsitReportSchema,
  type PrevisitReport,
  type PrevisitReportItem,
} from '@clinmesh/contracts/patient-channel'

type Reading = Omit<PrevisitReportItem, 'status' | 'explanation'>
type Status = PrevisitReportItem['status']

const glossary: readonly [RegExp, string][] = [
  [/^(?:血红蛋白(?:量|浓度)?|HGB|Hb)$/iu, '血红蛋白帮助红细胞携带氧气。'],
  [/^(?:白细胞(?:计数|总数)?|WBC)$/iu, '白细胞参与身体的免疫防御。'],
  [/淋巴细胞百分|淋巴百分|LYM%/iu, '这是淋巴细胞在白细胞中的占比，需要结合绝对计数看。'],
  [/淋巴细胞绝对|淋巴细胞计数/iu, '这是单位体积血液中的淋巴细胞数量，与百分比含义不同。'],
  [/平均血小板体积|^MPV$/iu, '这项反映血小板的平均大小，需要结合血小板计数看。'],
  [/血小板压积/iu, '这项反映血小板占血液体积的比例，与血小板数量和大小有关。'],
  [/^血小板(?:计数)?$|^PLT$/iu, '血小板参与止血，单项数值不能判断出血风险。'],
  [/血糖|^GLU$/iu, '血糖反映采血时血液里的葡萄糖水平，解读时需分清空腹或餐后。'],
  [/总胆固醇|^TC$/iu, '总胆固醇是多种脂蛋白所含胆固醇的总和，需要结合其他血脂项目看。'],
  [/听阈/iu, '听阈是刚好能听见声音的最低强度，需结合耳别和测试频率看。'],
  [/鼓室图/iu, '鼓室图反映鼓膜和中耳系统对气压变化的反应。'],
]

function flagStatus(flag: Reading['flag']): Status | undefined {
  if (flag === '↑' || flag === 'H' || flag === '偏高') return 'high'
  if (flag === '↓' || flag === 'L' || flag === '偏低') return 'low'
  if (flag === '异常') return 'marked'
  if (flag === '正常') return 'within'
  return undefined
}

const normalize = (text: string) => text.normalize('NFKC').trim().replace(/[−–—]/gu, '-')
const normalizeUnit = (text: string) => normalize(text).replace(/\s+/gu, '').replace(/^[×x*]?10[\^*]?/u, '10^')
const qualitative = /^(?:阴性|阳性|弱阳性|未检出)$/u

function parseReference(raw: string) {
  const ref = normalize(raw)
  if (qualitative.test(ref)) return { kind: 'qualitative', value: ref } as const
  const range = /^([+-]?\d{1,6}(?:\.\d{1,6})?)\s*[~至-]\s*([+-]?\d{1,6}(?:\.\d{1,6})?)\s*(.*)$/u.exec(ref)
  const limit = /^(<=|>=|<|>|≤|≥)\s*([+-]?\d{1,6}(?:\.\d{1,6})?)\s*(.*)$/u.exec(ref)
  const match = range ?? limit
  if (!match) return undefined
  const unit = normalizeUnit(match[3] ?? '')
  if (unit && !/^(?:10\^-?\d{1,2}\/)?(?:%|‰|°C|dB(?:HL|SPL|SL)?|[mμndpkMGT]?(?:g|mol|U|IU|L|s|Hz|Pa|m|bpm|fL|pg|mmHg)(?:\/(?:[mdμ]?L|min|s|g|h))?)$/u.test(unit)) return undefined
  return { kind: 'numeric', match, range, unit } as const
}

function compare(value: string, reference: string): { status: Status; basis?: string } {
  const ref = parseReference(reference)
  if (!ref) return { status: 'unknown' }
  if (ref.kind === 'qualitative') {
    if (!qualitative.test(value)) return { status: 'unknown' }
    return value === ref.value ? { status: 'within' } : { status: 'marked', basis: `结果与报告参考值「${reference}」不同。` }
  }
  const measured = /^([+-]?\d+(?:\.\d+)?)\s*(.*)$/u.exec(normalize(value))
  const { match, range, unit } = ref
  if (!measured || (unit && unit !== normalizeUnit(measured[2] ?? ''))) return { status: 'unknown' }
  const number = Number(measured[1])
  const bound = Number(match[2])
  if (range) {
    const lower = Number(range[1])
    if (lower > bound) return { status: 'unknown' }
    if (number < lower) return { status: 'low', basis: `低于报告参考下限 ${range[1]}。` }
    if (number > bound) return { status: 'high', basis: `高于报告参考上限 ${range[2]}。` }
  } else {
    const op = match[1]
    const upper = op === '<' || op === '<=' || op === '≤'
    const outside = (upper ? number > bound : number < bound) || (number === bound && (op === '<' || op === '>'))
    if (outside) return { status: upper ? 'high' : 'low', basis: `不符合报告标注的参考条件「${reference}」。` }
  }
  return { status: 'within' }
}

function describe(item: Reading): PrevisitReportItem {
  if (item.reference && !parseReference(item.reference)) {
    return { name: item.name, value: item.value, status: 'unknown' }
  }
  const flag = flagStatus(item.flag)
  const compared = item.reference ? compare(item.value, item.reference) : undefined
  if (compared?.status === 'unknown') return { ...item, status: 'unknown' }
  if (flag && compared && flag !== compared.status && !(flag === 'marked' && compared.status !== 'within')) {
    return { ...item, status: 'conflict', explanation: '原报告标记与识别到的参考范围不一致，请核对原图。' }
  }
  const status = compared?.status ?? flag ?? 'unknown'
  if (status === 'within' || status === 'unknown') return { ...item, status }
  const basis = compared?.basis ?? `原报告标记为「${item.flag}」。`
  const meaning = glossary.find(([pattern]) => pattern.test(item.name))?.[1] ?? ''
  return { ...item, status, explanation: basis + meaning }
}

export function buildPrevisitReport(kind: PrevisitReport['kind'], rows: Reading[]): PrevisitReport {
  const unique = new Map<string, PrevisitReportItem>()
  for (const row of rows) {
    const key = JSON.stringify([row.name, row.value])
    const previous = unique.get(key)
    if (!previous) unique.set(key, describe(row))
    else if (previous.reference !== row.reference || previous.flag !== row.flag) {
      unique.set(key, { name: row.name, value: row.value, status: 'conflict', explanation: '同一结果的参考范围或标记不一致，请核对原图。' })
    }
  }
  const items = [...unique.values()]
  const attention = items.filter(item => ['high', 'low', 'marked'].includes(item.status))
  const uncertain = items.filter(item => item.status === 'unknown').length
  const conflicts = items.filter(item => item.status === 'conflict').length
  const highlights = attention.slice(0, 3).map(item =>
    item.name + (item.status === 'high' ? '偏高' : item.status === 'low' ? '偏低' : '标有异常'))
  const summary = [
    `本次从图片中整理出 ${items.length} 项${kind === 'lab' ? '检验结果' : '检查所见'}。`,
    attention.length ? `其中 ${attention.length} 项值得关注，${highlights.join('、')}${attention.length > 3 ? '等' : ''}。` : '',
    uncertain ? `有 ${uncertain} 项缺少可比依据，需核对原图。` : '',
    conflicts ? `有 ${conflicts} 项的标记或参考值存在冲突。` : '',
    !attention.length && !uncertain && !conflicts ? '这些项目均在所示参考范围内或标为正常。' : '',
  ].join('').trim()
  return previsitReportSchema.parse({ kind, summary, items })
}
