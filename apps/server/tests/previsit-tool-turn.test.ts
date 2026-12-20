import { describe, expect, it } from 'vitest'
import { previsitAssistInputSchema } from '@clinmesh/contracts/patient-channel'
import { bindPrevisitTools } from '../src/modules/outpatient/application/previsit-tool-turn.ts'
import { preparePrevisitTurn, tracePrevisitTurn } from '../src/modules/outpatient/domain/previsit-skills.ts'
import type { PrevisitFactState } from '@clinmesh/contracts/agent-sessions'

const context = { departmentId: 'general', departmentNameZh: '全科', departmentNameEn: 'General',
  visitKind: 'initial', ageBand: 'adult', sex: 'male' } as const

function start(latestUserMessage: string, prior?: PrevisitFactState) {
  const input = previsitAssistInputSchema.parse({ mode: 'turn', respondent: 'self', turnNumber: 2, latestUserMessage })
  if (input.mode !== 'turn') throw new Error('turn')
  return { input, ...bindPrevisitTools(context, input, undefined, prior, latestUserMessage) }
}

function history(text: string) {
  return preparePrevisitTurn(context, start(text).input).state
}

describe('Agent 自主问诊', () => {
  it('首轮直传基础状态、拒绝假证据、纠正后直接返回新事实并选择问诊工具', () => {
    const prior = history('昨天开始胸痛')
    const agent = start('时间得往前挪到上礼拜三', { ...prior, awaiting: '单次发作时长' })
    expect(agent.systemPrompt).not.toMatch(/questionTool|widgets=|JSON Schema/)
    expect(agent.tools.map(t => t.name)).toContain('get_disease_pack')
    for (const redundant of ['get_patient_context', 'get_visit_context', 'get_collected_facts', 'get_missing_fields']) {
      expect(agent.tools.map(t => t.name)).not.toContain(redundant)
    }
    expect(agent.userPayload).toMatchObject({
      ageBand: 'adult', sex: 'male', department: '全科', visitKind: 'initial',
      patientFacts: expect.arrayContaining([expect.objectContaining({ field: '病程', value: '昨天' })]),
      pendingFields: expect.any(Array),
      collectedFacts: expect.any(Object),
    })
    expect(agent.execute('get_disease_pack', { patientId: 'foreign' }).error).toBe(true)
    const fact = { field: '病程', value: '一年前', quote: '时间得往前挪到上礼拜三', polarity: 'reported', correction: true }
    expect(agent.execute('record_facts', { intent: 'correction', facts: [fact] }).error).toBe(true)
    fact.value = '上礼拜三'
    const recorded = agent.execute('record_facts', { intent: 'correction', facts: [fact] })
    expect(recorded.error).toBeUndefined()
    expect(recorded.result).toMatchObject({ patientFacts: expect.arrayContaining([
      expect.objectContaining({ field: '病程', value: '上礼拜三', status: 'confirmed' }),
    ]) })
    expect(agent.execute('get_disease_pack', {}).error).toBeUndefined()
    expect(agent.execute('ask_duration', {}).terminal).toBe(true)
    const { plan, response, selected } = agent.finish('每次大概持续多久？')
    expect(response.widgets?.[0]?.id).toBe('ask_duration')
    expect(tracePrevisitTurn(plan, agent.input, response, [], selected)).toMatchObject({
      reads: ['get_disease_pack'], interaction: 'ask_duration', patientState: { awaiting: '单次发作时长' },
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
    const prior = history('左耳耳鸣')
    const agent = start('右耳', prior)
    expect(agent.execute('finish_intake', {}).error).toBe(true)
    expect(agent.execute('ask_verification', { options: ['双耳'] }).error).toBe(true)
    expect(agent.execute('ask_verification', {}).result).toMatchObject({ options: ['左耳', '右耳', '说不清'] })
    expect(agent.finish('请核对侧别。').response.widgets?.[0]?.id).toBe('verify_fact')
  })
})

it('患者选更早后，再次调用起病时间工具会返回细化范围，回执和患者选项一致', () => {
  const first = start('双耳')
  first.execute('ask_onset', {})
  const initial = first.finish('您说双耳都有不适，能回忆一下大约从什么时候开始的吗？')
  expect(initial.response.assistantMessage).toContain('您说双耳')
  const prior = tracePrevisitTurn(initial.plan, first.input, initial.response, [], initial.selected).patientState
  const next = start('更早', prior)
  next.execute('record_facts', { intent: 'answer', facts: [
    { field: '病程', value: '更早', quote: '更早', correction: false, polarity: 'reported' },
  ] })
  const labels = ['几天前', '几周前', '几个月前', '一年或更早']
  expect(next.execute('ask_onset', {}).result).toMatchObject({ options: labels })
  const reply = '您说比昨天更早。大概是几天前、几周前，还是更久以前呢？'
  const result = next.finish(reply)
  expect(result.response.assistantMessage).toBe(reply)
  expect(result.response.widgets?.[0]).toMatchObject({ id: 'onset_range', options: labels.map(title => ({ title })) })
  expect(result.plan.state.facts.some(f => f.field === '病程')).toBe(false)
  expect(tracePrevisitTurn(result.plan, next.input, result.response, [], result.selected).patientState?.awaiting).toBe('病程')
})

it('记录后显式选择声音工具，保留自然追问并记录下一轮字段', () => {
  const agent = start('逐渐出现', history('双耳耳鸣'))
  agent.execute('record_facts', { intent: 'answer', facts: [
    { field: '起病方式', value: '逐渐出现', quote: '逐渐出现', correction: false, polarity: 'reported' },
  ] })
  const text = '已经记下了：五天前开始，双耳逐渐出现不适。接下来想了解一下，耳鸣听起来更像哪种声音？比如蝉鸣样、嗡嗡声，还是其他的？'
  expect(() => agent.finish(text)).toThrow('本轮尚未选择作答工具')
  expect(agent.execute('ask_tinnitus_sound', {}).terminal).toBe(true)
  const { plan, response, selected } = agent.finish(text)
  expect(response.assistantMessage).toBe(text)
  const widget = response.widgets?.[0]
  expect(widget?.id).toBe('ask_tinnitus_sound')
  expect(widget?.kind === 'choice_cards' && widget.options.map(o => o.title)).toEqual(expect.arrayContaining([
    expect.stringContaining('蝉鸣'), expect.stringContaining('嗡嗡'), '其他声音', '说不清',
  ]))
  expect(tracePrevisitTurn(plan, agent.input, response, [], selected).patientState?.awaiting).toBe('耳鸣性质')
  expect(selected).toBe('ask_tinnitus_sound')
})

it('原生工具不再提供 ask_yes_no，ask_choice 与 ask_multi_choice 记录待答字段且下轮简答不报错', () => {
  const askShortness = start('胸闷两天')
  expect(askShortness.tools.map(t => t.name)).not.toContain('ask_yes_no')
  expect(askShortness.execute('ask_yes_no', { title: '是否伴有气短' }).error).toBe(true)
  expect(askShortness.execute('ask_choice', { title: '是否伴有气短', options: ['有气短', '没有', '说不清'] }).terminal).toBe(true)
  const done1 = askShortness.finish('胸闷的时候有没有觉得气短、喘不上气？')
  const state1 = tracePrevisitTurn(done1.plan, askShortness.input, done1.response, [], done1.selected).patientState
  expect(state1?.awaiting).toBe('气短')

  const replyNo = start('没有', state1)
  expect(replyNo.execute('record_facts', { intent: 'answer', facts: [
    { field: '气短', value: '没有', quote: '没有', polarity: 'denied', correction: false },
  ] }).error).toBeUndefined()

  const askDischarge = start('左耳耳鸣', state1)
  expect(askDischarge.execute('ask_choice', { title: '是否伴有耳道流液', options: ['有流液', '没有', '说不清'] }).terminal).toBe(true)
  const done2 = askDischarge.finish('耳朵里有没有流液或分泌物？')
  const state2 = tracePrevisitTurn(done2.plan, askDischarge.input, done2.response, [], done2.selected).patientState
  expect(state2?.awaiting).toBe('其他症状')

  const replyYes = start('没有', state2)
  expect(replyYes.execute('record_facts', { intent: 'answer', facts: [
    { field: '其他症状', value: '没有', quote: '没有', polarity: 'denied', correction: false },
  ] }).error).toBeUndefined()

  const askTrigger = start('活动后明显', state2)
  expect(askTrigger.execute('ask_choice', { title: '什么情况下更容易出现', options: ['快走或爬楼', '静坐时'], field: '诱因' }).terminal).toBe(true)
  const done3 = askTrigger.finish('一般什么情况下更容易发作？')
  expect(tracePrevisitTurn(done3.plan, askTrigger.input, done3.response, [], done3.selected).patientState?.awaiting).toBe('诱因')
})
