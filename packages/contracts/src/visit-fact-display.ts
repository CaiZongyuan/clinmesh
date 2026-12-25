import type { VisitFact, visitFactVocabulary } from './visit-facts.ts'

type VocabularyKey = keyof typeof visitFactVocabulary.shape
export const visitFactConceptNames = {
  'symptom.chest-discomfort': '胸部不适',
  'symptom.chest-discomfort.now': '此刻胸部不适',
  'symptom.chest-discomfort.at-rest': '静息时发作',
  'symptom.chest-discomfort.nocturnal': '夜间发作',
  'symptom.radiation': '其他部位同时不适',
  'symptom.diaphoresis': '出汗',
  'symptom.dyspnea': '气促',
  'symptom.syncope': '晕厥',
  'symptom.dizziness': '头晕',
  'symptom.abdominal-pain': '腹痛',
  'symptom.acid-reflux': '反酸',
  'symptom.sleep-disturbance': '睡眠差',
  'symptom.exercise-intolerance': '活动耐量下降',
  'history.hypertension': '高血压',
  'history.diabetes': '糖尿病',
  'history.dyslipidemia': '血脂异常',
  'history.myocardial-infarction': '心肌梗死',
  'history.coronary-disease': '冠心病',
  'behavior.smoking': '吸烟',
  'med.antihypertensive': '降压药',
  'med.lipid-lowering': '降脂药',
  'med.antacid': '胃药 / 抑酸药',
} as const satisfies Record<VocabularyKey, string>

export function visitFactDisplayName({ concept, conceptName }: Pick<VisitFact, 'concept' | 'conceptName'>): string {
  return Object.hasOwn(visitFactConceptNames, concept) ? visitFactConceptNames[concept as VocabularyKey] : conceptName ?? concept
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
  emotion: '情绪变化',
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

export function formatFactStatus(
  status: VisitFact['status'],
  zh: boolean,
  unknownReason?: VisitFact['unknownReason'],
): string {
  if (status === 'unknown' && unknownReason === 'declined') {
    return zh ? '拒答' : 'Declined'
  }
  return zh ? STATUS_LABELS_ZH[status] : STATUS_LABELS_EN[status]
}

type LabelFact = Pick<VisitFact, 'concept' | 'conceptName' | 'q' | 'time'>

function details(fact: LabelFact, zh: boolean, patient = false) {
  const parts: string[] = []
  const { q, time } = fact

  if (q.location) parts.push(translateToken(q.location, zh))
  if (q.character) parts.push(translateToken(q.character, zh))
  for (const item of q.additionalCharacters ?? []) parts.push(translateToken(item, zh))
  for (const item of [q.trigger, ...q.additionalTriggers ?? []]) {
    if (!item) continue
    const token = translateToken(item, zh)
    if (patient) {
      parts.push(item === 'exertion' ? '活动累了会出现' : token + '时会出现')
      continue
    }
    parts.push(zh ? (token.includes('诱发') ? token : `${token}诱发`) : token)
  }
  if (q.timing) parts.push(translateToken(q.timing, zh))
  if (q.context) parts.push(translateToken(q.context, zh))
  if (q.onset) parts.push(formatDuration(q.onset, zh))
  if (time && !parts.includes(time)) parts.push(time)
  if (q.episodeDuration) {
    const text = formatDuration(q.episodeDuration, zh)
    parts.push(zh ? `每次 ${text}` : `${text} each`)
  }
  if (q.frequency) parts.push(formatFrequency(q.frequency, zh))
  if (q.relief) {
    const token = translateToken(q.relief, zh)
    if (patient && q.relief === 'rest') parts.push('休息后会好转')
    else parts.push(zh ? (token.includes('缓解') ? token : `${token}缓解`) : token)
  }
  if (q.severity !== undefined) parts.push(formatSeverity(q.severity, zh))
  if (q.example) parts.push(translateToken(q.example, zh))
  if (q.source) parts.push(translateToken(q.source, zh))
  if (q.medicationName) parts.push(q.medicationName)
  if (q.dose) parts.push(q.dose)
  if (q.amount) parts.push(q.amount)
  if (q.years !== undefined) {
    parts.push(typeof q.years === 'number' ? (zh ? `${q.years} 年` : `${q.years}y`)
      : typeof q.years === 'object' && 'estimate' in q.years ? (zh ? `约${q.years.estimate}` : `~${q.years.estimate}`)
      : formatDuration(q.years, zh))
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

  return parts
}

export function formatPatientFact(fact: LabelFact & Pick<VisitFact, 'status' | 'unknownReason'>): string {
  const name = visitFactDisplayName(fact)
  const now = fact.concept.endsWith('.now') && name.startsWith('此刻')
  const topic = now ? name.slice(2) : fact.concept === 'symptom.syncope' ? '晕过去' : name
  const verb = fact.concept.startsWith('med.') ? '用' : ''
  const statement = {
    present: verb + topic,
    absent: '没有' + verb + topic,
    unknown: fact.unknownReason === 'declined' ? '暂不回答有没有' + verb + topic : '说不清有没有' + verb + topic,
    'not-asked': '有没有' + verb + topic,
  }[fact.status]
  const time = fact.time ?? (now ? '现在' : '')
  const parts = details({ ...fact, time: null }, true, fact.status === 'present')
  return [time + statement, ...parts.filter(part => part !== time)].join('，')
}

export function formatVisitFactLabel(fact: LabelFact, zh: boolean): string {
  const baseName = visitFactDisplayName(fact)
  const parts = details(fact, zh)
  if (parts.length === 0) return baseName
  return zh ? `${baseName}（${parts.join('，')}）` : `${baseName} (${parts.join(', ')})`
}
