import type { PrevisitFactItem, PrevisitSummaryFact } from '@clinmesh/contracts/previsit-summary'
import { z } from 'zod'
import { conversation, isPatientQuestionClause, isRelevantAllergyAnswer, isRelevantMedicationAnswer, type Turn } from './previsit.ts'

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
const relative = /我爸|我妈|家人|家属|父|母|爸爸|妈妈|兄长|哥哥|姐姐|兄弟|亲属|朋友|别人|他人|她人|家族/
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

const FACT_LABELS: Record<PrevisitFactItem, string> = {
  complaint: '主诉',
  site: '不适部位',
  radiation: '放射部位',
  now: '目前情况',
  onset: '起病时间',
  duration: '持续时间',
  frequency: '发作频次',
  trigger: '诱因',
  relief: '缓解方式',
  severity: '发作程度',
  associated: '伴随症状',
  pastHistory: '既往病史',
  familyHistory: '家族史',
  smoking: '个人史',
  medication: '近期用药',
  allergy: '过敏史',
  report: '自带资料/检查',
  note: '其他补充',
}

const FAMILY_HISTORY_CLUE_RE = /(?:心脏|冠心病|支架|搭桥|心梗|心肌梗死|高血压|糖尿病|脑梗|中风|猝死|血脂|胆固醇|病史|放过|做过|得过|有)/
const PAST_HISTORY_CONDITIONS_RE = /高血压|糖尿病|高血脂|血脂异常|血脂偏高|冠心病|房颤|心律失常|心梗|脑梗|慢阻肺|哮喘|肾病|痛风/g
const SMOKING_RE = /(?:平时|一直|长期|经常|每天|偶尔)?(?:抽烟|吸烟)(?:[^，。；,;！!]{0,12})?/
const RADIATION_RE = /(?:放射|牵扯|串痛|连带|扯到|痛到|牵连)(?:至|到|向)?(?:左肩|右肩|左臂|左臂内侧|左手|下颌|下巴|颈部|后背|肩背|上背|肩胛间|上腹|牙齿|牙床)[^，。；,;！!]*/
const FREQUENCY_RE = /(?:每天|每日|每周|近一周|最近一周|一周|一天|几乎每天)(?:发作|出现|有)?(?:[一二两三四五六七八九十\d]+[～~\-到至]?[一二两三四五六七八九十\d]*次|好几次|数次|都有)|(?:发作|出现)?(?:[一二两三四五六七八九十\d]+[～~\-到至]?[一二两三四五六七八九十\d]*次\/[天周月])/
const ACTUAL_REPORT_RE = /体检|报告|CTA|CT|心电图|造影|彩超|超声|化验|血脂|胆固醇|低密度脂蛋白|片子|检查结果|外院.{0,8}(?:检查|结果|资料)/
const DENIAL_ALLERGY_RE = /(?:无|没有|否认)(?:药物?|食物?)?过敏|不过敏/
const DENIAL_MED_RE = /(?:没有|没|未|否认)(?:在|长期|近期)?(?:吃药|服药|服用|用药)/
const UNKNOWN_TEXT_RE = /^(?:记不清|不清楚|不知道|不详|说不清|没查过)/

function splitClauses(text: string): string[] {
  return text.split(/(?<=[?？])|[，。；,;！!]+/).map(part => part.trim()).filter(Boolean)
}

function normalizeFactText(text: string): string {
  return text.replace(/[\s，。；,;！!？?：:]/g, '')
}

/**
 * 面向医生端《诊前小结》与患者核对页的独立结构化事实投影。
 * 保持 `intakeFacts().exertional.facts` 与 CDS `chestPainAssessmentSchema` 冻结不动，
 * 严格区分提问目标与患者回答事实，杜绝家族史/吸烟/高血压串入过敏史或近期用药。
 */
export function buildPrevisitSummaryFacts(sourceTurns: Turn[]): PrevisitSummaryFact[] {
  const { facts: coreFacts, conflicts, active } = intakeFacts(sourceTurns)
  const answers = conversation(active)
  const results: PrevisitSummaryFact[] = []
  const seenKeys = new Set<string>()

  const pushFact = (entry: PrevisitSummaryFact) => {
    const dedupeKey = `${entry.item}::${entry.subject}::${normalizeFactText(entry.value)}`
    if (seenKeys.has(dedupeKey)) return
    // Avoid duplicating a shorter substring already captured under the same item
    for (const existing of results) {
      if (existing.item === entry.item && existing.subject === entry.subject) {
        const a = normalizeFactText(existing.value)
        const b = normalizeFactText(entry.value)
        if (a.includes(b)) return
        if (b.includes(a)) {
          seenKeys.delete(`${existing.item}::${existing.subject}::${a}`)
          const idx = results.indexOf(existing)
          if (idx >= 0) results.splice(idx, 1)
          break
        }
      }
    }
    seenKeys.add(dedupeKey)
    results.push(entry)
  }

  // 1. Core verified symptom facts from intakeFacts (already conflict-checked & correction-resolved)
  const coreOrder: ReadonlyArray<Exclude<keyof typeof FACT_LABELS, 'radiation' | 'now' | 'frequency' | 'associated' | 'pastHistory' | 'familyHistory' | 'smoking' | 'medication' | 'allergy' | 'note'>> = [
    'complaint', 'site', 'onset', 'trigger', 'duration', 'relief', 'severity', 'report',
  ]
  for (const item of coreOrder) {
    const core = coreFacts.get(item)
    if (!core) continue
    pushFact({
      item,
      label: FACT_LABELS[item],
      value: core.quote,
      subject: 'patient',
      presence: 'present',
      source: {
        answerId: core.answerId,
        turn: core.turn,
        version: core.version,
        quote: core.quote,
      },
    })
  }

  // 2. Deterministic clause-level extraction across all active turns (separating target vs actual facts)
  const allergyValues: Array<{ value: string; presence: 'present' | 'absent' | 'unknown'; source: PrevisitSummaryFact['source'] }> = []
  const medValues: Array<{ value: string; presence: 'present' | 'absent' | 'unknown'; source: PrevisitSummaryFact['source'] }> = []

  for (const [index, entry] of answers.entries()) {
    const turn = active[index]!
    const turnSource = (quote: string): PrevisitSummaryFact['source'] => ({
      answerId: turn.answerId,
      turn: index + 1,
      version: turn.card.version,
      quote,
    })

    // Direct structured card answers for now / associated / radiation / frequency / riskFactors
    if (entry.item === 'now' && !isPatientQuestionClause(entry.answer)) {
      const absent = /(?:没有|无|否认|不舒服|没事|正常)/.test(entry.answer) && !/(?:还在|仍有|现在痛|现在疼|现在闷|还不舒服)/.test(entry.answer)
      const unknownVal = UNKNOWN_TEXT_RE.test(entry.answer)
      pushFact({
        item: 'now',
        label: FACT_LABELS.now,
        value: entry.answer === '现在没有不舒服' ? '目前无不适' : entry.answer,
        subject: 'patient',
        presence: unknownVal ? 'unknown' : absent ? 'absent' : 'present',
        source: turnSource(entry.answer),
      })
    }

    if (entry.item === 'radiation' && !isPatientQuestionClause(entry.answer)) {
      const absent = /^(?:没有|无|否认|没有牵扯|没有放射|未放射)/.test(entry.answer)
      const unknownVal = UNKNOWN_TEXT_RE.test(entry.answer)
      const extractedRadiation = entry.answer.match(/放射至[：:]?\s*[^，。；,;！!]+/)?.[0]?.replace(/^放射至[：:]\s*/, '放射至')
        ?? entry.answer.match(RADIATION_RE)?.[0]
      pushFact({
        item: 'radiation',
        label: FACT_LABELS.radiation,
        value: absent ? '无放射痛' : (extractedRadiation ?? entry.answer),
        subject: 'patient',
        presence: unknownVal ? 'unknown' : absent ? 'absent' : 'present',
        source: turnSource(entry.answer),
      })
    }

    if (entry.item === 'frequency' && !isPatientQuestionClause(entry.answer)) {
      const unknownVal = UNKNOWN_TEXT_RE.test(entry.answer)
      pushFact({
        item: 'frequency',
        label: FACT_LABELS.frequency,
        value: entry.answer,
        subject: 'patient',
        presence: unknownVal ? 'unknown' : 'present',
        source: turnSource(entry.answer),
      })
    }

    if (entry.item === 'associated' && !isPatientQuestionClause(entry.answer) && !relative.test(entry.answer)) {
      const absent = /^(?:没有|无|否认|都没有|以上都没有|没有其他)/.test(entry.answer)
      const unknownVal = UNKNOWN_TEXT_RE.test(entry.answer)
      pushFact({
        item: 'associated',
        label: FACT_LABELS.associated,
        value: absent ? '无明显伴随症状' : entry.answer,
        subject: 'patient',
        presence: unknownVal ? 'unknown' : absent ? 'absent' : 'present',
        source: turnSource(entry.answer),
      })
    }

    // Strict relevance check for allergy & medication turns
    if (entry.item === 'allergy' && !isPatientQuestionClause(entry.answer) && isRelevantAllergyAnswer(entry.answer)) {
      const unknownVal = UNKNOWN_TEXT_RE.test(entry.answer)
      const absent = DENIAL_ALLERGY_RE.test(entry.answer) || /^(?:没有|无|否认)[。.]?$/.test(entry.answer)
      allergyValues.push({
        value: absent ? '否认已知过敏史' : entry.answer,
        presence: unknownVal ? 'unknown' : absent ? 'absent' : 'present',
        source: turnSource(entry.answer),
      })
    }

    if (entry.item === 'medication' && !isPatientQuestionClause(entry.answer) && isRelevantMedicationAnswer(entry.answer)) {
      const unknownVal = UNKNOWN_TEXT_RE.test(entry.answer) || /^(?:没有|没|未)长期(?:吃药|用药|服药)[。.]?$/.test(entry.answer)
      const absent = !unknownVal && (DENIAL_MED_RE.test(entry.answer) || /^(?:没有|无|否认)[。.]?$/.test(entry.answer))
      medValues.push({
        value: absent ? '近期未用药' : entry.answer,
        presence: unknownVal ? 'unknown' : absent ? 'absent' : 'present',
        source: turnSource(entry.answer),
      })
    }

    // Clause-level scan across ALL turns (including off-topic replies, complaint, riskFactors, corrections)
    for (const clause of splitClauses(entry.answer)) {
      if (isPatientQuestionClause(clause)) continue

      // Family history
      if (relative.test(clause) && FAMILY_HISTORY_CLUE_RE.test(clause)) {
        const denied = /^(?:家里|直系亲属|父母|家人)?(?:没有|无|否认|未听说)/.test(clause)
        pushFact({
          item: 'familyHistory',
          label: FACT_LABELS.familyHistory,
          value: clause,
          subject: 'relative',
          presence: denied ? 'absent' : 'present',
          source: turnSource(clause),
        })
        continue
      }

      // Radiation mentioned inline (e.g., from BodyAtlas "胸骨后，放射至左肩")
      const radMatch = clause.match(RADIATION_RE)
      if (radMatch) {
        const absent = /(?:没有|无|不|未)(?:放射|牵扯|串痛)/.test(clause)
        pushFact({
          item: 'radiation',
          label: FACT_LABELS.radiation,
          value: absent ? '无放射痛' : radMatch[0],
          subject: 'patient',
          presence: absent ? 'absent' : 'present',
          source: turnSource(clause),
        })
      }

      // Frequency mentioned inline
      const freqMatch = clause.match(FREQUENCY_RE)
      if (freqMatch) {
        pushFact({
          item: 'frequency',
          label: FACT_LABELS.frequency,
          value: freqMatch[0],
          subject: 'patient',
          presence: 'present',
          source: turnSource(clause),
        })
      }

      // Smoking
      const smokingMatch = clause.match(SMOKING_RE)
      if (smokingMatch && !relative.test(clause)) {
        const denied = /(?:不|没|未|否认|已戒)(?:抽烟|吸烟)/.test(clause)
        pushFact({
          item: 'smoking',
          label: FACT_LABELS.smoking,
          value: denied ? clause : '吸烟',
          subject: 'patient',
          presence: denied ? 'absent' : 'present',
          source: turnSource(clause),
        })
      }

      // Past medical history conditions (e.g., 高血压, 糖尿病)
      const pastMatches = [...clause.matchAll(PAST_HISTORY_CONDITIONS_RE)].map(m => m[0])
      if (pastMatches.length > 0 && !relative.test(clause)) {
        const denied = /^(?:没有|无|否认|未查出|不)/.test(clause)
        for (const cond of new Set(pastMatches)) {
          // Do not double-classify self-reported checkup cholesterol under pastHistory if already in report
          if (/血脂|胆固醇/.test(cond) && /体检/.test(clause)) continue
          pushFact({
            item: 'pastHistory',
            label: FACT_LABELS.pastHistory,
            value: denied ? `否认${cond}` : cond,
            subject: 'patient',
            presence: denied ? 'absent' : 'present',
            source: turnSource(clause),
          })
        }
      }

      // Inline allergy / medication mentions from complaint or correction turns
      if (entry.item !== 'allergy' && /过敏/.test(clause) && !relative.test(clause)) {
        const unknownVal = UNKNOWN_TEXT_RE.test(clause)
        const absent = DENIAL_ALLERGY_RE.test(clause)
        allergyValues.push({
          value: absent ? '否认已知过敏史' : clause,
          presence: unknownVal ? 'unknown' : absent ? 'absent' : 'present',
          source: turnSource(clause),
        })
      }
      if (entry.item !== 'medication' && /吃.{0,6}药|服药|服用|用药|药名|降压药|他汀|阿司匹林/.test(clause) && !relative.test(clause)) {
        const unknownVal = UNKNOWN_TEXT_RE.test(clause) || /^(?:没有|没|未)长期(?:吃药|用药|服药)/.test(clause)
        const absent = !unknownVal && DENIAL_MED_RE.test(clause)
        medValues.push({
          value: absent ? '近期未用药' : clause,
          presence: unknownVal ? 'unknown' : absent ? 'absent' : 'present',
          source: turnSource(clause),
        })
      }

      // External report / checkup mention (strictly requires report/checkup cue)
      if (ACTUAL_REPORT_RE.test(clause) && !relative.test(clause) && !ambiguous.test(clause)) {
        pushFact({
          item: 'report',
          label: FACT_LABELS.report,
          value: clause,
          subject: 'patient',
          presence: 'present',
          source: turnSource(clause),
        })
      }
    }

    // 3. Model-emitted observations (validated & re-routed if obviously mis-slotted)
    for (const obs of turn.observations ?? []) {
      if (obs.item === 'intent' || obs.item === 'complaint') continue
      let targetItem: PrevisitFactItem = obs.item
      let subject: PrevisitSummaryFact['subject'] = 'patient'

      if (relative.test(obs.quote)) {
        if (FAMILY_HISTORY_CLUE_RE.test(obs.quote)) {
          targetItem = 'familyHistory'
          subject = 'relative'
        } else {
          continue
        }
      } else if (obs.item === 'report' && !ACTUAL_REPORT_RE.test(obs.quote)) {
        // Prevent LLM mis-slotting "平时抽烟也有高血压" into report
        if (SMOKING_RE.test(obs.quote)) targetItem = 'smoking'
        else if (PAST_HISTORY_CONDITIONS_RE.test(obs.quote)) targetItem = 'pastHistory'
        else continue
      } else if (obs.item === 'allergy' && !isRelevantAllergyAnswer(obs.quote)) {
        continue
      } else if (obs.item === 'medication' && !isRelevantMedicationAnswer(obs.quote)) {
        continue
      } else if (obs.item === 'duration' && !duration.test(obs.quote) && period.test(obs.quote)) {
        // Course/onset phrases like "最近三周" belong to onset, never single-episode duration
        targetItem = 'onset'
      }

      if (targetItem === 'allergy') {
        allergyValues.push({ value: obs.quote, presence: obs.presence, source: turnSource(obs.quote) })
        continue
      }
      if (targetItem === 'medication') {
        medValues.push({ value: obs.quote, presence: obs.presence, source: turnSource(obs.quote) })
        continue
      }

      // Skip observations for core items that intakeFacts explicitly marked conflicting
      if (conflicts.has(targetItem as Item)) continue

      // Avoid appending synonymous LLM quotes when deterministic extraction already captured the same item & polarity
      if (
        targetItem !== 'pastHistory'
        && targetItem !== 'familyHistory'
        && targetItem !== 'report'
        && results.some(existing =>
          existing.item === targetItem
          && existing.subject === subject
          && existing.presence === obs.presence,
        )
      ) {
        continue
      }

      pushFact({
        item: targetItem,
        label: FACT_LABELS[targetItem],
        value: targetItem === 'radiation'
          ? (obs.quote.match(/放射至[：:]?\s*[^，。；,;！!]+/)?.[0]?.replace(/^放射至[：:]\s*/, '放射至') ?? obs.quote)
          : obs.quote,
        subject,
        presence: obs.presence,
        source: turnSource(obs.quote),
      })
    }
  }

  // Reconcile allergy & medication lists (detect conflict between present and absent)
  const reconcileBinaryHistory = (
    item: 'allergy' | 'medication',
    values: typeof allergyValues,
  ) => {
    if (values.length === 0) return
    const hasPresent = values.some(v => v.presence === 'present')
    const hasAbsent = values.some(v => v.presence === 'absent')
    const conflict = hasPresent && hasAbsent
    const chosen = conflict
      ? values.findLast(v => v.presence === 'present')!
      : values.findLast(v => v.presence !== 'unknown') ?? values.at(-1)!
    pushFact({
      item,
      label: FACT_LABELS[item],
      value: conflict ? `${chosen.value}（与前次否认冲突，请核对）` : chosen.value,
      subject: 'patient',
      presence: chosen.presence,
      ...(conflict ? { conflict: true } : {}),
      source: chosen.source,
    })
  }
  reconcileBinaryHistory('allergy', allergyValues)
  reconcileBinaryHistory('medication', medValues)

  return results
}
