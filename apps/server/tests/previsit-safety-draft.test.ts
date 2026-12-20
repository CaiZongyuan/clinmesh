import { describe, expect, it } from 'vitest'
import { previsitAssistInputSchema, previsitVisualContentSchema } from '@clinmesh/contracts/patient-channel'
import { buildPrevisitArtifacts } from '../src/modules/outpatient/domain/previsit.ts'
import { preparePrevisitTurn, tracePrevisitTurn } from '../src/modules/outpatient/domain/previsit-skills.ts'
import { applySafetyDraft } from '../src/modules/outpatient/domain/previsit-safety-draft.ts'

const context = {
  departmentId: 'ent', departmentNameZh: '耳科', departmentNameEn: 'ENT',
  visitKind: 'initial', ageBand: 'adult', sex: 'female',
} as const

function turn(latestUserMessage: string) {
  const input = previsitAssistInputSchema.parse({ mode: 'turn', respondent: 'self', latestUserMessage, turnNumber: 2 })
  if (input.mode !== 'turn') throw new Error('Expected turn')
  return input
}

function reply(assistantMessage: string, answer: string) {
  const first = turn('耳鸣')
  const previous = tracePrevisitTurn(preparePrevisitTurn(context, first), first, {
    mode: 'turn', source: 'llm', action: 'ask', assistantMessage, redFlags: [],
  }, []).patientState
  const input = turn(answer)
  const { state } = preparePrevisitTurn(context, input, undefined, previous)
  return applySafetyDraft({ mode: 'turn', source: 'rules', action: 'complete', redFlags: [] }, state, previous, input).factPatch?.safety
}

describe('患者确认前的安全项草稿', () => {
  it('明确回答同步至医生待核实病史，已回答的类别不再提示未作答', () => {
    const content = previsitVisualContentSchema.parse({
      kind: 'visual-v1', freeNote: '耳鸣',
      ...reply('您有药物过敏吗？', '没有'),
      ...reply('您有慢性病吗？', '高血压'),
      ...reply('您来之前吃过药吗？', '吃了阿司匹林'),
    })
    const result = buildPrevisitArtifacts('self', content, context)
    expect(result.clinicalDraft.allergyHistory).toContain('无已知药物过敏')
    expect(result.clinicalDraft.priorMedicalHistory).toContain('高血压')
    expect(result.clinicalDraft.priorMedicalHistory).toContain('阿司匹林')
    expect(result.pendingFollowUps.map(f => f.id)).not.toContain('allergy-history')
    expect(result.pendingFollowUps.map(f => f.id)).not.toContain('chronic-meds')
  })

  it('直接回答药物过敏时仅写入过敏原，慢病和用药明确否认可同步', () => {
    expect(reply('您有药物过敏吗？', '我对青霉素过敏')).toEqual({ allergyStatus: 'reported', selectedAllergies: ['青霉素'] })
    expect(reply('您有慢性病吗？', '不是')).toEqual({ chronicStatus: 'none', selectedChronic: [] })
    expect(reply('您来之前吃过药吗？', '没有')).toEqual({ preVisitMedication: '未自行用药' })
  })

  it.each([
    ['您对青霉素过敏吗？', '没有'], ['有过敏史吗？', '没有青霉素过敏'],
    ['有高血压吗？', '没有'], ['有慢性病吗？', '没有高血压'], ['来之前吃过阿司匹林吗？', '没有'],
    ['有药物过敏吗？', '不确定'], ['有慢性病吗？', '记不清'], ['您来之前吃过药吗？', '不确定'],
  ])('%s 回复「%s」不能变成整类否认', (message, answer) => {
    expect(reply(message, answer)).toBeUndefined()
  })
})
