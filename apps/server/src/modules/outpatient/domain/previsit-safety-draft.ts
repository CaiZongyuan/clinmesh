import type { PrevisitFactState } from '@clinmesh/contracts/agent-sessions'
import { previsitSafetyDraftSchema, type PrevisitAgentFactPatch, type PrevisitAssistResponse } from '@clinmesh/contracts/patient-channel'
import type { PrevisitAgentTurnInput } from './previsit-agent.ts'

// A bare "没有" only clears a whole category when the previous question covered it.
export function safetyQuestionScope(field: string | undefined, message = ''): PrevisitFactState['awaitingSafetyScope'] {
  const question = message.match(/[^。？！!?]*[?？]/u)?.[0] ?? message
  const topic = question.split(/[，,：:]/u).at(-1)?.replace(/[吗呢呀？?。]+$/u, '') ?? ''
  if (field === '过敏史' && /^(?:请问)?(?:您|你|患者)?(?:是否|以前|曾经)?(?:有无|有没有|有过|有|对)?(?:什么|哪些)?(?:药物或食物|药物|药品)?过敏(?:史|情况|的情况|反应)?$/u.test(topic)) return field
  if (field === '既往病史' && /^(?:请问)?(?:您|你|患者)?(?:是否|以前|曾经)?(?:有无|有没有|有过|有|得过)?(?:什么|哪些)?(?:常见)?(?:慢性病|慢病|既往病史|基础病)(?:史)?$/u.test(topic)) return field
  if (field === '诊前用药' && /^(?:请问)?(?:您|你|患者)?(?:来之前|来院前|来医院前|就诊前|诊前)?(?:您|你|患者)?(?:有无|有没有|是否)?(?:自行|自己)?(?:吃|服|服用|用)(?:过|了)?(?:什么|哪些)?药(?:物)?$/u.test(topic)) return field
  return undefined
}

export function applySafetyDraft(
  result: PrevisitAssistResponse,
  state: PrevisitFactState,
  prior: PrevisitFactState | undefined,
  input: PrevisitAgentTurnInput,
): PrevisitAssistResponse {
  const safety: NonNullable<PrevisitAgentFactPatch['safety']> = {}
  for (const field of ['过敏史', '既往病史', '诊前用药'] as const) {
    const facts = state.facts.filter(f => f.field === field)
    const current = facts.filter(f => f.turn === state.turn)
    if (!current.length || facts.some(f => f.status === 'conflict' || f.status === 'uncertain')) continue
    const broad = prior?.awaiting === field && prior.awaitingSafetyScope === field
    const denied = current.every(f => f.denied)
    const negative = denied && broad && current.every(f => /^(?:没有|否|无|不是|没|没吃|没吃过|没用|没有过|都没有)[。！!]?$/u.test(f.quote))
    const values = [...new Set(facts.filter(f => !f.denied).map(f => f.value))]
    if (field === '过敏史' && input.allergyStatus === 'unanswered') {
      if (negative || (denied && current.every(f => /^(?:我)?(?:无|没有|否认)(?:已知)?(?:药物)?过敏(?:史)?$/u.test(f.quote)))) {
        safety.allergyStatus = 'none-known'
        safety.selectedAllergies = []
      } else if (values.length) {
        safety.allergyStatus = 'reported'
        safety.selectedAllergies = values.map(value => {
          const name = value.replace(/^(?:我|患者)?对/u, '').replace(/过敏(?:史)?$/u, '')
          return /^(?:有|是|是的|有过|有的|药物)?$/u.test(name) ? '过敏原待核实' : name
        })
      }
    } else if (field === '既往病史' && input.chronicStatus === 'unanswered') {
      if (negative || (denied && current.every(f => /^(?:我)?(?:无|没有|否认)(?:常见)?(?:慢病|慢性病|既往病史|基础病)(?:史)?$/u.test(f.quote)))) {
        safety.chronicStatus = 'none'
        safety.selectedChronic = []
      } else if (values.length) {
        safety.chronicStatus = 'reported'
        safety.selectedChronic = values.map(value => /^(?:有|是|是的|有过|有的)$/u.test(value) ? '病名待核实' : value)
      }
    } else if (field === '诊前用药' && !input.preVisitMedication) {
      if (negative) safety.preVisitMedication = '未自行用药'
      else if (current.every(f => !/^(?:无|否|没有|没|不是|没吃|有|是的?|有过)$/u.test(f.quote))) {
        safety.preVisitMedication = [...new Set(facts.map(f => f.quote))].join('；')
      } else if (broad && !denied) safety.preVisitMedication = '已用药，药名待核实'
    }
  }
  if (!Object.keys(safety).length || !previsitSafetyDraftSchema.safeParse(safety).success) return result
  return { ...result, factPatch: { positiveFindings: [], deniedFindings: [], ...result.factPatch, safety } }
}
