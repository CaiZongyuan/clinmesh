import { previsitChoiceCardsWidgetSchema, type PrevisitChoiceCardsWidget } from '@clinmesh/contracts/patient-channel'
import { z } from 'zod'

// The model selects one tool in the structured turn. Only the server supplies answer labels.
export const widgetTools = {
  ask_choice: 'choice_cards',
  ask_multi_choice: 'choice_cards',
  ask_body_location: 'body_atlas',
  ask_severity: 'scale_slider',
  ask_color: 'swatch_select',
  ask_timeline: 'timeline_pills',
} as const
export const presets = ['ask_onset', 'ask_duration', 'ask_ear_side', 'ask_onset_mode', 'ask_tinnitus_sound', 'ask_yes_no'] as const
type QuestionTool = typeof presets[number]
export const questionToolSchema = z.enum([
  'none', 'ask_free_text', ...presets, ...Object.keys(widgetTools) as (keyof typeof widgetTools)[],
])

const tools: Record<QuestionTool, {
  description: string
  matches: RegExp
  answers: readonly string[]
}> = {
  ask_onset: {
    description: '症状首次出现的时间',
    matches: /什么时候开始|何时开始|哪一?天开始|多久前开始|持续多久了|什么时候出现|从哪天|首次.*何时|第一次.*什么时候/u,
    answers: ['今天', '昨天', '更早', '说不清'],
  },
  ask_duration: {
    description: '单次发作持续多久',
    matches: /(?:每次|单次|一次|发作).*(?:持续|维持|多久|几分钟)/u,
    answers: ['不到1分钟', '1～5分钟', '超过5分钟', '说不清'],
  },
  ask_ear_side: {
    description: '耳部不适的侧别',
    matches: /哪只耳|哪侧耳|哪边耳|单侧.*双侧|单耳.*双耳|左(?:边|侧)?耳.*右(?:边|侧)?耳/u,
    answers: ['左耳', '右耳', '双耳', '说不清'],
  },
  ask_onset_mode: {
    description: '突然还是逐渐起病',
    matches: /(?:突然|突发).*(?:逐渐|渐进|渐渐|慢慢|一点点)|(?:慢慢|逐渐|渐进).*(?:突然|突发)|起病方式/u,
    answers: ['突然出现', '逐渐出现', '说不清'],
  },
  ask_tinnitus_sound: {
    description: '耳鸣听起来像什么声音',
    matches: /(?:声音|耳鸣|响声).*(?:什么样|像什么|像哪|哪种|哪些特点|什么特点|怎么响)|(?:什么|哪种).*声音/u,
    answers: ['嗡嗡声（像机器转动）', '吱吱声（像蝉鸣）', '咚咚声（与心跳同步）', '嘶嘶声（像电流声）', '其他声音', '说不清'],
  },
  ask_yes_no: {
    description: '只需肯定或否定的单一问题',
    matches: /吗[？?：:。]?$|是否|有没有|有无/u,
    answers: ['是的', '不是', '说不清'],
  },
}

export const questionToolPrompt = Object.entries(tools)
  .map(([name, tool]) => name + ' 用于' + tool.description).join('，')

export function allergyHistoryWidget(): PrevisitChoiceCardsWidget {
  const medication = '药物（具体药名待核实）'
  const food = '食物（具体食物待核实）'
  return {
    id: 'tail_allergy', kind: 'choice_cards', title: '药物或食物过敏史', multi: false, layout: 'capsules',
    options: [
      { id: 'al_none', title: '无已知过敏', allergyStatus: 'none-known' },
      { id: 'al_drug', title: '药物过敏', allergyStatus: 'reported', allergies: [medication] },
      { id: 'al_food', title: '食物过敏', allergyStatus: 'reported', allergies: [food] },
      { id: 'al_both', title: '药物和食物都过敏', allergyStatus: 'reported', allergies: [medication, food] },
      { id: 'al_unsure', title: '不确定', allergyStatus: 'unanswered', findingLabel: '过敏史核实', findingValue: '患者暂不确定过敏史' },
    ],
  }
}

export function asksAllergyHistory(message: string) {
  const question = message.match(/[^。！!？?]+[？?]/u)?.[0] ?? message
  return /(?:药物|药品|用药).{0,6}食物|食物.{0,6}(?:药物|药品)/u.test(question)
    && /过敏/u.test(question) && /有无|有没有|是否|吗[？?]/u.test(question)
    && !/具体|哪些|哪种|症状|家人|家属|家族/u.test(question)
}

export const dizzinessAnswers = [
  { title: '头晕，但不转', dizzy: true, spinning: false },
  { title: '只有天旋地转', dizzy: false, spinning: true },
  { title: '两种感觉都有', dizzy: true, spinning: true },
  { title: '两种都没有', dizzy: false, spinning: false },
  { title: '说不清', dizzy: undefined, spinning: undefined },
] as const

export function dizzinessWidget(message: string): PrevisitChoiceCardsWidget | undefined {
  const question = message.match(/[^。！!？?]+[？?]/u)?.[0].trim()
  if (!question || !/(?:有无|有没有|是否有|有|出现|感到|觉得)(?:过|伴随|伴有)?头晕(?:或是|或者|或|、|和|还是)(?:天旋地转|眩晕)(?:的感觉|的情况|感|症状)?(?:吗|呢)?[？?]$/u.test(question)) return undefined
  return dizzinessChoice()
}

export function dizzinessChoice(): PrevisitChoiceCardsWidget {
  return {
    id: 'dizziness_type', kind: 'choice_cards', title: '头晕或天旋地转', multi: false, layout: 'capsules',
    options: dizzinessAnswers.map(({ title }, index) => ({
      id: 'dizziness_' + index, title, findingLabel: '头晕或天旋地转', findingValue: title,
    })),
  }
}

export function runQuestionTool(
  name: z.infer<typeof questionToolSchema>,
  message: string,
  earComplaint = false,
): PrevisitChoiceCardsWidget | undefined {
  if (name === 'ask_free_text' || name in widgetTools) return undefined
  const question = message.match(/[^。！!？?]+[？?]/u)?.[0].trim()
    ?? message.split(/[。！!]/u).filter(Boolean).at(-1)?.trim()
  if (!question) return undefined
  if (name === 'ask_yes_no' || name === 'none') {
    if (asksAllergyHistory(question)) return allergyHistoryWidget()
    const dizziness = dizzinessWidget(question)
    if (dizziness) return dizziness
  }
  // Only legacy responses without a tool need inference. Explicit tools own their answer type.
  const selected = name === 'none'
    ? presets.find(key => tools[key].matches.test(question))
    : presets.find(key => key === name)
  if (!selected) return undefined
  if (selected === 'ask_ear_side' && !/耳|听力|听不清/u.test(question)
    && (!earComplaint || /头痛|膝|腿|脚|腰|眼|手|肩/u.test(question))) return undefined
  if (selected === 'ask_tinnitus_sound' && !earComplaint && !/耳鸣|耳朵|耳内|耳边|左耳|右耳|双耳/u.test(message)) return undefined
  if (selected === 'ask_yes_no') {
    const focus = question.split(/[，,]?(?:比如|例如)/u)[0]!.split(/[，,]|时(?=有|会|是否)/u).at(-1) ?? question
    if (/描述|说说|说一下|写一下|名字|拍一下|讲讲|介绍|举例|详细|补充|告诉|形容|、|或|以及|还是|哪些|多久|怎么|什么|几次|多少|哪[只侧边]/u.test(focus)) return undefined
  }
  return presetChoice(selected, question.slice(0, 100))
}

export function presetChoice(selected: QuestionTool, question = tools[selected].description): PrevisitChoiceCardsWidget | undefined {
  const tool = tools[selected]
  return previsitChoiceCardsWidgetSchema.safeParse({
    id: selected, kind: 'choice_cards', title: question,
    multi: false, layout: 'capsules',
    options: tool.answers.map((title, index) => ({
      id: selected + '_' + index, title,
      ...(selected === 'ask_onset_mode' ? { findingLabel: '起病方式', findingValue: title } : {}),
      ...(selected === 'ask_tinnitus_sound' ? { findingLabel: '耳鸣性质', findingValue: title } : {}),
      ...(selected === 'ask_onset' ? { findingLabel: '起病时间', findingValue: title } : {}),
      ...(selected === 'ask_duration' ? { findingLabel: '单次发作时长', findingValue: title } : {}),
      ...(selected === 'ask_ear_side' ? { findingLabel: '患耳侧别', findingValue: title } : {}),
    })),
  }).data
}
