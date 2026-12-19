import { z } from 'zod'
import type { PrevisitFactState } from '@clinmesh/contracts/agent-sessions'

const fields = [
  '病程', '单次发作时长', '发作频率', '起病方式', '患耳侧别', '耳鸣性质', '诱因', '缓解方式',
  '诊前用药', '既往病史', '过敏史', '家族史', '耳鸣', '耳痛', '耳闷', '听力下降', '耳部不适',
  '头晕', '眩晕', '胸痛', '胸闷', '胸部不适', '心慌', '心悸', '出汗', '气短', '其他症状',
] as const
const factSchema = z.strictObject({
  field: z.enum(fields),
  value: z.string().trim().min(1).max(160),
  quote: z.string().trim().min(1).max(400),
  polarity: z.enum(['reported', 'denied', 'uncertain']),
  correction: z.boolean(),
})
export const interpretationSchema = z.strictObject({
  intent: z.enum(['answer', 'correction', 'supplement', 'question', 'mixed', 'finish']),
  facts: z.array(factSchema).max(12),
  nextField: z.enum(['', ...fields]),
})
export type Interpretation = z.infer<typeof interpretationSchema>

export function safetyField(question: string) {
  const focus = question.match(/[^。？！!?]+[?？]/u)?.[0] ?? question
  if (/家族|家人|父母|亲属/u.test(focus)) return '家族史'
  if (/过敏/u.test(focus)) return '过敏史'
  if (/吃[^，。]{0,6}药|服药|用药|用过.*药|药名|服用/u.test(focus)) return '诊前用药'
  if (/既往|慢病|慢性病|病史|手术|高血压|糖尿病/u.test(focus)) return '既往病史'
  return undefined
}

export const safetyFields = new Set(['家族史', '过敏史', '诊前用药', '既往病史'])

export const interpretationPrompt = [
  'interpretation 只分析本轮 latestUserMessage，判断回答、纠正、补充、纯提问、边问边补充或明确要求结束。先理解患者表达，再决定下一问。上一问仅辅助理解省略的回答，不限制患者纠正或跨题补充。',
  'facts 逐项标明字段、原话证据 quote、从 quote 逐字截取的 value、肯定或否认或不确定、是否明确更正本字段。无证据不填。不要把提问、图片、既往轮次、模型推测或分诊内容当作本轮事实。',
  '区分本次起病、每次持续、频率、既往患病年限、服药时间。纠正某项不代表回答其他项。否认只作用于明确否定的症状。单纯提问保留原问题，混合输入同时回答疑问并采集自述。',
  'nextField 表示下一问实际采集的一个字段，无法对应或无需追问时填空字符串。不要重复已答内容，finish 仅用于患者主动要求结束，此时 complete。',
].join('\n')

// Evidence must be a literal span of this patient's current message, never of the model context.
export function groundedInterpretation(value: unknown, text: string, previous?: PrevisitFactState) {
  const parsed = interpretationSchema.safeParse(value)
  if (!parsed.success) return undefined
  const data = parsed.data
  if (data.intent === 'question' && data.facts.length) return undefined
  for (const fact of data.facts) {
    if (!text.includes(fact.quote) || !fact.quote.includes(fact.value) || fact.quote.includes('[已隐藏]')) return undefined
    if (fact.field === '病程' && fact.value.length > 64) return undefined
    if (safetyFields.has(fact.field) && safetyField(fact.quote) !== fact.field && previous?.awaiting !== fact.field) return undefined
    const start = text.indexOf(fact.quote)
    const prefix = text.slice(0, start + fact.quote.indexOf(fact.value))
    if (fact.polarity === 'reported' && /(?:没有|否认|不伴|未出现|无明显|无)\s*$/u.test(prefix)) return undefined
    if (fact.correction && !previous?.facts.some(old => old.field === fact.field)) return undefined
    if (['没有', '是的', '不是', '有', '无', '不确定', '说不清'].includes(fact.quote) && previous?.awaiting !== fact.field) return undefined
  }
  return data
}
