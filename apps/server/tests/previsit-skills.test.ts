import { describe, expect, it } from 'vitest'
import { previsitAssistInputSchema } from '@clinmesh/contracts/patient-channel'
import { preparePrevisitTurn } from '../src/modules/outpatient/domain/previsit-skills.ts'
import { buildLlmAgentTurnResponse } from '../src/modules/outpatient/domain/previsit-agent.ts'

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
    expect(plan.pending).toContain('慢性病史')
    expect(plan.prompt).not.toContain('imageExcerpts')
    expect(plan.prompt).not.toContain('合成主诉标记')
    expect(plan.reads).toContain('get_missing_fields')
  })

  it('复诊与附件按需加入，图片摘录只在当轮载荷内', () => {
    const plan = preparePrevisitTurn({ ...context, visitKind: 'revisit' }, input({ imageExcerpts: ['合成报告标记'] }))
    expect(plan.skills).toContain('revisit-intake')
    expect(plan.skills).toContain('attachment-review')
    expect(plan.prompt).toContain('imageExcerpts')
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
