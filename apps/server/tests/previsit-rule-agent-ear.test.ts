import { previsitAssistInputSchema, type PrevisitWidgetKind } from '@clinmesh/contracts/patient-channel'
import { describe, expect, it } from 'vitest'
import { buildPrevisitArtifacts } from '../src/modules/outpatient/domain/previsit.ts'
import { buildSmartRuleAgentTurn, type PrevisitAgentTurnInput } from '../src/modules/outpatient/domain/previsit-agent.ts'

const generalContext = {
  departmentId: 'department-general-medicine',
  departmentNameZh: '全科医学科',
  departmentNameEn: 'General Medicine',
  visitKind: 'initial' as const,
  ageBand: 'adult' as const,
  sex: 'male' as const,
}

function turnInput(
  message: string,
  overrides: Partial<{
    turnNumber: number
    selectedComplaints: string[]
    askedWidgetKinds: PrevisitWidgetKind[]
    allergyStatus: 'none-known' | 'unanswered'
  }> = {},
): PrevisitAgentTurnInput {
  return previsitAssistInputSchema.parse({
    mode: 'turn',
    respondent: 'self',
    turnNumber: overrides.turnNumber ?? 1,
    selectedComplaints: overrides.selectedComplaints ?? [],
    askedWidgetKinds: overrides.askedWidgetKinds ?? [],
    allergyStatus: overrides.allergyStatus ?? 'unanswered',
    latestUserMessage: message,
    freeNote: message,
  }) as PrevisitAgentTurnInput
}

function widgetsOf(input: PrevisitAgentTurnInput) {
  return buildSmartRuleAgentTurn(generalContext, input).widgets ?? []
}

const emptyVisualContent = {
  kind: 'visual-v1' as const,
  selectedComplaints: [],
  selectedBodyParts: [],
  selectedQualities: [],
  selectedFollowUps: [],
  deniedFollowUpGroups: [],
  allergyStatus: 'none-known' as const,
  selectedAllergies: [],
  chronicStatus: 'none' as const,
  selectedChronic: [],
  preVisitMedication: '无',
  dynamicFollowUpAnswers: [],
  dynamicDeniedSummaries: [],
  agentFindings: [],
  matchedDiseasePacks: [],
  revisitNeeds: [],
  revisitRedFlags: [],
  lastCompletedStep: 3,
}

describe('预问诊规则引擎耳部追问', () => {
  it('耳鸣听力下降伴恶心依次追问时间卡、伴随情况与用药安全核对，全程不出腹部图', () => {
    const message = '左耳突然听不清、耳鸣，有点恶心'

    const first = widgetsOf(turnInput(message))
    expect(first.map(w => w.kind)).toEqual(['timeline_pills'])
    const timeline = first[0]
    expect(timeline?.kind === 'timeline_pills' && timeline.timingLabel).toBe('起病方式')
    expect(timeline?.kind === 'timeline_pills' && timeline.timingOptions).toEqual([
      '突然出现（一觉醒来或某一刻）',
      '慢慢加重',
      '时好时坏',
      '说不清',
    ])

    const second = widgetsOf(turnInput(message, { turnNumber: 2, askedWidgetKinds: ['timeline_pills'] }))
    expect(second.map(w => w.kind)).toEqual(['choice_cards'])
    const companions = second[0]
    expect(companions?.kind === 'choice_cards' && companions.options.map(opt => opt.title)).toEqual([
      '天旋地转或站不稳',
      '耳痛或耳朵流脓流水',
      '近期感冒或鼻塞',
      '噪声、坐飞机或潜水后出现',
      '头部受过撞击',
    ])
    expect(companions?.kind === 'choice_cards' && companions.denyLabel).toBe('以上都没有（明确否认）')

    const third = widgetsOf(turnInput(message, { turnNumber: 3, askedWidgetKinds: ['timeline_pills', 'choice_cards'] }))
    expect(third.map(w => w.kind)).toEqual(['safety_confirm'])

    const done = buildSmartRuleAgentTurn(generalContext, turnInput(message, {
      turnNumber: 4,
      askedWidgetKinds: ['timeline_pills', 'choice_cards', 'safety_confirm'],
      allergyStatus: 'none-known',
    }))
    expect(done.action).toBe('complete')
    expect(done.assistantMessage).not.toContain('消化道')
  })

  it('全科快捷项「耳鸣 / 听力下降」直接进入耳部追问', () => {
    const widgets = widgetsOf(turnInput('就是这个', { selectedComplaints: ['ear_hearing'] }))
    expect(widgets.map(w => w.kind)).toEqual(['timeline_pills'])
  })

  it('头晕伴恶心走头晕分支，仅恶心或腹痛仍走腹部分支', () => {
    expect(widgetsOf(turnInput('头晕，还有点恶心想吐')).map(w => w.id)).toEqual(['neuro_redflags'])
    expect(widgetsOf(turnInput('天旋地转，恶心')).map(w => w.id)).toEqual(['neuro_redflags'])
    expect(widgetsOf(turnInput('恶心想吐两天了')).map(w => w.id)).toEqual(['abdomen_atlas'])
    expect(widgetsOf(turnInput('肚子痛')).map(w => w.id)).toEqual(['abdomen_atlas'])
  })
})

describe('预问诊耳部待补问清单', () => {
  const earFollowUpIds = ['ear-side', 'ear-tinnitus-character', 'ear-hearing-fluctuation', 'ear-ototoxic-meds', 'ear-history']

  it('耳部主诉未述侧别时列出全部耳部待补问项', () => {
    const artifacts = buildPrevisitArtifacts('self', {
      ...emptyVisualContent,
      selectedComplaints: ['ear_hearing'],
    }, generalContext)
    const ids = artifacts.pendingFollowUps.map(item => item.id)
    expect(ids).toEqual(expect.arrayContaining(earFollowUpIds))
    expect(ids).not.toContain('body-part')
  })

  it('患者已述侧别时不再列「哪只耳朵」', () => {
    const artifacts = buildPrevisitArtifacts('self', {
      ...emptyVisualContent,
      freeNote: '右耳嗡嗡响，听不清',
    }, generalContext)
    const ids = artifacts.pendingFollowUps.map(item => item.id)
    expect(ids).not.toContain('ear-side')
    expect(ids).toEqual(expect.arrayContaining(earFollowUpIds.filter(id => id !== 'ear-side')))
  })

  it('非耳部主诉不出现耳部待补问项', () => {
    const artifacts = buildPrevisitArtifacts('self', {
      ...emptyVisualContent,
      freeNote: '咳嗽三天',
    }, generalContext)
    expect(artifacts.pendingFollowUps.some(item => item.id.startsWith('ear-'))).toBe(false)
  })
})
