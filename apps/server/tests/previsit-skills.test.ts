import { describe, expect, it } from 'vitest'
import { previsitAssistInputSchema } from '@clinmesh/contracts/patient-channel'
import { preparePrevisitTurn, tracePrevisitTurn } from '../src/modules/outpatient/domain/previsit-skills.ts'
import { buildLlmAgentTurnResponse, isValidAgentTurnLlmOutput } from '../src/modules/outpatient/domain/previsit-agent.ts'

const context = {
  departmentId: 'general', departmentNameZh: '全科', departmentNameEn: 'General',
  visitKind: 'initial', ageBand: 'adult', sex: 'male',
} as const

function input(extra: Record<string, unknown> = {}) {
  const turn = previsitAssistInputSchema.parse({
    mode: 'turn', respondent: 'self', turnNumber: 1, latestUserMessage: '耳鸣', ...extra,
  })
  if (turn.mode !== 'turn') throw new Error('Expected turn')
  return turn
}

describe('预问诊通用工具与 Skills', () => {
  it('初诊按结构化事实列出待核对字段，不把未知当否认', () => {
    const plan = preparePrevisitTurn(context, input({ allergyStatus: 'none-known', latestUserMessage: '耳鸣合成主诉标记' }))
    expect(plan.skills).toContain('chief-complaint')
    expect(plan.skills).not.toContain('attachment-review')
    expect(plan.skills).not.toContain('revisit-intake')
    expect(plan.pending).not.toContain('过敏史')
    expect(plan.pending).toContain('既往病史')
    expect(plan.prompt).not.toContain('imageExcerpts')
    expect(plan.prompt).not.toContain('合成主诉标记')
    expect(plan.reads).toContain('get_missing_fields')
  })

  it('复诊与附件按需加入，图片摘录只在当轮载荷内', () => {
    const plan = preparePrevisitTurn({ ...context, visitKind: 'revisit' }, input({ imageExcerpts: ['合成报告标记'] }))
    expect(plan.skills).toContain('revisit-intake')
    expect(plan.skills).toContain('attachment-review')
    expect(plan.prompt).toContain('imageExcerpts')
    expect(plan.prompt).toContain('整理患者已明确自述的病情')
    expect(plan.prompt).toContain('优先提供快捷选项')
    expect(plan.prompt).toContain('安全核对已完成，用 complete')
    expect(plan.prompt).toContain('keepCurrentWidgets=true 保留原问题和选项')
    expect(plan.prompt).toContain('图文同发时始终回应患者文字')
    expect(plan.prompt).toContain('药盒不能证明服用')
    expect(plan.prompt).not.toContain('收到报告只告知')
    expect(JSON.stringify(plan.payload)).toContain('合成报告标记')
    expect(JSON.stringify(plan.skills)).not.toContain('合成报告标记')
    expect(plan.prompt).not.toContain('合成报告标记')
  })

  it('插话保留原问题，跳过病史和专病读取', () => {
    const plan = preparePrevisitTurn(context, input({ isInterjection: true, latestUserMessage: '慢病是什么？' }))
    expect(plan.skills).toContain('patient-interruption')
    expect(plan.skills).not.toContain('symptom-analysis')
    expect(plan.reads).not.toContain('get_disease_pack')
    expect(plan.payload).not.toHaveProperty('collectedFacts')
    expect(plan.prompt).not.toContain('questionTool')
  })

  it.each([
    ['好的，右耳昨天突然出现。那您听到的声音是什么样的？', 'ask_tinnitus_sound'],
    ['当时是突然出现还是慢慢出现的？', 'ask_onset_mode'],
    ['每次大约持续多久？', 'ask_duration'],
    ['休息后会缓解吗？', 'ask_yes_no'],
  ])('显式选择「%s」的快捷工具', (assistantMessage, id) => {
    const response = buildLlmAgentTurnResponse(JSON.stringify({
      action: 'ask', assistantMessage, questionTool: id, clinicalFocus: '',
      keepCurrentWidgets: false, widgets: [], capturedNote: '', positiveFindings: [], deniedFindings: [], inferredDuration: '',
    }), context, input({ latestUserMessage: '突然出现' }))
    const widget = response?.widgets?.[0]
    expect(widget).toMatchObject({ id, kind: 'choice_cards', multi: false, layout: 'capsules' })
    if (id === 'ask_tinnitus_sound' && widget?.kind === 'choice_cards') {
      expect(widget.options.map(option => option.title)).toEqual([
        '嗡嗡声（像机器转动）', '吱吱声（像蝉鸣）', '咚咚声（与心跳同步）', '嘶嘶声（像电流声）', '其他声音', '说不清',
      ])
    }
  })

  it.each([
    ['ask_onset_mode', '是突然还是渐进的？'], ['ask_onset_mode', '突发还是逐渐出现的。'],
    ['ask_onset', '多久前开始的？'], ['ask_onset', '从哪一天开始的：'], ['ask_onset', '持续多久了？'],
    ['ask_ear_side', '左边耳朵还是右边耳朵？'], ['ask_ear_side', '单耳还是双耳？'],
    ['ask_tinnitus_sound', '耳鸣大概是什么声音？'], ['ask_duration', '胸痛发作通常持续多久？'],
    ['ask_yes_no', '每次胸痛持续超过5分钟吗？'], ['ask_yes_no', '左耳和右耳都耳鸣吗？'],
    ['ask_yes_no', '好的，您说每次持续几分钟，那休息后会缓解吗？'],
    ['ask_yes_no', '请问您有没有药物过敏，比如青霉素、头孢之类的吗？'],
    ['ask_ear_side', '明白，您说记不清什么时候开始的，那是哪只耳朵不舒服？'],
  ])('以模型明确选择的 %s 解释「%s」', (questionTool, assistantMessage) => {
    const turn = { action: 'ask', assistantMessage, questionTool, clinicalFocus: '', keepCurrentWidgets: false, widgets: [], capturedNote: '' }
    expect(isValidAgentTurnLlmOutput(turn, input())).toBe(true)
    expect(buildLlmAgentTurnResponse(JSON.stringify(turn), context, input())?.widgets?.[0]?.id).toBe(questionTool)
  })

  it.each(['您能写一下平时吃的药名吗？', '方便说一下吃过什么药吗？', '您有高血压或糖尿病吗？', '还记得具体是哪天开始的吗？'])('保留自由输入「%s」', assistantMessage => {
    const turn = { action: 'ask', assistantMessage, questionTool: 'ask_free_text', clinicalFocus: '', keepCurrentWidgets: false, widgets: [], capturedNote: '' }
    expect(buildLlmAgentTurnResponse(JSON.stringify(turn), context, input())?.widgets).toEqual([])
  })

  it('只执行注册工具，不接受跨会话参数', () => {
    const output = { action: 'ask', assistantMessage: '能详细描述一下吗？', clinicalFocus: '',
      questionTool: 'ask_free_text', keepCurrentWidgets: false, widgets: [], capturedNote: '',
      positiveFindings: [], deniedFindings: [], inferredDuration: '' }
    const run = (extra: object) => buildLlmAgentTurnResponse(JSON.stringify({ ...output, ...extra }), context, input())
    expect(run({})).toMatchObject({ widgets: [] })
    expect(run({ sessionId: 'other' })).toBeUndefined()
    expect(run({ questionTool: 'submit' })).toBeUndefined()
    expect(run({ questionTool: 'none' })).toBeUndefined()
    expect(run({ questionTool: 'ask_yes_no', assistantMessage: '有没有发烧、咳嗽或者胸痛？' })).toBeUndefined()
    expect(run({ questionTool: 'ask_choice' })).toBeUndefined()
  })
})

describe('通用工具调度', () => {
  const widget = {
    kind: 'choice_cards', id: 'symptom', title: '症状特点', hint: '', defaultView: '', scaleType: '',
    min: 0, max: 0, step: 1, unit: '', defaultValue: 0, multi: true, layout: 'cards',
    denyLabel: '', deniedSummary: '', durationOptions: [], timingOptions: [],
    options: ['时好时坏', '一直如此', '说不清'].map((title, i) => ({
      id: 'opt_' + i, title, desc: '', swatch: '', familyHistory: false,
    })),
  }
  function run(questionTool: string, widgets = [widget]) {
    return buildLlmAgentTurnResponse(JSON.stringify({
      action: 'ask', assistantMessage: '声音有哪些特点？', clinicalFocus: '', questionTool,
      keepCurrentWidgets: false, widgets, capturedNote: '', positiveFindings: [], deniedFindings: [], inferredDuration: '',
    }), context, input())
  }
  it('同时询问头晕和天旋地转时细分回答，保留已有的具体选项', () => {
    const ask = (titles?: string[], assistantMessage = '好的，搏动样的耳鸣我记下了。想再问一句：您有头晕或天旋地转的感觉吗？') =>
      buildLlmAgentTurnResponse(JSON.stringify({
        action: 'ask', assistantMessage, clinicalFocus: '伴随症状', questionTool: titles ? 'ask_choice' : 'ask_yes_no',
        keepCurrentWidgets: false, widgets: titles ? [{ ...widget, options: titles.map((title, i) => ({ ...widget.options[i], title })) }] : [],
        positiveFindings: [], deniedFindings: [], inferredDuration: '', capturedNote: '',
      }), context, input())
    const response = ask()
    const choices = response?.widgets?.[0]
    if (!response || choices?.kind !== 'choice_cards') throw new Error('缺少选项')
    const titles = choices.options.map(option => option.title)
    expect(titles).toEqual(['头晕，但不转', '只有天旋地转', '两种感觉都有', '两种都没有', '说不清'])
    expect(ask(['是的', '不是', '说不清'])?.widgets).toEqual(response.widgets)
    expect(ask(['头昏发飘', '周围在转', '都没有'])?.widgets?.[0]?.id).toBe('symptom')
    expect(ask(undefined, '头晕或天旋地转时有耳痛吗？')?.widgets?.[0]?.id).toBe('ask_yes_no')
    const previous = tracePrevisitTurn(preparePrevisitTurn(context, input()), input(), response, []).patientState
    const states = titles.map(latestUserMessage => {
      const next = preparePrevisitTurn(context, input({ turnNumber: 2, latestUserMessage }), undefined, previous)
      return ['头晕', '眩晕'].map(field => next.state.facts.find(f => f.field === field)?.status)
    })
    expect(states).toEqual([
      ['reported', 'denied'], ['denied', 'reported'], ['reported', 'reported'],
      ['denied', 'denied'], ['uncertain', 'uncertain'],
    ])
  })

  it('组件校验和生成共用规则，保留否认、不确定与数值比较方向', () => {
    function check(questionTool: string, item: object) {
      const raw = { action: 'ask', assistantMessage: '请点选最符合的情况。', clinicalFocus: '', questionTool,
        widgets: [{ ...widget, ...item }], keepCurrentWidgets: false, capturedNote: '', inferredDuration: '5分钟' }
      const result = buildLlmAgentTurnResponse(JSON.stringify(raw), context, input())
      expect(isValidAgentTurnLlmOutput(raw, input())).toBe(Boolean(result))
      expect(result?.factPatch?.inferredDuration).toBeUndefined()
      return result?.widgets?.[0]
    }
    const options = ['<1分钟', '1～5分钟', '>5分钟', '不记得'].map(title => ({ ...widget.options[0], title }))
    expect(check('ask_choice', { options, denyLabel: '没有', deniedSummary: '发作' })).toMatchObject({
      denyLabel: '没有', options: [{ title: '＜1分钟' }, { title: '1～5分钟' }, { title: '＞5分钟' }, { title: '不记得' }],
    })
    expect(check('ask_choice', { options, denyLabel: '不确定' })).toMatchObject({ options: [...options.map(() => ({})), { title: '不确定' }] })
    expect(check('ask_choice', { denyLabel: '没有' })).toBeUndefined()
    expect(check('ask_choice', { title: '' })).toBeUndefined()
    expect(check('ask_choice', { options: [options[0], options[0]] })).toBeUndefined()
    expect(check('ask_timeline', { kind: 'timeline_pills', durationOptions: ['今天', '昨天'] })).toMatchObject({ timingOptions: [] })
    expect(check('ask_safety', { kind: 'safety_confirm' })).toBeUndefined()
    for (const swatch of ['红色', '#ff0000', '']) {
      expect(check('ask_color', { kind: 'swatch_select', options: options.map(item => ({ ...item, swatch })) })).toBeUndefined()
    }
    expect(check('ask_color', { kind: 'swatch_select', options: [{ ...options[0], swatch: 'red' }] })).toBeUndefined()
  })

  it('点选起病时间后病程已采集，单次发作时长不代替病程', () => {
    const next = (questionTool: string, assistantMessage: string) => {
      const response = buildLlmAgentTurnResponse(JSON.stringify({
        action: 'ask', assistantMessage, clinicalFocus: '', questionTool, keepCurrentWidgets: false,
        widgets: [], capturedNote: '', positiveFindings: [], deniedFindings: [], inferredDuration: '',
      }), context, input())
      const widget = response?.widgets?.[0]
      if (widget?.kind !== 'choice_cards') throw new Error('Missing time choices')
      const choice = widget.options[1]!
      return preparePrevisitTurn(context, input({
        agentFindings: [{ label: choice.findingLabel, value: choice.findingValue }],
      })).pending
    }
    expect(next('ask_onset', '什么时候开始的？')).not.toContain('病程')
    expect(next('ask_duration', '每次持续多久？')).toContain('病程')
  })

  it('仅按明确选择开放多选，拒绝类型冲突与并行追问', () => {
    expect(run('ask_choice')?.widgets).toMatchObject([{ multi: false, layout: 'capsules' }])
    expect(run('ask_multi_choice')?.widgets).toMatchObject([{ multi: true, layout: 'cards' }])
    expect(run('ask_severity')).toBeUndefined()
    expect(run('ask_choice', [widget, widget])).toBeUndefined()
    expect(run('ask_choice', [{ ...widget, options: [widget.options[0]!, widget.options[0]!] }])).toBeUndefined()
  })
})
