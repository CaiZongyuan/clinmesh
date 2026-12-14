import type { Card } from '@clinmesh/contracts/patient-channel'
import { cards, conversation, type Turn } from './previsit.ts'

const chest = /胸|心口|心前区/
const onset = /今天|昨天|前天|今早|昨晚|上周|上个月|[数几半一二两三四五六七八九十百\d]+个?(?:天|日|周|星期|月|年)|小时前|分钟前/
const duration = /(?:每次|持续|大概|约)?.{0,4}(?:分钟|秒钟|小时|一会儿|一直持续)(?!前)/
const now = /(?:现在|目前|此刻|这会儿).{0,8}(?:痛|疼|好|闷|紧|缓解|不舒服|不适|没事|没有|正常)/
const exertional = /(?:上楼|活动|快走|走快|爬楼|上坡|跑步|运动)[^，。；]{0,12}(?:胸口?|心口)(?:发)?(?:闷|紧)/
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
  function add(card: Card, answered?: RegExp) {
    if (!answers.some(entry => entry.item === card.id) && !answered?.test(text)) result.push(card)
  }
  add(prompt('complaint', who + '这次主要哪里不舒服？'))
  if (chest.test(text)) add(prompt('now', who + '现在还有胸部不适吗？', 'text', ['现在没有不舒服', '现在还不舒服']), now)
  add(prompt('onset', who + '大约什么时候开始不舒服的？', 'time', ['今天', '最近一周']), onset)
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

export function medicalSummary(turns: Turn[]) {
  const answers = conversation(turns)
  const complaint = answers[0]?.item === 'complaint' ? answers[0].answer : ''
  const topic = exertional.test(complaint) && !/无|否认|没有|不伴/.test(complaint.split(/[，。；]/)[0]!)
    ? '劳力性胸闷' : complaint.split(/[，。；]/)[0]
  const history = answers.filter(entry => entry.item !== 'correction').map(entry =>
    entry.item === 'complaint' ? entry.answer : labels[entry.item] + ' ' + entry.answer)
  const correction = answers.findLast(entry => entry.item === 'correction')
  return [correction && '患者更正（优先核对） ' + correction.answer, topic && '主诉 ' + topic,
    history.length && '现病史（自述待核） ' + history.join('；')].filter(Boolean).join('\n')
}
