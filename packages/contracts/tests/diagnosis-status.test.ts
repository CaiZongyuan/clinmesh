import { describe, expect, it } from 'vitest'
import { diagnosisDraftEntrySchema, diagnosisStateSchema } from '../src/his.ts'
import { doctorPreparationSelectionSchema } from '../src/doctor-recommendations.ts'

const entry = { catalogItemId: 'diagnosis-synthetic', role: 'primary' as const }

describe('门诊诊断核实状态与历史合同', () => {
  it.each(['unconfirmed', 'provisional', 'confirmed', 'refuted'])('保留显式诊断状态 %s', verificationStatus => {
    expect(diagnosisDraftEntrySchema.parse({ ...entry, verificationStatus })).toEqual({ ...entry, verificationStatus })
    expect(doctorPreparationSelectionSchema.parse({ ...entry, kind: 'diagnosis', source: 'manual', verificationStatus }))
      .toMatchObject({ verificationStatus })
  })

  it('拒绝未知诊断状态', () => {
    expect(diagnosisDraftEntrySchema.safeParse({ ...entry, verificationStatus: 'maybe' }).success).toBe(false)
  })

  it('拒绝缺少明确状态的诊断与确认输入', () => {
    const selection = { ...entry, kind: 'diagnosis', source: 'manual' }
    expect(doctorPreparationSelectionSchema.safeParse(selection).success).toBe(false)
    expect(diagnosisDraftEntrySchema.safeParse(entry).success).toBe(false)
  })

  it('病例详情可保留各轮状态、备注和确认人员', () => {
    const history = ['provisional', 'confirmed'].map((verificationStatus, index) => ({
      id: `confirmation-${index + 1}`, provenanceId: `provenance-${index + 1}`, revisionNumber: index + 1,
      confirmedAt: '2026-12-10T09:00:00+08:00', confirmedByDisplay: '合成门诊医生',
      entries: [{ ...entry, verificationStatus, code: 'R50.9', display: '合成诊断', system: 'urn:synthetic:diagnosis',
        conditionId: `condition-${index + 1}`, conditionVersion: '1', note: `合成第${index + 1}轮备注` }],
    }))
    expect(diagnosisStateSchema.parse({ draftVersion: 4, confirmation: history[1], history })).toMatchObject({ history })
  })
})
