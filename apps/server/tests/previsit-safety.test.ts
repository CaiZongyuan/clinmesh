import { describe, expect, it } from 'vitest'
import { previsitAssistInputSchema, type PrevisitAssistResponse } from '@clinmesh/contracts/patient-channel'
import { buildSmartRuleAgentTurn, remainingSafetyTurn } from '../src/modules/outpatient/domain/previsit-agent.ts'
import { preparePrevisitTurn, tracePrevisitTurn } from '../src/modules/outpatient/domain/previsit-skills.ts'

const context = {
  departmentId: 'ent', departmentNameZh: '耳科', departmentNameEn: 'ENT',
  visitKind: 'initial', ageBand: 'adult', sex: 'male',
} as const

function turn(latestUserMessage: string, extra: Record<string, unknown> = {}) {
  const input = previsitAssistInputSchema.parse({ mode: 'turn', respondent: 'self', turnNumber: 3, latestUserMessage, ...extra })
  if (input.mode !== 'turn') throw new Error('Expected turn')
  return input
}

describe('预问诊安全项与事实状态', () => {
  it.each([
    ['您有药物过敏吗？', '过敏史'],
    ['您来之前吃过药吗？', '诊前用药'],
    ['您有高血压或糖尿病吗？', '既往病史'],
  ])('模型提出「%s」后，简短作答能更新同一字段', (assistantMessage, field) => {
    const prompt = turn('耳痛')
    const response: PrevisitAssistResponse = { mode: 'turn', action: 'ask', source: 'llm', assistantMessage, redFlags: [], widgets: [] }
    const previous = tracePrevisitTurn(preparePrevisitTurn(context, prompt), prompt, response, []).patientState
    expect(previous?.awaiting).toBe(field)
    const reply = turn('没有')
    const after = preparePrevisitTurn(context, reply, undefined, previous)
    expect(after.pending).not.toContain(field)
    expect(tracePrevisitTurn(after, reply, response, []).collected).toContain(field)
  })

  it('慢病已答仍保留家族史工具，过敏史不确定不重复询问', () => {
    const input = turn('不确定', {
      preVisitMedication: '未服药', chronicStatus: 'none', agentFindings: [{ label: '过敏史核实', value: '患者暂不确定过敏史' }],
    })
    const plan = preparePrevisitTurn(context, input)
    expect(plan.skills).toContain('medical-history')
    expect(plan.pending).not.toContain('过敏史')
    expect(remainingSafetyTurn(input, plan.state, 'initial')).toBeUndefined()
    const revisit = turn('不确定', { agentFindings: [...input.agentFindings,
      { label: '服药规律性', value: '记不清' }, { label: '复诊诉求', value: '复查' }, { label: '新发表现', value: '没有' }] })
    expect(buildSmartRuleAgentTurn({ ...context, visitKind: 'revisit' }, revisit).action).toBe('complete')
  })

  it('复诊不强加初诊病程、用药或慢病问题，未采集的字段不标为已采集', () => {
    const input = turn('症状稳定', { allergyStatus: 'none-known' })
    const plan = preparePrevisitTurn({ ...context, visitKind: 'revisit' }, input)
    expect(remainingSafetyTurn(input, plan.state, 'revisit')).toBeUndefined()
    expect(plan.pending).toEqual([])
    const trace = tracePrevisitTurn(plan, input, { mode: 'turn', source: 'rules', action: 'complete', redFlags: [] }, [])
    expect(trace.collected).toEqual(['过敏史'])
  })

  it('保留耳科复诊背景，不凭耳痛推定耳鸣，不把单次持续时长当病程', () => {
    const input = turn('耳痛，没有耳鸣', { agentFindings: [{ label: '单次持续时长', value: '5分钟' }] })
    const background = { priorVisitCount: 2, priorSignalTags: ['耳部不适'], hasPriorVisits: true, triageChiefComplaint: '耳痛', activePacks: [] }
    const plan = preparePrevisitTurn({ ...context, visitKind: 'revisit' }, input, background)
    expect(plan.payload.patientBackground).toMatchObject({ priorVisitCount: 2, priorSignalTags: ['耳部不适'] })
    expect(plan.pending).not.toContain('耳鸣性质')
    expect(plan.skills).not.toContain('chief-complaint')
    expect(preparePrevisitTurn(context, input).pending).toContain('病程')
  })

  it('核对卡保留冲突字段', () => {
    const first = preparePrevisitTurn(context, turn('左耳耳鸣'))
    const reply = turn('右耳')
    const next = preparePrevisitTurn(context, reply, undefined, first.state)
    expect(tracePrevisitTurn(next, reply, next.clarification!, []).patientState?.awaiting).toBe('患耳侧别')
  })
})

describe('口语意图和不完整的模型输出', () => {
  it.each(['请问我左耳耳鸣两天了', '我左耳耳鸣是不是中耳炎？', '请问我左耳耳鸣两天了正常吗？'])('%s 保留患者自述', text => {
    const plan = preparePrevisitTurn(context, turn(text), undefined, undefined, text, { intent: 'mixed', facts: [], nextField: '' })
    expect(plan.interruption).toBe(false)
    expect(plan.state.facts.map(f => f.field)).toEqual(expect.arrayContaining(['患耳侧别', '耳鸣']))
    expect(plan.state.facts.some(f => f.field === '既往病史')).toBe(false)
  })
  it.each(['为什么会耳鸣？', '大概要等多久？', '请问什么是耳鸣？'])('%s 保留原问题', text => {
    const plan = preparePrevisitTurn(context, turn(text))
    expect(plan.interruption).toBe(true)
    expect(plan.state.facts).toHaveLength(0)
  })
  it.each([['左耳', '患耳侧别'], ['昨天', '病程'], ['无已知过敏', '过敏史']])('模型漏填也保留%s', (text, field) => {
    const plan = preparePrevisitTurn(context, turn(text), undefined, undefined, text, { intent: 'answer', facts: [], nextField: '' })
    expect(plan.state.facts.map(f => f.field)).toContain(field)
  })
  it('分组入口允许询问耳鸣性质，明确否认耳鸣后不再问', () => {
    const opening = preparePrevisitTurn(context, turn('耳鸣 / 听力下降', { selectedComplaints: ['ear_hearing'] }))
    expect(opening.pending).toContain('耳鸣性质')
    expect(opening.state.facts.some(f => f.field === '耳鸣')).toBe(false)
    expect(preparePrevisitTurn(context, turn('没有耳鸣'), undefined, opening.state).pending).not.toContain('耳鸣性质')
  })
  it.each(['好了，先这样吧', '不用再问了，直接给医生看吧'])('主动结束：%s', text => {
    expect(buildSmartRuleAgentTurn(context, turn(text)).action).toBe('complete')
  })
})
