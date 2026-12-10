import { describe, expect, it } from 'vitest'
import { bedsideQuestionnaireSnapshotSchema, bedsideQuestionnaireValueInputSchema } from '../src/clinical-scores.ts'

describe('床旁不详答案合同', () => {
  it('兼容旧持久数组并校验可信写入元数据，外部答案不能伪造来源顺序', () => {
    const answers = [{ code: 'smoking-status', presence: 'unknown' }]
    expect(bedsideQuestionnaireSnapshotSchema.parse(answers)).toEqual({ answers })
    const snapshot = { answers, changedCodes: ['smoking-status'], riskObservationId: 'risk-observation', riskWritten: true }
    expect(bedsideQuestionnaireSnapshotSchema.parse(snapshot)).toEqual(snapshot)
    expect(bedsideQuestionnaireSnapshotSchema.safeParse({ ...snapshot, riskWritten: 'true' }).success).toBe(false)
    expect(bedsideQuestionnaireValueInputSchema.safeParse({ ...answers[0], riskObservationId: 'forged-source' }).success).toBe(false)
  })

  it('接受无答案的不详，拒绝不详与任何非空答案并存，保留旧空值和零值', () => {
    expect(bedsideQuestionnaireValueInputSchema.parse({ code: 'smoking-status', presence: 'unknown' }))
      .toEqual({ code: 'smoking-status', presence: 'unknown' })
    for (const answer of [{ booleanValue: false }, { numberValue: 0 }, { textValue: '记不清' }]) {
      expect(bedsideQuestionnaireValueInputSchema.safeParse({ code: 'test', presence: 'unknown', ...answer }).success).toBe(false)
    }
    expect(bedsideQuestionnaireValueInputSchema.parse({ code: 'test', numberValue: null }).numberValue).toBeNull()
    expect(bedsideQuestionnaireValueInputSchema.parse({ code: 'test', numberValue: 0 }).numberValue).toBe(0)
  })
})
