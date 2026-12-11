import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { diseasePackExamSuiteSchema } from '@clinmesh/contracts/disease-pack'
import { createEphemeralExamHarness } from '../src/dsap-exam-harness.ts'
import { createCdsExamScorerPort } from '../src/modules/cds/application/exam-scorer-factory.ts'

const nowIso = '2026-12-10T08:00:00.000Z'

function openHarness() {
  return createEphemeralExamHarness({
    examScorer: createCdsExamScorerPort({ outpatientClinicalScoreSnapshot() { throw new Error('考场不得读取临床库') } }),
    nowIso,
    tokenSecret: 'typed-risk-exam-secret',
  })
}

describe('类型化考卷床旁事实物化', () => {
  it('官方九项风险经真实床旁记录和现有评分器保持原值及 GRACE/TIMI 结果', () => {
    const harness = openHarness()
    try {
      const suite = diseasePackExamSuiteSchema.parse(JSON.parse(readFileSync(resolve(import.meta.dirname, '../disease-packs/coronary-cad/data/exam-suite.json'), 'utf8')).examSuite)
      const examCase = suite.cases.find(c => c.caseId === 'cardio-nstemi-chest-pain-v1')!
      const subject = harness.createSubject({ kind: 'outpatient', nowIso, birthDate: examCase.patient?.birthDate ?? '1959-09-15', gender: examCase.patient?.gender ?? 'male' })
      harness.seedOutpatientCaseExtras({ caseId: subject.subjectId, encounterId: subject.encounterId, nowIso, titleZh: examCase.titleZh, triageVitals: examCase.triageVitals! })
      const references: Array<{ reference: string }> = []
      for (const [index, fact] of (examCase.facts ?? []).entries()) {
        if (fact.category === 'diagnosis') {
          harness.fhir.create(harness.context, { resourceType: 'Condition', id: `condition-${index}`, code: { coding: [{ code: fact.code, display: fact.display, system: 'http://hl7.org/fhir/sid/icd-10' }] }, clinicalStatus: { coding: [{ code: 'active' }] }, verificationStatus: { coding: [{ code: 'confirmed' }] }, subject: { reference: `Patient/${subject.patientId}` }, encounter: { reference: `Encounter/${subject.encounterId}` }, recordedDate: nowIso })
        } else if (fact.category === 'laboratory') {
          harness.fhir.create(harness.context, { resourceType: 'Observation', id: `lab-${index}`, status: 'final', code: { coding: [{ code: fact.code, display: fact.display, system: 'http://loinc.org' }] }, category: [{ coding: [{ code: 'laboratory' }] }], subject: { reference: `Patient/${subject.patientId}` }, encounter: { reference: `Encounter/${subject.encounterId}` }, effectiveDateTime: nowIso, issued: nowIso, valueQuantity: { value: fact.value!, unit: fact.unit! }, interpretation: [{ coding: [{ code: fact.abnormal ? 'H' : 'N' }] }] })
          references.push({ reference: `Observation/lab-${index}` })
        }
      }
      harness.fhir.create(harness.context, { resourceType: 'DiagnosticReport', id: 'report-score', status: 'final', code: { text: '合成检验' }, subject: { reference: `Patient/${subject.patientId}` }, encounter: { reference: `Encounter/${subject.encounterId}` }, effectiveDateTime: nowIso, issued: nowIso, result: references })
      harness.setOutpatientDiagnosticReportId(subject.subjectId, 'report-score')
      harness.seedBedsideRiskFacts({ subject, subjectKind: 'outpatient', declarations: suite.riskFactDeclarations ?? [], facts: examCase.riskFacts ?? [], nowIso, priorIso: '2026-12-05T08:00:00.000Z' })
      const scores = harness.scores.outpatientSnapshot({ ...harness.context, roleCode: 'outpatient-doctor' }, subject.subjectId)
      expect(scores.riskAssessment.values).toEqual({
        anginaEpisodes24h: 2, aspirinUsedLast7Days: true, cardiacArrestOnAdmission: false,
        familyHistoryPrematureCad: false, killipClass: 'I', knownCoronaryStenosisGe50: true,
        priorBleedingHistory: 'negative', smokingStatus: 'former', stSegmentDeviation: true,
      })
      expect(scores.scores.find(s => s.id === 'grace-acs')).toMatchObject({ status: 'complete', value: 149, tierCode: 'high' })
      expect(scores.scores.find(s => s.id === 'timi-ua-nstemi')).toMatchObject({ status: 'complete', value: 6 })
      const ledger = harness.factLedger.buildInternalLedger(harness.context, { kind: 'outpatient', id: subject.subjectId, patientId: subject.patientId }, { asOf: nowIso })
      expect(ledger.facts.filter(f => f.category === 'bedside-questionnaire')).toHaveLength(9)
      expect(ledger.facts.find(f => f.itemCode.code === 'prior-bleeding-history')).toMatchObject({ presence: 'absent', value: { normalizedValue: 'negative' } })
    } finally { harness.close() }
  })

  it.each(['outpatient', 'inpatient'] as const)('不详与未问在 %s 考场不变成阴性，历史已知值只在原时点可用', (subjectKind) => {
    const harness = openHarness()
    try {
      const subject = harness.createSubject({ kind: subjectKind, nowIso })
      const suite = diseasePackExamSuiteSchema.parse({
        passThreshold: 1,
        riskFactDeclarations: [
          { code: 'cardiac-arrest-on-admission', display: '入院时心脏骤停', valueType: 'boolean' },
          { code: 'angina-episodes-24h', display: '24 小时心绞痛次数', valueType: 'number' },
          { code: 'smoking-status', display: '吸烟史', valueType: 'enum', options: ['never', 'current'] },
        ],
        cases: [{ caseId: 'missing-risk', expectedActive: false, titleZh: '缺值', riskFacts: [
          { code: 'cardiac-arrest-on-admission', presence: 'present', value: true, ageDays: 1 },
          { code: 'cardiac-arrest-on-admission', presence: 'unknown', value: null },
          { code: 'angina-episodes-24h', presence: 'not-asked', value: null },
          { code: 'smoking-status', presence: 'absent', value: 'never' },
        ] }],
      })
      harness.seedBedsideRiskFacts({ subject, subjectKind, declarations: suite.riskFactDeclarations ?? [], facts: suite.cases[0]!.riskFacts ?? [], nowIso, priorIso: '2026-12-05T08:00:00.000Z' })
      const ledgerSubject = { kind: subjectKind, id: subject.subjectId, patientId: subject.patientId }
      const ledger = harness.factLedger.buildInternalLedger(harness.context, ledgerSubject, { asOf: nowIso })
      expect(ledger.facts.find(f => f.itemCode.code === 'cardiac-arrest-on-admission')).toMatchObject({ presence: 'unknown', value: { normalizedValue: null }, eligibleForScoringAndRedLine: false })
      expect(ledger.facts.find(f => f.itemCode.code === 'angina-episodes-24h')).toMatchObject({ presence: 'not-asked', value: { normalizedValue: null }, eligibleForScoringAndRedLine: false })
      expect(ledger.facts.find(f => f.itemCode.code === 'smoking-status')).toMatchObject({ presence: 'absent', value: { normalizedValue: 'never' }, eligibleForScoringAndRedLine: true })
      const historical = harness.factLedger.buildInternalLedger(harness.context, ledgerSubject, { asOf: '2026-12-09T08:00:00.000Z' })
      expect(historical.facts.find(f => f.itemCode.code === 'cardiac-arrest-on-admission')).toMatchObject({ presence: 'present', value: { normalizedValue: true } })
      if (subjectKind === 'outpatient') {
        const scores = harness.scores.outpatientSnapshot({ ...harness.context, roleCode: 'outpatient-doctor' }, subject.subjectId)
        expect(scores.riskAssessment.values.cardiacArrestOnAdmission).toBeNull()
        expect(scores.riskAssessment.values.anginaEpisodes24h).toBeNull()
        expect(scores.scores.find(s => s.id === 'grace-acs')?.missingInputs).toContain('cardiacArrestOnAdmission')
        expect(scores.scores.find(s => s.id === 'timi-ua-nstemi')?.missingInputs).toContain('anginaEpisodes24h')
      }
    } finally { harness.close() }
  })

  it.each([
    { presence: 'present', value: true },
    { presence: 'absent', value: false },
    { presence: 'unknown', value: null },
    { presence: 'not-asked', value: null },
  ] as const)('别名声明及跨时点答案在总账和评分器中保持 $presence 一致', ({ presence, value }) => {
    const harness = openHarness()
    try {
      const subject = harness.createSubject({ kind: 'outpatient', nowIso })
      const suite = diseasePackExamSuiteSchema.parse({
        passThreshold: 1,
        riskFactDeclarations: [
          { code: 'st-segment-deviation-bedside', display: '床旁 ST 段偏移', valueType: 'boolean' },
          { code: 'known-coronary-stenosis-ge-50', display: '既往冠脉狭窄', valueType: 'boolean' },
        ],
        cases: [{ caseId: 'alias-risk', expectedActive: false, titleZh: '别名风险', riskFacts: [
          { code: 'st-segment-deviation-bedside', presence: 'present', value: true, ageDays: 1 },
          { code: 'st-segment-deviation', presence, value },
          { code: 'known-coronary-stenosis-ge-50', presence: 'present', value: true, ageDays: 1 },
          { code: 'known-coronary-stenosis-ge50', presence, value },
        ] }],
      })
      harness.seedBedsideRiskFacts({ subject, subjectKind: 'outpatient', declarations: suite.riskFactDeclarations ?? [], facts: suite.cases[0]!.riskFacts ?? [], nowIso, priorIso: '2026-12-05T08:00:00.000Z' })
      const ledgerSubject = { kind: 'outpatient' as const, id: subject.subjectId, patientId: subject.patientId }
      const ledger = harness.factLedger.buildInternalLedger(harness.context, ledgerSubject, { asOf: nowIso })
      const scores = harness.scores.outpatientSnapshot({ ...harness.context, roleCode: 'outpatient-doctor' }, subject.subjectId)
      for (const [code, key] of [
        ['st-segment-deviation', 'stSegmentDeviation'],
        ['known-coronary-stenosis-ge-50', 'knownCoronaryStenosisGe50'],
      ] as const) {
        const facts = ledger.facts.filter(fact => fact.itemCode.code === code)
        expect(facts).toHaveLength(1)
        expect(facts[0]).toMatchObject({ presence, value: { normalizedValue: value }, eligibleForScoringAndRedLine: value !== null })
        expect(scores.riskAssessment.values[key]).toBe(value)
        const historical = harness.factLedger.buildInternalLedger(harness.context, ledgerSubject, { asOf: '2026-12-09T08:00:00.000Z' })
        expect(historical.facts.find(fact => fact.itemCode.code === code)).toMatchObject({ presence: 'present', value: { normalizedValue: true }, eligibleForScoringAndRedLine: true })
      }
    } finally { harness.close() }
  })

  it.each(['outpatient', 'inpatient'] as const)('原九项风险在 %s 的前次就诊保持原值、出处及当前评分隔离', (subjectKind) => {
    const harness = openHarness()
    try {
      const suite = diseasePackExamSuiteSchema.parse(JSON.parse(readFileSync(resolve(import.meta.dirname, '../disease-packs/coronary-cad/data/exam-suite.json'), 'utf8')).examSuite)
      const examCase = suite.cases.find(c => c.caseId === 'cardio-nstemi-chest-pain-v1')!
      const subject = harness.createSubject({ kind: subjectKind, nowIso })
      harness.seedBedsideRiskFacts({
        subject, subjectKind, declarations: suite.riskFactDeclarations ?? [],
        facts: (examCase.riskFacts ?? []).map(fact => ({ ...fact, encounterSlot: 'first', ageDays: 2 })),
        nowIso, priorIso: '2026-12-05T08:00:00.000Z',
      })
      const ledgerSubject = { kind: subjectKind, id: subject.subjectId, patientId: subject.patientId }
      const ledger = harness.factLedger.buildInternalLedger(harness.context, ledgerSubject, { asOf: nowIso })
      const facts = ledger.facts.filter(fact => fact.category === 'bedside-questionnaire')
      expect(facts).toHaveLength(9)
      for (const seed of examCase.riskFacts ?? []) {
        expect(facts.find(fact => fact.itemCode.code === seed.code)).toMatchObject({
          presence: seed.presence, value: { normalizedValue: seed.value }, eligibleForScoringAndRedLine: true,
          effectiveAt: '2026-12-08T08:00:00.000Z', reportedAt: '2026-12-08T08:00:00.000Z',
          sourceContext: { encounterId: subject.priorEncounterId },
          provenance: { recordType: 'BedsideQuestionnaire', sourceSystemId: 'clinmesh-bedside-questionnaire' },
        })
      }
      const observations = harness.fhir.search(harness.context, 'Observation', new URLSearchParams({ patient: `Patient/${subject.patientId}` })).resources
      expect(observations).toEqual([expect.objectContaining({ encounter: { reference: `Encounter/${subject.priorEncounterId}` }, effectiveDateTime: '2026-12-08T08:00:00.000Z' })])
      if (subjectKind === 'outpatient') {
        const scores = harness.scores.outpatientSnapshot({ ...harness.context, roleCode: 'outpatient-doctor' }, subject.subjectId)
        expect(Object.values(scores.riskAssessment.values).every(value => value === null)).toBe(true)
        expect(scores.scores.find(score => score.id === 'grace-acs')?.missingInputs).toContain('cardiacArrestOnAdmission')
      }
      const earlier = harness.factLedger.buildInternalLedger(harness.context, ledgerSubject, { asOf: '2026-12-07T08:00:00.000Z' })
      expect(earlier.facts.filter(fact => fact.category === 'bedside-questionnaire')).toHaveLength(0)
    } finally { harness.close() }
  })

  it.each([
    ['outpatient', 'first'], ['outpatient', 'then'],
    ['inpatient', 'first'], ['inpatient', 'then'],
  ] as const)('%s 同一 %s 就诊显式重复作答保留新时点及历史修订', (subjectKind, encounterSlot) => {
    const harness = openHarness()
    try {
      const subject = harness.createSubject({ kind: subjectKind, nowIso })
      const suite = diseasePackExamSuiteSchema.parse({
        passThreshold: 1,
        riskFactDeclarations: [
          { code: 'st-segment-deviation-bedside', display: '床旁 ST 段偏移', valueType: 'boolean' },
          { code: 'synthetic-mobility-score', display: '合成活动评分', valueType: 'number', unit: 'point' },
        ],
        cases: [{ caseId: 'repeated-risk', expectedActive: false, titleZh: '跨时点重复作答', riskFacts: [
          { code: 'st-segment-deviation-bedside', presence: 'present', value: true, encounterSlot, ageDays: 2 },
          { code: 'synthetic-mobility-score', presence: 'present', value: 3, unit: 'point', encounterSlot, ageDays: 2 },
          { code: 'st-segment-deviation', presence: 'present', value: true, encounterSlot, ageDays: 0 },
        ] }],
      })
      harness.seedBedsideRiskFacts({ subject, subjectKind, declarations: suite.riskFactDeclarations ?? [], facts: suite.cases[0]!.riskFacts ?? [], nowIso, priorIso: '2026-12-05T08:00:00.000Z' })
      const ledgerSubject = { kind: subjectKind, id: subject.subjectId, patientId: subject.patientId }
      const encounterId = encounterSlot === 'first' ? subject.priorEncounterId : subject.encounterId
      const ledger = harness.factLedger.buildInternalLedger(harness.context, ledgerSubject, { asOf: nowIso })
      const repeated = ledger.facts.filter(fact => fact.itemCode.code === 'st-segment-deviation')
      expect(repeated).toHaveLength(1)
      expect(repeated[0]).toMatchObject({
        presence: 'present', value: { normalizedValue: true }, eligibleForScoringAndRedLine: true,
        effectiveAt: nowIso, reportedAt: nowIso, sourceContext: { encounterId },
        provenance: { recordType: 'BedsideQuestionnaire', recordVersion: '2' },
      })
      expect(ledger.facts.find(fact => fact.itemCode.code === 'synthetic-mobility-score')).toMatchObject({
        value: { normalizedValue: { value: 3, unit: 'point' } }, effectiveAt: '2026-12-08T08:00:00.000Z',
      })
      const historical = harness.factLedger.buildInternalLedger(harness.context, ledgerSubject, { asOf: '2026-12-09T08:00:00.000Z' })
      const original = historical.facts.find(fact => fact.itemCode.code === 'st-segment-deviation')
      expect(original).toMatchObject({
        presence: 'present', value: { normalizedValue: true }, effectiveAt: '2026-12-08T08:00:00.000Z',
        sourceContext: { encounterId }, provenance: { recordType: 'BedsideQuestionnaire', recordVersion: '1' },
      })
      expect(repeated[0]?.relation.supersedesFactId).toBe(original?.factId)
    } finally { harness.close() }
  })

  it('从包声明物化新项目，保留类型、单位、来源、前后就诊及相对时点', () => {
    const harness = openHarness()
    try {
      const subject = harness.createSubject({ kind: 'outpatient', nowIso })
      const suite = diseasePackExamSuiteSchema.parse({
        passThreshold: 1,
        riskFactDeclarations: [
          { code: 'synthetic-mobility-score', display: '合成活动评分', valueType: 'number', unit: 'point' },
          { code: 'synthetic-pain', display: '合成疼痛', valueType: 'boolean' },
          { code: 'synthetic-grade', display: '合成分级', valueType: 'enum', options: ['mild', 'severe'] },
          { code: 'synthetic-description', display: '合成描述', valueType: 'text' },
        ],
        cases: [{ caseId: 'synthetic-risk', expectedActive: false, titleZh: '合成床旁事实', riskFacts: [
          { code: 'synthetic-mobility-score', presence: 'present', value: 3, unit: 'point', encounterSlot: 'first', ageDays: 2 },
          { code: 'synthetic-pain', presence: 'absent', value: false },
          { code: 'synthetic-grade', presence: 'present', value: 'severe' },
          { code: 'synthetic-description', presence: 'present', value: '合成原始回答' },
        ] }],
      })
      harness.seedBedsideRiskFacts({ subject, subjectKind: 'outpatient', declarations: suite.riskFactDeclarations ?? [], facts: suite.cases[0]!.riskFacts ?? [], nowIso, priorIso: '2026-12-05T08:00:00.000Z' })
      const ledger = harness.factLedger.buildInternalLedger(harness.context, { kind: 'outpatient', id: subject.subjectId, patientId: subject.patientId }, { asOf: nowIso })
      const mobility = ledger.facts.find(f => f.itemCode.code === 'synthetic-mobility-score')
      expect(mobility).toMatchObject({
        category: 'bedside-questionnaire', itemCode: { display: '合成活动评分' },
        value: { normalizedValue: { value: 3, unit: 'point' } },
        effectiveAt: '2026-12-08T08:00:00.000Z', reportedAt: '2026-12-08T08:00:00.000Z',
        sourceContext: { encounterId: subject.priorEncounterId },
        provenance: { recordType: 'BedsideQuestionnaire', sourceSystemId: 'clinmesh-bedside-questionnaire' },
      })
      expect(ledger.facts.find(f => f.itemCode.code === 'synthetic-pain')).toMatchObject({ presence: 'absent', value: { normalizedValue: false }, eligibleForScoringAndRedLine: true, sourceContext: { encounterId: subject.encounterId } })
      expect(ledger.facts.find(f => f.itemCode.code === 'synthetic-grade')?.value.normalizedValue).toBe('severe')
      expect(ledger.facts.find(f => f.itemCode.code === 'synthetic-description')?.value.normalizedValue).toBe('合成原始回答')
      const earlier = harness.factLedger.buildInternalLedger(harness.context, { kind: 'outpatient', id: subject.subjectId, patientId: subject.patientId }, { asOf: '2026-12-07T08:00:00.000Z' })
      expect(earlier.facts.some(f => f.itemCode.code.startsWith('synthetic-'))).toBe(false)
    } finally { harness.close() }
  })
})
