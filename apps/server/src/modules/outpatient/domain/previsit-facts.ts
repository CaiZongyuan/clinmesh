import { z } from 'zod'
import { conversation, isPatientQuestionClause, type Turn } from './previsit.ts'

const absolute = z.union([z.iso.date(), z.iso.datetime({ local: true, precision: -1 })])
const period = /[数几半一二两三四五六七八九十百\d]+个?(?:天|周|星期|月|年)/
function onsetQuote(answer: string) {
  return absolute.safeParse(answer).success ? answer : answer.match(period)?.[0]
}
const exertion = /上楼|活动|快步走|快走|走快了?|爬(?:[一二两三四五六七八九十\d]+层)?楼梯?|爬楼|上坡|跑步|运动|爬坡|走得快/g
export const relief = /^(停下来?|休息|歇一会儿?)(?:一下|后)?([数几半一二两三四五六七八九十百\d]+分钟)?(?:就|能|可|可以|就能|即可)?(?:好|好转|缓解)了?$/
const tightness = /(?:胸骨后|胸骨中上段|胸口?|心口|胸部|心前区)(?:老发|发|有点|压迫|紧缩)?(?:闷|紧|压迫感?|紧缩感?)/
const symptomPhrase = /胸口?痛|头痛|头疼|膝痛|腿痛|腹痛|肚子疼|胃痛|腰痛|背痛|嗓子干痒|咳嗽|干咳|气短|心慌|发热|发烧|头晕|咽痛/
const ambiguous = /不|未|没|否认|无|疑|吗|可能|[?？]|好像|也许/
const relative = /我爸|我妈|家人|家属|父|母|爸爸|妈妈|哥哥|姐姐|兄弟|朋友|别人|他人|她人|家族/
const competing = /头痛|头疼|膝|腿|肚|胃|腰|背痛|咳嗽|气短|心慌/
const duration = /[数几半一二两三四五六七八九十百\d]+(?:分钟|小时|秒钟)(?!前)/
const severity = /(?<!\d)(?:10|[0-9一二三四五六七八九十])\s*分(?!钟)/
const sitePhrase = /(?:胸骨后|胸口正中|左胸|心前区|右胸|左肩|左臂内侧|右肩|上腹|剑突下|中上腹|右上腹|左上腹|右侧腹|脐周|中腹|左侧腹|右下腹|下腹|耻骨上|左下腹|肩胛间|上背|左肩背|右肩背|腰背部|腰骶部|后颈|颈部|下颌|头部|下肢|腹股沟)(?:[^，。；,;！？?]{0,20})?/
type Item = 'duration' | 'severity' | 'complaint' | 'site' | 'onset' | 'trigger' | 'relief' | 'report'
type Fact = { item: Item; quote: string; answerId: string; version: number; turn: number }

export function detectVisitIntents(text: string): string[] {
  const intents: string[] = []
  if (/复查|复诊|随访/.test(text)) intents.push('复查')
  if (/续方|开药|拿药|配药|补药/.test(text)) intents.push('续方')
  if (/带(?:了|着)?.*报告|看报告|外院.*(?:报告|检查|片子|结果)|体检(?:报告|咨询|说)/.test(text)) intents.push('带报告咨询')
  return intents
}

export function intakeFacts(turns: Turn[]) {
  const facts = new Map<Item, Fact>()
  const covered = new Set<string>()
  const conflicts = new Set<Item>()
  const answers = conversation(turns)
  // A change of subject may span clauses and omit the original symptom entirely.
  // Preserve the source turns and their numbers, but do not reuse the disputed history.
  const change = answers.findLastIndex(({ item, answer }, index) => item === 'correction'
    && (!turns[index]?.target || turns[index]?.target === 'complaint') && relative.test(answer)
    && (/不是(?:我|本人|患者)(?:本人)?(?:的)?(?:[，。；,;\s]|而是|是|$)/.test(answer)
      || (/其实|说错|弄错|更正/.test(answer) && tightness.test(answer))))
  if (change >= 0) conflicts.add('complaint')
  const active = turns.filter(({ card }, index) => index >= change || card.item === 'allergy' || card.item === 'medication')
  for (const [index, { item, answer }] of answers.entries()) {
    if (index <= change) continue
    const turn = turns[index]!
    if (turn.target) {
      conflicts.delete(turn.target)
      facts.delete(turn.target)
      if (!relative.test(answer) && !ambiguous.test(answer)) {
        const options = {
          duration: answer.match(duration)?.[0],
          severity: answer.match(severity)?.[0],
          onset: onsetQuote(answer),
          complaint: answer.match(tightness)?.[0] ?? answer.match(symptomPhrase)?.[0],
          site: answer.match(sitePhrase)?.[0] ?? (/说不清/.test(answer) ? undefined : answer),
          trigger: answer.match(exertion) ? answer : undefined,
          relief: relief.test(answer) ? answer : undefined,
          report: answer,
        }
        const quote = options[turn.target]
        if (quote) add(turn.target, quote)
      }
      if (!facts.has(turn.target)) conflicts.add(turn.target)
      continue
    }
    const clauses = answer.split(/(?<=[?？])|[，。；,;！!]+/).map(part => part.trim()).filter(Boolean)
    function add(field: Item, quote: string) {
      if (facts.has(field) && facts.get(field)?.quote !== quote && item !== 'correction') conflicts.add(field)
      facts.set(field, { item: field, quote, answerId: turn.answerId, version: turn.card.version, turn: index + 1 })
    }
    if (item === 'site' && !isPatientQuestionClause(answer) && !/^(?:说不清|不清楚|不确定|记不清|没查过)/.test(answer)) {
      add('site', answer)
      continue
    }
    for (const [position, part] of clauses.entries()) {
      if (isPatientQuestionClause(part)) continue
      if (relative.test(part)) {
        if (item === 'correction' && /其实|说错|弄错|不是我|更正/.test(part) && tightness.test(part)) conflicts.add('complaint')
        continue
      }
      if (/体检|报告/.test(part)) {
        if (!ambiguous.test(part)) add('report', part)
        continue
      }
      if (/过敏|服药|用药|吃药/.test(part) || item === 'now') continue
      const symptom = part.match(tightness)?.[0]
      const general = part.match(symptomPhrase)?.[0]
      const activity = [...part.matchAll(exertion)]
      const time = onsetQuote(part)
      const next = clauses[position + 1] ?? ''
      const related = symptom || general || (!competing.test(part) && (facts.has('complaint')
        || tightness.test(next) || symptomPhrase.test(next)))
      if (ambiguous.test(part)) {
        const restingNoSymptom = /(?:现在|目前|休息时|静息时|不活动时|平时)/.test(part)
          && !/(?:不|没|没有|未)(?:怎么)?(?:缓解|好转|管用|减轻)/.test(part)
        if ((symptom || /胸口?.{0,4}[闷紧]/.test(part)) && !restingNoSymptom) conflicts.add('complaint')
        if (activity.length && related && !/不活动/.test(part)) conflicts.add('trigger')
        if (/休息|停下|歇/.test(part) && !restingNoSymptom) conflicts.add('relief')
        if (time && related) conflicts.add('onset')
        continue
      }
      if (!/休息|停下|缓解|歇/.test(part)) {
        const length = part.match(duration)?.[0]
        if (length) add('duration', length)
      }
      const score = part.match(severity)?.[0]
      if (score) add('severity', score)
      if (general && !symptom && item === 'complaint' && !facts.has('complaint') && part === general) {
        add('complaint', general)
        covered.add(part)
      }
      if (symptom && !competing.test(part)) {
        const existingComplaint = facts.get('complaint')
        if (!existingComplaint || item === 'correction' || !tightness.test(existingComplaint.quote)) {
          add('complaint', symptom)
        }
        covered.add(part)
      }
      if (activity.length && related && (symptom || /时|就|会这样|引起|诱发|以后|之后/.test(part))) {
        const existingTrigger = facts.get('trigger')
        if (!existingTrigger || item === 'correction') {
          const start = activity[0]!.index
          const last = activity.at(-1)!
          add('trigger', part.slice(start, last.index + last[0].length))
        }
        covered.add(part)
      }
      if (time && (related || item === 'onset') && !competing.test(part)
        && (symptom || item === 'onset' || /^(?:我|是|其实|已经|有|最近|大约|大概|近|约|才|差不多)*[数几半一二两三四五六七八九十百\d]+个?(?:天|周|星期|月|年)(?:前|了|左右|开始)*$/.test(part))) {
        add('onset', time)
        covered.add(part)
      }
      if (relief.test(part) && facts.has('complaint')) {
        const existingRelief = facts.get('relief')
        if (!existingRelief || item === 'correction') {
          add('relief', part)
        }
        covered.add(part)
      }
    }
  }
  for (const item of conflicts) facts.delete(item)
  const symptom = facts.get('complaint')
  const trigger = facts.get('trigger')
  const onset = facts.get('onset')
  const improvement = facts.get('relief')
  const exact = onset && absolute.safeParse(onset.quote).success ? '，起于' + onset.quote : ''
  const when = exact || (onset ? (onset.turn === 1 ? '近' : '') + onset.quote.replace(/个?星期/, '周') : '')
  const activity = trigger?.quote.match(exertion)?.map(value => value.replace(/快步走|走快了?|走得快/, '快走')).join('或')
  const exertional = symptom && tightness.test(symptom.quote) && trigger && activity ? {
    chief: '劳力性胸闷' + when,
    clinical: activity + '时' + (/(?:闷|紧)$/.test(symptom.quote) ? '胸口发' + symptom.quote.slice(-1) : symptom.quote),
    plain: trigger.quote + '时' + symptom.quote + (improvement ? '，' + improvement.quote : '')
      + (exact || (onset ? '。这样大约有' + onset.quote + '了' : '')),
    covered, improvement, symptom, facts: [...facts.values()],
  } : undefined
  const presentation = exertional ?? (symptom ? {
    chief: symptom.quote + when,
    clinical: symptom.quote,
    plain: symptom.quote + (exact || (onset ? '大约有' + onset.quote + '了' : '')) + (improvement ? '，' + improvement.quote : ''),
    covered, improvement,
  } : undefined)
  return { presentation, exertional, conflicts, facts, active }
}
