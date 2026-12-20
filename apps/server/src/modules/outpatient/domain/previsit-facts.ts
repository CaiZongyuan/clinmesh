import type { Interpretation } from './previsit-intent.ts'
import { previsitFactStateSchema, type PrevisitFactState, type PrevisitPatientFact } from '@clinmesh/contracts/agent-sessions'
import type { PrevisitAssistResponse, PrevisitIntakeContext } from '@clinmesh/contracts/patient-channel'
import type { PrevisitAgentTurnInput } from './previsit-agent.ts'
import { dizzinessAnswers } from './previsit-question-tools.ts'
import { stripPrevisitNegations } from './previsit.ts'

type Focus = PrevisitFactState['focus']
type Change = PrevisitFactState['changes'][number]
type Fact = PrevisitPatientFact
const confirmation = ['耳鸣或听力下降', '胸痛或胸闷', '两者都有', '其他不适']
const focusValues: Focus[] = ['ent', 'cardiology', 'both', 'general']
const ear = /耳鸣|耳聋|突聋|耳痛|耳部不适|耳闷|耳堵|听力下降|听力减退|听不清|听不见|耳朵嗡嗡/u
const heart = /胸闷|胸痛|胸口发紧|胸骨后紧缩|胸口痛|心慌|心悸/u
const uncertainty = /说不清|不太清楚|不清楚|不确定|记不清|不知道|可能|好像/u
const correction = /说错|改成|更正|纠正|记错|其实是|应该是|不是.+[，,]是/u
const denial = /^(?:无|没|否认|不曾|未曾|并无|从未|不伴|未出现|还没|未自行|不是|不(?=头晕|耳鸣|胸痛|胸闷|气短|出汗|吃药|服药|用药|过敏|耳痛|耳闷|眩晕|心慌|心悸)|未(?!知|确定))|没有|否认/u
const multiple = new Set(['诊前用药', '过敏史', '家族史', '既往病史', '诱因', '耳鸣性质'])
const history = /既往病史|慢性病|慢病|高血压|高血脂|糖尿病|冠心病|心梗|脑梗|手术|支架|病史/u
const medication = /吃过|服用|服药|用药|吃药|正在吃|阿司匹林|降压药|降脂药|吃了.*药/u
const timeExpression = /(?:不到|超过|大约|约)?(?:[\d一二两三四五六七八九十]+\s*[～~至-]\s*)?[\d一二两三四五六七八九十半]+\s*(?:秒钟?|分钟|小时|天|周|个月|年)|昨天|今天|前天|(?:上上|上|这|本)(?:周|星期)[一二三四五六日天]/gu

function timeKey(value: string) {
  const digit = (n: string) => '零一二三四五六七八九'.indexOf(n === '两' ? '二' : n)
  return value.replace(/\s+/gu, '').replace(/[～~至]/gu, '-').replace('半小时', '30分钟')
    .replace(/[一二两三四五六七八九十]+/gu, n => {
      if (n.length === 1 && n !== '十') return String(digit(n))
      const tens = /^([一二两三四五六七八九]?)十([一二三四五六七八九]?)$/u.exec(n)
      return tens ? String((tens[1] ? digit(tens[1]) : 1) * 10 + (tens[2] ? digit(tens[2]) : 0)) : n
    })
}

function verificationLabel(fact: Fact) {
  return fact.denied && !denial.test(fact.value) ? '没有' + fact.value : fact.value
}

function ask(title: string, question: string, choices: string[], id = 'verify_fact'): PrevisitAssistResponse {
  return {
    mode: 'turn', action: 'ask', source: 'rules', assistantMessage: question, redFlags: [],
    widgets: [{
      id, kind: 'choice_cards', title, multi: false, layout: 'capsules',
      options: choices.map((text, i) => ({ id: 'verify_' + i, title: text, findingLabel: title, findingValue: text })),
    }],
  }
}

export function verificationQuestion(state: PrevisitFactState): PrevisitAssistResponse | undefined {
  if (state.focus === 'clarify') return ask('本次就诊重点', '这次主要想看哪方面的不舒服？', confirmation)
  const conflict = state.facts.find(f => f.status === 'conflict')
  if (!conflict) {
    if (state.awaiting === '细化起病时间') {
      return ask('病程', '大约多久前开始的？也可以直接说具体时间。', ['几天前', '几周前', '几个月前', '一年或更早'], 'onset_range')
    }
    return undefined
  }
  const choices = state.facts.filter(f => f.field === conflict.field && f.status === 'conflict')
    .map(verificationLabel)
  if (choices.some(value => value.length > 80)) {
    return { mode: 'turn', action: 'ask', source: 'rules', redFlags: [], widgets: [],
      assistantMessage: `想和您核对一下，请再说一次「${conflict.field}」的情况好吗？` }
  }
  return ask(conflict.field, `想和您核对一下，关于「${conflict.field}」，哪种说法更准确？`, [...choices.slice(-2), '说不清'])
}

// Only current patient text and a server-bound prior question can add evidence.
// Neither the client transcript, the triage record nor model text can create patient facts.
export function updatePatientFacts(
  context: PrevisitIntakeContext,
  input: PrevisitAgentTurnInput,
  text: string,
  previous?: PrevisitFactState,
  triage = '',
  interpretation?: Interpretation,
): PrevisitFactState {
  const turn = (previous?.turn ?? 0) + 1
  let facts = previous?.facts.map(f => ({ ...f })) ?? []
  const changes = new Set<Change>()
  const prior = previous?.focus
  const answering = !input.isInterjection && text.length > 0
  const resolving = answering ? facts.find(f => f.status === 'conflict')?.field : undefined
  const pending = resolving ?? previous?.awaiting
  const corrected = interpretation?.facts.length ? interpretation.intent === 'correction' : correction.test(text)
  const refineOnset = answering && text === '更早' && (pending === '病程' || pending === '细化起病时间')
  const choice = confirmation.indexOf(text)
  const answer = answering && (prior === 'clarify' || corrected) ? focusValues[choice] : undefined

  function record(field: string, value: string, quote: string, tool: Change = 'record_symptom', denied = false, evidence?: Interpretation['facts'][number]) {
    if (field === '病程') {
      if (refineOnset) return
      facts = facts.filter(f => f.field !== field || f.value !== '更早')
      if (value.endsWith('年')) facts = facts.filter(f => f.field !== field || f.value !== '一年或更早')
      const unit = value.match(/天|周|个月|年/u)?.[0]
      if (unit && !value.startsWith('几')) facts = facts.filter(f => f.field !== field || f.value !== '几' + unit + '前')
    }
    const existing = facts.filter(f => f.field === field)
    const uncertain = evidence ? evidence.polarity === 'uncertain' : uncertainty.test(quote)
    const confirmed = resolving === field || ((evidence?.correction ?? corrected) && existing.length > 0) || field === '就诊重点'
    const temporal = field === '病程' || field === '单次发作时长'
    const same = existing.find(f => f.denied === denied && (f.value === value || (temporal && timeKey(f.value) === timeKey(value))))
    if (same && !confirmed && same.status !== 'uncertain') return
    const next: Fact = {
      field, value: value.slice(0, 160), quote, turn, respondent: input.respondent, denied,
      status: uncertain ? 'uncertain' : denied ? 'denied' : confirmed ? 'confirmed' : 'reported',
    }
    const priorFacts = existing.filter(f => f.status !== 'uncertain')
    if (confirmed || !priorFacts.length) {
      facts = facts.filter(f => f.field !== field)
      if (existing.length) changes.add('correct_patient_fact')
    } else if (!uncertain && (!multiple.has(field) || priorFacts.some(f => f.denied !== denied))) {
      for (const fact of priorFacts) fact.status = 'conflict'
      next.status = 'conflict'
      changes.add('detect_contradiction')
    }
    changes.add(denied ? 'record_denial' : tool)
    facts.push(next)
  }

  const dizziness = answering && pending === '头晕或天旋地转' && dizzinessAnswers.find(item => item.title === text)
  // Bind the chosen label to the original fact, including its polarity, before parsing free text.
  const chosen = resolving && facts.filter(f => f.field === resolving && f.status === 'conflict')
    .slice(-2).find(f => verificationLabel(f) === text)
  if (chosen) record(chosen.field, chosen.value, text, 'record_symptom', chosen.denied)
  else if (resolving && text === '说不清') record(resolving, text, text)
  else if (answer) record('就诊重点', text, text)
  else if (dizziness) {
    record('头晕', dizziness.dizzy === undefined ? text : '头晕', text, 'record_symptom', dizziness.dizzy === false)
    record('眩晕', dizziness.spinning === undefined ? text : '天旋地转', text, 'record_symptom', dizziness.spinning === false)
  } else if (answering && interpretation?.facts.length) {
    for (const fact of interpretation.facts) {
      const tool = fact.field === '诊前用药' ? 'record_medication' : fact.field === '过敏史' ? 'record_allergy'
        : fact.field === '家族史' ? 'record_family_history' : 'record_symptom'
      record(fact.field, fact.value, fact.quote, tool, fact.polarity === 'denied', fact)
    }
  } else if (answering) {
    const clauses = text.split(/(?:[，,。；;！!]|但是|但|不过|、?(?=没有|否认|不伴|无明显|未出现|[无不未](?:耳痛|耳鸣|耳闷|胸痛|胸闷|心慌|心悸|眩晕|听力|头晕))|(?<!没)(?=有(?:心慌|胸痛|耳鸣|眩晕)))/u).map(s => s.trim()).filter(Boolean)
    for (const clause of clauses) {
      if (corrected && /^不是.*(?:左耳|右耳|双耳)$/u.test(clause)) continue
      const negative = denial.test(clause) && !uncertainty.test(clause)
      if (/家族史|父亲|母亲|爸爸|妈妈|兄弟|姐妹|亲属/u.test(clause)) {
        record('家族史', clause, clause, 'record_family_history', negative)
        continue
      }
      if (/过敏/u.test(clause)) {
        record('过敏史', clause, clause, 'record_allergy', negative)
        continue
      }
      const isMedication = medication.test(clause)
      const isHistory = history.test(clause) && !isMedication
      if (isMedication) record('诊前用药', clause, clause, 'record_medication', negative)
      if (isHistory) record('既往病史', clause, clause, 'record_symptom', negative)
      const grouped = /[/／]/u.test(clause)
      if (grouped && ear.test(clause)) record('耳部不适', clause, clause, 'record_symptom', negative)
      else if (grouped && heart.test(clause)) record('胸部不适', clause, clause, 'record_symptom', negative)
      else {
        for (const symptom of ['耳鸣', '耳痛', '耳闷', '胸痛', '胸闷', '心慌', '心悸', '气短', '出汗', '眩晕', '头晕']) {
          if (clause.includes(symptom)) record(symptom, symptom, clause, 'record_symptom', negative)
        }
        if (/耳朵嗡嗡/u.test(clause)) record('耳鸣', '耳鸣', clause, 'record_symptom', negative)
        if (/耳堵/u.test(clause)) record('耳闷', '耳闷', clause, 'record_symptom', negative)
        if (/天旋地转/u.test(clause)) record('眩晕', '天旋地转', clause, 'record_symptom', negative)
        if (/耳聋|突聋|听力减退|听力下降|听不清|听不见/u.test(clause)) record('听力下降', '听力下降', clause, 'record_symptom', negative)
        if (/胸口发紧|胸骨后紧缩|胸口痛/u.test(clause)) record('胸部不适', '胸部不适', clause, 'record_symptom', negative)
      }
      if (negative) continue
      const side = clause.match(/左耳|右耳|双耳|两耳/u)?.[0]
      if (side) record('患耳侧别', side === '两耳' ? '双耳' : side, clause)
      const legacyOnset = /^(突然出现|慢慢加重|时好时坏)（.*）$/u.test(clause)
      if (!legacyOnset && !isMedication && !isHistory && clause !== '一年或更早') {
        // A patient may correct onset while answering a question about a single episode.
        let end = 0
        for (const time of clause.matchAll(timeExpression)) {
          const value = time[0]
          const before = clause.slice(end, time.index)
          end = time.index + value.length
          const after = clause.slice(end).trimStart()
          if (/发作前\s*$/u.test(before) || /^(?:内|里)?(?:发作|反复|发生|出现)?\s*(?:[≥><]|约|至少|超过)?\s*[\d一二两三四五六七八九十几好]+\s*次/u.test(after)) continue
          const onset = /^(?:昨天|今天|前天|上|这|本)/u.test(value)
            || /^(?:[以之]?前|开始|起病)/u.test(after)
            || /起病时间|首次出现|从$/u.test(before)
          const episode = /每次|单次|一次发作/u.test(before)
            || pending === '单次发作时长' || (pending !== '病程' && /分钟|秒/u.test(value))
          record(onset || !episode ? '病程' : '单次发作时长', value, clause)
        }
      }
      if (!/缓解|减轻|逐渐下降/u.test(clause) && /突然|逐渐|慢慢|时好时坏/u.test(clause)) {
        record('起病方式', clause.includes('突然') ? '突然出现' : clause.includes('时好时坏') ? '时好时坏' : '逐渐出现', clause)
      }
      if (/爬楼|运动|快走|上坡|劳累/u.test(clause)) record('诱因', clause, clause)
      if (/休息.*缓解|停下.*好转/u.test(clause)) record('缓解方式', clause, clause)
      if (/嗡嗡|蝉鸣|心跳同步|吱吱声|咚咚声|嘶嘶声|电流声/u.test(clause) || (pending === '耳鸣性质' && /其他声音/u.test(clause))) record('耳鸣性质', clause, clause)
    }
    if (pending && ['诊前用药', '既往病史', '过敏史', '家族史'].includes(pending)
      && !corrected && !facts.some(f => f.turn === turn)
      && /^(?:是的?|有的?|有过|不是|没有|没|无|否|不确定|不太清楚|说不清|不知道|记不清|没吃|吃了|吃过|没用|用过|未用|没有过|都没有|都没|没吃过)[啊呀了。！!]?$/u.test(text)) {
      record(pending, text, text, pending === '诊前用药' ? 'record_medication' : pending === '过敏史' ? 'record_allergy' : pending === '家族史' ? 'record_family_history' : 'record_symptom', /^(无|未|没|否|不是|都没)/u.test(text))
    }
    if (resolving && uncertainty.test(text) && !facts.some(f => f.turn === turn && f.field === resolving)) record(resolving, '说不清', text)
    else if (pending && !facts.some(f => f.turn === turn && f.field === pending)) {
      if (pending === '患耳侧别' && /^(?:只有)?[左右双两](?:侧|边)$/u.test(text)) {
        record(pending, text.includes('左') ? '左耳' : text.includes('右') ? '右耳' : '双耳', text)
      } else if (pending === '病程' && /^(几天前|几周前|几个月前|一年或更早)$/u.test(text)) {
        record('病程', text, text)
      } else if (['病程', '单次发作时长', '患耳侧别', '起病方式', '耳鸣性质'].includes(pending) && uncertainty.test(text)) {
        record(pending, text, text)
      }
    }
  }

  if (answering && !answer && (prior === 'clarify' || corrected)) {
    const latest = facts.filter(f => f.turn === turn && !f.denied && !['uncertain', 'conflict'].includes(f.status))
    const ent = latest.some(f => ear.test(f.field) || f.field === '患耳侧别')
    const cardio = latest.some(f => heart.test(f.field) || f.field === '胸部不适')
    if (ent || cardio) record('就诊重点', confirmation[ent && cardio ? 2 : ent ? 0 : 1]!, text)
  }
  const positive = facts.filter(f => !f.denied && ['reported', 'confirmed'].includes(f.status))
  const hasEar = positive.some(f => ear.test(f.field) || f.field === '患耳侧别')
  const hasHeart = positive.some(f => heart.test(f.field) || f.field === '胸部不适')
  const route = context.departmentId + context.departmentNameZh
  const background = stripPrevisitNegations(triage)
  const picked = input.selectedComplaints.length === 1 && (
    (hasEar && input.selectedComplaints[0] === 'ear_hearing')
    || (hasHeart && ['gen_chest_pain', 'chest_pain'].includes(input.selectedComplaints[0]!))
  )
  const mismatch = (hasEar && !hasHeart && (/心内|心血管|cardiology/iu.test(route) || heart.test(background)))
    || (hasHeart && !hasEar && (/耳鼻|耳科|\bent\b/iu.test(route) || ear.test(background)))
  const confirmedFocus = facts.find(f => f.field === '就诊重点')
  const selected = confirmedFocus && focusValues[confirmation.indexOf(confirmedFocus.value)]
  const newFacts = positive.filter(f => f.turn > (confirmedFocus?.turn ?? turn))
  const addedEar = newFacts.some(f => ear.test(f.field))
  const addedHeart = newFacts.some(f => heart.test(f.field))
  const expanded = selected === 'general' ? (addedEar && addedHeart ? 'both' : addedEar ? 'ent' : addedHeart ? 'cardiology' : selected)
    : (selected === 'ent' && addedHeart) || (selected === 'cardiology' && addedEar) ? 'both' : selected
  const focus = answer ?? expanded ?? (hasEar && hasHeart ? 'both'
    : !picked && mismatch && (!prior || prior === 'general' || (prior === 'clarify' && !answering)) ? 'clarify'
      : hasEar ? 'ent' : hasHeart ? 'cardiology' : 'general')
  const reason = expanded !== selected ? '患者补充新的主诉' : confirmedFocus ? '患者已确认本次就诊重点' : picked && focus !== 'both' ? '患者已点选本次主诉' : focus === 'clarify' ? '自述与挂号或分诊线索不一致'
    : focus === 'both' ? '自述涉及耳部和心血管症状' : focus === 'general' ? '按通用问诊采集' : '依据本次患者自述'
  return previsitFactStateSchema.parse({
    turn, focus, reason, facts: facts.slice(-64), changes: [...changes],
    ...(refineOnset ? { awaiting: '细化起病时间' } : !answering && pending ? { awaiting: pending } : {}),
  })
}
