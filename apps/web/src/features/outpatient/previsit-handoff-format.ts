import { visitFactDisplayName, type VisitFact } from '@clinmesh/contracts/visit-facts'
import type { PrevisitHandoff } from '@clinmesh/contracts/previsit-task'

const SUBJECT_LABELS_ZH: Readonly<Record<VisitFact['subject'], string>> = {
  self: '本人',
  mother: '母亲',
  father: '父亲',
  brother: '兄弟',
  sister: '姐妹',
  spouse: '配偶',
  child: '子女',
  relative: '亲属',
}

const SUBJECT_LABELS_EN: Readonly<Record<VisitFact['subject'], string>> = {
  self: 'Self',
  mother: 'Mother',
  father: 'Father',
  brother: 'Brother',
  sister: 'Sister',
  spouse: 'Spouse',
  child: 'Child',
  relative: 'Relative',
}

const STATUS_LABELS_ZH: Readonly<Record<VisitFact['status'], string>> = {
  present: '存在',
  absent: '否认',
  unknown: '不详',
  'not-asked': '未问及',
}

const STATUS_LABELS_EN: Readonly<Record<VisitFact['status'], string>> = {
  present: 'Present',
  absent: 'Denied',
  unknown: 'Unknown',
  'not-asked': 'Not asked',
}

const UNIT_LABELS_ZH: Readonly<Record<'second' | 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year', string>> = {
  second: '秒',
  minute: '分钟',
  hour: '小时',
  day: '天',
  week: '周',
  month: '个月',
  year: '年',
}

const QUALIFIER_TOKENS_ZH: Readonly<Record<string, string>> = {
  exertion: '劳力',
  rest: '休息',
  pain: '疼痛',
  pressure: '压迫感',
  tightness: '发紧',
  sitting: '坐着',
  'left-shoulder': '左肩',
  morning: '晨起',
  exercise: '运动后',
  'right-lower-abdomen': '右下腹',
  stairs: '爬楼',
  checkup: '体检',
  regular: '规律服用',
  irregular: '不规律',
}

function translateToken(value: string, zh: boolean): string {
  if (!zh) return value
  return QUALIFIER_TOKENS_ZH[value] ?? value
}

type DurationValue = NonNullable<VisitFact['q']['onset']>
type FrequencyValue = NonNullable<VisitFact['q']['frequency']>
type SeverityValue = NonNullable<VisitFact['q']['severity']>

function formatDuration(value: DurationValue, zh: boolean): string {
  if (typeof value === 'string') return value
  if ('numeric' in value) return value.text ?? (zh ? '记不清' : 'Uncertain')
  const rangeText = value.min === value.max ? `${value.min}` : `${value.min}–${value.max}`
  const unitText = zh ? UNIT_LABELS_ZH[value.unit] : `${value.unit}${value.max === 1 ? '' : 's'}`
  if (zh) {
    return `${value.approx ? '约 ' : ''}${rangeText} ${unitText}`
  }
  return `${value.approx ? '~' : ''}${rangeText} ${unitText}`
}

function formatFrequency(value: FrequencyValue, zh: boolean): string {
  if (typeof value === 'string') return value
  if ('numeric' in value) return value.text ?? (zh ? '记不清' : 'Uncertain')
  const rangeText = value.min === value.max ? `${value.min}` : `${value.min}–${value.max}`
  const perText = zh ? UNIT_LABELS_ZH[value.per] : value.per
  if (zh) {
    return `${value.approx ? '约 ' : ''}每${perText} ${rangeText} 次`
  }
  return `${value.approx ? '~' : ''}${rangeText}/${perText}`
}

function formatSeverity(value: SeverityValue, zh: boolean): string {
  if (typeof value === 'number') return zh ? `${value} 分` : `${value}/10`
  if (typeof value === 'string') return value
  return value.text ?? (zh ? '说不清' : 'Uncertain')
}

export function formatFactSubject(subject: VisitFact['subject'], zh: boolean): string {
  return zh ? SUBJECT_LABELS_ZH[subject] : SUBJECT_LABELS_EN[subject]
}

export function formatFactStatus(status: VisitFact['status'], zh: boolean): string {
  return zh ? STATUS_LABELS_ZH[status] : STATUS_LABELS_EN[status]
}

export function formatVisitFactLabel(fact: VisitFact, zh: boolean): string {
  const baseName = visitFactDisplayName(fact)
  const parts: string[] = []
  const { q, time } = fact

  if (q.location) parts.push(translateToken(q.location, zh))
  if (q.character) parts.push(translateToken(q.character, zh))
  if (q.trigger) {
    const token = translateToken(q.trigger, zh)
    parts.push(zh ? (token.includes('诱发') ? token : `${token}诱发`) : token)
  }
  if (q.timing) parts.push(translateToken(q.timing, zh))
  if (q.context) parts.push(translateToken(q.context, zh))
  if (q.onset) parts.push(formatDuration(q.onset, zh))
  else if (time) parts.push(time)
  if (q.episodeDuration) {
    const text = formatDuration(q.episodeDuration, zh)
    parts.push(zh ? `每次 ${text}` : `${text} each`)
  }
  if (q.frequency) parts.push(formatFrequency(q.frequency, zh))
  if (q.relief) {
    const token = translateToken(q.relief, zh)
    parts.push(zh ? (token.includes('缓解') ? token : `${token}缓解`) : token)
  }
  if (q.severity !== undefined) parts.push(formatSeverity(q.severity, zh))
  if (q.example) parts.push(translateToken(q.example, zh))
  if (q.source) parts.push(translateToken(q.source, zh))
  if (q.years !== undefined) {
    parts.push(typeof q.years === 'number' ? (zh ? `${q.years} 年` : `${q.years}y`) : formatDuration(q.years, zh))
  }
  if (q.current !== undefined) {
    parts.push(q.current ? (zh ? '目前仍在' : 'Current') : (zh ? '已戒' : 'Quit'))
  }
  if (q.quitAgo) {
    const text = formatDuration(q.quitAgo, zh)
    parts.push(zh ? `已戒 ${text}` : `Quit ${text}`)
  }
  if (q.adherence) parts.push(translateToken(q.adherence, zh))
  if (q.stoppedAgo) {
    const text = formatDuration(q.stoppedAgo, zh)
    parts.push(zh ? `停药 ${text}` : `Stopped ${text}`)
  }

  if (parts.length === 0) return baseName
  return zh ? `${baseName}（${parts.join('，')}）` : `${baseName} (${parts.join(', ')})`
}

export function hasRenderableHandoff(handoff: PrevisitHandoff | undefined): handoff is PrevisitHandoff {
  if (!handoff) return false
  return (
    handoff.degraded === true
    || handoff.messages.length > 0
    || handoff.visitFacts.facts.length > 0
    || handoff.visitFacts.clues.length > 0
    || handoff.questions.length > 0
    || handoff.priority !== undefined
    || handoff.summary !== undefined
    || handoff.departmentMismatch !== undefined
  )
}

export function isDegradedHandoff(handoff: PrevisitHandoff): boolean {
  if (handoff.degraded === true) return true
  const hasStructuredContent = (
    handoff.visitFacts.facts.length > 0
    || handoff.questions.length > 0
    || handoff.priority !== undefined
    || handoff.summary !== undefined
    || handoff.departmentMismatch !== undefined
  )
  if (hasStructuredContent) return false
  if (handoff.organized === true) return false
  return handoff.organized === false || handoff.messages.length > 0
}

export interface GroupedHandoffFacts {
  readonly present: readonly VisitFact[]
  readonly absent: readonly VisitFact[]
  readonly unknown: readonly VisitFact[]
  readonly notAsked: readonly VisitFact[]
}

export function groupFactsByStatus(facts: readonly VisitFact[]): GroupedHandoffFacts {
  const present: VisitFact[] = []
  const absent: VisitFact[] = []
  const unknown: VisitFact[] = []
  const notAsked: VisitFact[] = []
  for (const fact of facts) {
    if (fact.status === 'present') present.push(fact)
    else if (fact.status === 'absent') absent.push(fact)
    else if (fact.status === 'unknown') unknown.push(fact)
    else notAsked.push(fact)
  }
  return { present, absent, unknown, notAsked }
}

export function deriveHandoffLeadSummary(handoff: PrevisitHandoff, zh: boolean): string | undefined {
  if (handoff.summary) return handoff.summary
  const presentFacts = handoff.visitFacts.facts.filter(fact => fact.status === 'present')
  if (presentFacts.length === 0) return undefined
  const pieces = presentFacts.map(fact => {
    const text = formatVisitFactLabel(fact, zh)
    if (fact.subject === 'self') return text
    return `${formatFactSubject(fact.subject, zh)}：${text}`
  })
  return pieces.join(zh ? '；' : '; ')
}

export function formatShortDate(isoDate: string | undefined): string | undefined {
  if (!isoDate) return undefined
  const parts = isoDate.split('-')
  if (parts.length === 3 && parts[1] && parts[2]) {
    return `${parts[1]}-${parts[2]}`
  }
  return isoDate
}

export interface HighlightSegment {
  readonly text: string
  readonly highlighted: boolean
}

export function splitHighlightSegments(text: string, quotes: readonly string[]): HighlightSegment[] {
  const validQuotes = [...new Set(quotes.filter(quote => quote.length > 0))]
  if (validQuotes.length === 0) return [{ text, highlighted: false }]

  const ranges: Array<{ start: number; end: number }> = []
  for (const quote of validQuotes) {
    let cursor = 0
    while (cursor < text.length) {
      const idx = text.indexOf(quote, cursor)
      if (idx === -1) break
      ranges.push({ start: idx, end: idx + quote.length })
      cursor = idx + quote.length
    }
  }
  if (ranges.length === 0) return [{ text, highlighted: false }]

  ranges.sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: Array<{ start: number; end: number }> = []
  for (const range of ranges) {
    const last = merged.at(-1)
    if (!last || range.start > last.end) {
      merged.push({ ...range })
    } else if (range.end > last.end) {
      last.end = range.end
    }
  }

  const segments: HighlightSegment[] = []
  let pos = 0
  for (const range of merged) {
    if (range.start > pos) {
      segments.push({ text: text.slice(pos, range.start), highlighted: false })
    }
    segments.push({ text: text.slice(range.start, range.end), highlighted: true })
    pos = range.end
  }
  if (pos < text.length) {
    segments.push({ text: text.slice(pos), highlighted: false })
  }
  return segments
}
