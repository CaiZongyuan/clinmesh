import { describe, expect, it } from 'vitest'
import type { ClinicalFact, ClinicalFactSubjectKind } from '@clinmesh/contracts/clinical-fact-ledger'
import { isReportedRiskInSubjectScope } from './clinical-score-input-rules.ts'

type RiskFact = Pick<ClinicalFact, 'category' | 'itemCode' | 'provenance'>
function reportedRisk(code: string, subjectKind: ClinicalFactSubjectKind, subjectId: string): RiskFact {
  return {
    category: 'bedside-questionnaire', itemCode: { code, system: 'test', display: code },
    provenance: { recordType: 'ClinicalReportedFact', recordId: 'Previsit/synthetic', recordVersion: '1', sourceSystemId: 'clinmesh-previsit-intake',
      reportedFact: { subjectKind, subjectId, sourceItemKey: code, registeredByActorId: 'synthetic-publisher', registeredAt: '2026-08-24T00:00:00.000Z' } },
  }
}

describe('自报评分输入主体范围', () => {
  it.each([
    'angina-episodes-24h', 'aspirin-used-last-7-days', 'cardiac-arrest-on-admission',
    'killip-class', 'st-segment-deviation', 'st-segment-deviation-bedside',
  ])('%s 仅用于同类型同编号的当前就诊主体', code => {
    for (const kind of ['outpatient', 'inpatient'] as const) {
      const subject = { kind, id: 'current' }
      expect(isReportedRiskInSubjectScope(reportedRisk(code, kind, 'current'), subject)).toBe(true)
      expect(isReportedRiskInSubjectScope(reportedRisk(code, kind, 'previous'), subject)).toBe(false)
      for (const other of ['outpatient', 'inpatient', 'patient', 'care-plan', 'diagnostic-closure'] as const) {
        if (other !== kind) expect(isReportedRiskInSubjectScope(reportedRisk(code, other, 'current'), subject)).toBe(false)
      }
      const { reportedFact: _reportedFact, ...provenance } = reportedRisk(code, kind, 'current').provenance
      expect(isReportedRiskInSubjectScope({ ...reportedRisk(code, kind, 'current'), provenance }, subject)).toBe(false)
      expect(isReportedRiskInSubjectScope(reportedRisk(code, kind, 'current'), undefined)).toBe(false)
    }
  })

  it.each([
    'smoking-status', 'family-history-premature-cad', 'prior-bleeding-history',
    'known-coronary-stenosis-ge-50', 'known-coronary-stenosis-ge50',
  ])('%s 继续使用患者全量总账中的风险史', code => {
    for (const kind of ['outpatient', 'inpatient', 'patient', 'care-plan', 'diagnostic-closure'] as const) {
      expect(isReportedRiskInSubjectScope(reportedRisk(code, kind, 'previous'), { kind: 'outpatient', id: 'current' })).toBe(true)
      expect(isReportedRiskInSubjectScope(reportedRisk(code, kind, 'previous'), undefined)).toBe(true)
    }
  })
})
