import { describe, expect, it } from 'vitest'
import { previsitAssistInputSchema, type PrevisitWidgetKind } from '@clinmesh/contracts/patient-channel'
import {
  PREVISIT_AGENT_TURN_SYSTEM_PROMPT,
  buildSafeLlmAgentTurnResponse,
  buildSmartRuleAgentTurn,
  isValidSafeAgentTurnLlmOutput,
  isValidSafeInterjectTurnLlmOutput,
  previsitTurnPreview,
} from '../src/modules/outpatient/domain/previsit-agent.ts'
import { containsForbiddenClinicalAdvice, isValidSafeLlmFollowUpOutput, isValidSafeLlmInterjectOutput } from '../src/modules/outpatient/domain/previsit-ai.ts'

const turn = {
  action: 'ask', assistantMessage: '这种感觉从什么时候开始？', clinicalFocus: '起病时间',
  keepCurrentWidgets: false, widgets: [], capturedNote: '', positiveFindings: [], deniedFindings: [], inferredDuration: '',
}

describe('各科预问诊仅采集自述和解释术语', () => {
  it('预览仅展示确认追问或插话中的完整安全句，隐藏收尾、嵌套字段和危险内容', () => {
    const input = previsitAssistInputSchema.parse({ mode: 'turn', turnNumber: 1, respondent: 'self', latestUserMessage: '耳鸣' })
    if (input.mode !== 'turn') throw new Error('Expected a conversation turn')
    const interjection = { ...input, isInterjection: true }
    const message = { assistantMessage: '知道了。请问' }
    expect(previsitTurnPreview(message, input)).toBe('')
    expect(previsitTurnPreview(message, interjection)).toBe('知道了。')
    expect(previsitTurnPreview({ ...message, action: 'ask' }, input)).toBe('知道了。')
    expect(previsitTurnPreview({ ...message, action: 'complete' }, input)).toBe('')
    expect(previsitTurnPreview(turn, { ...input, turnNumber: 8 })).toBe('')
    expect(previsitTurnPreview({ capturedNote: message }, interjection)).toBe('')
    expect(previsitTurnPreview({ assistantMessage: '建议您尽快服用阿司匹林。' }, interjection)).toBe('')
    expect(previsitTurnPreview({ ...turn, assistantMessage: '目前还没有说完' }, input)).toBe('')
  })

  it.each(['您患有心肌炎。', '服用阿司匹林。', '马上停药。'])('拦截直接诊断或用药命令 %s', assistantMessage => {
    const input = previsitAssistInputSchema.parse({ mode: 'turn', turnNumber: 1, respondent: 'self', latestUserMessage: '胸闷' })
    if (input.mode !== 'turn') throw new Error('Expected a conversation turn')
    expect(previsitTurnPreview({ ...turn, assistantMessage }, input)).toBe('')
    expect(isValidSafeAgentTurnLlmOutput({ ...turn, assistantMessage })).toBe(false)
    expect(isValidSafeInterjectTurnLlmOutput({ assistantMessage, capturedNote: '', keepCurrentWidgets: true })).toBe(false)
  })

  it.each([
    '需排除感染性疾病，建议尽快面诊。',
    '建议您尽快到专科门诊让医生当面检查。',
    '不排除心肌缺血。',
    '这种情况很可能是胃炎。',
    '初步判断为病毒感染。',
    '可能由过敏引起。',
    '建议做个血常规。',
    '请尽快去医院就诊。',
    '可以先口服布洛芬。',
    '建议使用止痛药。',
    '建议您吃布洛芬片。',
    '建议购买感冒药。',
    '考虑急性炎症。',
    '心肌缺血的可能性较大。',
    '建议做血常规。',
    '建议先停药。',
    '辨证属肝火上炎，宜清肝泻火。',
    '建 议 尽 快 面 诊',
  ])('拒绝向患者输出 %s', text => {
    expect(isValidSafeAgentTurnLlmOutput({ ...turn, assistantMessage: text })).toBe(false)
    expect(isValidSafeAgentTurnLlmOutput({ ...turn, clinicalFocus: text })).toBe(false)
    expect(isValidSafeAgentTurnLlmOutput({ ...turn, capturedNote: text })).toBe(false)
    expect(isValidSafeAgentTurnLlmOutput({ ...turn, inferredDuration: text })).toBe(false)
    expect(isValidSafeInterjectTurnLlmOutput({ assistantMessage: text, capturedNote: '', keepCurrentWidgets: true })).toBe(false)
    expect(isValidSafeLlmInterjectOutput({ explanation: text, capturedNote: '' })).toBe(false)
  })

  it('追问卡片的提示、时间选项及说明也必须通过校验', () => {
    const option = { id: 'start', title: '今天开始', desc: '今天才出现', familyHistory: false }
    const widget = {
      kind: 'timeline_pills', id: 'timeline', title: '持续了多久？', hint: '', defaultView: '', scaleType: '',
      min: 0, max: 0, step: 1, unit: '', defaultValue: 0, multi: false, layout: 'cards',
      denyLabel: '', deniedSummary: '', durationOptions: ['今天', '昨天'], timingOptions: [],
      options: [{ ...option, swatch: '', familyHistory: false }],
    }
    expect(isValidSafeAgentTurnLlmOutput({ ...turn, widgets: [widget] })).toBe(true)
    const advice = '建议尽快面诊'
    for (const patch of [
      { hint: advice }, { title: advice }, { unit: advice }, { timingOptions: [advice] },
      { durationOptions: [advice] }, { denyLabel: advice }, { deniedSummary: advice },
      { options: [{ ...widget.options[0], desc: advice }] },
    ]) {
      expect(isValidSafeAgentTurnLlmOutput({ ...turn, widgets: [{ ...widget, ...patch }] })).toBe(false)
    }
    const group = { id: 'history', title: '之前出现过吗？', denyLabel: '都没有', deniedSummary: '既往有过类似情况', options: [option] }
    expect(isValidSafeLlmFollowUpOutput({ groups: [group] })).toBe(true)
    expect(isValidSafeLlmFollowUpOutput({ groups: [{ ...group, options: [{ ...option, desc: advice }] }] })).toBe(false)
  })

  it.each(['您患有高血压吗？', '服用过哪些药？', '服用阿司匹林后有不适吗？', '以前医生诊断过高血压吗？', '最近是否做过检查或调整用药？', '请问之前做过哪些检查？', '最近有没有去医院做过检查？', '是否曾到医院就诊？', '慢病指长期需要服药或复查的疾病。', '这种感觉是突然出现还是慢慢加重？'])('保留正常采集：%s', text => {
    expect(isValidSafeAgentTurnLlmOutput({ ...turn, assistantMessage: text })).toBe(true)
  })

  it.each(['耳鸣 / 听力下降', '胸口发紧', '咳嗽'])('只有主诉「%s」时不接受首轮直接结束，仍可自由追问', latestUserMessage => {
    const context = { departmentId: 'general', departmentNameZh: '全科', departmentNameEn: 'General',
      visitKind: 'initial', ageBand: 'adult', sex: 'male' } as const
    const input = previsitAssistInputSchema.parse({ mode: 'turn', turnNumber: 1, respondent: 'self', latestUserMessage })
    if (input.mode !== 'turn') throw new Error('Expected a conversation turn')
    const fallback = buildSmartRuleAgentTurn(context, input)
    const premature = { ...turn, action: 'complete', assistantMessage: '已记录，请直接提交。', capturedNote: '不应写入' }
    const answer = buildSafeLlmAgentTurnResponse(JSON.stringify(premature), context, input, fallback)
    expect(answer).toEqual(fallback)
    expect(answer?.action).toBe('ask')
    expect(buildSafeLlmAgentTurnResponse(JSON.stringify(turn), context, input, fallback)).toMatchObject({
      action: 'ask', source: 'llm', widgets: [], assistantMessage: turn.assistantMessage,
    })
  })

  it('收尾和轮次上限只返回中性核对提示，支持第 5 轮继续深挖并在第 8 轮强制收尾', () => {
    const context = { departmentId: 'general', departmentNameZh: '全科', departmentNameEn: 'General',
      visitKind: 'initial', ageBand: 'adult', sex: 'male' } as const
    const midInput = previsitAssistInputSchema.parse({ mode: 'turn', turnNumber: 5, respondent: 'self', latestUserMessage: '昨天开始' })
    if (midInput.mode !== 'turn') throw new Error('Expected a conversation turn')
    const midResponse = buildSafeLlmAgentTurnResponse(JSON.stringify(turn), context, midInput, { mode: 'turn', source: 'rules', redFlags: [] })
    expect(midResponse?.action).toBe('ask')

    for (const turnNumber of [2, 8]) {
      const input = previsitAssistInputSchema.parse({ mode: 'turn', turnNumber, respondent: 'self', latestUserMessage: '昨天开始' })
      if (input.mode !== 'turn') throw new Error('Expected a conversation turn')
      const output = { ...turn, action: turnNumber === 8 ? 'ask' : 'complete',
        assistantMessage: '这是一段收尾总结。', clinicalFocus: '病因分析', capturedNote: '昨天开始' }
      const response = buildSafeLlmAgentTurnResponse(JSON.stringify(output), context, input, { mode: 'turn', source: 'rules', redFlags: [] })
      expect(response?.action).toBe('complete')
      expect(response?.assistantMessage).toContain('核对')
      expect(JSON.stringify(response)).not.toMatch(/收尾总结|病因分析/)
      expect(response?.factPatch?.capturedNote).toBe('昨天开始')
      const unsafe = { ...output, clinicalFocus: '需排除急性感染，建议尽快面诊。' }
      expect(isValidSafeAgentTurnLlmOutput(unsafe)).toBe(false)
      expect(buildSafeLlmAgentTurnResponse(JSON.stringify(unsafe), context, input, { mode: 'turn', source: 'rules', redFlags: [] })).toBeUndefined()
    }
  })

  it('胸部首轮支持 body_atlas 且已问过的部位图不会重复下发', () => {
    const context = {
      departmentId: 'cardiology',
      departmentNameZh: '心内科',
      departmentNameEn: 'Cardiology',
      visitKind: 'initial',
      ageBand: 'adult',
      sex: 'male',
    } as const
    const chestAtlasOutput = {
      action: 'ask',
      assistantMessage: '明白，胸口不舒服先别着急。先在下面正面人体图点选最明显的位置，如有向肩臂放射可一并勾选：',
      clinicalFocus: '胸痛部位定位',
      keepCurrentWidgets: false,
      capturedNote: '',
      positiveFindings: [],
      deniedFindings: [],
      inferredDuration: '',
      widgets: [{
        kind: 'body_atlas',
        id: 'chest_atlas',
        title: '点选胸口及放射部位',
        hint: '如有向左肩、左臂或后背放射，可一并点选',
        defaultView: 'front',
        scaleType: '',
        min: 0,
        max: 0,
        step: 1,
        unit: '',
        defaultValue: 0,
        multi: false,
        layout: 'capsules',
        denyLabel: '',
        deniedSummary: '',
        durationOptions: [],
        timingOptions: [],
        options: [],
      }],
    }
    const firstTurnInput = previsitAssistInputSchema.parse({
      mode: 'turn',
      turnNumber: 1,
      respondent: 'self',
      latestUserMessage: '胸口发紧两天了',
    })
    if (firstTurnInput.mode !== 'turn') throw new Error('Expected turn')
    const firstFallback = buildSmartRuleAgentTurn(context, firstTurnInput)
    const firstAccepted = buildSafeLlmAgentTurnResponse(JSON.stringify(chestAtlasOutput), context, firstTurnInput, firstFallback)
    expect(firstAccepted?.widgets?.map(w => w.kind)).toEqual(['body_atlas'])

    const secondTurnInput = previsitAssistInputSchema.parse({
      mode: 'turn',
      turnNumber: 2,
      respondent: 'self',
      askedWidgetKinds: ['body_atlas'],
      selectedBodyParts: ['chest_center'],
      latestUserMessage: '胸骨后 / 心前区',
    })
    if (secondTurnInput.mode !== 'turn') throw new Error('Expected turn')
    const secondFallback = buildSmartRuleAgentTurn(context, secondTurnInput)
    const secondStripped = buildSafeLlmAgentTurnResponse(JSON.stringify(chestAtlasOutput), context, secondTurnInput, secondFallback)
    expect(secondStripped?.widgets).toEqual([])
  })

  it('规则引擎全路由胸部首轮用人体图、其余用轻量单选直发，且均含充分引导并严守非诊断护栏', () => {
    const context = { departmentId: 'general', departmentNameZh: '全科', departmentNameEn: 'General',
      visitKind: 'initial', ageBand: 'adult', sex: 'female' } as const
    const samples = [
      '体检血压 162/98，不痛不晕',
      '胸口发闷痛了一周',
      '肚子痛拉肚子两天',
      '发烧咳嗽三天',
      '头晕天旋地转',
      '耳鸣听不清',
      '腰痛几天了',
      '近期乏力没精神',
    ]
    for (const msg of samples) {
      const transcript: Array<{ role: 'assistant' | 'user'; text: string }> = []
      const findings: Array<{ label: string; value: string }> = []
      const askedWidgetKinds: PrevisitWidgetKind[] = []
      const selectedBodyParts: string[] = []
      let duration: string | undefined
      let timing: string | undefined
      let preVisitMedication: string | undefined
      let chronicStatus: 'unanswered' | 'none' = 'unanswered'
      let allergyStatus: 'unanswered' | 'none-known' = 'unanswered'
      for (let t = 1; t <= 8; t += 1) {
        const input = previsitAssistInputSchema.parse({
          mode: 'turn',
          turnNumber: t,
          respondent: 'self',
          latestUserMessage: msg,
          transcript,
          askedWidgetKinds,
          selectedBodyParts,
          agentFindings: findings,
          duration,
          timing,
          preVisitMedication,
          chronicStatus,
          allergyStatus,
        })
        if (input.mode !== 'turn') throw new Error('Expected turn')
        const res = buildSmartRuleAgentTurn(context, input)
        expect(containsForbiddenClinicalAdvice(res.assistantMessage ?? '')).toBe(false)
        expect(containsForbiddenClinicalAdvice(res.clinicalFocus ?? '')).toBe(false)
        expect((res.assistantMessage ?? '').length).toBeGreaterThanOrEqual(45)
        if (res.action === 'complete') break
        const w = res.widgets?.[0]
        if (msg === '胸口发闷痛了一周' && t === 1) {
          expect(w?.kind).toBe('body_atlas')
          if (w?.kind === 'body_atlas') {
            expect(w.defaultView).toBe('front')
            expect(containsForbiddenClinicalAdvice(w.title)).toBe(false)
            expect(containsForbiddenClinicalAdvice(w.hint ?? '')).toBe(false)
            askedWidgetKinds.push('body_atlas')
            selectedBodyParts.push('chest_center')
            transcript.push({ role: 'assistant', text: res.assistantMessage ?? '' }, { role: 'user', text: '胸骨后 / 心前区' })
          }
          continue
        }
        expect(w?.kind).toBe('choice_cards')
        if (w?.kind === 'choice_cards') {
          expect(w.multi).toBe(false)
          expect(w.layout).toBe('capsules')
          expect(w.options.length).toBeLessThanOrEqual(4)
          for (const opt of w.options) {
            expect(containsForbiddenClinicalAdvice(opt.title)).toBe(false)
          }
          expect(containsForbiddenClinicalAdvice(w.denyLabel ?? '')).toBe(false)
          expect(containsForbiddenClinicalAdvice(w.deniedSummary ?? '')).toBe(false)
          const first = w.options[0]!
          askedWidgetKinds.push('choice_cards')
          transcript.push({ role: 'assistant', text: res.assistantMessage ?? '' }, { role: 'user', text: first.title })
          if (first.findingLabel && first.findingValue) findings.push({ label: first.findingLabel, value: first.findingValue })
          if (first.duration) duration = first.duration
          if (first.timing) timing = first.timing
          if (first.preVisitMedication) preVisitMedication = first.preVisitMedication
          if (first.chronicStatus === 'none') chronicStatus = 'none'
          if (first.allergyStatus === 'none-known') allergyStatus = 'none-known'
        }
      }
    }
  })

  it('发热咳嗽分支选择「干咳无痰」或自由文本无数字回复体温后不重复死循环且推进下一问', () => {
    const context = {
      departmentId: 'general',
      departmentNameZh: '全科',
      departmentNameEn: 'General',
      visitKind: 'initial',
      ageBand: 'adult',
      sex: 'male',
    } as const

    const t1 = buildSmartRuleAgentTurn(context, previsitAssistInputSchema.parse({
      mode: 'turn', turnNumber: 1, respondent: 'self', latestUserMessage: '发烧咳嗽三天',
    }) as Extract<ReturnType<typeof previsitAssistInputSchema.parse>, { mode: 'turn' }>)
    expect(t1.widgets?.[0]?.id).toBe('resp_temp')

    const t2 = buildSmartRuleAgentTurn(context, previsitAssistInputSchema.parse({
      mode: 'turn',
      turnNumber: 2,
      respondent: 'self',
      latestUserMessage: '没量过体温',
      transcript: [
        { role: 'assistant', text: t1.assistantMessage ?? '' },
        { role: 'user', text: '没量过体温' },
      ],
    }) as Extract<ReturnType<typeof previsitAssistInputSchema.parse>, { mode: 'turn' }>)
    expect(t2.widgets?.[0]?.id).not.toBe('resp_temp')

    const t3 = buildSmartRuleAgentTurn(context, previsitAssistInputSchema.parse({
      mode: 'turn',
      turnNumber: 3,
      respondent: 'self',
      duration: '2 ~ 3 天',
      freeNote: '咳嗽发热',
      latestUserMessage: '持续 3～5 天',
      transcript: [
        { role: 'assistant', text: t1.assistantMessage ?? '' },
        { role: 'user', text: '没量过体温' },
        { role: 'assistant', text: t2.assistantMessage ?? '' },
        { role: 'user', text: '持续 3～5 天' },
      ],
    }) as Extract<ReturnType<typeof previsitAssistInputSchema.parse>, { mode: 'turn' }>)
    expect(t3.widgets?.[0]?.id).toBe('sputum_char')

    const t4 = buildSmartRuleAgentTurn(context, previsitAssistInputSchema.parse({
      mode: 'turn',
      turnNumber: 4,
      respondent: 'self',
      duration: '2 ~ 3 天',
      freeNote: '咳嗽发热',
      latestUserMessage: '干咳无痰',
      transcript: [
        { role: 'assistant', text: t1.assistantMessage ?? '' },
        { role: 'user', text: '没量过体温' },
        { role: 'assistant', text: t2.assistantMessage ?? '' },
        { role: 'user', text: '持续 3～5 天' },
        { role: 'assistant', text: t3.assistantMessage ?? '' },
        { role: 'user', text: '干咳无痰' },
      ],
    }) as Extract<ReturnType<typeof previsitAssistInputSchema.parse>, { mode: 'turn' }>)
    expect(t4.widgets?.[0]?.id).toBe('resp_companions')
  })

  it('系统提示词与规则引擎后续轮次不再重复界面操作套话，并禁止把「不确定」放进否认项', () => {
    expect(PREVISIT_AGENT_TURN_SYSTEM_PROMPT).toContain('后续每一轮严禁重复任何界面操作指引套话')
    expect(PREVISIT_AGENT_TURN_SYSTEM_PROMPT).toContain('严禁把 "不确定"')

    const context = {
      departmentId: 'general',
      departmentNameZh: '全科',
      departmentNameEn: 'General',
      visitKind: 'initial',
      ageBand: 'adult',
      sex: 'female',
    } as const
    const complaints = ['体检血压 162/98', '胸口发闷痛了一周', '肚子痛拉肚子两天', '发烧咳嗽三天', '头晕天旋地转', '耳鸣听不清', '腰痛几天了', '近期乏力没精神']
    for (const msg of complaints) {
      const transcript: Array<{ role: 'assistant' | 'user'; text: string }> = []
      const askedWidgetKinds: PrevisitWidgetKind[] = []
      const findings: Array<{ label: string; value: string }> = []
      for (let t = 1; t <= 8; t += 1) {
        const input = previsitAssistInputSchema.parse({
          mode: 'turn',
          turnNumber: t,
          respondent: 'self',
          latestUserMessage: msg,
          transcript,
          askedWidgetKinds,
          agentFindings: findings,
        })
        if (input.mode !== 'turn') throw new Error('Expected turn')
        const res = buildSmartRuleAgentTurn(context, input)
        const text = res.assistantMessage ?? ''
        expect(text).not.toMatch(/下方常见说法可直接点击|按住语音|随时问不懂的名词|下方选项可直接点击|下方小选项可直接点击|点下面的选项就行|选下方最接近的或打字/u)
        expect(text).not.toMatch(/不对口.*?(?:打字|语音)/u)
        if (res.action === 'complete') break
        const w = res.widgets?.[0]
        if (w?.kind === 'body_atlas') askedWidgetKinds.push('body_atlas')
        const optTitle = w?.kind === 'choice_cards' ? w.options[0]?.title : '胸骨后'
        transcript.push({ role: 'assistant', text }, { role: 'user', text: optTitle ?? '继续' })
        if (w?.kind === 'choice_cards' && w.options[0]?.findingLabel && w.options[0].findingValue) {
          findings.push({ label: w.options[0].findingLabel, value: w.options[0].findingValue })
        }
      }
    }
  })

  it('LLM 选项清洗会对重复选项及同名 denyLabel 去重，且不把「不确定」误记为否认', () => {
    const context = {
      departmentId: 'cardiology',
      departmentNameZh: '心内科',
      departmentNameEn: 'Cardiology',
      visitKind: 'initial',
      ageBand: 'adult',
      sex: 'male',
    } as const
    const input = previsitAssistInputSchema.parse({
      mode: 'turn',
      turnNumber: 3,
      respondent: 'self',
      latestUserMessage: '从不吸烟',
    })
    if (input.mode !== 'turn') throw new Error('Expected turn')
    const baseChoiceWidget = {
      kind: 'choice_cards' as const,
      id: 'fam_hist',
      title: '亲属早发冠心病',
      hint: '',
      defaultView: '' as const,
      scaleType: '' as const,
      min: 0,
      max: 0,
      step: 1,
      unit: '',
      defaultValue: 0,
      multi: false,
      layout: 'capsules' as const,
      durationOptions: [],
      timingOptions: [],
    }
    const rawWithDupes = {
      ...turn,
      widgets: [{
        ...baseChoiceWidget,
        denyLabel: '不确定',
        deniedSummary: '早发心脏病家族史',
        options: [
          { id: 'y', title: '有', desc: '', swatch: '', familyHistory: true },
          { id: 'n', title: '没有', desc: '', swatch: '', familyHistory: false },
          { id: 'y2', title: '有', desc: '', swatch: '', familyHistory: false },
          { id: 'u', title: '不确定', desc: '', swatch: '', familyHistory: false },
        ],
      }],
    }
    const res1 = buildSafeLlmAgentTurnResponse(JSON.stringify(rawWithDupes), context, input, { mode: 'turn', source: 'rules', redFlags: [] })
    const w1 = res1?.widgets?.[0]
    expect(w1?.kind).toBe('choice_cards')
    if (w1?.kind === 'choice_cards') {
      expect(w1.options.map(o => o.title)).toEqual(['有', '没有', '不确定'])
      expect(w1.denyLabel).toBeUndefined()
      expect(w1.deniedSummary).toBeUndefined()
    }

    const rawUncertainInDeny = {
      ...turn,
      widgets: [{
        ...baseChoiceWidget,
        denyLabel: '不清楚',
        deniedSummary: '早发心脏病家族史',
        options: [
          { id: 'y', title: '有', desc: '', swatch: '', familyHistory: true },
          { id: 'n', title: '没有', desc: '', swatch: '', familyHistory: false },
        ],
      }],
    }
    const res2 = buildSafeLlmAgentTurnResponse(JSON.stringify(rawUncertainInDeny), context, input, { mode: 'turn', source: 'rules', redFlags: [] })
    const w2 = res2?.widgets?.[0]
    expect(w2?.kind).toBe('choice_cards')
    if (w2?.kind === 'choice_cards') {
      expect(w2.options.map(o => o.title)).toEqual(['有', '没有', '不清楚'])
      expect(w2.denyLabel).toBeUndefined()
      expect(w2.deniedSummary).toBeUndefined()
    }
  })
})
