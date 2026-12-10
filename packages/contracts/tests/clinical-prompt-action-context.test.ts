import { describe, expect, it } from 'vitest'
import { clinicalPromptReadQuerySchema, clinicalPromptTimingSchema } from '../src/clinical-prompt-cards.ts'
import { CLINICAL_PROMPT_ACTIONS } from '../src/clinical-prompt-context.ts'
import { getHisOperation } from '../src/his-operations.ts'
import { diseasePackClinicalSectionSchema, diseasePackSchema } from '../src/disease-pack.ts'

const actionContext = { actionId: 'inpatient.pci-selection.confirm', contextKey: 'pci-plan' }

describe('声明式专科动作上下文', () => {
  it('平台上下文仅引用操作目录中已有的业务动作', () => {
    for (const actionId of Object.keys(CLINICAL_PROMPT_ACTIONS)) {
      expect(getHisOperation(actionId).mode).toBe('command')
      expect(getHisOperation(actionId).risk).toBe('high-risk-write')
    }
  })

  it('接受已登记动作与包上下文，拒绝专科生命周期、未登记动作、额外能力及不成对的上下文', () => {
    expect(clinicalPromptReadQuerySchema.safeParse({ timing: 'action', actionContext }).success).toBe(true)
    expect(clinicalPromptTimingSchema.safeParse('pci-plan').success).toBe(false)
    for (const input of [
      { timing: 'action' },
      { timing: 'encounter-open', actionContext },
      { timing: 'action', actionContext: { ...actionContext, actionId: 'arbitrary.write' } },
      { timing: 'action', actionContext: { ...actionContext, path: '/arbitrary' } },
    ]) expect(clinicalPromptReadQuerySchema.safeParse(input).success).toBe(false)
    expect(diseasePackClinicalSectionSchema.safeParse({ actionContexts: [actionContext] }).success).toBe(true)
    expect(diseasePackClinicalSectionSchema.safeParse({ actionContexts: [{ ...actionContext, method: 'POST' }] }).success).toBe(false)
    expect(diseasePackClinicalSectionSchema.safeParse({ actionContexts: [{ ...actionContext, actionId: 'arbitrary.write' }] }).success).toBe(false)
  })

  it('风险标签只能引用同包已声明的精确动作上下文', () => {
    const pack = {
      manifest: { formatVersion: 2, publisher: 'synthetic', signingKeyId: null, platformVersionRange: '>=0.1.0', id: 'synthetic-action', version: '1', specialty: 'synthetic', titleZh: '合成动作', titleEn: 'Synthetic Action', packType: 'recognition', status: 'draft', supportedTasks: ['synthetic'] },
      triggers: [{ id: 'synthetic-trigger', condition: { kind: 'fact', itemCodes: ['SYN-ACTION'], presence: 'present' } }],
      examSuite: { cases: [{ caseId: 'synthetic', expectedActive: true, titleZh: '合成' }], passThreshold: 1 },
      recognitionCard: { id: 'synthetic', titleZh: '合成', summaryZh: '合成', escalationGuidanceZh: '合成' },
      toolPolicy: { allowedTools: [] },
      actionContexts: [actionContext],
      riskTags: [{ id: 'synthetic-risk', labelZh: '合成风险', severity: 'warning', condition: { kind: 'fact', itemCodes: ['SYN-ACTION'], presence: 'present' }, timing: 'action', actionContext }],
    }
    expect(diseasePackSchema.safeParse(pack).success).toBe(true)
    expect(diseasePackSchema.safeParse({ ...pack, riskTags: [{ ...pack.riskTags[0], actionContext: { ...actionContext, contextKey: 'undeclared' } }] }).success).toBe(false)
  })
})
