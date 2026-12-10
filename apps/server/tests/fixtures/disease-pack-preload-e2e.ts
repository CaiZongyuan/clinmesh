import { diseasePackPreloadSchema } from '@clinmesh/contracts/disease-pack-preload'
import { fauxAssistantMessage, fauxText, fauxToolCall, getSystemMessageText } from '@earendil-works/pi-ai'
import { z } from 'zod'
import type { CustomMockResponder } from '../../src/infrastructure/agents/byok-provider-resolver.ts'

export const PRELOAD_E2E_PATIENT_REPLY = '今天胸骨后闷痛六小时，伴出汗，之前没有这种情况。'

/** Exercises real source validation and package matching; only replaces external model responses. */
export function createDiseasePackPreloadE2eResponder(): CustomMockResponder {
  return context => {
    if (context.messages.some(message => message.role === 'system' && getSystemMessageText(message).includes('扮演患者本人'))) {
      return fauxAssistantMessage([fauxText(JSON.stringify({ reply: PRELOAD_E2E_PATIENT_REPLY }))])
    }
    const last = context.messages.findLast(message => message.role !== 'system')
    if (last?.role === 'user') {
      const body = typeof last.content === 'string' ? last.content : last.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
      if (body.includes('<!--CLINMESH_AMBIENT_EVENT:')) {
        const source = [...body.matchAll(/^\[seq=\d+ id=([^\]]+)\] 患者\([^\n]*?\): (.+)$/gmu)].at(-1)
        const sourceTurnId = source?.[1]
        const quote = source?.[2]
        const concept = body.match(/可用于预加载的线索概念：([^\n]+)/u)?.[1]?.split('、').find(code => code.includes('chest-pain'))
        const clues = sourceTurnId !== undefined && concept !== undefined && quote === PRELOAD_E2E_PATIENT_REPLY ? [{
          assertion: 'present', conceptCode: concept, sourceRefs: [{ quote, turnId: sourceTurnId }],
          speechAct: 'statement', subject: 'patient', temporality: 'current',
        }] : []
        return fauxAssistantMessage([fauxToolCall('record_consultation_clues', { clues })], { stopReason: 'toolUse' })
      }
    }
    if (last?.role === 'toolResult' && last.toolName === 'record_consultation_clues') {
      const text = last.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
      const result = z.object({ ok: z.literal(true), preloads: z.array(diseasePackPreloadSchema) }).parse(JSON.parse(text))
      return fauxAssistantMessage([fauxText(result.preloads.length > 0
        ? `已根据本轮患者原话预加载${result.preloads.map(item => item.titleZh).join('、')}，供继续追问和核实。`
        : '本轮线索已核对，继续按当前问诊资料评估。')])
    }
    return fauxAssistantMessage([fauxText('请继续问诊。')])
  }
}
