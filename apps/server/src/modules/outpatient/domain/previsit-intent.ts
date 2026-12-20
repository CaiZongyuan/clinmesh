import { z } from 'zod'
import type { PrevisitFactState } from '@clinmesh/contracts/agent-sessions'

export const previsitFactFields = [
  '病程', '单次发作时长', '发作频率', '起病方式', '患耳侧别', '耳鸣性质', '诱因', '缓解方式',
  '诊前用药', '既往病史', '过敏史', '家族史', '耳鸣', '耳痛', '耳闷', '听力下降', '耳部不适',
  '头晕', '眩晕', '胸痛', '胸闷', '胸部不适', '心慌', '心悸', '出汗', '气短', '其他症状',
] as const
export const previsitFactFieldSchema = z.enum(['', ...previsitFactFields])
const factSchema = z.strictObject({
  field: z.enum(previsitFactFields),
  value: z.string().trim().min(1).max(160),
  quote: z.string().trim().min(1).max(400),
  polarity: z.enum(['reported', 'denied', 'uncertain']),
  correction: z.boolean(),
})
export const interpretationSchema = z.strictObject({
  intent: z.enum(['answer', 'correction', 'supplement', 'question', 'mixed', 'finish']),
  facts: z.array(factSchema).max(12),
  nextField: previsitFactFieldSchema,
})
export type Interpretation = z.infer<typeof interpretationSchema>

const safetyEvidence = {
  家族史: /家族|家人|父母|亲属|爸爸|妈妈|父亲|母亲|兄弟|姐妹|家里|爷爷|奶奶|外公|外婆/u,
  过敏史: /过敏/u,
  诊前用药: /吃[^，。]{0,6}药|服药|用药|用过.*药|药名|服用|阿司匹林|布洛芬|滴耳液|硝酸甘油|救心丸|降压药|降脂药/u,
  既往病史: /既往|慢病|慢性病|病史|手术|高血压|糖尿病|冠心病|高血脂|哮喘|中耳炎|痛风|甲亢|脑梗|心梗|支架/u,
}
export const safetyFields = new Set(Object.keys(safetyEvidence))

export function safetyField(question: string) {
  const focus = question.match(/[^。？！!?]+[?？]/u)?.[0] ?? question
  return Object.entries(safetyEvidence).find(([, pattern]) => pattern.test(focus))?.[0]
}

// The matched span locates the patient's own words, even for a canonical label.
const equivalents: Partial<Record<Interpretation['facts'][number]['field'], Record<string, RegExp>>> = {
  患耳侧别: {
    左耳: /左(?:边|侧|面)?(?:的)?耳/u,
    右耳: /右(?:边|侧|面)?(?:的)?耳/u,
    双耳: /(?:两|双)(?:只|边|侧)?(?:的)?耳|左右耳/u,
  },
  听力下降: { 听力下降: /听不清|听不见|听力减退|听力变差/u },
  耳鸣: { 耳鸣: /耳朵?(?:嗡嗡|一直响|响)/u },
  耳闷: { 耳闷: /耳朵?(?:发堵|堵)/u },
  气短: { 气短: /喘不上气|喘不过气|气不够用|呼吸困难/u },
  起病方式: { 突然出现: /突然|突发|一下子/u, 逐渐出现: /慢慢|渐渐|逐渐|渐进/u },
}

function evidenceIndex(fact: Interpretation['facts'][number]) {
  const literal = fact.quote.indexOf(fact.value)
  if (literal >= 0) return literal
  const alternatives = equivalents[fact.field]
  if (!alternatives || !Object.hasOwn(alternatives, fact.value)) return -1
  return alternatives[fact.value]?.exec(fact.quote)?.index ?? -1
}

export const interpretationPrompt = [
  'interpretation 只分析本轮 latestUserMessage，判断回答、纠正、补充、纯提问、边问边补充或明确要求结束。先理解患者表达，再决定下一问。上一问仅辅助理解省略的回答，不限制患者纠正或跨题补充。',
  'facts 逐项标明字段、原话证据 quote、优先摘自 quote 的 value（可把左边耳朵归为左耳、听不清归为听力下降、喘不上气归为气短，药名及数值保持原文）、肯定或否认或不确定、是否明确更正本字段。无证据不填。不要把提问、图片、既往轮次、模型推测或分诊内容当作本轮事实。',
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
    const start = text.indexOf(fact.quote)
    const offset = evidenceIndex(fact)
    if (start < 0 || offset < 0 || fact.quote.includes('[已隐藏]')) return undefined
    if (fact.field === '病程' && fact.value.length > 64) return undefined
    const clause = text.slice(0, start + offset).split(/[，,。！？!?；;]/u).at(-1) ?? ''
    if (fact.field !== '家族史' && safetyEvidence.家族史.test(clause)) return undefined
    if (safetyFields.has(fact.field)) {
      const evidence = safetyField(fact.quote)
      if (evidence ? evidence !== fact.field : previous?.awaiting !== fact.field) return undefined
    }
    if (fact.polarity === 'reported' && /(?:没有|否认|不伴|未出现|无明显|无)\s*$/u.test(clause)) return undefined
    if (fact.correction && !previous?.facts.some(old => old.field === fact.field)) return undefined
    if (['没有', '是的', '不是', '有', '无', '不确定', '说不清'].includes(fact.quote) && previous?.awaiting !== fact.field) return undefined
  }
  return data
}
