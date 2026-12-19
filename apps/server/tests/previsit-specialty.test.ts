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
