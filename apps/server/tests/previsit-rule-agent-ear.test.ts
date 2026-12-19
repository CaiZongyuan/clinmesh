import {
  previsitAssistInputSchema,
  type PrevisitAgentFinding,
  type PrevisitWidgetKind,
} from '@clinmesh/contracts/patient-channel'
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
    agentFindings: PrevisitAgentFinding[]
    duration: string
    preVisitMedication: string
    chronicStatus: 'none' | 'unanswered'
    allergyStatus: 'none-known' | 'unanswered'
    transcript: Array<{ role: 'assistant' | 'user'; text: string }>
  }> = {},
): PrevisitAgentTurnInput {
  return previsitAssistInputSchema.parse({
    mode: 'turn',
    respondent: 'self',
    turnNumber: overrides.turnNumber ?? 1,
    selectedComplaints: overrides.selectedComplaints ?? [],
    askedWidgetKinds: overrides.askedWidgetKinds ?? [],
    agentFindings: overrides.agentFindings ?? [],
    duration: overrides.duration,
    preVisitMedication: overrides.preVisitMedication,
    chronicStatus: overrides.chronicStatus ?? 'unanswered',
    allergyStatus: overrides.allergyStatus ?? 'unanswered',
    transcript: overrides.transcript ?? [],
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
  it('耳鸣听力下降伴恶心依次用轻量直发追问起病与病程、声音性质、伴随与睡眠情绪、诊前用药、慢病及过敏，全程不出腹部图', () => {
    const message = '左耳突然听不清、耳鸣，有点恶心'

    const first = widgetsOf(turnInput(message))
    expect(first.map(w => w.id)).toEqual(['ear_onset_duration'])
    const onset = first[0]
    expect(onset?.kind === 'choice_cards' && !onset.multi && onset.layout === 'capsules').toBe(true)
    expect(onset?.kind === 'choice_cards' && onset.options.length).toBeLessThanOrEqual(4)

    const second = widgetsOf(turnInput(message, {
      turnNumber: 2,
      duration: '2 ~ 3 天',
      agentFindings: [{ label: '起病方式', value: '突然出现（一觉醒来或某一刻）' }],
    }))
    expect(second.map(w => w.id)).toEqual(['ear_character'])

    const third = buildSmartRuleAgentTurn(generalContext, turnInput(message, {
      turnNumber: 3,
      duration: '2 ~ 3 天',
      agentFindings: [
        { label: '起病方式', value: '突然出现（一觉醒来或某一刻）' },
        { label: '耳部症状性质', value: '持续嗡嗡声或蝉鸣声' },
      ],
    }))
    expect(third.assistantMessage).toContain('天旋地转')
    expect(third.widgets?.[0]).toMatchObject({ deniedSummary: '眩晕或站不稳、耳痛流脓、近期感冒鼻塞' })
    const companions = third.widgets?.[0]
    expect(companions?.id).toBe('ear_companions')
    expect(companions?.kind === 'choice_cards' && companions.denyLabel).toBe('都没有')

    const fourth = widgetsOf(turnInput(message, {
      turnNumber: 4,
      duration: '2 ~ 3 天',
      agentFindings: [
        { label: '起病方式', value: '突然出现（一觉醒来或某一刻）' },
        { label: '耳部症状性质', value: '持续嗡嗡声或蝉鸣声' },
        { label: '耳部伴随', value: '近期有感冒或鼻塞症状' },
      ],
    }))
    expect(fourth.map(w => w.id)).toEqual(['tail_pre_med'])

    const fifth = widgetsOf(turnInput(message, {
      turnNumber: 5,
      duration: '2 ~ 3 天',
      agentFindings: [
        { label: '起病方式', value: '突然出现（一觉醒来或某一刻）' },
        { label: '耳部症状性质', value: '持续嗡嗡声或蝉鸣声' },
        { label: '耳部伴随', value: '近期有感冒或鼻塞症状' },
        { label: '诊前与耳病史', value: '未用相关药物，无明确既往耳病史' },
      ],
      preVisitMedication: '未自行服药',
    }))
    expect(fifth.map(w => w.id)).toEqual(['tail_chronic'])

    const sixth = widgetsOf(turnInput(message, {
      turnNumber: 6,
      duration: '2 ~ 3 天',
      agentFindings: [
        { label: '起病方式', value: '突然出现（一觉醒来或某一刻）' },
        { label: '耳部症状性质', value: '持续嗡嗡声或蝉鸣声' },
        { label: '耳部伴随', value: '近期有感冒或鼻塞症状' },
        { label: '诊前与耳病史', value: '未用相关药物，无明确既往耳病史' },
      ],
      preVisitMedication: '未自行服药',
      chronicStatus: 'none',
    }))
    expect(sixth.map(w => w.id)).toEqual(['tail_allergy'])

    const done = buildSmartRuleAgentTurn(generalContext, turnInput(message, {
      turnNumber: 7,
      duration: '2 ~ 3 天',
      agentFindings: [
        { label: '起病方式', value: '突然出现（一觉醒来或某一刻）' },
        { label: '耳部症状性质', value: '持续嗡嗡声或蝉鸣声' },
        { label: '耳部伴随', value: '近期有感冒或鼻塞症状' },
        { label: '诊前与耳病史', value: '未用相关药物，无明确既往耳病史' },
      ],
      preVisitMedication: '未自行服药',
      chronicStatus: 'none',
      allergyStatus: 'none-known',
    }))
    expect(done.action).toBe('complete')
    expect(done.assistantMessage).not.toContain('消化道')
  })

  it('全科快捷项「耳鸣 / 听力下降」未报侧别时先问患耳侧别', () => {
    const widgets = widgetsOf(turnInput('耳鸣 / 听力下降', { selectedComplaints: ['ear_hearing'] }))
    expect(widgets.map(w => w.id)).toEqual(['ear_side'])
  })

  it('头晕伴恶心走头晕分支，仅恶心或腹痛仍走腹部分支', () => {
    expect(widgetsOf(turnInput('头晕，还有点恶心想吐')).map(w => w.id)).toEqual(['neuro_character'])
    expect(widgetsOf(turnInput('天旋地转，恶心')).map(w => w.id)).toEqual(['neuro_character'])
    expect(widgetsOf(turnInput('恶心想吐两天了')).map(w => w.id)).toEqual(['abdomen_loc'])
    expect(widgetsOf(turnInput('肚子痛')).map(w => w.id)).toEqual(['abdomen_loc'])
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

  it('同一患耳在专项记录和动态选择只展示一次，也不重复追问', () => {
    const result = buildPrevisitArtifacts('self', {
      ...emptyVisualContent,
      selectedComplaints: ['ear_hearing'],
      agentFindings: [{ label: '专病核对', value: '右耳' }],
      dynamicFollowUpAnswers: [{ id: 'right', label: '右耳' }],
    }, generalContext)
    expect(result.pendingFollowUps.map(item => item.id)).not.toContain('ear-side')
    expect(result.summary.match(/右耳/gu)).toHaveLength(1)
  })

  it('患者已述侧别或结构化选中左耳时不再列「哪只耳朵」', () => {
    const artifactsFromText = buildPrevisitArtifacts('self', {
      ...emptyVisualContent,
      freeNote: '右耳嗡嗡响，听不清',
    }, generalContext)
    expect(artifactsFromText.pendingFollowUps.map(item => item.id)).not.toContain('ear-side')
    expect(artifactsFromText.pendingFollowUps.map(item => item.id)).toEqual(
      expect.arrayContaining(earFollowUpIds.filter(id => id !== 'ear-side')),
    )

    const artifactsFromChoice = buildPrevisitArtifacts('self', {
      ...emptyVisualContent,
      selectedComplaints: ['ear_hearing'],
      agentFindings: [{ label: '患耳侧别', value: '左耳' }],
    }, generalContext)
    expect(artifactsFromChoice.pendingFollowUps.map(item => item.id)).not.toContain('ear-side')
  })

  it('非耳部主诉不出现耳部待补问项', () => {
    const artifacts = buildPrevisitArtifacts('self', {
      ...emptyVisualContent,
      freeNote: '咳嗽三天',
    }, generalContext)
    expect(artifacts.pendingFollowUps.some(item => item.id.startsWith('ear-'))).toBe(false)
  })
})
