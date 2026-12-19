import { describe, expect, it } from 'vitest'
import { previsitAssistInputSchema } from '@clinmesh/contracts/patient-channel'
import type { PrevisitFactState } from '@clinmesh/contracts/agent-sessions'
import { preparePrevisitTurn } from '../src/modules/outpatient/domain/previsit-skills.ts'

const context = { departmentId: 'cardiology', departmentNameZh: '心内科', departmentNameEn: 'Cardiology',
  visitKind: 'initial', ageBand: 'adult', sex: 'male' } as const
function turn(latestUserMessage: string, previous?: PrevisitFactState, extra = {}) {
  const input = previsitAssistInputSchema.parse({
    mode: 'turn', turnNumber: (previous?.turn ?? 0) + 1, respondent: 'self', latestUserMessage, ...extra,
  })
  if (input.mode !== 'turn') throw new Error('turn')
  return preparePrevisitTurn(context, input, undefined, previous)
}

describe('预问诊专科与患者事实', () => {
  it.each([
    ['cardiology', '心内科', 'ear_hearing', '耳鸣 / 听力下降', 'ent'],
    ['ent', '耳科', 'gen_chest_pain', '胸痛 / 胸闷 / 心慌', 'cardiology'],
  ])('在 %s 点选明确主诉后直接追问细节', (departmentId, departmentNameZh, id, title, focus) => {
    const input = previsitAssistInputSchema.parse({
      mode: 'turn', respondent: 'self', turnNumber: 1, latestUserMessage: title, selectedComplaints: [id],
    })
    if (input.mode !== 'turn') throw new Error('turn')
    const plan = preparePrevisitTurn({ ...context, departmentId, departmentNameZh }, input)
    expect(plan.clarification).toBeUndefined()
    expect(plan.state.focus).toBe(focus)
    expect(plan.skills).toContain(focus + '-intake')
    expect(plan.prompt).not.toContain('先单独确认本次最想解决的问题')
  })

  it('心内科耳鸣先澄清，确认后不因历史胸痛反复切换', () => {
    const first = turn('耳鸣 / 听力下降')
    expect(first.clarification?.assistantMessage).toContain('主要')
    expect(first.state.facts.some(f => f.field === '胸痛')).toBe(false)
    const next = turn('耳鸣或听力下降', first.state)
    expect(next.clarification).toBeUndefined()
    expect(next.skills).toContain('ent-intake')
    expect(next.skills).not.toContain('cardiology-intake')
    expect(next.pending).toContain('患耳侧别')
    const third = turn('左耳', next.state)
    expect(third.pending).not.toContain('患耳侧别')
    expect(third.skills).toContain('ent-intake')
    expect(third.state.facts).toContainEqual(expect.objectContaining({ field: '患耳侧别', value: '左耳', turn: 3, quote: '左耳' }))
  })
  it('两者都有时允许两个专科协同，否认胸痛不激活心内科', () => {
    const first = turn('耳鸣')
    expect(turn('两者都有', first.state).skills).toEqual(expect.arrayContaining(['ent-intake', 'cardiology-intake']))
    const negative = turn('没有胸痛，只有左耳耳鸣')
    expect(negative.state.facts).toContainEqual(expect.objectContaining({ field: '胸痛', status: 'denied' }))
    expect(negative.skills).not.toContain('cardiology-intake')
  })
  it('相反回答需要核实，主动纠正保留原轮次并移除冲突', () => {
    const first = turn('胸痛，左耳耳鸣')
    const second = turn('右耳', first.state)
    expect(second.clarification?.assistantMessage).toContain('核对')
    expect(second.state.facts.filter(f => f.status === 'conflict')).toHaveLength(2)
    const third = turn('说错了，是右耳', second.state)
    expect(third.state.facts.filter(f => f.field === '患耳侧别')).toMatchObject([{ value: '右耳', status: 'confirmed', turn: 3 }])
    expect(third.state.changes).toContain('correct_patient_fact')
    expect(first.state.facts.find(f => f.field === '患耳侧别')?.value).toBe('左耳')
  })
  it('药物、过敏和家族史按原话留证，图片、既往对话和疑问不形成患者事实', () => {
    const first = turn('快走时胸痛，正在服用阿司匹林，青霉素过敏，父亲有心梗')
    expect(first.skills).toContain('cardiology-intake')
    expect(first.state.changes).toEqual(expect.arrayContaining(['record_symptom', 'record_medication', 'record_allergy', 'record_family_history']))
    expect(first.state.facts.find(f => f.field === '家族史')?.quote).toBe('父亲有心梗')
    const next = turn('什么是耳鸣？', first.state, { isInterjection: true, transcript: [{ role: 'user', text: '右耳耳鸣' }] })
    expect(next.state.facts).toEqual(first.state.facts)
    expect(next.skills).not.toContain('ent-intake')
    const image = turn('', next.state, { imageExcerpts: ['左耳听力下降'] })
    expect(image.state.facts).toEqual(first.state.facts)
  })
})

it.each(['不到1分钟', '1～5分钟', '超过5分钟'])('保留单次发作时长范围 %s', value => {
  expect(turn(value).state.facts).toMatchObject([{ field: '单次发作时长', value }])
})

it('自然语言纠正主诉后只保留新专科，先前回答仍可回看', () => {
  const before = turn('胸痛')
  const after = turn('说错了，不是胸痛，是耳鸣', before.state)
  expect(after.skills).toContain('ent-intake')
  expect(after.skills).not.toContain('cardiology-intake')
  expect(before.state.focus).toBe('cardiology')
  expect(after.state.facts.find(f => f.field === '胸痛')?.denied).toBe(true)
})

it('否认过敏不叠加否定词，过长的核对内容保留文字作答', () => {
  const first = turn('青霉素过敏')
  const conflict = turn('没有青霉素过敏', first.state)
  expect(JSON.stringify(conflict.clarification)).not.toContain('没有没有')
  expect(turn('没有' + '药物'.repeat(48) + '过敏', first.state).clarification?.widgets).toEqual([])
})

it('更早是时间范围的入口，三周前补充病程，突然出现只记录起病方式', () => {
  const initial = turn('双耳耳鸣，胸痛')
  const broad = turn('更早', { ...initial.state, awaiting: '病程' })
  expect(broad.state.facts.some(f => f.field === '病程')).toBe(false)
  expect(broad.clarification?.widgets?.[0]).toMatchObject({ id: 'onset_range' })
  const exact = turn('三周前', broad.state)
  expect(exact.clarification).toBeUndefined()
  const onset = turn('突然出现', exact.state)
  expect(onset.clarification).toBeUndefined()
  expect(onset.state.facts.filter(f => f.field === '病程')).toMatchObject([{ value: '三周' }])
  expect(onset.state.facts.find(f => f.field === '起病方式')?.value).toBe('突然出现')
  expect(onset.pending).not.toContain('病程')
  expect(onset.pending).not.toContain('起病方式')
})

it('时间回答支持从粗到细，真正矛盾的日期仍须核对', () => {
  const old = { ...turn('双耳耳鸣').state }
  old.facts.push({ field: '病程', value: '更早', quote: '更早', status: 'reported', turn: 1, respondent: 'self', denied: false })
  const detail = turn('三周前', old)
  expect(detail.state.facts.filter(f => f.field === '病程')).toMatchObject([{ value: '三周' }])
  expect(turn('3周前', detail.state).clarification).toBeUndefined()
  expect(turn('昨天', detail.state).clarification?.widgets?.[0]?.id).toBe('verify_fact')
})

it('追问单次时长时，患者可以先更正起病时间再回答时长', () => {
  const first = turn('昨天', { ...turn('胸痛').state, awaiting: '病程' })
  const corrected = turn('我记错了 是5天前开始痛的', { ...first.state, awaiting: '单次发作时长' }, {
    duration: '昨天', agentFindings: [{ label: '起病时间', value: '昨天' }],
  })
  expect(corrected.payload.collectedFacts).toMatchObject({ duration: '5天', agentFindings: [] })
  expect(corrected.state.facts.filter(f => f.field === '病程')).toMatchObject([{ value: '5天', status: 'confirmed' }])
  expect(corrected.pending).toContain('单次发作时长')
  const next = turn('超过5分钟', { ...corrected.state, awaiting: '单次发作时长' })
  expect(next.clarification).toBeUndefined()
  expect(next.state.facts.filter(f => f.field === '单次发作时长')).toMatchObject([{ value: '超过5分钟' }])
  expect(turn('每次持续20分钟', next.state).clarification?.widgets?.[0]?.id).toBe('verify_fact')
})

it.each(['5天前开始，每次持续10分钟', '5天前开始每次持续10分钟', '每次持续10分钟，5天前开始'])('同轮区分起病和单次时长：%s', text => {
  const next = turn(text, { ...turn('胸痛').state, awaiting: '单次发作时长' })
  expect(next.clarification).toBeUndefined()
  expect(next.state.facts.find(f => f.field === '病程')?.value).toBe('5天')
  expect(next.state.facts.find(f => f.field === '单次发作时长')?.value).toBe('10分钟')
})

it('相对起病时间优先于单位，单次时长可以按天回答', () => {
  const onset = turn('30分钟前开始', { ...turn('胸痛').state, awaiting: '单次发作时长' })
  expect(onset.state.facts.find(f => f.field === '病程')?.value).toBe('30分钟')
  const next = turn('2天', { ...turn('头痛').state, awaiting: '单次发作时长' })
  expect(next.state.facts.find(f => f.field === '单次发作时长')?.value).toBe('2天')
})

describe('核对选项按原字段消解', () => {
  it.each([
    ['病程', '几天前', '一年'],
    ['单次发作时长', '2天', '超过5分钟'],
    ['耳鸣性质', '嘶嘶声（像电流声）', '其他声音'],
    ['头晕', '头晕', '没有头晕'],
    ['眩晕', '天旋地转', '没有天旋地转'],
  ])('%s 核对时不改写其他字段', (field, first, second) => {
    const state = turn('胸痛').state
    for (const text of [first, second]) state.facts.push({
      field, value: text.replace(/^没有/u, ''), quote: text, denied: text.startsWith('没有'),
      turn: 1, respondent: 'self', status: 'conflict',
    })
    for (const answer of [first, second, '说不清']) {
      const next = turn(answer, state)
      expect(next.clarification).toBeUndefined()
      expect(next.state.facts).toHaveLength(2)
      expect(next.state.facts.at(-1)).toMatchObject({
        field, quote: answer, denied: answer.startsWith('没有'),
        status: answer === '说不清' ? 'uncertain' : answer.startsWith('没有') ? 'denied' : 'confirmed',
      })
    }
  })
})

it.each(['未自行服药', '未自行用药', '还没开始吃药'])('%s 记为否认用药', text => {
  const state = turn(text).state
  expect(state.facts).toMatchObject([{ field: '诊前用药', status: 'denied' }])
  expect(turn('吃过阿司匹林', state).clarification?.widgets?.[0]?.id).toBe('verify_fact')
})

it.each([
  ['左耳耳鸣不伴眩晕', '耳鸣', '眩晕'], ['耳鸣无明显眩晕', '耳鸣', '眩晕'],
  ['右耳耳鸣、无听力下降', '耳鸣', '听力下降'], ['没有胸闷有心慌', '心慌', '胸闷'],
  ['左耳耳鸣未出现耳痛', '耳鸣', '耳痛'], ['胸闷不心悸', '胸闷', '心悸'],
])('%s 按局部语义判断否定', (text, yes, no) => {
  const { facts } = turn(text).state
  expect(facts.find(f => f.field === yes)?.status).toBe('reported')
  expect(facts.find(f => f.field === no)?.status).toBe('denied')
  if (text.startsWith('左耳')) expect(facts.find(f => f.field === '患耳侧别')?.value).toBe('左耳')
})

it.each(['突然耳聋两天了', '突聋', '耳朵嗡嗡响', '听力减退', '耳堵'])('%s 识别耳科主诉', text => {
  expect(turn(text, undefined, { selectedComplaints: ['ear_hearing'] }).skills).toContain('ent-intake')
})

it.each(['高血压5年了', '3年前做过支架', '近 7 天吃过阿司匹林', '24 小时反复 ≥2 次', '一天发作好几次', '一周两三次', '昨天吃了阿司匹林', '每次发作前5分钟有心慌'])('%s 不污染时间字段', text => {
  expect(turn(text).state.facts.filter(f => ['病程', '单次发作时长'].includes(f.field))).toEqual([])
})

it.each(['过敏史', '既往病史', '诊前用药'])('纠正起病时间不能代答%s', awaiting => {
  const state = { ...turn('胸痛昨天开始').state, awaiting }
  expect(turn('我记错了，是5天之前开始的', state).state.facts.some(f => f.field === awaiting)).toBe(false)
  expect(turn('不是', state).state.facts.find(f => f.field === awaiting)?.denied).toBe(true)
})

it.each([['十五天','15天'], ['二十天','20天'], ['半小时','30分钟'], ['五分钟','5分钟'], ['一至五分钟','1～5分钟']])('%s 与 %s 是同一时间', (a, b) => {
  const first = turn('每次持续' + a)
  expect(turn('每次持续' + b, first.state).clarification).toBeUndefined()
})

it('保留宽泛范围并支持细化，自然语言日期可以纠正先前时间', () => {
  const broad = turn('一年或更早', { ...turn('胸痛').state, awaiting: '病程' })
  expect(broad.state.facts.at(-1)?.value).toBe('一年或更早')
  expect(turn('三年了', broad.state).clarification).toBeUndefined()
  for (const [text, value] of [['是5天之前开始痛的', '5天'], ['上周一开始的', '上周一']] as const) {
    const next = turn('我记错了，' + text, { ...turn('昨天').state, awaiting: '单次发作时长' })
    expect(next.state.facts).toMatchObject([{ field: '病程', value, status: 'confirmed' }])
  }
  expect(turn('发烧咳嗽三天了').state.facts.find(f => f.field === '病程')?.value).toBe('三天')
})

it('既往病史、伴随诱因、耳鸣性质和新增专科症状可分别记录', () => {
  expect(turn('我有高血压').state.facts.find(f => f.field === '既往病史')?.status).toBe('reported')
  expect(turn('快走也痛', turn('爬楼胸痛').state).clarification).toBeUndefined()
  expect(turn('还有蝉鸣声', turn('胸痛，耳鸣嗡嗡响').state).clarification).toBeUndefined()
  const confirmed = turn('耳鸣或听力下降', turn('耳鸣').state)
  expect(turn('还有胸痛', confirmed.state).state.focus).toBe('both')
})
