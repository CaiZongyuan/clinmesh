import { z } from 'zod'
import { visitFactsSchema, type VisitFact } from '@clinmesh/contracts/visit-facts'

type HistoryOptions = {
  subject?: VisitFact['subject'] | null
  conceptName?: string
  status?: VisitFact['status'] | '目前在用' | '已停用或明确未用' | '不详' | '未问'
  time?: string
  q?: Record<string, unknown>
  quote?: number
  factId?: number | null
}

// 引文默认指向本轮全文，修订用本轮可见事实下标。主体为 null 时由对话上下文决定。
export function historyEvent(concept: string, options: HistoryOptions = {}) {
  const { subject = 'self', conceptName = null, status = 'present', time = null, q = {}, quote = 0, factId = null } = options
  return { concept, conceptName, subject, history: { status, time, q, quote, factId }, now: null }
}

const intakePayload = z.object({
  text: z.string(), messages: z.array(z.unknown()),
  visitFacts: visitFactsSchema.safeExtend({
    facts: z.array(visitFactsSchema.shape.facts.element.safeExtend({ index: z.int().nonnegative() })),
  }),
})

// 黄金案例联调只固定本轮结果和出处，诊疗建议仍由相应测试单独驱动。
export function coronaryTurn(input: { userPayload: unknown; model: string }, changeSubject = false) {
  const { text, messages, visitFacts } = intakePayload.parse(input.userPayload)
  const original = visitFacts.facts.find(item => item.concept === 'symptom.chest-discomfort')
  const corrected = messages.length >= 3
  const changes = []
  if (text && (messages.length === 0 || messages.length === 3)) {
    const weeks = corrected ? 2 : 3
    const onset = changeSubject ? { min: 3, max: 3, unit: 'month' } : { min: weeks, max: weeks, unit: 'week' }
    changes.push(historyEvent('symptom.chest-discomfort', {
      factId: original?.index ?? null, subject: corrected && changeSubject ? 'father' : 'self',
      q: { onset, trigger: '日常活动或体力负荷', relief: 'rest' },
    }))
  }
  return { model: input.model, content: JSON.stringify({
    reply: '还想告诉医生什么？', gap: 'history', guides: [], card: null, changes, needsOnsite: false,
    closure: messages.length === 1 ? 'clear' : null, intents: ['intent.new-symptom'],
    chiefComplaint: changeSubject ? (corrected ? '待核对' : '劳力性胸闷三个月') : corrected ? '劳力性胸闷两周' : '劳力性胸闷近三周',
  }) }
}
