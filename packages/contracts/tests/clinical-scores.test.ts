import { describe, expect, it } from 'vitest'
import { bedsideQuestionnaireValueInputSchema } from '../src/clinical-scores.ts'

describe('床旁不详答案合同', () => {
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
