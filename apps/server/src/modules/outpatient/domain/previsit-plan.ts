import type { Card } from '@clinmesh/contracts/patient-channel'
import { cards, conversation, type Turn } from './previsit.ts'

const chest = /胸|心口|心前区/
const checkup = /^(?:上个月|上周|去年|最近|昨天|今天)?体检(?:说|提示|发现)/
const onset = /今天|昨天|前天|今早|昨晚|上周|上个月|[数几半一二两三四五六七八九十百\d]+个?(?:天|日|周|星期|月|年)|小时前|分钟前/
const duration = /(?:每次|持续|大概|约)?.{0,4}(?:分钟|秒钟|小时|一会儿|一直持续)(?!前)/
const now = /(?:现在|目前|此刻|这会儿).{0,8}(?:痛|疼|好|闷|紧|缓解|不舒服|不适|没事|没有|正常)/
const labels: Record<string, string> = {
  complaint: '主诉', now: '目前症状', onset: '起病时间', duration: '持续时间',
  severity: '程度', medication: '近期用药', allergy: '过敏史', associated: '伴随症状', correction: '患者更正', review: '补充说明',
}

function prompt(id: string, question: string, kind: Card['kind'] = 'text', hints: string[] = []): Card {
  return { id, item: id, version: 1, question, kind, allowText: true, groups: [],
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
  const result: Card[] = []
  function add(card: Card, answered?: RegExp, evidence = text) {
    if (!answers.some(entry => entry.item === card.id) && !answered?.test(evidence)) result.push(card)
  }
  add(prompt('complaint', who + '这次主要哪里不舒服？'))
  if (chest.test(text)) add(prompt('now', who + '现在还有胸部不适吗？', 'text', ['现在没有不舒服', '现在还不舒服']), now)
  const symptoms = text.split(/[，。；,;]+/).filter(clause => !checkup.test(clause)).join('。')
  add(prompt('onset', who + '大约什么时候开始不舒服的？', 'time', ['今天', '最近一周']), onset, symptoms)
  if (chest.test(text) || /反复|每次|发作|痛|疼|闷|间断/.test(text)) {
    add(prompt('duration', who + '每次不舒服会持续多久？', 'text', ['两三分钟', '一直持续']), duration)
    add(prompt('severity', who + '发作时最难受有几分（0 分没感觉，10 分最严重）？', 'number'), /(?:10|[0-9一二三四五六七八九十])\s*分(?!钟)/)
  } else if (!/复查|咨询|体检/.test(text)) {
    add(prompt('associated', who + '还有其他不舒服的地方吗？', 'text', ['没有其他不适']), /伴有|还会|也有|还[有伴]|没有其他/)
  }
  add(prompt('medication', who + '最近在吃什么药？', 'text', ['没有长期吃药', '记不清药名']), /吃.{0,6}药|用药|服用|药名|长期服/)
  add(prompt('allergy', who + '对什么药物过敏吗？', 'text', ['没有药物过敏']), /过敏/)
  return result
}

// Only normalize an entire affirmative clause. A trigger mentioned in a denial,
// a question or someone else's history must not become a positive symptom.
const effort = /^(最近|近)?([数几半一二两三四五六七八九十百\d]+个?(?:天|周|星期|月|年))?(上楼|活动|快走|走快了?|爬楼|上坡|跑步|运动)(?:或者?(快走|走快了?|上楼|爬楼|上坡))?(?:就|时)?(?:胸口?|心口)(?:发)?(闷|紧)$/
const relief = /^(停下来?|休息)(?:后)?([数几半一二两三四五六七八九十百\d]+分钟)?(?:就)?(?:好|缓解)了?$/

export function medicalSummary(turns: Turn[], respondent: 'self' | 'family') {
  const answers = conversation(turns)
  const complaint = answers.find(entry => entry.item === 'complaint')?.answer ?? ''
  const clauses = complaint.split(/[，。；,;]+/).map(value => value.trim()).filter(Boolean)
  const [first = '', ...rest] = clauses
  const match = effort.exec(first)
  const source = respondent === 'family' ? '家属代述' : '患者自述'
  const corrections = answers.filter(entry => entry.item === 'correction')
  const additions = corrections.filter(entry => entry.answer.startsWith('补充'))
  const edits = corrections.filter(entry => !additions.includes(entry))
  const edit = edits.at(-1)?.answer
  const correction = edit && (respondent === 'family' ? '家属更正' : '患者更正') + '（优先核对）' + edit
  const correctedPeriod = edits.length === 1 && match?.[2]
    ? edit?.match(/^其实(?:是|有)?([数几半一二两三四五六七八九十百\d]+个?(?:天|周|星期|月|年))了?[。.]?$/)?.[1] : undefined
  if (edit && correction && !correctedPeriod) {
    // A free correction may retract any earlier answer. Keep the original
    // turns available for review without asserting the earlier complaint.
    return { text: correction, chiefComplaint: edit, summary: correction }
  }
  const activity = match && [match[3], match[4]].filter(Boolean).join('或').replaceAll(/走快了?/g, '快走')
  const period = (correctedPeriod ?? match?.[2])?.replace('个星期', '周').replace('星期', '周')
  const timeframe = period && match?.[1] && !correctedPeriod ? '近' + period : period ?? ''
  const chiefComplaint = match ? '劳力性胸闷' + timeframe
    : clauses.find(part => part.startsWith('主要是'))?.slice(3) || first
  const course = [activity ? activity + '时胸口发' + match[5] : first]
  const reports: string[] = []
  for (const part of rest) {
    if (checkup.test(part)) {
      reports.push(part.replace('体检说', '体检提示') + '，待核实')
    } else {
      course.push(part.replace(relief, '$1后$2缓解').replace('停下来后', '停下后'))
    }
  }
  const details = answers.filter(entry => !['complaint', 'correction', 'now'].includes(entry.item))
    .map(entry => (entry.item === 'severity' ? '发作程度' : labels[entry.item]) + entry.answer)
  const current = answers.find(entry => entry.item === 'now')
  if (current) details.push(current.answer === '现在没有不舒服' ? '目前无不适' : '目前症状 ' + current.answer)
  const supplements = additions.map(({ answer }) => {
    const conflict = answer.includes('过敏') && answers.some(item => item.item !== 'correction'
      && /(?:无|没有|否认)(?:药物?)?过敏/.test(item.answer))
    return source + answer + (conflict ? '（过敏史冲突待核对）' : '（待核对）')
  })
  const summary = [source + course.join('，'), details.join('，'), ...reports.map(report => source + report), ...supplements]
    .filter(Boolean).join('。') + '。'
  const text = [correction, chiefComplaint && '主诉 ' + chiefComplaint,
    complaint && '现病史 ' + summary].filter(Boolean).join('\n')
  return { text, chiefComplaint, summary }
}
