import { z } from 'zod'
import { visitFactsSchema } from '@clinmesh/contracts/visit-facts'

// 黄金案例联调只固定本轮结果和出处，诊疗建议仍由相应测试单独驱动。
export function coronaryTurn(input: { userPayload: unknown; model: string }, changeSubject = false) {
  const { text, messages, visitFacts } = z.object({
    text: z.string(), messages: z.array(z.unknown()), visitFacts: visitFactsSchema,
  }).parse(input.userPayload)
  const original = visitFacts.facts.find(item => item.concept === 'symptom.chest-discomfort')
  const corrected = messages.length >= 3
  const changes = []
  if (messages.length === 0 || messages.length === 3) {
    changes.push({
      factId: original?.factId, quote: text, subject: corrected && changeSubject ? 'father' : 'self',
      concept: 'symptom.chest-discomfort', status: 'present', time: null,
      q: { onset: corrected ? '两周' : '三个星期', trigger: '劳力', relief: '休息' },
    })
  }
  return { model: input.model, content: JSON.stringify({
    reply: '还想告诉医生什么？', gap: 'history', guides: [], card: null, changes, needsOnsite: false,
    closure: messages.length === 1 ? 'clear' : null, intents: ['intent.new-symptom'],
    chiefComplaint: corrected && changeSubject ? '待核对' : corrected ? '劳力性胸闷两周' : '劳力性胸闷近三周',
  }) }
}
