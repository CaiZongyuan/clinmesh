import { describe, expect, it } from 'vitest'
import { previsitAssistInputSchema } from '@clinmesh/contracts/patient-channel'
import { bindPrevisitTools } from '../src/modules/outpatient/application/previsit-tool-turn.ts'
import { tracePrevisitTurn } from '../src/modules/outpatient/domain/previsit-skills.ts'
import type { PrevisitFactState } from '@clinmesh/contracts/agent-sessions'

const context = { departmentId: 'general', departmentNameZh: '全科', departmentNameEn: 'General',
  visitKind: 'initial', ageBand: 'adult', sex: 'male' } as const

function start(latestUserMessage: string, prior?: PrevisitFactState) {
  const input = previsitAssistInputSchema.parse({ mode: 'turn', respondent: 'self', turnNumber: 2, latestUserMessage })
  if (input.mode !== 'turn') throw new Error('turn')
  return { input, ...bindPrevisitTools(context, input, undefined, prior, latestUserMessage) }
}

describe('Agent 自主问诊', () => {
  it('按需读字段、拒绝假证据、纠正后重新读取并选择问诊工具', () => {
    const prior = start('昨天开始胸痛').finish('每次持续多久？').plan.state
    const agent = start('时间得往前挪到上礼拜三', { ...prior, awaiting: '单次发作时长' })
    expect(agent.systemPrompt).not.toMatch(/questionTool|widgets=|JSON Schema/)
    expect(agent.execute('get_collected_facts', { patientId: 'foreign' }).error).toBe(true)
    const fact = { field: '病程', value: '一年前', quote: '时间得往前挪到上礼拜三', polarity: 'reported', correction: true }
    expect(agent.execute('record_facts', { intent: 'correction', facts: [fact] }).error).toBe(true)
    fact.value = '上礼拜三'
    expect(agent.execute('record_facts', { intent: 'correction', facts: [fact] }).error).toBeUndefined()
    expect(agent.execute('get_collected_facts', {}).result).toMatchObject({ patientFacts: expect.arrayContaining([
      expect.objectContaining({ field: '病程', value: '上礼拜三', status: 'confirmed' }),
    ]) })
    expect(agent.execute('ask_duration', {}).terminal).toBe(true)
    const { plan, response, selected } = agent.finish('每次大概持续多久？')
    expect(response.widgets?.[0]?.id).toBe('ask_duration')
    expect(tracePrevisitTurn(plan, agent.input, response, [], selected)).toMatchObject({
      reads: ['get_collected_facts'], interaction: 'ask_duration', patientState: { awaiting: '单次发作时长' },
    })
  })

  it('不要求 UI 配置或问句匹配，自由输入保留原话', () => {
    const agent = start('左耳耳鸣')
    expect(agent.execute('ask_free_text', { nextField: '耳鸣性质' }).terminal).toBe(true)
    expect(agent.finish('试着描述一下那种声音。').response).toMatchObject({ widgets: [], source: 'llm', action: 'ask' })
    const closing = start('先到这里吧')
    expect(closing.execute('finish_intake', {}).terminal).toBe(true)
    expect(closing.finish('请核对摘要。').response.action).toBe('complete')
  })

  it('只采纳本轮答疑中有原话依据的补充，保留原卡片', () => {
    const agent = start('什么是压榨感？还出了冷汗')
    const fact = { field: '出汗', value: '冷汗', quote: '还出了冷汗', polarity: 'reported', correction: false }
    agent.execute('record_facts', { intent: 'mixed', facts: [fact] })
    agent.execute('keep_question', {})
    expect(agent.finish('像胸口被压住的感觉。').response).toMatchObject({ keepCurrentWidgets: true, factPatch: { capturedNote: fact.quote } })
  })

  it('冲突核对使用实际冲突候选，工具不能伪造候选值或代替提交', () => {
    const prior = start('左耳耳鸣').finish('还有其他不适吗？').plan.state
    const agent = start('右耳', prior)
    expect(agent.execute('finish_intake', {}).error).toBe(true)
    expect(agent.execute('ask_verification', { options: ['双耳'] }).error).toBe(true)
    expect(agent.execute('ask_verification', {}).result).toMatchObject({ options: ['左耳', '右耳', '说不清'] })
    expect(agent.finish('请核对侧别。').response.widgets?.[0]?.id).toBe('verify_fact')
  })
})
