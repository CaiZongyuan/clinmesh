import { describe, expect, it } from 'vitest'
import {
  consultationCluesRecordInputSchema,
  diseasePackPreloadDismissInputSchema,
} from '../src/consultation-clues.ts'

describe('问诊线索提交与候选忽略合同', () => {
  it('允许记录零线索的处理水印，不接受调用方指定病例来源或正式诊断状态', () => {
    const input = { caseId: 'case-visible', throughSequence: 3, clues: [] }
    expect(consultationCluesRecordInputSchema.parse(input)).toEqual(input)
    expect(consultationCluesRecordInputSchema.safeParse({ ...input, throughSequence: 0 }).success).toBe(false)
    expect(consultationCluesRecordInputSchema.safeParse({ ...input, patientId: 'another-patient' }).success).toBe(false)
    expect(consultationCluesRecordInputSchema.safeParse({ ...input, activationStatus: 'active' }).success).toBe(false)
  })

  it('忽略绑定当前线索版本和候选证据版本，不接受人工启用覆写', () => {
    const input = { caseId: 'case-visible', packId: 'pack-visible', expectedVersion: 2, sourceRevision: 3 }
    expect(diseasePackPreloadDismissInputSchema.parse(input)).toEqual(input)
    expect(diseasePackPreloadDismissInputSchema.safeParse({ ...input, expectedVersion: undefined }).success).toBe(false)
    expect(diseasePackPreloadDismissInputSchema.safeParse({ ...input, overrideMode: 'enabled' }).success).toBe(false)
  })
})
