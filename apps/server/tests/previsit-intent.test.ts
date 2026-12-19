import { describe, expect, it } from 'vitest'
import { previsitAssistInputSchema } from '@clinmesh/contracts/patient-channel'
import { groundedInterpretation } from '../src/modules/outpatient/domain/previsit-intent.ts'
import { preparePrevisitTurn, tracePrevisitTurn } from '../src/modules/outpatient/domain/previsit-skills.ts'
import { buildSmartRuleAgentTurn, remainingSafetyTurn } from '../src/modules/outpatient/domain/previsit-agent.ts'
import { parsePrevisitRecognition } from '../src/modules/outpatient/domain/previsit-ai.ts'

const context = { departmentId: 'general', departmentNameZh: '全科', departmentNameEn: 'General',
  visitKind: 'initial', ageBand: 'adult', sex: 'male' } as const

function turn(latestUserMessage: string) {
  const input = previsitAssistInputSchema.parse({ mode: 'turn', respondent: 'self', turnNumber: 2, latestUserMessage })
  if (input.mode !== 'turn') throw new Error('Expected turn')
  return input
}

describe('语义理解与患者证据', () => {
  it('上一问不限定更正对象，药物时间不污染单次时长', () => {
    const prior = { ...preparePrevisitTurn(context, turn('昨天胸痛')).state, awaiting: '单次发作时长' }
    const text = '得把日期往前挪到上礼拜三，今天才吃的药'
    const interpretation = groundedInterpretation({
      intent: 'correction', nextField: '单次发作时长',
      facts: [
        { field: '病程', value: '上礼拜三', quote: '得把日期往前挪到上礼拜三', polarity: 'reported', correction: true },
        { field: '诊前用药', value: '今天才吃的药', quote: '今天才吃的药', polarity: 'reported', correction: false },
      ],
    }, text, prior)
    expect(interpretation).toBeDefined()
    const next = preparePrevisitTurn(context, turn(text), undefined, prior, text, interpretation)
    expect(next.correctedDuration).toBe('上礼拜三')
    expect(next.state.facts.filter(f => f.field === '诊前用药')).toHaveLength(1)
    expect(next.state.facts.some(f => f.field === '单次发作时长')).toBe(false)
    expect(tracePrevisitTurn(next, turn(text), {
      mode: 'turn', action: 'ask', source: 'llm', assistantMessage: '一次大概多长呢？', redFlags: [],
    }, []).patientState?.awaiting).toBe('单次发作时长')
  })

  it('拒绝原话中不存在的证据、模型补写、无指向的简答', () => {
    const parse = (quote: string, value: string) => groundedInterpretation({
      intent: 'answer', nextField: '', facts: [{ field: '过敏史', value, quote, polarity: 'denied', correction: false }],
    }, '没有')
    expect(parse('没有过敏', '过敏')).toBeUndefined()
    expect(parse('没有', '过敏')).toBeUndefined()
    expect(parse('没有', '没有')).toBeUndefined()
  })

  it('纯问题不抢答核对，带问题的自述仍能推进', () => {
    const first = preparePrevisitTurn(context, turn('左耳耳鸣'))
    const conflict = preparePrevisitTurn(context, turn('右耳'), undefined, first.state)
    const question = preparePrevisitTurn(context, turn('什么是耳鸣？'), undefined, conflict.state)
    expect(question.clarification).toBeUndefined()
    expect(question.skills).toContain('patient-interruption')
    expect(question.state.facts).toEqual(conflict.state.facts)
    const mixed = turn('左耳昨天突然耳鸣，严不严重？')
    const next = preparePrevisitTurn(context, mixed)
    expect(next.skills).toContain('ent-intake')
    expect(next.state.facts.map(f => f.field)).toEqual(expect.arrayContaining(['患耳侧别', '病程', '起病方式', '耳鸣']))
    expect(buildSmartRuleAgentTurn(context, mixed, undefined, next.state).keepCurrentWidgets).not.toBe(true)
    const another = preparePrevisitTurn(context, turn('什么是压榨感？我昨晚爬楼梯还出了冷汗'))
    expect(another.state.facts.map(f => f.field)).toContain('诱因')
  })

  it('主动结束无需强插安全问题', () => {
    const input = turn('我想结束问诊')
    const plan = preparePrevisitTurn(context, input)
    expect(buildSmartRuleAgentTurn(context, input).action).toBe('complete')
    expect(remainingSafetyTurn(input, plan.state)).toBeUndefined()
  })

  it('包装规格为空时标注待核对，可接受单位并最多保留五个药名', () => {
    const items = ['甲','乙','丙','丁','戊','己'].map((name, i) =>
      ({ drugName: '合成片' + name, strength: i ? 10 : null, unit: 'mg' }))
    const result = parsePrevisitRecognition(JSON.stringify({ kind: 'medication-box', items }), 'report-or-medication')
    expect(result?.text).toContain('合成片甲（规格待核对）')
    expect(result?.text).toContain('合成片乙 10 mg')
    expect(result?.text).not.toContain('合成片己')
  })
})

it('不得截断否定词，将患者否认的症状写成肯定或当成过敏史', () => {
  for (const field of ['胸痛', '过敏史']) {
    expect(groundedInterpretation({
      intent: 'answer', nextField: '', facts: [{ field, value: '胸痛', quote: '胸痛', polarity: 'reported', correction: false }],
    }, '我没有胸痛')).toBeUndefined()
  }
})
