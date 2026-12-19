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
  ask_safety: 'safety_confirm',
} as const
export const presets = ['ask_onset', 'ask_duration', 'ask_ear_side', 'ask_yes_no'] as const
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
    matches: /什么时候开始|何时开始|哪天开始|什么时候出现|从哪天|首次.*何时|第一次.*什么时候/u,
    answers: ['今天', '昨天', '更早', '说不清'],
  },
  ask_duration: {
    description: '单次发作持续多久',
    matches: /(?:每次|单次|一次).*(?:持续|维持|多久|几分钟)/u,
    answers: ['不到1分钟', '1～5分钟', '超过5分钟', '说不清'],
  },
  ask_ear_side: {
    description: '耳部不适的侧别',
    matches: /哪只耳|哪侧耳|哪边耳|单侧.*双侧|左耳.*右耳/u,
    answers: ['左耳', '右耳', '双耳', '说不清'],
  },
  ask_yes_no: {
    description: '只需肯定或否定的单一问题',
    matches: /吗[？?]|是否|有没有|有无/u,
    answers: ['是的', '不是', '说不清'],
  },
}

export const questionToolPrompt = Object.entries(tools)
  .map(([name, tool]) => name + ' 用于' + tool.description).join('，')

export function runQuestionTool(
  name: z.infer<typeof questionToolSchema>,
  message: string,
  earComplaint = false,
): PrevisitChoiceCardsWidget | undefined {
  const question = message.match(/[^。！!？?]+[？?]/u)?.[0].trim()
  if (!question) return undefined
  const inferred = presets.find(key => tools[key].matches.test(question))
  if (!inferred || (name !== 'none' && name !== inferred)) return undefined
  const selected = inferred
  if (selected === 'ask_ear_side' && !/耳|听力|听不清/u.test(question)
    && (!earComplaint || /头痛|膝|腿|脚|腰|眼|手|肩/u.test(question))) return undefined
  if (selected === 'ask_yes_no' && /、|或者|以及|还是|哪些|多久|怎么|什么|几次|多少|哪[只侧边]/u.test(question)) return undefined
  const tool = tools[selected]
  return previsitChoiceCardsWidgetSchema.parse({
    id: selected, kind: 'choice_cards', title: question.slice(0, 100),
    multi: false, layout: 'capsules',
    options: tool.answers.map((title, index) => ({
      id: selected + '_' + index, title,
      ...(selected === 'ask_onset' ? { findingLabel: '起病时间', findingValue: title } : {}),
      ...(selected === 'ask_duration' ? { findingLabel: '单次发作时长', findingValue: title } : {}),
      ...(selected === 'ask_ear_side' ? { findingLabel: '患耳侧别', findingValue: title } : {}),
    })),
  })
}
