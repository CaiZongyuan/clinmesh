import { z } from 'zod'
import { reviewItemSchema, answerSchema, cardSchema, type Card, type IntakeInput } from '@clinmesh/contracts/patient-channel'

export class InvalidAnswer extends Error {}
export class IntakeConflict extends Error { readonly code = 'EXPECTED_VERSION_CONFLICT' }
const warnings: [string, RegExp][] = [
  ['持续胸痛', /(?:持续|一直|不停).{0,8}胸.{0,3}[疼痛]|胸.{0,3}[疼痛].{0,10}(?:持续|一直|不缓解|不停|没停|小时|分钟)/],
  ['晕厥', /晕厥|昏厥|晕倒|失去意识/],
  ['呕血或黑便', /呕血|吐血|黑便|柏油样便/],
  ['进行性呼吸困难', /(?:越来越|加重|进行性).{0,5}(?:气短|喘|呼吸)|(?:气短|喘|呼吸).{0,6}(?:越来越|加重|恶化)/],
  ['进行性吞咽困难', /(?:越来越|加重|进行性).{0,5}(?:吞咽|咽不下)|吞咽.{0,6}(?:越来越|加重|恶化)/],
]

const negationPrefix = /^(?:(?:患者|本人|我|目前|现在|暂时?|一直|至今|从未|均|都|也|并|尚)*)(?:否认|没有|无(?!力|法|意识|缓解|好转|休止)(?:明显)?|未(?:出现|见|发生|有)?|不伴|并无|绝无)/
const affirmationPrefix = /^(?:有|出现|存在|发生)/
const chestSite = /胸|心前区|心口/
const immediate = /现在|目前|正在|此刻|这会儿?|眼下|当下|仍然?|还在|依然|此时/
const presentMoment = /现在|目前|正在|此刻|这会儿?|眼下|当下|此时/
const habitualTrigger = /平时|平常|一般|发作时|活动时|快步走|快走|走快|爬(?:[一二两三四五六七八九十\d]+层)?楼梯?|爬楼|上楼|上坡|运动时?|劳累时?|情绪紧张|紧张时/
const discomfort = /痛|疼|闷|紧|难受|不舒服|不适|压迫|压榨|没缓解|未缓解|不缓解/
const otherSite = /头|胃|肚|腹|腿|膝|脚|手|牙|肩|腰|背|嗓子|咽喉/
const settled = /(?:不再|不|没|没有|无|否认)(?:感觉|觉得|明显|出现|任何|再|那么|很|太|一点)?(?:胸部?|胸口|心口|心前区)?(?:发|很|非常)?(?:痛|疼|闷|紧|不舒服|不适|难受)|(?:已(?:经)?|完全|都|全)?(?:好了|没事|正常|缓解了|已缓解|已经缓解)/

// A current statement may omit the site after an affirmative chest complaint.
// Use the same interpretation for urgent stopping and the pending safety check.
export function chestStatus(text: string, context = false, prompted = false) {
  let relevant = context
  let state: 'absent' | 'unclear' | 'unrelated' = context ? 'unclear' : 'unrelated'
  for (const part of text.replace(/\s/g, '').split(/[，。；,;！!？?]|但是?|不过|然而|却|而是/)) {
    if (!part) continue
    const explicit = chestSite.test(part)
    if (explicit) relevant = true
    if (!relevant) continue
    if (!explicit && otherSite.test(part)) continue
    if (settled.test(part) && !/(?:不|没有|没|未)缓解/.test(part)) {
      if (immediate.test(part) || prompted || /已(?:经)?缓解/.test(part)) state = 'absent'
      if (explicit && negationPrefix.test(part)) relevant = false
      continue
    }
    if (negationPrefix.test(part) && !/(?:不|没有|没|未)缓解/.test(part)) {
      if (explicit || prompted || immediate.test(part)) state = 'absent'
      if (explicit) relevant = false
      continue
    }
    if (state === 'unrelated') state = 'unclear'
    if (/(?:说不清|不确定|不知道|记不清)/.test(part)) continue
    // Habitual exertional or situational symptom descriptions ("平时快步走或爬楼梯时会出现前胸闷胀")
    // still establish chest relevance ('unclear') on turn 1, but never indicate active resting discomfort.
    if (habitualTrigger.test(part) && !presentMoment.test(part)) continue
    if ((immediate.test(part) || prompted) && (discomfort.test(part) || /^(?:有|是|还在|仍有)$/.test(part))) return 'present'
  }
  return state
}
const chestPain = /[疼痛]|压迫|压榨|针刺|闷痛|绞痛|刺痛|紧缩/
const persistentDuration = /持续|一直|不停|不缓解|没停/

function affirmedSegments(text: string): string[] {
  const affirmed: string[] = []
  for (const clause of text.replace(/\s/g, '').split(/[，。；,;！!？?]|但是?|不过|然而|却|而是?|伴有|伴随|同时|而且|并且|还有/)) {
    let negated = false
    for (const item of clause.split(/、|以及|或者|[和与及或]/)) {
      if (!item) continue
      if (negationPrefix.test(item) || /^(?:我|患者)?(?:现在|目前)?(?:胸口?|心口)(?:已经|也)?不[痛疼闷紧]/.test(item)) {
        negated = true
      } else if (affirmationPrefix.test(item)) {
        negated = false
        affirmed.push(item)
      } else if (!negated) {
        affirmed.push(item)
      }
    }
  }
  return affirmed
}

function answerText(card: Card, value: Extract<IntakeInput, { action: 'answer' }>['value']): string {
  if (Array.isArray(value)) {
    return card.options.filter(item => !exclusive(item.id) && value.includes(item.id)).map(item => item.label).join('、')
  }
  if (typeof value !== 'string' || exclusive(value)) return ''
  const selected = card.options.find(item => item.id === value)
  return selected?.label ?? value
}

export function screen(answer: Extract<IntakeInput, { action: 'answer' }>, card: Card, turns: readonly Turn[] = []) {
  const current = answerText(card, answer.value)
  // Preserve the temporal modifier before splitting lists at “还有”.
  const parts = affirmedSegments(current.replace(/(现在|目前|正在|此刻)还有/g, '$1仍有'))
  const matched = new Set(warnings.filter(([, pattern]) => parts.some(part => pattern.test(part))).map(([label]) => label))
  const prompted = card.id === 'now'
  const chestContext = prompted || (card.id === 'correction' && turns.some(turn =>
    chestStatus(answerText(turn.card, turn.answer.value)) === 'unclear'))
  if (chestStatus(current, chestContext, prompted) === 'present') matched.add('当前胸部不适')
  if (!matched.has('持续胸痛')) {
    const context = new Map<string, string[]>()
    // A narrative may be unstructured in the ledger but still contain a red flag.
    for (const turn of turns) {
      const prior = affirmedSegments(answerText(turn.card, turn.answer.value))
      if (prior.length) context.set(turn.card.id, prior)
    }
    if (parts.length) context.set(card.id, parts)
    // Other cards can describe chest pain too. Keep unrelated symptoms (e.g.
    // a headache) from supplying pain solely because another card mentions the chest.
    const chestReports = [...context.values()].filter(segments =>
      segments.some(part => chestSite.test(part) && chestPain.test(part)))
    const locationParts = [...(context.get('complaint') ?? []), ...(context.get('site') ?? []), ...chestReports.flat()]
    const painParts = [...locationParts, ...(context.get('quality') ?? [])]
    const durationParts = [...locationParts, ...(context.get('duration') ?? [])]
    const hasChest = locationParts.some(part => chestSite.test(part))
    const hasPain = painParts.some(part => chestPain.test(part))
    const hasPersistent = (card.id === 'duration' && answer.value === 'continuous')
      || turns.some(turn => turn.card.id === 'duration' && turn.answer.value === 'continuous')
      || durationParts.some(part => persistentDuration.test(part))
    if (hasChest && hasPain && hasPersistent) matched.add('持续胸痛')
  }
  return [...matched]
}
const option = (id: string, label: string) => ({ id, label })
const unknown = [option('unsure', '记不清'), option('unchecked', '没查过')]
const none = option('none', '以上都没有')
const group = (id: string, label: string, ...choices: Card['options']) => ({ id, label, options: [...choices, none, ...unknown] })

export function cards(respondent: 'self' | 'family', complaint: string, packs: string[]): Card[] {
  const who = respondent === 'family' ? '患者' : '您'
  function card(item: string, kind: Card['kind'], question: string, options: Card['options'] = []): Card {
    return { id: item, version: 1, item, kind, ...(kind === 'time' ? { allowText: true } : {}), question: who + question, options: [...options, ...unknown], groups: [] }
  }
  const history = card('history', 'history', '有哪些情况需要告诉医生？')
  history.groups = [
    group('past', '既往史', option('surgery', '做过手术'), option('hospitalized', '住过院')),
    group('medication', '近期用药', option('regular', '长期用药'), option('recent', '临时用药')),
    group('allergy', '过敏史', option('drug', '药物过敏'), option('food', '食物过敏')),
    group('family', '家族史', option('similar', '亲属有类似症状'), option('inherited', '家族有遗传病史')),
    group('personal', '个人史', option('smoking', '吸烟'), option('alcohol', '饮酒')),
  ]
  if (packs.includes('reproductive')) history.groups.push(
    group('menstrual', '月经史', option('irregular', '月经不规律'), option('stopped', '已停经')),
    group('obstetric', '婚育史', option('married', '已婚'), option('pregnancy', '怀孕过'), option('birth', '生育过')))
  const detailed = /痛|疼|闷|胀/.test(complaint) || packs.includes('detailed')
  return [
    card('complaint', 'text', '这次主要哪里不舒服？'),
    card('onset', 'time', '大约什么时候开始不舒服的？'),
    ...(detailed ? [card('site', 'text', '具体哪个部位最不舒服？'),
      card('quality', 'single', '感觉更像哪一种？', [option('sharp', '针刺感'), option('pressure', '压迫感'), option('other', '其他感觉')])] : []),
    card('duration', 'single', '每次不舒服会持续多久？', [option('brief', '几分钟以内'), option('hours', '几个小时'), option('continuous', '一直持续')]),
    { ...card('severity', 'number', '现在有多难受（0 分没感觉，10 分最严重）？'), unit: '分' },
    card('associated', 'multiple', '还有哪些伴随症状或诱因、缓解因素？', [option('cough', '咳嗽'), option('nausea', '恶心'),
      option('exercise', '活动时加重'), option('rest', '休息后缓解'), option('syncope', '晕厥'), option('bleeding', '呕血或黑便'),
      option('breath', '呼吸越来越困难'), option('swallow', '吞咽越来越困难'), none]), history,
  ]
}

export const extractionSchema = z.strictObject({ code: z.string().min(1), label: z.string().min(1),
  presence: z.enum(['present', 'absent', 'unknown', 'not-asked']), quote: z.string() })
export type Extraction = z.infer<typeof extractionSchema>
export const observationSchema = z.strictObject({
  item: z.enum([
    'complaint', 'site', 'radiation', 'intent', 'now',
    'onset', 'duration', 'frequency', 'severity',
    'associated', 'medication', 'allergy',
    'trigger', 'relief', 'report',
    'pastHistory', 'familyHistory', 'smoking',
  ]),
  presence: z.enum(['present', 'absent', 'unknown']), quote: z.string().trim().min(1).max(120),
})
export type Observation = z.infer<typeof observationSchema>
export type IntakeSuggestion = { card: Card; observations: Observation[] }
export const turnSchema = z.strictObject({
  card: z.transform(value => cardSchema.parse(value)), answer: z.transform(value => answerSchema.parse(value)),
  target: z.string().transform(value => reviewItemSchema.parse(value)).optional(),
  observations: z.array(observationSchema).max(12).optional(),
  answerId: z.string().min(1), extracted: z.array(extractionSchema), at: z.iso.datetime({ offset: true }),
})
export type Turn = z.output<typeof turnSchema>

function choices(id: string, options: Card['options'], values: string[]): Extraction[] {
  const selected = options.filter(item => values.includes(item.id))
  if (!values.length || selected.length !== values.length || (values.length > 1 && values.some(exclusive))) throw new InvalidAnswer()
  const uncertain = values.some(value => unknown.some(item => item.id === value))
  return options.filter(item => !exclusive(item.id)).map(item => ({
    code: `${id}-${item.id}`, label: item.label, quote: uncertain || values.includes('none') ? selected[0]!.label : values.includes(item.id) ? item.label : '',
    presence: uncertain ? 'unknown' : values.includes('none') ? 'absent' : values.includes(item.id) ? 'present' : 'not-asked',
  }))
}

const exclusive = (id: string) => ['none', 'unsure', 'unchecked'].includes(id)

const QUESTION_ONLY_CLAUSE_RE =
  /(?:[?？]$|(?:是不是|会不会|要不要|能不能|需不需要|用不用|可以吗|行吗|正常吗|严重吗|有危险吗|怎么回事|怎么办|啥原因|什么原因|什么病|要紧吗|吃什么药|需要空腹吗|吗$|呢$))/
const UNCERTAINTY_STATEMENT_RE = /^(?:我|患者|本人)?(?:实在|真|也|还是)?(?:不确定|不清楚|不知道|记不清|说不清|分不清|不太确定|不太清楚)/
const VOCATIVE_ONLY_RE = /^(?:医生|大夫|您好|你好|请问|我想问|想问一下|帮我看看)$/

export function isPatientQuestionClause(raw: string): boolean {
  const cleaned = raw.trim().replace(/^[，。；,;！!\s]+|[，。；,;！!\s]+$/g, '')
  if (!cleaned) return false
  if (VOCATIVE_ONLY_RE.test(cleaned)) return true
  if (!/[?？]$/.test(cleaned) && UNCERTAINTY_STATEMENT_RE.test(cleaned)) return false
  return QUESTION_ONLY_CLAUSE_RE.test(cleaned)
}

export function isPatientQuestionOnly(text: string): boolean {
  const parts = text
    .split(/(?<=[?？])|[，。；,;！!]+/)
    .map(part => part.trim())
    .filter(Boolean)
  if (parts.length === 0) return false
  return parts.every(part => isPatientQuestionClause(part))
}

const SHORT_DENIAL_RE = /^(?:(?:我|患者|本人|目前|现在|平时|最近|之前|以前|暂时)?(?:都|也)?(?:没有|没|无|否认|未|不过敏|没吃过?|没用过?|不吃药|不抽烟|都不|都没|全无)(?:过敏|吃药|用药|服药|症状|不适|明显不适)?)[。.!！]?$/
const ALLERGY_RELEVANT_RE = /过敏|皮疹|风团|荨麻疹|青霉素|头孢|磺胺|阿莫西林|链霉素|解热镇痛|造影剂|碘|海鲜|芒果|花粉|食物|药物/
const MEDICATION_RELEVANT_RE = /吃.{0,6}药|服药|服用|用药|药名|药盒|片|粒|胶囊|注射|胰岛素|降压|降糖|降脂|他汀|阿司匹林|氨氯地平|硝苯地平|氯吡格雷|波立维|替格瑞洛|美托洛尔|倍他乐克|普利|沙坦|硝酸甘油|二甲双胍|中药|保健品|停药|没吃|未吃|没用/
const UNRELATED_HISTORY_RE = /兄长|哥哥|姐姐|父亲|母亲|我爸|我妈|父母|家族|亲属|支架|搭桥|抽烟|吸烟|高血压|糖尿病|外院|带了.{0,10}报告|检查报告|体检报告/
const UNRELATED_SYMPTOM_RE = /快步走|快走|爬楼|上坡|诱发|发作|持续.{0,6}(?:分钟|小时|秒)|停下来|休息.{0,6}缓解|大汗|晕厥|几分|难受|不舒服|胸骨后|胸口|胸闷|胸痛|发紧|静息痛|每周|每天|气短|心慌/

export function isRelevantAllergyAnswer(quote: string): boolean {
  const cleaned = quote.trim()
  if (!cleaned) return false
  if (SHORT_DENIAL_RE.test(cleaned) || ALLERGY_RELEVANT_RE.test(cleaned)) return true
  return !UNRELATED_HISTORY_RE.test(cleaned) && !UNRELATED_SYMPTOM_RE.test(cleaned)
}

export function isRelevantMedicationAnswer(quote: string): boolean {
  const cleaned = quote.trim()
  if (!cleaned) return false
  if (SHORT_DENIAL_RE.test(cleaned) || MEDICATION_RELEVANT_RE.test(cleaned)) return true
  return !UNRELATED_HISTORY_RE.test(cleaned) && !UNRELATED_SYMPTOM_RE.test(cleaned)
}

export function extract(card: Card, answer: Extract<IntakeInput, { action: 'answer' }>): Extraction[] {
  const { value } = answer
  if (answer.cardId !== card.id || answer.version !== card.version) throw new InvalidAnswer()
  if (card.kind === 'history') {
    if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== card.groups.length) throw new InvalidAnswer()
    return card.groups.flatMap(item => choices(item.id, item.options, value[item.id] ?? []))
  }
  if (card.allowText && typeof value === 'string' && ['multiple', 'single', 'number'].includes(card.kind)
    && !card.options.some(option => option.id === value)) {
    // Do not infer a score or positive/negative symptoms from an ambiguous narrative.
    return [{ code: card.item, label: card.question, presence: 'unknown', quote: value }]
  }
  if (card.kind === 'multiple') {
    if (!Array.isArray(value)) throw new InvalidAnswer()
    return choices(card.id, card.options, value)
  }
  const uncertain = unknown.find(item => item.id === value || item.label === value)
    || (typeof value === 'string' && /^(?:不清楚|不知道|不详|说不清.*|记不清.*|不记得)$/.test(value))
    || (card.id === 'complaint' && typeof value === 'string' && isPatientQuestionOnly(value))
  const selected = card.options.find(item => item.id === value)
  if (!uncertain && ((card.kind === 'number' && typeof value !== 'number') || (card.kind === 'single' && !selected)
    || (card.kind === 'text' && typeof value !== 'string') || (card.kind === 'time' && !(card.allowText && typeof value === 'string') && !z.iso.datetime({ local: true, precision: -1 }).safeParse(value).success))) throw new InvalidAnswer()
  const quote = selected?.label ?? `${value}${typeof value === 'number' ? card.unit ?? '' : ''}`
  // Not taking a long-term drug leaves recent or short-term use unknown.
  if (card.item === 'medication' && /^(?:没有|没|未)长期(?:吃药|用药|服药)[。.]?$/.test(quote)) {
    return [{ code: card.item, label: card.question, presence: 'unknown', quote }]
  }
  // Off-topic narrative answers to allergy/medication questions (e.g., family history or smoking/HTN)
  // must not be falsely recorded as present allergy/medication facts.
  if (card.kind === 'text' && !uncertain && card.item === 'allergy' && !isRelevantAllergyAnswer(quote)) {
    return [{ code: card.item, label: card.question, presence: 'not-asked', quote }]
  }
  if (card.kind === 'text' && !uncertain && card.item === 'medication' && !isRelevantMedicationAnswer(quote)) {
    return [{ code: card.item, label: card.question, presence: 'not-asked', quote }]
  }
  const denied = card.kind === 'text' && (/^(?:否认|没有|无)(?:不适|症状)?$/.test(quote)
    || (card.id === 'allergy' && /^(?:否认|没有|无)(?:药物?)?过敏(?:史)?[。.]?$/.test(quote))
    || (card.id === 'medication' && /^(?:最近)?(?:没有|没)(?:吃药|用药)[。.]?$/.test(quote))
    || (card.id === 'now' && /^(?:现在|目前)?(?:没有|无)(?:不舒服|不适|症状)[。.]?$/.test(quote))
    || (card.id === 'associated' && /^(?:没有|无)其他(?:不适|症状)[。.]?$/.test(quote)))
  return [{ code: card.item, label: card.question, presence: uncertain ? 'unknown' : denied ? 'absent' : 'present', quote }]
}

export function unasked(card: Card): Extraction[] {
  const groups = card.kind === 'history' ? card.groups : card.kind === 'multiple' ? [card] : []
  const covered = groups.length ? groups.flatMap(item => item.options.filter(choice => !exclusive(choice.id))
    .map(choice => ({ code: `${item.id}-${choice.id}`, label: choice.label }))) : [{ code: card.id, label: card.question }]
  return covered.map(item => ({ ...item, presence: 'not-asked', quote: '' }))
}

export function conversation(turns: readonly Turn[]) {
  return turns.map(({ card, answer }) => {
    const value = answer.value
    if (Array.isArray(value)) return { item: card.item, question: card.question,
      answer: card.options.filter(option => value.includes(option.id)).map(option => option.label).join('、') }
    if (typeof value !== 'string' && typeof value !== 'number') throw new InvalidAnswer()
    return { item: card.item, question: card.question, answer: card.options.find(option => option.id === value)?.label
      ?? (typeof value === 'number' ? `${value}${card.unit ?? ''}` : value) }
  })
}
