import { preparePrevisitTurn } from '../src/modules/outpatient/domain/previsit-skills.ts'
import { describe, expect, it } from 'vitest'
import { previsitAssistInputSchema, type PrevisitWidgetKind } from '@clinmesh/contracts/patient-channel'
import {
  buildLlmAgentTurnResponse,
  buildSmartRuleAgentTurn,
  isValidAgentTurnLlmOutput,
  isValidInterjectTurnLlmOutput,
  previsitTurnPreview,
} from '../src/modules/outpatient/domain/previsit-agent.ts'
import { isValidLlmFollowUpOutput, isValidLlmInterjectOutput } from '../src/modules/outpatient/domain/previsit-ai.ts'

const promptInput = previsitAssistInputSchema.parse({ mode: 'turn', turnNumber: 1, respondent: 'self', latestUserMessage: '耳鸣' })
if (promptInput.mode !== 'turn') throw new Error('Expected a conversation turn')
const { prompt: PREVISIT_AGENT_TURN_SYSTEM_PROMPT } = preparePrevisitTurn({
  departmentId: 'general', departmentNameZh: '全科', departmentNameEn: 'General',
  visitKind: 'initial', ageBand: 'adult', sex: 'male',
}, promptInput)

const turn = {
  action: 'ask', assistantMessage: '这种感觉从什么时候开始？', clinicalFocus: '起病时间',
  keepCurrentWidgets: false, widgets: [], capturedNote: '', positiveFindings: [], deniedFindings: [], inferredDuration: '',
}

describe('各科预问诊仅采集自述和解释术语', () => {
  it('预览仅展示确认追问或插话中的完整句，隐藏收尾和嵌套字段', () => {
    const input = previsitAssistInputSchema.parse({ mode: 'turn', turnNumber: 1, respondent: 'self', latestUserMessage: '耳鸣' })
    if (input.mode !== 'turn') throw new Error('Expected a conversation turn')
    const interjection = { ...input, isInterjection: true }
    const message = { assistantMessage: '知道了。请问' }
    expect(previsitTurnPreview(message, input)).toBe('')
    expect(previsitTurnPreview(message, interjection)).toBe('知道了。')
    expect(previsitTurnPreview({ ...message, action: 'ask' }, input)).toBe('知道了。')
    expect(previsitTurnPreview({ ...message, action: 'complete' }, input)).toBe('')
    expect(previsitTurnPreview(turn, { ...input, turnNumber: 8 })).toBe(turn.assistantMessage)
    expect(previsitTurnPreview({ capturedNote: message }, interjection)).toBe('')
    expect(previsitTurnPreview({ assistantMessage: '建议您尽快服用阿司匹林。' }, interjection)).toBe('建议您尽快服用阿司匹林。')
    expect(previsitTurnPreview({ ...turn, assistantMessage: '目前还没有说完' }, input)).toBe('')
  })

  it.each([
    ['ask_onset', '第一次出现是什么时候？', ['今天', '昨天', '更早', '说不清']],
    ['ask_duration', '每次大概持续多久？', ['不到1分钟', '1～5分钟', '超过5分钟', '说不清']],
    ['ask_ear_side', '哪边耳朵有声音？', ['左耳', '右耳', '双耳', '说不清']],
    ['ask_yes_no', '休息后能缓解吗？', ['是的', '不是', '说不清']],
  ] as const)('通过 %s 生成单题快捷回复，拒绝未知工具和收尾调用', (questionTool, assistantMessage, expected) => {
    const context = { departmentId: 'general', departmentNameZh: '全科', departmentNameEn: 'General',
      visitKind: 'initial', ageBand: 'adult', sex: 'male' } as const
    const input = previsitAssistInputSchema.parse({ mode: 'turn', turnNumber: 1, respondent: 'self', latestUserMessage: '耳鸣' })
    if (input.mode !== 'turn') throw new Error('Expected turn')
    const output = { ...turn, questionTool, assistantMessage }
    const result = buildLlmAgentTurnResponse(JSON.stringify(output), context, input)
    expect(result?.widgets).toMatchObject([{ kind: 'choice_cards', multi: false, layout: 'capsules',
      options: expected.map(title => ({ title })) }])
    expect(isValidAgentTurnLlmOutput({ ...output, questionTool: 'unknown' })).toBe(false)
    expect(isValidAgentTurnLlmOutput({ ...output, action: 'complete' })).toBe(false)
  })

  it('药物和食物过敏史使用明确选项并保留未知状态', () => {
    const input = previsitAssistInputSchema.parse({ mode: 'turn', turnNumber: 6, respondent: 'self', latestUserMessage: '无常见慢病' })
    if (input.mode !== 'turn') throw new Error('Expected turn')
    const output = { ...turn, questionTool: 'ask_yes_no', assistantMessage: '既往病史记下来了。最后核对一下：您对药物或食物有过敏的情况吗？' }
    const result = buildLlmAgentTurnResponse(JSON.stringify(output), {
      departmentId: 'general', departmentNameZh: '全科', departmentNameEn: 'General',
      visitKind: 'initial', ageBand: 'adult', sex: 'male',
    }, input)
    expect(result?.widgets).toMatchObject([{ id: 'tail_allergy', options: [
      { title: '无已知过敏', allergyStatus: 'none-known' },
      { title: '药物过敏', allergyStatus: 'reported' },
      { title: '食物过敏', allergyStatus: 'reported' },
      { title: '药物和食物都过敏', allergyStatus: 'reported' },
      { title: '不确定', allergyStatus: 'unanswered' },
    ] }])
  })

  it('普通追问只保留一个问题，多个问题触发重试，流式预览不泄出后续问题', () => {
    const input = previsitAssistInputSchema.parse({ mode: 'turn', turnNumber: 1, respondent: 'self', latestUserMessage: '耳鸣' })
    if (input.mode !== 'turn') throw new Error('Expected turn')
    const multiple = { ...turn, assistantMessage: '哪只耳朵？持续多久？' }
    expect(isValidAgentTurnLlmOutput(multiple)).toBe(false)
    expect(isValidAgentTurnLlmOutput({ ...multiple, keepCurrentWidgets: true })).toBe(false)
    expect(isValidAgentTurnLlmOutput({ ...turn, assistantMessage: '哪只耳朵不舒服，持续多久了？' })).toBe(false)
    expect(isValidAgentTurnLlmOutput({ ...turn, assistantMessage: '头痛是单侧还是双侧？', questionTool: 'ask_ear_side' }, input)).toBe(false)
    expect(isValidAgentTurnLlmOutput({ ...turn, questionTool: 'ask_ear_side' })).toBe(false)
    expect(previsitTurnPreview(multiple, input)).toBe('哪只耳朵？')
  })

  it('内容由提示词引导，完整句和结构化回复不再按医学关键词拒绝', () => {
    const text = '建议做血常规。'
    expect(isValidAgentTurnLlmOutput({ ...turn, assistantMessage: text })).toBe(true)
    expect(isValidInterjectTurnLlmOutput({ assistantMessage: text, capturedNote: '', keepCurrentWidgets: true })).toBe(true)
    expect(isValidLlmInterjectOutput({ explanation: text, capturedNote: '' })).toBe(true)
    expect(isValidLlmFollowUpOutput({ groups: [] })).toBe(false)
    expect(isValidAgentTurnLlmOutput({ ...turn, action: 'unknown' })).toBe(false)
    expect(PREVISIT_AGENT_TURN_SYSTEM_PROMPT).toContain('授权')
    expect(PREVISIT_AGENT_TURN_SYSTEM_PROMPT).toContain('隐私')
    expect(PREVISIT_AGENT_TURN_SYSTEM_PROMPT).toContain('用药决定留给医生')
  })

  it.each(['您患有高血压吗？', '服用过哪些药？', '服用阿司匹林后有不适吗？', '以前医生诊断过高血压吗？', '最近是否做过检查或调整用药？', '请问之前做过哪些检查？', '最近有没有去医院做过检查？', '是否曾到医院就诊？', '慢病指长期需要服药或复查的疾病。', '这种感觉是突然出现还是慢慢加重？'])('保留正常采集：%s', text => {
    expect(isValidAgentTurnLlmOutput({ ...turn, assistantMessage: text })).toBe(true)
  })

  it.each([1, 8, 12])('第 %i 轮尊重模型的追问和收尾', turnNumber => {
    const context = { departmentId: 'general', departmentNameZh: '全科', departmentNameEn: 'General',
      visitKind: 'initial', ageBand: 'adult', sex: 'male' } as const
    const input = previsitAssistInputSchema.parse({ mode: 'turn', turnNumber, respondent: 'self', latestUserMessage: '昨天开始' })
    if (input.mode !== 'turn') throw new Error('Expected a conversation turn')
    const closing = { ...turn, action: 'complete', assistantMessage: '记下了，您说是昨天开始的。请核对后提交。' }
    for (const output of [turn, closing]) {
      expect(buildLlmAgentTurnResponse(JSON.stringify(output), context, input)).toMatchObject({
        source: 'llm', action: output.action, assistantMessage: output.assistantMessage,
      })
    }
    expect(buildLlmAgentTurnResponse(JSON.stringify({ ...closing, assistantMessage: '' }), context, input)).toBeUndefined()
  })

  it.each([
    ['报告摘录：左耳听阈 45 dB HL', false, '收到报告，会整理给医生看。您左耳耳鸣三天了，听力有变化吗？'],
    ['报告摘录：血糖 5 mmol/L', true, '收到了，我会整理好供接诊医生查看。'],
  ] as const)('图片只在本轮作为独立线索，保留模型的回复与卡片决定 %s', (excerpt, keepCurrentWidgets, assistantMessage) => {
    const context = { departmentId: 'general', departmentNameZh: '全科', departmentNameEn: 'General',
      visitKind: 'initial', ageBand: 'adult', sex: 'male' } as const
    const input = previsitAssistInputSchema.parse({
      mode: 'turn', turnNumber: 2, respondent: 'self', latestUserMessage: '', freeNote: '左耳耳鸣三天', imageExcerpts: [excerpt],
    })
    if (input.mode !== 'turn') throw new Error('Expected a conversation turn')
    expect(preparePrevisitTurn(context, input).payload).toMatchObject({
      imageExcerpts: [excerpt], collectedFacts: { freeNote: '左耳耳鸣三天' },
    })
    const result = buildLlmAgentTurnResponse(JSON.stringify({
      ...turn, assistantMessage, keepCurrentWidgets, questionTool: keepCurrentWidgets ? 'none' : 'ask_yes_no',
      capturedNote: excerpt, inferredDuration: '一个月',
    }), context, input)
    expect(result?.assistantMessage).toBe(assistantMessage)
    expect(Boolean(result?.keepCurrentWidgets)).toBe(keepCurrentWidgets)
    expect(result?.widgets).toMatchObject(keepCurrentWidgets ? [] : [{ kind: 'choice_cards', id: 'ask_yes_no' }])
    expect(result?.factPatch).toEqual({ positiveFindings: [], deniedFindings: [] })
    expect(buildSmartRuleAgentTurn(context, input).keepCurrentWidgets).toBe(true)
  })

  it('图文同发且安全核对完成时可以收尾，图片及药盒不作为患者自述', () => {
    const context = { departmentId: 'general', departmentNameZh: '全科', departmentNameEn: 'General',
      visitKind: 'initial', ageBand: 'adult', sex: 'male' } as const
    const input = previsitAssistInputSchema.parse({
      mode: 'turn', turnNumber: 7, respondent: 'self', latestUserMessage: '没有药物过敏',
      freeNote: '左耳耳鸣三天', allergyStatus: 'none-known', chronicStatus: 'none', preVisitMedication: '未用药',
      imageExcerpts: ['报告摘录：左耳听阈 45 dB HL', '药盒摘录：合成片 10 mg'],
    })
    if (input.mode !== 'turn') throw new Error('Expected a conversation turn')
    const response = buildLlmAgentTurnResponse(JSON.stringify({
      ...turn, action: 'complete', questionTool: 'none', clinicalFocus: '',
      assistantMessage: '资料已收到，提交后会交给医生。您说左耳耳鸣三天，没有药物过敏，请核对后提交。',
      positiveFindings: ['已服用合成片'], capturedNote: '左耳听阈 45 dB HL',
    }), context, input)
    expect(response).toMatchObject({
      action: 'complete', widgets: [], factPatch: { positiveFindings: [], deniedFindings: [] },
    })
    expect(response?.factPatch?.capturedNote).toBeUndefined()
  })

  it('模型可在不同轮次再次使用部位图', () => {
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
    const firstAccepted = buildLlmAgentTurnResponse(JSON.stringify(chestAtlasOutput), context, firstTurnInput)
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
    const secondAccepted = buildLlmAgentTurnResponse(JSON.stringify(chestAtlasOutput), context, secondTurnInput)
    expect(secondAccepted?.widgets).toMatchObject([{ kind: 'body_atlas' }])
  })

  it('规则引擎全路由胸部首轮用人体图、其余用轻量单选直发，且均含充分引导', () => {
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
        expect(res.assistantMessage?.trim()).toBeTruthy()
        if (res.action === 'complete') break
        const w = res.widgets?.[0]
        if (msg === '胸口发闷痛了一周' && t === 1) {
          expect(w?.kind).toBe('body_atlas')
          if (w?.kind === 'body_atlas') {
            expect(w.defaultView).toBe('front')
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
          expect(w.options.length).toBeLessThanOrEqual(w.id === 'tail_allergy' ? 5 : 4)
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
    expect(PREVISIT_AGENT_TURN_SYSTEM_PROMPT).toContain('无需重复操作说明')
    expect(PREVISIT_AGENT_TURN_SYSTEM_PROMPT).toContain('不确定不等于否认')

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
        ...baseChoiceWidget, multi: true, layout: 'cards',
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
    const res1 = buildLlmAgentTurnResponse(JSON.stringify(rawWithDupes), context, input)
    const w1 = res1?.widgets?.[0]
    expect(w1?.kind).toBe('choice_cards')
    if (w1?.kind === 'choice_cards') {
      expect(w1).toMatchObject({ multi: false, layout: 'capsules' })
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
    const res2 = buildLlmAgentTurnResponse(JSON.stringify(rawUncertainInDeny), context, input)
    const w2 = res2?.widgets?.[0]
    expect(w2?.kind).toBe('choice_cards')
    if (w2?.kind === 'choice_cards') {
      expect(w2.options.map(o => o.title)).toEqual(['有', '没有', '不清楚'])
      expect(w2.denyLabel).toBeUndefined()
      expect(w2.deniedSummary).toBeUndefined()
    }
  })
})
