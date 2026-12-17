import { buildPrevisitSummaryFacts, detectVisitIntents, intakeFacts, relief } from './previsit-facts.ts'
import { intakeControls, type Card } from '@clinmesh/contracts/patient-channel'
import { cards, chestStatus, conversation, isPatientQuestionClause, isRelevantAllergyAnswer, isRelevantMedicationAnswer, type Turn } from './previsit.ts'

const chest = /胸|心口|心前区/
const checkup = /^(?:上个月|上周|去年|最近|昨天|今天)?体检(?:说|提示|发现)/
const onset = /今天|昨天|前天|今早|昨晚|上周|上个月|[数几半一二两三四五六七八九十百\d]+个?(?:天|日|周|星期|月|年)|小时前|分钟前/
const duration = /(?:每次|持续|大概|约)?.{0,4}(?:分钟|秒钟|小时|一会儿|一直持续)(?!前)/
const now = /(?:现在|目前|此刻|这会儿).{0,8}(?:痛|疼|好|闷|紧|缓解|不舒服|不适|没事|没有|正常)/
const labels: Record<string, string> = {
  trigger: '诱因', relief: '缓解因素', report: '自述检查', complaint: '主诉', site: '不适部位', radiation: '放射部位',
  intent: '就诊目的', now: '目前症状', onset: '起病时间', duration: '持续时间', frequency: '发作频次',
  severity: '程度', medication: '近期用药', allergy: '过敏史', associated: '伴随症状',
  pastHistory: '既往病史', familyHistory: '家族史', smoking: '个人史', 'risk-factors': '病史与危险因素', riskFactors: '病史与危险因素',
  correction: '患者更正', review: '补充说明',
}
const RELATIVE_HISTORY_RE = /我爸|我妈|家人|家属|父|母|爸爸|妈妈|兄长|哥哥|姐姐|兄弟|亲属|家族/
const ACTUAL_REPORT_OBS_RE = /体检|报告|CTA|CT|心电图|造影|彩超|超声|化验|血脂|胆固醇|低密度脂蛋白|片子|检查结果|外院.{0,8}(?:检查|结果|资料)/

function prompt(id: string, question: string, kind: Card['kind'] = 'text', hints: string[] = []): Card {
  const control = id === 'severity' || id === 'duration' || id === 'onset' ? intakeControls[id] : undefined
  return { ...(control && { control }), id, item: id, version: 1, question, kind, allowText: true, groups: [],
    ...(kind === 'number' && { unit: '分' }),
    options: [...hints.map((label, index) => ({ id: 'hint-' + index, label })),
      { id: 'unsure', label: '记不清' }, { id: 'unchecked', label: '没查过' }] }
}

export const correctionCard = prompt('correction', '有哪些内容要更正或补充？')
export const reviewCard = prompt('review', '还有什么想补充的情况吗？')

export function remainingQuestions(respondent: 'self' | 'family', packs: string[], turns: Turn[]) {
  if (!packs.includes('conversation')) return cards(respondent, turns[0]?.extracted[0]?.quote ?? '', packs).slice(turns.length)
  const who = respondent === 'family' ? '患者' : '您'
  const answers = conversation(turns)
  const text = answers.map(entry => entry.answer).join('。')
  const covered = new Set<string>(turns.flatMap(turn => turn.observations?.flatMap(item => {
    if (item.item === 'allergy' && !isRelevantAllergyAnswer(item.quote)) return []
    if (item.item === 'medication' && !isRelevantMedicationAnswer(item.quote)) return []
    return [item.item]
  }) ?? []))
  const hasRelevantTurnAnswer = (cardId: string) => {
    const matching = answers.filter(entry => entry.item === cardId)
    if (matching.length === 0) return false
    if (cardId === 'allergy') {
      return matching.some(entry => isRelevantAllergyAnswer(entry.answer)) || matching.length >= 2
    }
    if (cardId === 'medication') {
      return matching.some(entry => isRelevantMedicationAnswer(entry.answer)) || matching.length >= 2
    }
    return true
  }
  const result: Card[] = []
  function add(card: Card, answered?: RegExp, evidence = text) {
    if ((card.id === 'now' || !covered.has(card.id)) && !hasRelevantTurnAnswer(card.id) && !answered?.test(evidence)) result.push(card)
  }
  add(prompt('complaint', who + '这次主要哪里不舒服？'))
  if (chestStatus(text) === 'unclear') add(prompt('now', who + '现在还有胸部不适吗？', 'text', ['现在没有不舒服', '现在还不舒服']))
  const symptoms = text.split(/[，。；,;]+/).filter(clause => !checkup.test(clause)).join('。')
  add(prompt('onset', who + '大约什么时候开始不舒服的？', 'time', ['今天', '最近一周']), onset, symptoms)
  const chestContext = chest.test(text)
  if (chestContext || /反复|每次|发作|痛|疼|闷|间断/.test(text)) {
    add(prompt('duration', who + '每次不舒服会持续多久？', 'text', ['两三分钟', '一直持续']), duration)
    add(prompt('severity', who + '发作时最难受有几分（0 分没感觉，10 分最严重）？', 'number'), /(?:10|[0-9一二三四五六七八九十])\s*分(?!钟)/)
  } else if (!/复查|咨询|体检/.test(text)) {
    add(prompt('associated', who + '还有其他不舒服的地方吗？', 'text', ['没有其他不适']), /伴有|还会|也有|还[有伴]|没有其他/)
  }
  add(prompt('medication', who + '最近在吃什么药？', 'text', ['没有长期吃药', '记不清药名']), /吃.{0,6}药|用药|服用|药名|长期服/)
  add(prompt('allergy', who + '对什么药物过敏吗？', 'text', ['没有药物过敏']), /过敏/)
  add(prompt('site', who + '最不舒服的位置大概在哪里？', 'text', ['胸骨后 / 胸口正中', '上腹 / 剑突下', '说不清 / 其他位置']), /胸骨后|胸口|心口|心前区|左胸|右胸|上腹|下腹|脐周|额头|头部|头[痛疼]|胃|肚|膝|腿|腰|背|嗓子|咽喉/)
  if (chestContext) {
    add(
      prompt('associated', who + '发作时还会伴有出冷汗、气短、心慌、头晕或恶心等感觉吗？', 'text', ['以上都没有', '记不清']),
      /出冷汗|大汗|气短|喘不上气|心慌|心悸|头晕|恶心|呕吐|以上都没有|没有其他|无明显伴随/,
    )
    add(
      prompt('radiation', who + '发作时除了胸口，还会牵扯或放射到肩膀、手臂、下颌或后背吗？', 'text', ['没有牵扯到其他位置']),
      /放射|牵扯|串痛|左肩|左臂|下颌|下巴|后背|肩背|没有牵扯|无放射/,
    )
    add(
      prompt('frequency', who + '最近这一周大概发作过几次？', 'text', ['偶尔 1 次', '每周 2～3 次', '几乎每天都有']),
      /每天|每日|每周|一周.{0,4}次|发作.{0,4}次|好几次|频次/,
    )
    add(
      prompt('risk-factors', who + '平时有高血压、糖尿病、血脂偏高、吸烟或直系亲属早发心脏病等情况吗？', 'text', ['以上都没有', '记不清']),
      /(?:高血压|糖尿病|高血脂|血脂偏高).*(?:抽烟|吸烟)|(?:抽烟|吸烟).*(?:高血压|糖尿病|高血脂|血脂偏高)|以上都没有/,
    )
  }
  return result
}

const medication = /吃.{0,6}药|用药|服用|药名|长期服/
const denials = {
  allergy: /(?:无|没有|否认)(?:药物?)?过敏|不过敏/,
  medication: /(?:没有|没|未|否认)(?:在|长期|近期)?(?:吃药|服药|服用|用药)/,
}

function topic(part: string) {
  if (part.includes('过敏')) return 'allergy'
  if (checkup.test(part)) return 'report'
  if (medication.test(part)) return 'medication'
  if (now.test(part)) return 'now'
  if (/分(?!钟)/.test(part)) return 'severity'
  if (duration.test(part)) return 'duration'
  if (onset.test(part)) return 'onset'
  return 'other'
}

export function medicalSummary(sourceTurns: Turn[], respondent: 'self' | 'family') {
  const { presentation, facts, conflicts: uncertain, active: turns } = intakeFacts(sourceTurns)
  const answers = conversation(turns)
  const source = respondent === 'family' ? '家属代述' : '患者自述'
  const edits = answers.filter(entry => entry.item === 'correction').map(entry => entry.answer)
  const editLabel = respondent === 'family' ? '家属更正' : '患者更正'
  const editsForReview = edits.map(value => editLabel + '（优先核对）' + value)
  const replacement = edits.findLast(value => /(?:不是|并不|没有|不再).*(?:痛|疼|闷|发紧|不适)|主诉改为|主要是/.test(value) && !value.includes('过敏'))
  const original = answers.find(entry => entry.item === 'complaint')?.answer ?? ''
  const allSpoken = answers.map(entry => entry.answer).join('。')
  const rawParts = (replacement ?? original).split(/(?<=[?？])|[，。；,;！!]+/).map(value => value.trim()).filter(Boolean)
  const parts = rawParts.filter(part => !isPatientQuestionClause(part))
  const visitIntents = detectVisitIntents(allSpoken)
  const firstRaw = parts.find(part => part.startsWith('主要是'))
    ?? parts.find(part => topic(part) === 'other') ?? parts[0] ?? ''
  const first = firstRaw.replace(/^(?:医生|大夫|您好|你好)[，,\s]*/, '')
  const intentChief = !first && visitIntents.length > 0 ? visitIntents.join('、') : ''
  const fallbackChief = uncertain.has('complaint') ? '主诉待核对' : presentation?.chief ?? (first.replace(/^主要是/, '') || intentChief)
  const clinical = presentation?.clinical ?? (first || intentChief)
  const plain = presentation?.plain ?? (first || intentChief)
  const observations = turns.flatMap(turn => turn.observations ?? [])
  const recorded = new Map(observations.map(value => [value.item, value]))
  const primary = recorded.get('complaint')
  const chief = !replacement && fallbackChief === first && first.length > 0 && primary?.presence === 'present'
    && !isPatientQuestionClause(primary.quote)
    && !/(?:无|未|不|没有|否认).{0,5}/.test(first) ? primary.quote : fallbackChief
  const unknown = [...recorded.values()].filter(value => value.presence === 'unknown').map(value => labels[value.item] + '不详')
  const course = [clinical]
  if (presentation?.improvement) course.push(presentation.improvement.quote.replace(relief, '$1后$2缓解').replace('停下来后', '停下后'))
  const reports: string[] = []
  const revisedReport = turns.some(turn => turn.target === 'report')
  const report = facts.get('report')
  if (revisedReport && report) reports.push(report.quote)
  const details: string[] = []
  const history = { allergy: new Set<string>(), medication: new Set<string>() }
  let current: string | undefined
  for (const item of ['duration', 'severity'] as const) {
    const value = facts.get(item)
    if (value) details.push((item === 'severity' ? '发作程度' : '持续时间') + value.quote)
  }
  for (const part of parts) {
    if (presentation ? presentation.covered.has(part) : part === first) continue
    const item = topic(part)
    if ((item === 'duration' || item === 'severity') && facts.has(item)) continue
    if (item === 'report') { if (!revisedReport) reports.push(part) }
    else if (item === 'medication' || item === 'allergy') history[item].add(part)
    else course.push(part.replace(relief, '$1后$2缓解').replace('停下来后', '停下后'))
  }
  for (const { item, answer } of answers) {
    if ((item === 'duration' || item === 'severity') && facts.has(item)) continue
    if (item === 'complaint' || item === 'correction' || (item === 'onset' && presentation && facts.has('onset'))) continue
    if (item === 'allergy') {
      if (isRelevantAllergyAnswer(answer)) history.allergy.add(answer)
    } else if (item === 'medication') {
      if (isRelevantMedicationAnswer(answer)) history.medication.add(answer)
    } else if (item === 'now') {
      current = answer
    } else {
      details.push((item === 'severity' ? '发作程度' : (labels[item] ?? item)) + answer)
    }
  }
  const coreFactItems = new Set<string>(facts.keys())
  const seenObservationQuotes = new Set<string>()
  const observationsForReview = observations.flatMap(({ item, quote, presence }) => {
    if (item === 'complaint' || item === 'intent') return []
    if (coreFactItems.has(item)) return []
    if (answers.some(entry => entry.item === item) || turns.some(turn => turn.target === item)) return []
    if (item === 'allergy') {
      if (isRelevantAllergyAnswer(quote) && ![...history.allergy, ...edits].some(text => text.includes(quote))) history.allergy.add(quote)
      return []
    }
    if (item === 'medication') {
      if (isRelevantMedicationAnswer(quote) && ![...history.medication, ...edits].some(text => text.includes(quote))) history.medication.add(quote)
      return []
    }
    let resolvedItem: string = item
    if (RELATIVE_HISTORY_RE.test(quote)) {
      resolvedItem = 'familyHistory'
    } else if (item === 'report' && !ACTUAL_REPORT_OBS_RE.test(quote)) {
      if (/抽烟|吸烟/.test(quote)) resolvedItem = 'smoking'
      else if (/高血压|糖尿病|高血脂|冠心病|房颤/.test(quote)) resolvedItem = 'pastHistory'
      else return []
    }
    const dedupeKey = `${resolvedItem}::${quote.replace(/[\s，。；,;]/g, '')}`
    if (seenObservationQuotes.has(dedupeKey)) return []
    seenObservationQuotes.add(dedupeKey)
    return [(labels[resolvedItem] ?? resolvedItem) + (presence === 'unknown' ? '不详' : '') + ' ' + quote]
  })
  const supplements = edits.map(edit => editLabel + ' ' + edit + '（待核对）')
  for (const edit of edits) {
    for (const part of edit.split(/[，。；,;]+/)) {
      const item = topic(part)
      if (item === 'allergy' || item === 'medication') history[item].add(part)
      else if (item === 'now') current = part
    }
  }
  if (current) details.push(current === '现在没有不舒服' ? '目前无不适' : '目前症状 ' + current)
  const other: string[] = []
  const plainHistory: string[] = []
  const conflicts = [...uncertain].map(item => labels[item] + '待核对')
  for (const item of ['allergy', 'medication'] as const) {
    const values = [...history[item]]
    const denied = denials[item]
    const conflict = values.some(value => denied.test(value))
      && values.some(value => !denied.test(value) && !/不详|不清|不知道/.test(value))
    if (conflict) conflicts.push(labels[item] + '冲突待核对')
    const originalValues = values.filter(value => !edits.some(edit => edit.includes(value)))
    const confirmed = originalValues.filter(value => !conflict || !denied.test(value))
    if (originalValues.length) other.push(labels[item] + ' ' + originalValues.join('、'))
    if (confirmed.length) plainHistory.push(labels[item] + ' ' + confirmed.join('、'))
  }
  unknown.push(...conflicts)
  const summaryParts = [clinical && source + course.join('，'), details.join('，'), ...reports.map(report =>
    source + report.replace('体检说', '体检提示') + '，待核实'), ...other, ...observationsForReview, ...supplements, ...conflicts].filter(Boolean)
  const summary = (summaryParts.length > 0 ? summaryParts.join('。') : `${source}提出就诊咨询，待接诊医生核实`) + '。'
  const text = [...editsForReview, chief && '主诉 ' + chief, answers.length && '现病史 ' + summary].filter(Boolean).join('\n')
  const digest = [
    plain && [plain, ...course.slice(presentation?.improvement ? 2 : 1)].join('，'),
    details.join('，').replace('发作程度', '最难受时有').replace('目前无不适', '现在没有不舒服'),
    ...reports, ...plainHistory,
    ...answers.flatMap(({ item, answer }, i) => {
      const target = turns[i]?.target
      if (item !== 'correction' || (target && facts.has(target))) return []
      return ['更正与补充　' + answer]
    }),
    ...conflicts.map(conflict => conflict.replace('过敏史冲突待核对', '过敏的说法不一致，请和医生核对')),
  ].filter(Boolean).join('。\n')
  const phrases = [...facts.values()].filter(fact => digest.includes(fact.quote)).map(({ item, quote }) => ({ item, quote }))
  const summaryFacts = buildPrevisitSummaryFacts(sourceTurns)
  return { phrases, text, chiefComplaint: chief, summary, digest, unknown, summaryFacts }
}
