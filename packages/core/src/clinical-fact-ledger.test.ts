import { describe, expect, it } from 'vitest'
import { clinicalRiskAssessmentValuesSchema } from '@clinmesh/contracts/clinical-scores'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  applyApprovedExactConceptMappingToCandidate,
  evaluateClinicalFactLedger,
  formatShanghaiDateBucket,
  getPublicValidityDays,
  tightenValidityDays,
  transcribeBedsideQuestionnaireFacts,
  transcribeLocalFhirFacts,
  transcribeVisibleSourceHistoryFacts,
} from './clinical-fact-ledger.ts'
import { evaluatePackTrigger } from './disease-pack.ts'

describe('clinical-fact-ledger core transcription and evaluation', () => {
  it('通用床旁事实保留声明的阴性枚举、零数值、单位和就诊关联，缺值不匹配阴性触发', () => {
    const asOf = '2026-12-10T08:00:00Z'
    const candidates = transcribeBedsideQuestionnaireFacts({ revisions: [{
      revisionId: 'typed-questionnaire', revisionNumber: 1, recordedAt: asOf, encounterId: 'encounter-typed',
      extraAnswers: [
        { code: 'synthetic-mobility', display: '合成活动受限', value: 'no-limitation', presence: 'absent' },
        { code: 'synthetic-count', display: '合成计数', value: 0, unit: 'point', presence: 'present' },
        { code: 'synthetic-unknown', value: null, presence: 'unknown' },
        { code: 'synthetic-unasked', value: null, presence: 'not-asked' },
      ],
    }] })
    const ledger = evaluateClinicalFactLedger({ candidates, evaluatedAsOf: asOf, patientId: 'p', subjectId: 'c', subjectKind: 'outpatient' })
    expect(ledger.facts.find(f => f.itemCode.code === 'synthetic-mobility')).toMatchObject({
      value: { normalizedValue: 'no-limitation' }, presence: 'absent', eligibleForScoringAndRedLine: true,
      sourceContext: { encounterId: 'encounter-typed' },
    })
    expect(ledger.facts.find(f => f.itemCode.code === 'synthetic-count')).toMatchObject({ value: { normalizedValue: { value: 0, unit: 'point' } }, presence: 'present' })
    expect(evaluatePackTrigger({ kind: 'fact', itemCodes: ['synthetic-mobility'], presence: 'absent', requireEligible: true }, ledger).matched).toBe(true)
    expect(evaluatePackTrigger({ kind: 'fact', itemCodes: ['synthetic-unknown', 'synthetic-unasked'], presence: 'absent', requireEligible: false }, ledger).matched).toBe(false)
  })

  it('FHIR 来源上下文按候选自身版本解析，更正前回放不读取未来肌钙蛋白、就诊或诊断元信息', () => {
    const first = '2026-12-08T09:00:00Z'
    const corrected = '2026-12-09T09:00:00Z'
    const original = {
      id: 'troponin', status: 'final', meta: { versionId: '1' }, issued: first, effectiveDateTime: first,
      encounter: { reference: 'Encounter/admission' }, code: { coding: [{ code: '89579-7', display: '高敏肌钙蛋白I' }] },
      valueQuantity: { value: 1, unit: 'ng/L' }, interpretation: [{ coding: [{ code: 'N' }] }],
    }
    const diagnosis = { id: 'diagnosis', meta: { versionId: '1' }, recordedDate: first,
      encounter: { reference: 'Encounter/admission' }, clinicalStatus: { coding: [{ code: 'active' }] },
      verificationStatus: { coding: [{ code: 'confirmed' }] }, code: { coding: [{ code: 'I21.4', display: 'NSTEMI' }] }, onsetDateTime: first }
    const input = {
      observations: [original, { ...original, meta: { versionId: '2' }, status: 'corrected', issued: corrected,
        encounter: { reference: 'Encounter/other' }, valueQuantity: { value: 50, unit: 'ng/L' }, interpretation: [{ coding: [{ code: 'H' }] }] }],
      conditions: [diagnosis, { ...diagnosis, meta: { versionId: '2' }, recordedDate: corrected,
        encounter: { reference: 'Encounter/other' }, clinicalStatus: { coding: [{ code: 'resolved' }] },
        code: { coding: [{ code: 'I25.1', display: '冠心病' }] }, onsetDateTime: corrected }],
    }
    const evaluate = (candidates: ReturnType<typeof transcribeLocalFhirFacts>, evaluatedAsOf: string) => evaluateClinicalFactLedger({
      candidates, evaluatedAsOf, patientId: 'p', subjectId: 'admission', subjectKind: 'inpatient',
    })
    const candidates = transcribeLocalFhirFacts(input)
    const before = evaluate(transcribeLocalFhirFacts({ observations: [original], conditions: [diagnosis] }), first)
    expect(evaluate(candidates, first)).toEqual(before)
    expect(before.facts.find(f => f.category === 'laboratory')?.sourceContext).toMatchObject({ encounterId: 'admission', cardiacBiomarkerElevated: false })
    expect(before.facts.find(f => f.category === 'diagnosis')?.sourceContext).toMatchObject({ encounterId: 'admission', codes: ['I21.4'], clinicalStatus: 'active', onsetAt: first })
    expect(evaluate(candidates.toReversed(), first)).toEqual(before)
    expect(evaluate(candidates, corrected).facts.find(f => f.category === 'laboratory')?.sourceContext).toMatchObject({ encounterId: 'other', cardiacBiomarkerElevated: true })
  })

  it.each(['Observation/lead', 'Observation/lead/_history/1'])('首份心电图只读取报告当时的导联版本，后续导联更正不回漏：%s', reference => {
    const original = { id: 'lead', status: 'final', meta: { versionId: '1' }, issued: '2026-12-08T09:00:00Z',
      code: { coding: [{ code: 'st-t-anterior' }] }, valueString: 'ST段正常' }
    const report = { id: 'ecg', status: 'final', meta: { versionId: '1' }, issued: original.issued,
      code: { coding: [{ code: '11524-6' }] }, result: [{ reference }] }
    const before = transcribeLocalFhirFacts({ observations: [original], diagnosticReports: [report] }).find(f => f.category === 'examination')!
    const after = transcribeLocalFhirFacts({ observations: [original, { ...original, meta: { versionId: '2' },
      issued: '2026-12-09T09:00:00Z', valueString: 'ST段抬高' }], diagnosticReports: [report] }).find(f => f.category === 'examination')!
    expect(after).toEqual(before)
    expect(after.sourceContext?.ecg?.stElevation).toBe(false)
  })

  it('没有时间且只有一个版本的原有心电图导联仍可解析', () => {
    const candidates = transcribeLocalFhirFacts({
      observations: [{ id: 'lead', status: 'final', code: { coding: [{ code: 'st-t-anterior' }] }, valueString: '心电图正常' }],
      diagnosticReports: [{ id: 'ecg', status: 'final', code: { coding: [{ code: '11524-6' }] }, result: [{ reference: 'Observation/lead' }] }],
    })
    expect(candidates.find(f => f.category === 'examination')).toMatchObject({ abnormal: false, sourceContext: { ecg: { stElevation: false } } })
  })

  it('外院历史来源上下文按资源类型、引用和版本解析', () => {
    const first = { resourceType: 'Condition' as const, sourceReference: 'external/diagnosis', entryId: 'v1', recordVersion: '1',
      clinicalDate: '2026-12-08', title: '旧诊断', clinical: { code: { coding: [{ code: 'I21.4' }] }, clinicalStatus: { coding: [{ code: 'active' }] }, onsetDateTime: '2026-12-08T09:00:00Z' } }
    const second = { ...first, entryId: 'v2', recordVersion: '2', clinicalDate: '2026-12-09',
      clinical: { code: { coding: [{ code: 'I25.1' }] }, clinicalStatus: { coding: [{ code: 'resolved' }] }, onsetDateTime: '2026-12-09T09:00:00Z' } }
    const candidates = transcribeVisibleSourceHistoryFacts({ entries: [second, first] })
    expect(candidates.find(c => c.provenance.recordVersion === '1')?.sourceContext).toMatchObject({ codes: ['I21.4'], clinicalStatus: 'active', onsetAt: first.clinical.onsetDateTime })
    expect(candidates.find(c => c.provenance.recordVersion === '2')?.sourceContext).toMatchObject({ codes: ['I25.1'], clinicalStatus: 'resolved', onsetAt: second.clinical.onsetDateTime })
  })
  it('不详覆盖已知值且核验不能解除缺项，历史时点与后续明确答案可重现', () => {
    const candidates = transcribeBedsideQuestionnaireFacts({ revisions: [
      { revisionId: 'q1', revisionNumber: 1, recordedAt: '2026-08-24T01:00:00Z', extraAnswers: [{ code: 'smoking-status', value: 'never' }] },
      { revisionId: 'q2', revisionNumber: 2, recordedAt: '2026-08-24T02:00:00Z', extraAnswers: [{ code: 'smoking-status', presence: 'unknown', value: null }] },
      { revisionId: 'q3', revisionNumber: 3, recordedAt: '2026-08-24T03:00:00Z', extraAnswers: [{ code: 'smoking-status', value: 'current' }] },
    ] })
    const unknown = candidates[1]!
    const evaluate = (evaluatedAsOf: string) => evaluateClinicalFactLedger({
      candidates, evaluatedAsOf, patientId: 'p', subjectId: 'c', subjectKind: 'outpatient',
      verifications: [{
        verificationId: 'v', decision: 'verified', factId: unknown.factId, itemCode: 'smoking-status', note: '已询问但答不清',
        patientId: 'p', subjectId: 'c', subjectKind: 'outpatient', sourceReference: unknown.provenance.recordId,
        sourceVersion: unknown.provenance.recordVersion, verifiedAt: '2026-08-24T02:01:00Z',
        verifiedByActorId: 'doctor', verifiedByPractitionerId: 'doctor', verifiedByPractitionerRoleId: null,
      }],
    })
    expect(evaluate('2026-08-24T01:30:00Z').facts[0]).toMatchObject({ presence: 'absent', eligibleForScoringAndRedLine: true })
    const missing = evaluate('2026-08-24T02:30:00Z')
    expect(missing.facts).toHaveLength(1)
    expect(missing.facts[0]).toMatchObject({ presence: 'unknown', value: { normalizedValue: null }, clinicianVerification: { verified: true }, eligibleForScoringAndRedLine: false, ineligibleReasons: ['unknown'] })
    expect(missing.summary).toMatchObject({ notAskedCount: 0, unknownCount: 1, eligibleCount: 0 })
    expect(evaluate('2026-08-24T03:30:00Z').facts[0]).toMatchObject({ presence: 'present', eligibleForScoringAndRedLine: true })
    const { unknownCount: _unknownCount, ...legacySummary } = missing.summary
    expect(clinicalFactLedgerSchema.parse({ ...missing, summary: legacySummary }).summary.unknownCount).toBe(0)
  })
  it.each(['absent', 'unknown', 'not-asked'] as const)('无法证明来源先后时保留阳性及双方出处，医生明确确认后可改为 %s', presence => {
    const at = '2026-08-24T01:00:00Z'
    const values = clinicalRiskAssessmentValuesSchema.parse({
      anginaEpisodes24h: null, aspirinUsedLast7Days: null, cardiacArrestOnAdmission: null,
      killipClass: null, priorBleedingHistory: null, smokingStatus: 'current', stSegmentDeviation: null,
    })
    const revisions = [
      { revisionId: 'r2', revisionNumber: 2, observationId: 'risk-positive', recordedAt: at, values },
      { revisionId: 'q3', revisionNumber: 3, recordedAt: at, extraAnswers: [{ code: 'smoking-status', value: presence === 'absent' ? 'never' : null, ...(presence === 'unknown' ? { presence: 'unknown' as const } : {}) }] },
      { revisionId: 'q4', revisionNumber: 4, recordedAt: '2026-08-24T02:00:00Z', changedCodes: ['unrelated'], riskObservationId: 'risk-positive', extraAnswers: [{ code: 'smoking-status', value: 'current' }, { code: 'unrelated', value: true }] },
      { revisionId: 'r3', revisionNumber: 3, observationId: 'risk-empty-patch', recordedAt: '2026-08-24T02:00:00Z', values },
      { revisionId: 'q5', revisionNumber: 5, recordedAt: '2026-08-24T02:00:00Z', changedCodes: [], riskObservationId: 'risk-empty-patch', riskWritten: true, extraAnswers: [{ code: 'smoking-status', value: 'current' }, { code: 'unrelated', value: true }] },
    ]
    const evaluate = (extra: Parameters<typeof transcribeBedsideQuestionnaireFacts>[0]['revisions'] = []) => clinicalFactLedgerSchema.parse(evaluateClinicalFactLedger({
      candidates: transcribeBedsideQuestionnaireFacts({ revisions: [...revisions, ...extra] }), evaluatedAsOf: '2026-08-24T03:00:00Z', patientId: 'p', subjectId: 'c', subjectKind: 'inpatient',
    })).facts.find(fact => fact.itemCode.code === 'smoking-status')!
    const conservative = evaluate()
    expect(conservative).toMatchObject({ presence: 'present', value: { normalizedValue: 'current' } })
    expect(conservative.provenance.reconciliationSources).toEqual(expect.arrayContaining([
      expect.objectContaining({ recordId: 'risk-positive', presence: 'present', rawText: 'current' }),
      expect.objectContaining({ recordId: 'q3', presence }),
    ]))
    const confirmed = evaluate([{ revisionId: 'q6', revisionNumber: 6, recordedAt: '2026-08-24T02:00:00Z', changedCodes: ['smoking-status'], riskObservationId: 'risk-empty-patch', extraAnswers: revisions[1]!.extraAnswers! }])
    expect(confirmed.presence).toBe(presence)
    expect(confirmed.provenance.reconciliationSources).toBeUndefined()
  })

  it('累计快照只继承原回答时点，实际字段改动可证明阴性在后并保持历史读取', () => {
    const values = clinicalRiskAssessmentValuesSchema.parse({ anginaEpisodes24h: null, aspirinUsedLast7Days: null, cardiacArrestOnAdmission: null, killipClass: null, priorBleedingHistory: null, smokingStatus: 'current', stSegmentDeviation: null })
    const candidates = transcribeBedsideQuestionnaireFacts({ revisions: [
      { revisionId: 'r1', revisionNumber: 1, recordedAt: '2026-08-24T01:00:00Z', values },
      { revisionId: 'q1', revisionNumber: 1, recordedAt: '2026-08-24T01:00:00Z', extraAnswers: [{ code: 'smoking-status', value: 'current' }] },
      { revisionId: 'q2', revisionNumber: 2, recordedAt: '2026-08-24T02:00:00Z', extraAnswers: [{ code: 'smoking-status', value: 'never' }] },
      { revisionId: 'q3', revisionNumber: 3, recordedAt: '2026-08-24T03:00:00Z', extraAnswers: [{ code: 'smoking-status', value: 'never' }, { code: 'unrelated', value: true }] },
    ] })
    const evaluate = (evaluatedAsOf: string) => evaluateClinicalFactLedger({ candidates, evaluatedAsOf, patientId: 'p', subjectId: 'c', subjectKind: 'outpatient' }).facts.find(fact => fact.itemCode.code === 'smoking-status')!
    expect(evaluate('2026-08-24T01:30:00Z').presence).toBe('present')
    expect(evaluate('2026-08-24T03:30:00Z')).toMatchObject({ presence: 'absent', effectiveAt: '2026-08-24T02:00:00Z', provenance: { recordId: 'q2' } })
  })

  it('transcribes all 8 categories, extracts Observation.component vitals, excludes drafts and narrative docs', () => {
    const localCandidates = transcribeLocalFhirFacts({
      observations: [
        {
          id: 'obs-triage-1',
          status: 'final',
          category: [{ coding: [{ code: 'vital-signs' }] }],
          code: { coding: [{ code: '85353-1', system: 'http://loinc.org', display: '生命体征' }] },
          effectiveDateTime: '2026-08-24T08:15:00+08:00',
          issued: '2026-08-24T08:16:00+08:00',
          component: [
            {
              code: { coding: [{ code: '8480-6', system: 'http://loinc.org', display: '收缩压' }] },
              valueQuantity: { value: 132, unit: 'mmHg' },
            },
            {
              code: { coding: [{ code: '8867-4', system: 'http://loinc.org', display: '心率' }] },
              valueQuantity: { value: 76, unit: '/min' },
            },
          ],
          meta: { versionId: '1', lastUpdated: '2026-08-24T08:16:00+08:00' },
        },
        {
          id: 'obs-draft-skip',
          status: 'preliminary',
          code: { coding: [{ code: '2160-0', system: 'http://loinc.org', display: '肌酐' }] },
          valueQuantity: { value: 1.0, unit: 'mg/dL' },
          meta: { versionId: '1', lastUpdated: '2026-08-24T08:20:00+08:00' },
        },
      ],
      diagnosticReports: [
        {
          id: 'rep-ecg-1',
          status: 'final',
          category: [{ coding: [{ code: 'ECG' }] }],
          code: { coding: [{ code: '11524-6', system: 'http://loinc.org', display: '十二导联心电图' }] },
          effectiveDateTime: '2026-08-24T08:30:00+08:00',
          issued: '2026-08-24T08:35:00+08:00',
          conclusion: '窦性心律，ST段V2-V4轻度压低',
          meta: { versionId: '1', lastUpdated: '2026-08-24T08:35:00+08:00' },
        },
      ],
      conditions: [
        {
          id: 'cond-1',
          verificationStatus: { coding: [{ code: 'confirmed' }] },
          code: { coding: [{ code: 'I21.4', system: 'http://hl7.org/fhir/sid/icd-10', display: '急性非ST段抬高型心肌梗死' }] },
          recordedDate: '2026-08-24T08:40:00+08:00',
          meta: { versionId: '1', lastUpdated: '2026-08-24T08:40:00+08:00' },
        },
        {
          id: 'cond-prov',
          verificationStatus: { coding: [{ code: 'provisional' }] },
          code: { coding: [{ code: 'E11.9', system: 'http://hl7.org/fhir/sid/icd-10', display: '2型糖尿病（待排）' }] },
          recordedDate: '2026-08-24T08:42:00+08:00',
          meta: { versionId: '1', lastUpdated: '2026-08-24T08:42:00+08:00' },
        },
      ],
      allergyIntolerances: [
        {
          id: 'allergy-1',
          verificationStatus: { coding: [{ code: 'confirmed' }] },
          code: { coding: [{ code: 'allergy-penicillin', display: '青霉素' }] },
          recordedDate: '2026-08-24T08:10:00+08:00',
          reaction: [{ manifestation: [{ text: '皮疹' }] }],
          meta: { versionId: '1', lastUpdated: '2026-08-24T08:10:00+08:00' },
        },
      ],
      medications: [
        {
          resourceType: 'MedicationRequest',
          id: 'med-draft',
          status: 'draft',
          medicationCodeableConcept: { coding: [{ code: 'aspirin', display: '阿司匹林' }] },
          authoredOn: '2026-08-24T08:45:00+08:00',
        },
        {
          resourceType: 'MedicationRequest',
          id: 'med-active',
          status: 'active',
          medicationCodeableConcept: { coding: [{ code: 'aspirin', display: '阿司匹林肠溶片' }] },
          authoredOn: '2026-08-24T08:50:00+08:00',
          dosageInstruction: [{ text: '100 mg PO QD' }],
          meta: { versionId: '1', lastUpdated: '2026-08-24T08:50:00+08:00' },
        },
      ],
      procedures: [
        {
          id: 'proc-1',
          status: 'completed',
          code: { coding: [{ code: 'pci-stent', display: '经皮冠状动脉介入术' }] },
          performedDateTime: '2026-08-24T09:10:00+08:00',
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:15:00+08:00' },
        },
      ],
    })

    const visibleCandidates = transcribeVisibleSourceHistoryFacts({
      entries: [
        {
          entryId: 'vh-doc-skip',
          sourceReference: 'DocumentReference/doc-1',
          resourceType: 'DocumentReference',
          clinicalDate: '2026-08-01T10:00:00+08:00',
          title: '外院出院小结全文',
          clinical: { conclusion: '长段叙事文书应被排除' },
        },
        {
          entryId: 'vh-cr-1',
          sourceReference: 'Observation/ext-cr-1',
          resourceType: 'Observation',
          clinicalDate: '2026-08-10T09:00:00+08:00',
          title: '外院血清肌酐',
          clinical: {
            code: { coding: [{ code: '2160-0', system: 'http://loinc.org', display: 'Creatinine' }] },
            valueQuantity: { value: 1.4, unit: 'mg/dL' },
          },
        },
      ],
    })

    const bedsideCandidates = transcribeBedsideQuestionnaireFacts({
      revisions: [
        {
          revisionId: 'ra-1',
          revisionNumber: 1,
          recordedAt: '2026-08-24T09:00:00+08:00',
          values: {
            killipClass: 'II',
            cardiacArrestOnAdmission: false,
            anginaEpisodes24h: 3,
            stSegmentDeviation: true,
            aspirinUsedLast7Days: null,
            smokingStatus: 'current',
            familyHistoryPrematureCad: null,
            knownCoronaryStenosisGe50: true,
            priorBleedingHistory: 'negative',
          },
        },
      ],
    })

    const ledger = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      patientSex: 'male',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      evaluatedAsOf: '2026-08-24T10:00:00+08:00',
      candidates: [...localCandidates, ...visibleCandidates, ...bedsideCandidates],
    })

    const validated = clinicalFactLedgerSchema.parse(ledger)
    const categories = new Set(validated.facts.map(f => f.category))
    expect(categories).toEqual(new Set([
      'diagnosis',
      'allergy',
      'laboratory',
      'examination',
      'vital-sign',
      'medication',
      'procedure',
      'bedside-questionnaire',
    ]))
    expect(validated.facts.some(f => f.provenance.recordId === 'obs-draft-skip')).toBe(false)
    expect(validated.facts.some(f => f.provenance.recordId === 'med-draft')).toBe(false)
    expect(validated.facts.some(f => f.provenance.recordId === 'DocumentReference/doc-1')).toBe(false)

    const confirmedDx = validated.facts.find(f => f.provenance.recordId === 'cond-1')
    const provDx = validated.facts.find(f => f.provenance.recordId === 'cond-prov')
    expect(confirmedDx?.verificationStatus).toBe('confirmed')
    expect(provDx?.verificationStatus).toBe('provisional')

    const aspirinAsked = validated.facts.find(f => f.category === 'bedside-questionnaire' && f.itemCode.code === 'aspirin-used-last-7-days')
    const arrestAsked = validated.facts.find(f => f.category === 'bedside-questionnaire' && f.itemCode.code === 'cardiac-arrest-on-admission')
    expect(aspirinAsked?.presence).toBe('not-asked')
    expect(aspirinAsked?.value.normalizedValue).toBeNull()
    expect(aspirinAsked?.eligibleForScoringAndRedLine).toBe(false)
    expect(arrestAsked?.presence).toBe('absent')
    expect(arrestAsked?.value.normalizedValue).toBe(false)

    const extCr = validated.facts.find(f => f.provenance.sourceSystemId === 'clinmesh-visible-source-history')
    expect(extCr?.institutionScope).toBe('external')
    expect(extCr?.qualityFlags).toContain('external-unverified')
    expect(extCr?.requiresRecheckPrompt).toBe(true)
    expect(extCr?.eligibleForScoringAndRedLine).toBe(false)
  })

  it('keeps hs-cTnI, conventional cTnI, and cTnT distinct on the same specimen without merging or conflicting', () => {
    const candidates = transcribeLocalFhirFacts({
      observations: [
        {
          id: 'obs-hs-ctni',
          status: 'final',
          code: { coding: [{ code: '2100404B', display: 'hs-cTnI' }] },
          valueQuantity: { value: 52, unit: 'ng/L' },
          specimen: { reference: 'Specimen/spec-cardiac-1', display: '血清' },
          issued: '2026-08-24T09:00:00+08:00',
        },
        {
          id: 'obs-conv-ctni',
          status: 'final',
          code: { coding: [{ code: '10839-9', display: 'cTnI' }] },
          valueQuantity: { value: 0.4, unit: 'ng/mL' },
          specimen: { reference: 'Specimen/spec-cardiac-1', display: '血清' },
          issued: '2026-08-24T09:00:00+08:00',
        },
        {
          id: 'obs-ctnt',
          status: 'final',
          code: { coding: [{ code: '2100504A', display: 'cTnT' }] },
          valueQuantity: { value: 68, unit: 'ng/L' },
          specimen: { reference: 'Specimen/spec-cardiac-1', display: '血清' },
          issued: '2026-08-24T09:00:00+08:00',
        },
      ],
    })

    const ledger = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      patientSex: 'male',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      evaluatedAsOf: '2026-08-24T10:00:00+08:00',
      candidates,
    })

    expect(ledger.facts).toHaveLength(3)
    expect(ledger.facts.map(f => [f.itemCode.code, f.method])).toEqual([
      ['10839-9', 'cTnI'],
      ['6597-9', 'cTnT'],
      ['89579-7', 'hs-cTnI'],
    ])
    expect(ledger.facts.every(f => f.qualityFlags.length === 0 && f.eligibleForScoringAndRedLine)).toBe(true)
  })

  it('flags suspicious rules and intra-specimen conflicts accurately and respects clinician verifications', () => {
    const candidates = transcribeLocalFhirFacts({
      observations: [
        {
          id: 'obs-bad-unit',
          status: 'final',
          code: { coding: [{ code: '2160-0', display: '肌酐' }] },
          valueQuantity: { value: 95, unit: 'mmol/L' },
          issued: '2026-08-24T09:00:00+08:00',
        },
        {
          id: 'obs-neg-range',
          status: 'final',
          code: { coding: [{ code: '2160-0', display: '肌酐' }] },
          valueQuantity: { value: -2, unit: 'mg/dL' },
          issued: '2026-08-24T09:00:00+08:00',
        },
        {
          id: 'obs-early-report',
          status: 'final',
          code: { coding: [{ code: '718-7', display: '血红蛋白' }] },
          valueQuantity: { value: 120, unit: 'g/L' },
          issued: '2026-08-24T08:00:00+08:00',
        },
        {
          id: 'obs-male-hcg',
          status: 'final',
          code: { coding: [{ code: '21198-7', display: '血清 hCG' }] },
          valueQuantity: { value: 25, unit: 'mIU/mL' },
          issued: '2026-08-24T09:00:00+08:00',
        },
        {
          id: 'obs-conflict-a',
          status: 'final',
          code: { coding: [{ code: '2160-0', display: '肌酐' }] },
          valueQuantity: { value: 1.0, unit: 'mg/dL' },
          specimen: { reference: 'Specimen/spec-dup', display: '血清' },
          issued: '2026-08-24T09:05:00+08:00',
        },
        {
          id: 'obs-conflict-b',
          status: 'final',
          code: { coding: [{ code: '1700404A', display: '肌酐' }] },
          valueQuantity: { value: 265.2, unit: 'umol/L' },
          specimen: { reference: 'Specimen/spec-dup', display: '血清' },
          issued: '2026-08-24T09:05:00+08:00',
        },
      ],
      orderedAtByObservationId: {
        'obs-early-report': '2026-08-24T09:30:00+08:00',
      },
    })

    const unverifiedLedger = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      patientSex: 'male',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      evaluatedAsOf: '2026-08-24T10:00:00+08:00',
      candidates,
    })

    expect(unverifiedLedger.facts.find(f => f.provenance.recordId === 'obs-bad-unit')?.suspiciousReasons).toContain('unit-not-allowed')
    expect(unverifiedLedger.facts.find(f => f.provenance.recordId === 'obs-neg-range')?.suspiciousReasons).toContain('out-of-plausible-range')
    expect(unverifiedLedger.facts.find(f => f.provenance.recordId === 'obs-early-report')?.suspiciousReasons).toContain('reported-before-ordered')
    expect(unverifiedLedger.facts.find(f => f.provenance.recordId === 'obs-male-hcg')?.suspiciousReasons).toContain('sex-contradiction')

    const conflictA = unverifiedLedger.facts.find(f => f.provenance.recordId === 'obs-conflict-a')!
    const conflictB = unverifiedLedger.facts.find(f => f.provenance.recordId === 'obs-conflict-b')!
    expect(conflictA.qualityFlags).toContain('conflict')
    expect(conflictB.qualityFlags).toContain('conflict')
    expect(conflictA.conflictingFactIds).toEqual([conflictB.factId])
    expect(conflictB.conflictingFactIds).toEqual([conflictA.factId])
    expect(conflictA.eligibleForScoringAndRedLine).toBe(false)
    expect(conflictB.eligibleForScoringAndRedLine).toBe(false)

    // Clinician formally verifies conflictB at 10:15; check both before and after verification
    const verifications = [
      {
        verificationId: 'ver-1',
        subjectKind: 'outpatient' as const,
        subjectId: 'case-1',
        patientId: 'pat-1',
        factId: conflictB.factId,
        itemCode: conflictB.itemCode.code,
        sourceReference: 'Observation/obs-conflict-b',
        sourceVersion: '1',
        decision: 'verified' as const,
        note: '手工复测核实以 265.2 umol/L 为准',
        verifiedAt: '2026-08-24T10:15:00+08:00',
        verifiedByActorId: 'actor-doc',
        verifiedByPractitionerId: 'prac-doc',
        verifiedByPractitionerRoleId: 'role-doc',
      },
    ]

    const at1005 = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      patientSex: 'male',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      evaluatedAsOf: '2026-08-24T10:05:00+08:00',
      candidates,
      verifications,
    })
    expect(at1005.facts.find(f => f.factId === conflictB.factId)?.eligibleForScoringAndRedLine).toBe(false)

    const at1030 = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      patientSex: 'male',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      evaluatedAsOf: '2026-08-24T02:30:00.000Z', // UTC equivalent of 10:30+08:00
      candidates,
      verifications,
    })
    const verifiedConflictB = at1030.facts.find(f => f.factId === conflictB.factId)!
    expect(verifiedConflictB.clinicianVerification.verified).toBe(true)
    expect(verifiedConflictB.eligibleForScoringAndRedLine).toBe(true)
    expect(at1030.facts.find(f => f.factId === conflictA.factId)?.eligibleForScoringAndRedLine).toBe(false)
  })

  it('enforces point-in-time asOf cutoff and v1->v2 amendment superseding without future leakage', () => {
    const candidates = transcribeLocalFhirFacts({
      diagnosticReports: [
        {
          id: 'rep-v1',
          status: 'final',
          code: { coding: [{ code: '2160-0', display: '肌酐' }] },
          result: [{ reference: 'Observation/obs-v1' }],
          issued: '2026-08-24T09:00:00+08:00',
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:00:00+08:00' },
        },
        {
          id: 'rep-v2',
          status: 'amended',
          code: { coding: [{ code: '2160-0', display: '肌酐' }] },
          result: [{ reference: 'Observation/obs-v2' }],
          issued: '2026-08-24T11:00:00+08:00',
          meta: { versionId: '1', lastUpdated: '2026-08-24T11:00:00+08:00' },
        },
      ],
      observations: [
        {
          id: 'obs-v1',
          status: 'final',
          code: { coding: [{ code: '2160-0', display: '肌酐' }] },
          valueQuantity: { value: 1.1, unit: 'mg/dL' },
          issued: '2026-08-24T09:00:00+08:00',
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:00:00+08:00' },
        },
        {
          id: 'obs-v2',
          status: 'amended',
          code: { coding: [{ code: '2160-0', display: '肌酐' }] },
          valueQuantity: { value: 2.3, unit: 'mg/dL' },
          issued: '2026-08-24T11:00:00+08:00',
          meta: { versionId: '1', lastUpdated: '2026-08-24T11:00:00+08:00' },
        },
      ],
      supersedesReportId: {
        'rep-v2': 'rep-v1',
      },
    })

    const at1000 = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      patientSex: 'male',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      evaluatedAsOf: '2026-08-24T10:00:00+08:00',
      candidates,
    })
    expect(at1000.facts).toHaveLength(1)
    expect(at1000.facts[0]?.provenance.recordId).toBe('obs-v1')
    expect(at1000.facts[0]?.recordStatus).toBe('final')
    expect(at1000.facts[0]?.relation.supersededByFactId).toBeNull()
    expect(at1000.facts[0]?.eligibleForScoringAndRedLine).toBe(true)

    const at1200ActiveOnly = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      patientSex: 'male',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      evaluatedAsOf: '2026-08-24T12:00:00+08:00',
      candidates,
    })
    expect(at1200ActiveOnly.facts).toHaveLength(1)
    expect(at1200ActiveOnly.facts[0]?.provenance.recordId).toBe('obs-v2')
    expect(at1200ActiveOnly.facts[0]?.recordStatus).toBe('amended')
    expect(at1200ActiveOnly.facts[0]?.relation.supersedesFactId).toContain('obs-v1')
    expect(at1200ActiveOnly.facts[0]?.eligibleForScoringAndRedLine).toBe(true)

    const at1200WithSuperseded = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      patientSex: 'male',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      evaluatedAsOf: '2026-08-24T12:00:00+08:00',
      includeSuperseded: true,
      candidates,
    })
    expect(at1200WithSuperseded.facts).toHaveLength(2)
    const v1Superseded = at1200WithSuperseded.facts.find(f => f.provenance.recordId === 'obs-v1')!
    expect(v1Superseded.relation.supersededByFactId).toContain('obs-v2')
    expect(v1Superseded.eligibleForScoringAndRedLine).toBe(false)
    expect(v1Superseded.ineligibleReasons).toContain('superseded')
  })

  it('preserves per-version ingestedAt timestamps when an Observation is amended under the same Observation ID', () => {
    const sharedObsId = 'l0-sim-lis-cr-001'
    const candidates = transcribeLocalFhirFacts({
      ingestedAtByObservationId: {
        [`${sharedObsId}::1`]: '2026-08-24T09:05:00+08:00',
        [`${sharedObsId}::2`]: '2026-08-24T11:05:00+08:00',
      },
      observations: [
        {
          id: sharedObsId,
          status: 'final',
          code: { coding: [{ code: '2160-0', display: '肌酐' }] },
          valueQuantity: { value: 1.0, unit: 'mg/dL' },
          issued: '2026-08-24T09:00:00+08:00',
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:00:00+08:00' },
        },
        {
          id: sharedObsId,
          status: 'amended',
          code: { coding: [{ code: '2160-0', display: '肌酐' }] },
          valueQuantity: { value: 1.8, unit: 'mg/dL' },
          issued: '2026-08-24T11:00:00+08:00',
          meta: { versionId: '2', lastUpdated: '2026-08-24T11:00:00+08:00' },
        },
      ],
      sourceSystemIdByObservationId: {
        [`${sharedObsId}::1`]: 'clinmesh-sim-lis-v2',
        [`${sharedObsId}::2`]: 'clinmesh-sim-lis-v2',
      },
    })

    const atMidpoint = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      patientSex: 'male',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      evaluatedAsOf: '2026-08-24T10:00:00+08:00',
      candidates,
    })
    expect(atMidpoint.facts).toHaveLength(1)
    expect(atMidpoint.facts[0]?.provenance.recordVersion).toBe('1')
    expect(atMidpoint.facts[0]?.value.normalizedValue).toEqual({ unit: 'mg/dL', value: 1.0 })
    expect(atMidpoint.facts[0]?.ingestedAt).toBe('2026-08-24T09:05:00+08:00')

    const atLatest = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      patientSex: 'male',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      evaluatedAsOf: '2026-08-24T12:00:00+08:00',
      candidates,
    })
    expect(atLatest.facts).toHaveLength(1)
    expect(atLatest.facts[0]?.provenance.recordVersion).toBe('2')
    expect(atLatest.facts[0]?.ingestedAt).toBe('2026-08-24T11:05:00+08:00')
    expect(atLatest.facts[0]?.relation.supersedesFactId).toBe(`fact:clinmesh-sim-lis-v2:Observation:${sharedObsId}:1`)
    expect(atLatest.facts[0]?.eligibleForScoringAndRedLine).toBe(true)

    const atLatestWithSuperseded = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      patientSex: 'male',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      evaluatedAsOf: '2026-08-24T12:00:00+08:00',
      includeSuperseded: true,
      candidates,
    })
    expect(atLatestWithSuperseded.facts).toHaveLength(2)
    const v1Superseded = atLatestWithSuperseded.facts.find(f => f.provenance.recordVersion === '1')!
    expect(v1Superseded.relation.supersededByFactId).toBe(`fact:clinmesh-sim-lis-v2:Observation:${sharedObsId}:2`)
    expect(v1Superseded.eligibleForScoringAndRedLine).toBe(false)
    expect(v1Superseded.ineligibleReasons).toContain('superseded')
  })

  it('invalidates prior Observation version when retracted as entered-in-error under the same Observation ID while preserving pre-retraction asOf', () => {
    const sharedObsId = 'l0-sim-lis-retract-001'
    const candidates = transcribeLocalFhirFacts({
      ingestedAtByObservationId: {
        [`${sharedObsId}::1`]: '2026-08-24T09:05:00+08:00',
        [`${sharedObsId}::2`]: '2026-08-24T11:05:00+08:00',
      },
      observations: [
        {
          id: sharedObsId,
          status: 'final',
          code: { coding: [{ code: '2160-0', display: '肌酐' }] },
          valueQuantity: { value: 4.2, unit: 'mg/dL' },
          issued: '2026-08-24T09:00:00+08:00',
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:00:00+08:00' },
        },
        {
          id: sharedObsId,
          status: 'entered-in-error',
          code: { coding: [{ code: '2160-0', display: '肌酐' }] },
          valueQuantity: { value: 4.2, unit: 'mg/dL' },
          issued: '2026-08-24T11:00:00+08:00',
          meta: { versionId: '2', lastUpdated: '2026-08-24T11:00:00+08:00' },
        },
      ],
      sourceSystemIdByObservationId: {
        [`${sharedObsId}::1`]: 'clinmesh-sim-lis-v2',
      },
    })

    // Before retraction: v1 remains visible and eligible
    const beforeRetract = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      patientSex: 'male',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      evaluatedAsOf: '2026-08-24T10:00:00+08:00',
      candidates,
    })
    expect(beforeRetract.facts).toHaveLength(1)
    expect(beforeRetract.facts[0]?.provenance.recordVersion).toBe('1')
    expect(beforeRetract.facts[0]?.eligibleForScoringAndRedLine).toBe(true)

    // After retraction: v1 is superseded by v2 (entered-in-error), leaving ZERO eligible facts
    const afterRetract = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      patientSex: 'male',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      evaluatedAsOf: '2026-08-24T12:00:00+08:00',
      candidates,
    })
    expect(afterRetract.facts).toHaveLength(1)
    expect(afterRetract.facts[0]?.provenance.recordVersion).toBe('2')
    expect(afterRetract.facts[0]?.recordStatus).toBe('entered-in-error')
    expect(afterRetract.facts[0]?.eligibleForScoringAndRedLine).toBe(false)
    expect(afterRetract.facts[0]?.ineligibleReasons).toContain('entered-in-error')
    expect(afterRetract.facts.filter(f => f.eligibleForScoringAndRedLine)).toEqual([])
  })

  it('enforces public validity defaults and tightenValidityDays monotonicity', () => {
    expect(getPublicValidityDays('2160-0')).toBe(90)
    expect(getPublicValidityDays('1700404A')).toBe(90)
    expect(getPublicValidityDays('4548-4')).toBe(90)
    expect(getPublicValidityDays('13457-7')).toBe(180)
    expect(getPublicValidityDays('8867-4')).toBe(7)

    expect(tightenValidityDays('2160-0', 30)).toBe(30)
    expect(() => tightenValidityDays('2160-0', 91)).toThrow()
    expect(() => tightenValidityDays('8867-4', 8)).toThrow()
    expect(() => tightenValidityDays('2160-0', 0)).toThrow()

    const oldCandidate = transcribeLocalFhirFacts({
      observations: [
        {
          id: 'obs-old-cr',
          status: 'final',
          code: { coding: [{ code: '2160-0', display: '肌酐' }] },
          valueQuantity: { value: 1.0, unit: 'mg/dL' },
          effectiveDateTime: '2026-05-01T09:00:00+08:00',
          issued: '2026-05-01T10:00:00+08:00',
        },
      ],
    })

    const ledger = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      patientSex: 'male',
      subjectKind: 'outpatient',
      subjectId: 'case-1',
      evaluatedAsOf: '2026-08-24T10:00:00+08:00',
      candidates: oldCandidate,
      validityDaysOverrides: { '2160-0': 30 },
    })

    expect(ledger.facts[0]?.validityDays).toBe(30)
    expect(ledger.facts[0]?.isExpiredAtAsOf).toBe(true)
    expect(ledger.facts[0]?.eligibleForScoringAndRedLine).toBe(false)
    expect(ledger.facts[0]?.ineligibleReasons).toContain('expired')
    expect(ledger.summary.expiredCount).toBe(1)
  })

  it('does not self-conflict a laboratory DiagnosticReport conclusion boilerplate against its own Observation on the same specimen', () => {
    const candidates = transcribeLocalFhirFacts({
      diagnosticReports: [
        {
          id: 'dr-scr-1',
          status: 'final',
          code: { coding: [{ code: '2160-0', display: '肌酐（质量浓度）' }] },
          specimen: [{ reference: 'Specimen/sp-scr-1' }],
          result: [{ reference: 'Observation/obs-scr-1' }],
          issued: '2026-08-24T09:00:00+08:00',
          conclusion: 'ClinMesh 固定合成资料支持的检验结果，仅用于仿真。',
        },
      ],
      observations: [
        {
          id: 'obs-scr-1',
          status: 'final',
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: { coding: [{ code: '2160-0', display: '血清肌酐' }] },
          specimen: { reference: 'Specimen/sp-scr-1' },
          valueQuantity: { value: 0.9, unit: 'mg/dL', code: 'mg/dL' },
          effectiveDateTime: '2026-08-24T09:00:00+08:00',
          issued: '2026-08-24T09:00:00+08:00',
        },
      ],
    })

    const ledger = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      patientSex: 'male',
      subjectKind: 'inpatient',
      subjectId: 'adm-1',
      evaluatedAsOf: '2026-08-24T09:00:00+08:00',
      candidates,
    })

    expect(ledger.facts).toHaveLength(1)
    expect(ledger.facts[0]?.provenance.recordId).toBe('obs-scr-1')
    expect(ledger.facts[0]?.qualityFlags).toEqual([])
    expect(ledger.facts[0]?.eligibleForScoringAndRedLine).toBe(true)
  })

  it('propagates custom sourceSystemId across all six local FHIR resource types and detects order-independent conflicts', () => {
    const candidates = transcribeLocalFhirFacts({
      allergyIntolerances: [
        {
          code: { coding: [{ code: 'allergy-asa', display: '阿司匹林' }] },
          id: 'all-custom',
          recordedDate: '2026-08-24T08:00:00+08:00',
          verificationStatus: { coding: [{ code: 'confirmed' }] },
        },
      ],
      conditions: [
        {
          code: { coding: [{ code: 'I25.103', display: '冠心病' }] },
          id: 'cond-custom',
          recordedDate: '2026-08-24T08:00:00+08:00',
          verificationStatus: { coding: [{ code: 'confirmed' }] },
        },
      ],
      diagnosticReports: [
        {
          category: [{ coding: [{ code: 'ECG' }] }],
          code: { coding: [{ code: '11524-6', display: '十二导联心电图' }] },
          conclusion: '窦性心律',
          effectiveDateTime: '2026-08-24T08:00:00+08:00',
          id: 'rep-custom',
          issued: '2026-08-24T08:05:00+08:00',
          status: 'final',
        },
      ],
      medications: [
        {
          authoredOn: '2026-08-24T08:00:00+08:00',
          id: 'med-custom',
          medicationCodeableConcept: { coding: [{ code: 'aspirin', display: '阿司匹林' }] },
          resourceType: 'MedicationRequest',
          status: 'active',
        },
      ],
      observations: [
        {
          code: { coding: [{ code: '2160-0', display: '血清肌酐' }] },
          effectiveDateTime: '2026-08-24T08:00:00+08:00',
          id: 'obs-custom',
          issued: '2026-08-24T08:05:00+08:00',
          status: 'final',
          valueQuantity: { unit: 'umol/L', value: 88 },
        },
      ],
      procedures: [
        {
          code: { coding: [{ code: '36.0700', display: 'PCI' }] },
          id: 'proc-custom',
          performedDateTime: '2026-08-24T08:10:00+08:00',
          recorded: '2026-08-24T08:15:00+08:00',
          status: 'completed',
        },
      ],
      sourceSystemId: 'custom-ward-lis',
    })

    expect(candidates).toHaveLength(6)
    expect(candidates.every(c => c.provenance.sourceSystemId === 'custom-ward-lis')).toBe(true)
    expect(candidates.every(c => c.factId.startsWith('fact:custom-ward-lis:'))).toBe(true)
  })

  it('formats Shanghai date buckets across UTC day boundaries', () => {
    expect(formatShanghaiDateBucket('2026-08-24T17:30:00.000Z')).toBe('2026-08-25')
    expect(formatShanghaiDateBucket('2026-08-24T09:00:00+08:00')).toBe('2026-08-24')
    expect(formatShanghaiDateBucket('not-a-date')).toBe('not-a-date')
    expect(formatShanghaiDateBucket('bad')).toBe('日期未知')
  })
  it('transcribes R5 medication.concept and medication.reference alongside R4 medicationCodeableConcept', () => {
    const drugConcept = 'urn:clinmesh:reference:drug-concept'
    const local = transcribeLocalFhirFacts({
      medications: [
        {
          authoredOn: '2026-08-24T08:00:00+08:00',
          id: 'med-r5-concept',
          medication: { concept: { coding: [{ code: 'CM-DRUG-HEPARIN', display: '肝素钠注射液', system: drugConcept }] } },
          resourceType: 'MedicationRequest',
          status: 'active',
        },
        {
          effectiveDateTime: '2026-08-24T08:30:00+08:00',
          id: 'med-r5-reference',
          medication: { reference: { reference: 'Medication/medication-surgical-lidocaine', display: '利多卡因注射液' } },
          resourceType: 'MedicationAdministration',
          status: 'completed',
        },
        {
          authoredOn: '2026-08-24T08:00:00+08:00',
          id: 'med-r4',
          medicationCodeableConcept: { coding: [{ code: 'aspirin', display: '阿司匹林' }] },
          resourceType: 'MedicationRequest',
          status: 'active',
        },
      ],
    })
    const byRecord = new Map(local.filter(fact => fact.category === 'medication').map(fact => [fact.provenance.recordId, fact.itemCode]))
    expect(byRecord.get('med-r5-concept')).toEqual({ code: 'CM-DRUG-HEPARIN', display: '肝素钠注射液', system: drugConcept })
    expect(byRecord.get('med-r5-reference')?.display).toBe('利多卡因注射液')
    expect(byRecord.get('med-r4')?.display).toBe('阿司匹林')
    const ledger = evaluateClinicalFactLedger({
      candidates: local,
      evaluatedAsOf: '2026-08-24T10:00:00+08:00',
      patientId: 'pat-1',
      patientSex: 'male',
      subjectId: 'case-1',
      subjectKind: 'outpatient',
    })
    const heparinTrigger = evaluatePackTrigger({ category: 'medication', itemCodes: ['CM-DRUG-HEPARIN'], kind: 'fact', presence: 'present', requireEligible: true }, ledger)
    expect(heparinTrigger.matched).toBe(true)

    const external = transcribeVisibleSourceHistoryFacts({
      entries: [{
        clinical: { medication: { concept: { coding: [{ code: 'CM-DRUG-WARFARIN', display: '华法林钠片', system: drugConcept }] } } },
        clinicalDate: '2026-08-10T09:00:00+08:00',
        entryId: 'vh-med-r5',
        resourceType: 'MedicationStatement',
        sourceReference: 'MedicationStatement/ext-warfarin',
        title: '外院华法林',
      }],
    })
    expect(external.find(fact => fact.category === 'medication')?.itemCode).toEqual({ code: 'CM-DRUG-WARFARIN', display: '华法林钠片', system: drugConcept })
  })

  it('applies canonical categoryHint when normalizing a locally coded blood-pressure Observation via approved exact mapping', () => {
    const rawCandidates = transcribeLocalFhirFacts({
      observations: [
        {
          code: { coding: [{ code: 'HOSP-LOCAL-SBP', display: '院内收缩压', system: 'urn:hosp:local:obs' }] },
          effectiveDateTime: '2026-08-24T08:30:00+08:00',
          id: 'obs-local-sbp-1',
          issued: '2026-08-24T08:31:00+08:00',
          status: 'final',
          valueQuantity: { unit: 'mmHg', value: 128 },
        },
      ],
    })
    expect(rawCandidates).toHaveLength(1)
    expect(rawCandidates[0]!.category).toBe('laboratory')

    const mapped = applyApprovedExactConceptMappingToCandidate(rawCandidates[0]!, {
      mappingVersion: '1.0.0',
      targetConceptCode: '8480-6',
    })
    expect(mapped.category).toBe('vital-sign')
    expect(mapped.itemCode).toEqual({
      code: '8480-6',
      display: '收缩压',
      system: 'http://loinc.org',
    })

    const ledger = evaluateClinicalFactLedger({
      candidates: [mapped],
      evaluatedAsOf: '2026-08-24T10:00:00+08:00',
      patientId: 'pat-1',
      patientSex: 'male',
      subjectId: 'case-1',
      subjectKind: 'outpatient',
    })
    expect(ledger.facts[0]?.category).toBe('vital-sign')
    expect(ledger.facts[0]?.eligibleForScoringAndRedLine).toBe(true)
    const vitalTrigger = evaluatePackTrigger(
      { category: 'vital-sign', itemCodes: ['8480-6'], kind: 'fact', presence: 'present', requireEligible: true },
      ledger,
    )
    expect(vitalTrigger.matched).toBe(true)
  })

  it('supports all 5 unified ClinicalFactSubjectKind values including patient, care-plan, and diagnostic-closure', () => {
    for (const kind of ['outpatient', 'inpatient', 'patient', 'care-plan', 'diagnostic-closure'] as const) {
      const ledger = evaluateClinicalFactLedger({
        patientId: 'pat-5',
        subjectKind: kind,
        subjectId: `${kind}-sub-1`,
        evaluatedAsOf: '2026-08-24T10:00:00+08:00',
        candidates: [],
      })
      expect(ledger.subjectKind).toBe(kind)
      expect(ledger.subjectId).toBe(`${kind}-sub-1`)
    }
  })

  it('derives DiagnosticReport multi-version revision & append chains and immediately revokes all prior facts on entered-in-error without future asOf leakage', () => {
    const candidates = transcribeLocalFhirFacts({
      diagnosticReports: [
        {
          id: 'dr-ext-1',
          status: 'final',
          category: [{ coding: [{ code: 'LAB', display: 'Laboratory' }] }],
          code: { coding: [{ code: 'LAB-PANEL', display: '心梗标志物' }] },
          effectiveDateTime: '2026-08-24T08:00:00+08:00',
          issued: '2026-08-24T09:00:00+08:00',
          result: [{ reference: 'Observation/obs-ext-v1-trop' }],
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:00:00+08:00' },
        },
        {
          id: 'dr-ext-1',
          status: 'amended',
          category: [{ coding: [{ code: 'LAB', display: 'Laboratory' }] }],
          code: { coding: [{ code: 'LAB-PANEL', display: '心梗标志物' }] },
          effectiveDateTime: '2026-08-24T08:00:00+08:00',
          issued: '2026-08-24T10:00:00+08:00',
          result: [{ reference: 'Observation/obs-ext-v2-trop' }],
          meta: { versionId: '2', lastUpdated: '2026-08-24T10:00:00+08:00' },
        },
        {
          id: 'dr-ext-1',
          status: 'appended',
          category: [{ coding: [{ code: 'LAB', display: 'Laboratory' }] }],
          code: { coding: [{ code: 'LAB-PANEL', display: '心梗标志物' }] },
          effectiveDateTime: '2026-08-24T08:00:00+08:00',
          issued: '2026-08-24T11:00:00+08:00',
          result: [{ reference: 'Observation/obs-ext-v3-crea' }],
          meta: { versionId: '3', lastUpdated: '2026-08-24T11:00:00+08:00' },
        },
        {
          id: 'dr-ext-1',
          status: 'entered-in-error',
          category: [{ coding: [{ code: 'LAB', display: 'Laboratory' }] }],
          code: { coding: [{ code: 'LAB-PANEL', display: '心梗标志物' }] },
          effectiveDateTime: '2026-08-24T08:00:00+08:00',
          issued: '2026-08-24T12:00:00+08:00',
          result: [],
          meta: { versionId: '4', lastUpdated: '2026-08-24T12:00:00+08:00' },
        },
      ],
      observations: [
        {
          id: 'obs-ext-v1-trop',
          status: 'final',
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: { coding: [{ code: '89579-7', system: 'http://loinc.org', display: '高敏肌钙蛋白I' }] },
          effectiveDateTime: '2026-08-24T08:00:00+08:00',
          issued: '2026-08-24T09:00:00+08:00',
          valueQuantity: { value: 45, unit: 'ng/L' },
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:00:00+08:00' },
        },
        {
          id: 'obs-ext-v2-trop',
          status: 'amended',
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: { coding: [{ code: '89579-7', system: 'http://loinc.org', display: '高敏肌钙蛋白I' }] },
          effectiveDateTime: '2026-08-24T08:00:00+08:00',
          issued: '2026-08-24T10:00:00+08:00',
          valueQuantity: { value: 18, unit: 'ng/L' },
          meta: { versionId: '1', lastUpdated: '2026-08-24T10:00:00+08:00' },
        },
        {
          id: 'obs-ext-v3-crea',
          status: 'final',
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: { coding: [{ code: '2160-0', system: 'http://loinc.org', display: '血清肌酐' }] },
          effectiveDateTime: '2026-08-24T08:00:00+08:00',
          issued: '2026-08-24T11:00:00+08:00',
          valueQuantity: { value: 88.4, unit: 'umol/L' },
          meta: { versionId: '1', lastUpdated: '2026-08-24T11:00:00+08:00' },
        },
      ],
    })

    // T1 (09:30): v1 final troponin is active and eligible
    const atT1 = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      subjectKind: 'patient',
      subjectId: 'pat-1',
      evaluatedAsOf: '2026-08-24T09:30:00+08:00',
      candidates,
    })
    expect(atT1.facts).toHaveLength(1)
    expect(atT1.facts[0]?.value.normalizedValue).toEqual({ value: 45, unit: 'ng/L' })
    expect(atT1.facts[0]?.eligibleForScoringAndRedLine).toBe(true)

    // T2 (10:30): v2 amended supersedes v1
    const atT2 = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      subjectKind: 'patient',
      subjectId: 'pat-1',
      evaluatedAsOf: '2026-08-24T10:30:00+08:00',
      candidates,
    })
    expect(atT2.facts).toHaveLength(1)
    expect(atT2.facts[0]?.value.normalizedValue).toEqual({ value: 18, unit: 'ng/L' })
    expect(atT2.facts[0]?.recordStatus).toBe('amended')
    expect(atT2.facts[0]?.relation.supersedesFactId).toContain('obs-ext-v1-trop')
    expect(atT2.facts[0]?.eligibleForScoringAndRedLine).toBe(true)

    // T3 (11:30): v3 appended adds creatinine while keeping v2 troponin active
    const atT3 = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      subjectKind: 'patient',
      subjectId: 'pat-1',
      evaluatedAsOf: '2026-08-24T11:30:00+08:00',
      candidates,
    })
    expect(atT3.facts.filter(f => f.eligibleForScoringAndRedLine)).toHaveLength(2)
    expect(atT3.facts.map(f => f.itemCode.code).sort()).toEqual(['2160-0', '89579-7'])

    // T4 (12:30): v4 entered-in-error immediately revokes BOTH prior active facts
    const atT4 = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      subjectKind: 'diagnostic-closure',
      subjectId: 'closure-1',
      evaluatedAsOf: '2026-08-24T12:30:00+08:00',
      candidates,
    })
    expect(atT4.facts.filter(f => f.eligibleForScoringAndRedLine)).toHaveLength(0)
    expect(atT4.facts.every(f => f.recordStatus === 'entered-in-error')).toBe(true)
    expect(atT4.facts.every(f => f.ineligibleReasons.includes('entered-in-error'))).toBe(true)
  })

  it('derives revision coverage across distinct DiagnosticReport IDs only via explicit supersedesReportId and revokes exam conclusion on empty entered-in-error', () => {
    const candidates = transcribeLocalFhirFacts({
      supersedesReportId: {
        'dr-img-2': 'dr-img-1',
        'dr-img-3': 'dr-img-2',
      },
      diagnosticReports: [
        {
          id: 'dr-img-1',
          status: 'final',
          category: [{ coding: [{ code: 'RAD', display: 'Radiology' }] }],
          code: { coding: [{ code: 'CT-CHEST', display: '胸部CT平扫', system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/imaging-service' }] },
          basedOn: [{ reference: 'ServiceRequest/sr-ct-1' }],
          effectiveDateTime: '2026-08-24T09:00:00+08:00',
          issued: '2026-08-24T09:30:00+08:00',
          conclusion: '右肺上叶见6mm实性结节',
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:30:00+08:00' },
        },
        {
          id: 'dr-img-2',
          status: 'corrected',
          category: [{ coding: [{ code: 'RAD', display: 'Radiology' }] }],
          code: { coding: [{ code: 'CT-CHEST', display: '胸部CT平扫', system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/imaging-service' }] },
          basedOn: [{ reference: 'ServiceRequest/sr-ct-1' }],
          effectiveDateTime: '2026-08-24T09:00:00+08:00',
          issued: '2026-08-24T10:30:00+08:00',
          conclusion: '右肺上叶见8mm部分实性结节',
          meta: { versionId: '1', lastUpdated: '2026-08-24T10:30:00+08:00' },
        },
        {
          id: 'dr-img-3',
          status: 'entered-in-error',
          category: [{ coding: [{ code: 'RAD', display: 'Radiology' }] }],
          code: { coding: [{ code: 'CT-CHEST', display: '胸部CT平扫', system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/imaging-service' }] },
          basedOn: [{ reference: 'ServiceRequest/sr-ct-1' }],
          effectiveDateTime: '2026-08-24T09:00:00+08:00',
          issued: '2026-08-24T11:30:00+08:00',
          conclusion: '',
          meta: { versionId: '1', lastUpdated: '2026-08-24T11:30:00+08:00' },
        },
      ],
    })

    const atCorrection = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      subjectKind: 'care-plan',
      subjectId: 'plan-1',
      evaluatedAsOf: '2026-08-24T11:00:00+08:00',
      candidates,
    })
    expect(atCorrection.facts).toHaveLength(1)
    expect(atCorrection.facts[0]?.provenance.recordId).toBe('dr-img-2')
    expect(atCorrection.facts[0]?.recordStatus).toBe('corrected')
    expect(atCorrection.facts[0]?.eligibleForScoringAndRedLine).toBe(true)
    expect(atCorrection.facts[0]?.value.rawText).toBe('右肺上叶见8mm部分实性结节')
    expect(atCorrection.facts[0]?.relation.supersedesFactId).toContain('dr-img-1')

    const atRetraction = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      subjectKind: 'care-plan',
      subjectId: 'plan-1',
      evaluatedAsOf: '2026-08-24T12:00:00+08:00',
      candidates,
    })
    expect(atRetraction.facts).toHaveLength(1)
    expect(atRetraction.facts[0]?.provenance.recordId).toBe('dr-img-3')
    expect(atRetraction.facts[0]?.recordStatus).toBe('entered-in-error')
    expect(atRetraction.facts[0]?.eligibleForScoringAndRedLine).toBe(false)
    expect(atRetraction.facts[0]?.relation.supersedesFactId).toContain('dr-img-2')
  })

  it('does NOT infer supersession or retraction between independent DiagnosticReports merely sharing a ServiceRequest basedOn reference', () => {
    const candidates = transcribeLocalFhirFacts({
      diagnosticReports: [
        {
          id: 'dr-indep-1',
          status: 'final',
          category: [{ coding: [{ code: 'LAB', display: 'Laboratory' }] }],
          code: { coding: [{ code: 'LAB-PANEL', display: '电解质' }] },
          basedOn: [{ reference: 'ServiceRequest/sr-shared-1' }],
          effectiveDateTime: '2026-08-24T09:00:00+08:00',
          issued: '2026-08-24T09:30:00+08:00',
          result: [{ reference: 'Observation/obs-indep-k' }],
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:30:00+08:00' },
        },
        {
          id: 'dr-indep-2',
          status: 'entered-in-error',
          category: [{ coding: [{ code: 'LAB', display: 'Laboratory' }] }],
          code: { coding: [{ code: 'LAB-PANEL', display: '独立复核报告' }] },
          basedOn: [{ reference: 'ServiceRequest/sr-shared-1' }],
          effectiveDateTime: '2026-08-24T09:00:00+08:00',
          issued: '2026-08-24T10:30:00+08:00',
          result: [],
          meta: { versionId: '1', lastUpdated: '2026-08-24T10:30:00+08:00' },
        },
        {
          id: 'dr-indep-3',
          status: 'corrected',
          category: [{ coding: [{ code: 'LAB', display: 'Laboratory' }] }],
          code: { coding: [{ code: 'LAB-PANEL', display: '另一独立系统更正报告' }] },
          basedOn: [{ reference: 'ServiceRequest/sr-shared-1' }],
          effectiveDateTime: '2026-08-24T09:00:00+08:00',
          issued: '2026-08-24T11:30:00+08:00',
          result: [{ reference: 'Observation/obs-indep-k-2' }],
          meta: { versionId: '1', lastUpdated: '2026-08-24T11:30:00+08:00' },
        },
      ],
      observations: [
        {
          id: 'obs-indep-k',
          status: 'final',
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: { coding: [{ code: '2823-3', system: 'http://loinc.org', display: '血清钾' }] },
          effectiveDateTime: '2026-08-24T09:00:00+08:00',
          issued: '2026-08-24T09:30:00+08:00',
          valueQuantity: { value: 4.1, unit: 'mmol/L' },
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:30:00+08:00' },
        },
        {
          id: 'obs-indep-k-2',
          status: 'amended',
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: { coding: [{ code: '2823-3', system: 'http://loinc.org', display: '血清钾' }] },
          effectiveDateTime: '2026-08-24T09:00:00+08:00',
          issued: '2026-08-24T11:30:00+08:00',
          valueQuantity: { value: 4.5, unit: 'mmol/L' },
          meta: { versionId: '1', lastUpdated: '2026-08-24T11:30:00+08:00' },
        },
      ],
    })

    // After dr-indep-2 arrives as entered-in-error, dr-indep-1's valid potassium fact must remain active & eligible
    const afterRetractedSibling = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      subjectKind: 'patient',
      subjectId: 'pat-1',
      evaluatedAsOf: '2026-08-24T11:00:00+08:00',
      candidates,
    })
    expect(afterRetractedSibling.facts).toHaveLength(1)
    expect(afterRetractedSibling.facts[0]?.provenance.recordId).toBe('obs-indep-k')
    expect(afterRetractedSibling.facts[0]?.recordStatus).toBe('final')
    expect(afterRetractedSibling.facts[0]?.eligibleForScoringAndRedLine).toBe(true)

    // After dr-indep-3 arrives as corrected without explicit supersession, obs-indep-k-2 must NOT supersede obs-indep-k
    const afterCorrectedSibling = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      subjectKind: 'patient',
      subjectId: 'pat-1',
      evaluatedAsOf: '2026-08-24T12:00:00+08:00',
      candidates,
    })
    const fact1 = afterCorrectedSibling.facts.find(f => f.provenance.recordId === 'obs-indep-k')
    const fact2 = afterCorrectedSibling.facts.find(f => f.provenance.recordId === 'obs-indep-k-2')
    expect(fact1?.eligibleForScoringAndRedLine).toBe(true)
    expect(fact1?.relation.supersededByFactId).toBeNull()
    expect(fact2?.relation.supersedesFactId).toBeNull()
  })

  it('excludes facts whose effectiveAt is later than evaluatedAsOf even when ingestedAt and reportedAt are at or before evaluatedAsOf', () => {
    const candidates = transcribeLocalFhirFacts({
      diagnosticReports: [
        {
          id: 'dr-future-eff-1',
          status: 'final',
          category: [{ coding: [{ code: 'LAB', display: 'Laboratory' }] }],
          code: { coding: [{ code: 'LAB-K', display: '电解质' }] },
          effectiveDateTime: '2026-08-24T12:00:00+08:00',
          issued: '2026-08-24T09:00:00+08:00',
          result: [{ reference: 'Observation/obs-future-eff-k' }],
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:00:00+08:00' },
        },
      ],
      observations: [
        {
          id: 'obs-future-eff-k',
          status: 'final',
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: { coding: [{ code: '2823-3', system: 'http://loinc.org', display: '血清钾' }] },
          effectiveDateTime: '2026-08-24T12:00:00+08:00',
          issued: '2026-08-24T09:00:00+08:00',
          valueQuantity: { value: 6.2, unit: 'mmol/L' },
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:00:00+08:00' },
        },
      ],
      ingestedAtByObservationId: {
        'obs-future-eff-k::1': '2026-08-24T09:05:00+08:00',
      },
    })

    const beforeEffective = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      subjectKind: 'patient',
      subjectId: 'pat-1',
      evaluatedAsOf: '2026-08-24T10:00:00+08:00',
      candidates,
    })
    expect(beforeEffective.facts).toEqual([])

    const atEffective = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      subjectKind: 'patient',
      subjectId: 'pat-1',
      evaluatedAsOf: '2026-08-24T12:00:00+08:00',
      candidates,
    })
    expect(atEffective.facts).toHaveLength(1)
    expect(atEffective.facts[0]?.itemCode.code).toBe('2823-3')
    expect(atEffective.facts[0]?.eligibleForScoringAndRedLine).toBe(true)
  })

  it('retires replaced or dropped ancestor observations on corrected/amended replacement revisions while preserving prior observations on appended revisions', () => {
    // Chain:
    // v1 (09:00, final): wrong code 2823-3 (K 6.1) + dropped code 2951-2 (Na 140)
    // v2 (10:00, corrected): replaces with code 2160-0 (Cr 88) only (drops K and Na)
    // v3 (11:00, appended): appends code 13457-7 (LDL-C 3.2) -> must keep Cr 88 active!
    // v4 (12:00, corrected): replaces back with code 2823-3 (K 4.3) -> must retire Cr 88 and LDL-C 3.2 without breaking asOf=10:30!
    const candidates = transcribeLocalFhirFacts({
      diagnosticReports: [
        {
          id: 'dr-replace-chain',
          status: 'final',
          category: [{ coding: [{ code: 'LAB', display: 'Laboratory' }] }],
          code: { coding: [{ code: 'LAB-BIO', display: '生化检验' }] },
          effectiveDateTime: '2026-08-24T08:30:00+08:00',
          issued: '2026-08-24T09:00:00+08:00',
          result: [
            { reference: 'Observation/obs-v1-k' },
            { reference: 'Observation/obs-v1-na' },
          ],
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:00:00+08:00' },
        },
        {
          id: 'dr-replace-chain',
          status: 'corrected',
          category: [{ coding: [{ code: 'LAB', display: 'Laboratory' }] }],
          code: { coding: [{ code: 'LAB-BIO', display: '生化检验' }] },
          effectiveDateTime: '2026-08-24T08:30:00+08:00',
          issued: '2026-08-24T10:00:00+08:00',
          result: [{ reference: 'Observation/obs-v2-cr' }],
          meta: { versionId: '2', lastUpdated: '2026-08-24T10:00:00+08:00' },
        },
        {
          id: 'dr-replace-chain',
          status: 'appended',
          category: [{ coding: [{ code: 'LAB', display: 'Laboratory' }] }],
          code: { coding: [{ code: 'LAB-BIO', display: '生化检验' }] },
          effectiveDateTime: '2026-08-24T08:30:00+08:00',
          issued: '2026-08-24T11:00:00+08:00',
          result: [{ reference: 'Observation/obs-v3-ldl' }],
          meta: { versionId: '3', lastUpdated: '2026-08-24T11:00:00+08:00' },
        },
        {
          id: 'dr-replace-chain',
          status: 'corrected',
          category: [{ coding: [{ code: 'LAB', display: 'Laboratory' }] }],
          code: { coding: [{ code: 'LAB-BIO', display: '生化检验' }] },
          effectiveDateTime: '2026-08-24T08:30:00+08:00',
          issued: '2026-08-24T12:00:00+08:00',
          result: [{ reference: 'Observation/obs-v4-k' }],
          meta: { versionId: '4', lastUpdated: '2026-08-24T12:00:00+08:00' },
        },
      ],
      observations: [
        {
          id: 'obs-v1-k',
          status: 'final',
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: { coding: [{ code: '2823-3', system: 'http://loinc.org', display: '血清钾' }] },
          effectiveDateTime: '2026-08-24T08:30:00+08:00',
          issued: '2026-08-24T09:00:00+08:00',
          valueQuantity: { value: 6.1, unit: 'mmol/L' },
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:00:00+08:00' },
        },
        {
          id: 'obs-v1-na',
          status: 'final',
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: { coding: [{ code: '2951-2', system: 'http://loinc.org', display: '血清钠' }] },
          effectiveDateTime: '2026-08-24T08:30:00+08:00',
          issued: '2026-08-24T09:00:00+08:00',
          valueQuantity: { value: 140, unit: 'mmol/L' },
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:00:00+08:00' },
        },
        {
          id: 'obs-v2-cr',
          status: 'corrected',
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: { coding: [{ code: '2160-0', system: 'http://loinc.org', display: '血清肌酐' }] },
          effectiveDateTime: '2026-08-24T08:30:00+08:00',
          issued: '2026-08-24T10:00:00+08:00',
          valueQuantity: { value: 88, unit: 'umol/L' },
          meta: { versionId: '1', lastUpdated: '2026-08-24T10:00:00+08:00' },
        },
        {
          id: 'obs-v3-ldl',
          status: 'final',
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: { coding: [{ code: '13457-7', system: 'http://loinc.org', display: 'LDL-C' }] },
          effectiveDateTime: '2026-08-24T08:30:00+08:00',
          issued: '2026-08-24T11:00:00+08:00',
          valueQuantity: { value: 3.2, unit: 'mmol/L' },
          meta: { versionId: '1', lastUpdated: '2026-08-24T11:00:00+08:00' },
        },
        {
          id: 'obs-v4-k',
          status: 'corrected',
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: { coding: [{ code: '2823-3', system: 'http://loinc.org', display: '血清钾' }] },
          effectiveDateTime: '2026-08-24T08:30:00+08:00',
          issued: '2026-08-24T12:00:00+08:00',
          valueQuantity: { value: 4.3, unit: 'mmol/L' },
          meta: { versionId: '1', lastUpdated: '2026-08-24T12:00:00+08:00' },
        },
      ],
    })

    // At 09:30 (< v2): v1 K and Na are active & eligible
    const atT1 = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      subjectKind: 'patient',
      subjectId: 'pat-1',
      evaluatedAsOf: '2026-08-24T09:30:00+08:00',
      candidates,
    })
    expect(atT1.facts.filter(f => f.eligibleForScoringAndRedLine).map(f => f.itemCode.code).toSorted())
      .toEqual(['2823-3', '2951-2'])

    // At 10:30 (>= v2 corrected, < v3): v1 K & Na MUST be retired (ineligible), ONLY Cr (2160-0) is active & eligible
    const atT2 = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      subjectKind: 'patient',
      subjectId: 'pat-1',
      evaluatedAsOf: '2026-08-24T10:30:00+08:00',
      candidates,
    })
    expect(atT2.facts.filter(f => f.eligibleForScoringAndRedLine).map(f => f.itemCode.code))
      .toEqual(['2160-0'])
    expect(atT2.facts.filter(f => f.itemCode.code === '2823-3' && f.recordStatus !== 'entered-in-error'))
      .toEqual([])
    expect(atT2.facts.filter(f => f.itemCode.code === '2951-2' && f.recordStatus !== 'entered-in-error'))
      .toEqual([])

    // At 11:30 (>= v3 appended): BOTH Cr (2160-0) from v2 AND appended LDL-C (13457-7) from v3 are active & eligible!
    const atT3 = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      subjectKind: 'patient',
      subjectId: 'pat-1',
      evaluatedAsOf: '2026-08-24T11:30:00+08:00',
      candidates,
    })
    expect(atT3.facts.filter(f => f.eligibleForScoringAndRedLine).map(f => f.itemCode.code).toSorted())
      .toEqual(['13457-7', '2160-0'])

    // At 12:30 (>= v4 corrected): Cr & LDL-C are retired, ONLY new K 4.3 is active & eligible!
    const atT4 = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      subjectKind: 'patient',
      subjectId: 'pat-1',
      evaluatedAsOf: '2026-08-24T12:30:00+08:00',
      candidates,
    })
    const eligibleT4 = atT4.facts.filter(f => f.eligibleForScoringAndRedLine)
    expect(eligibleT4).toHaveLength(1)
    expect(eligibleT4[0]?.itemCode.code).toBe('2823-3')
    expect(eligibleT4[0]?.value.normalizedValue).toEqual({ value: 4.3, unit: 'mmol/L' })

    // Stable source Observation.identifier links code A -> code B directly across a corrected revision
    const stableIdCandidates = transcribeLocalFhirFacts({
      diagnosticReports: [
        {
          id: 'dr-stable-id',
          status: 'final',
          category: [{ coding: [{ code: 'LAB', display: 'Laboratory' }] }],
          code: { coding: [{ code: 'LAB-1', display: '生化' }] },
          effectiveDateTime: '2026-08-24T08:30:00+08:00',
          issued: '2026-08-24T09:00:00+08:00',
          result: [{ reference: 'Observation/obs-stable-v1' }],
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:00:00+08:00' },
        },
        {
          id: 'dr-stable-id',
          status: 'corrected',
          category: [{ coding: [{ code: 'LAB', display: 'Laboratory' }] }],
          code: { coding: [{ code: 'LAB-1', display: '生化' }] },
          effectiveDateTime: '2026-08-24T08:30:00+08:00',
          issued: '2026-08-24T10:00:00+08:00',
          result: [{ reference: 'Observation/obs-stable-v2' }],
          meta: { versionId: '2', lastUpdated: '2026-08-24T10:00:00+08:00' },
        },
      ],
      observations: [
        {
          id: 'obs-stable-v1',
          identifier: [{ system: 'urn:clinmesh:external-report-observation:lis:R1', value: 'row-1' }],
          status: 'final',
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: { coding: [{ code: '2823-3', system: 'http://loinc.org', display: '血清钾' }] },
          effectiveDateTime: '2026-08-24T08:30:00+08:00',
          issued: '2026-08-24T09:00:00+08:00',
          valueQuantity: { value: 6.0, unit: 'mmol/L' },
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:00:00+08:00' },
        },
        {
          id: 'obs-stable-v2',
          identifier: [{ system: 'urn:clinmesh:external-report-observation:lis:R1', value: 'row-1' }],
          status: 'corrected',
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: { coding: [{ code: '2160-0', system: 'http://loinc.org', display: '血清肌酐' }] },
          effectiveDateTime: '2026-08-24T08:30:00+08:00',
          issued: '2026-08-24T10:00:00+08:00',
          valueQuantity: { value: 92, unit: 'umol/L' },
          meta: { versionId: '1', lastUpdated: '2026-08-24T10:00:00+08:00' },
        },
      ],
    })
    const stableAtV2 = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      subjectKind: 'patient',
      subjectId: 'pat-1',
      evaluatedAsOf: '2026-08-24T10:05:00+08:00',
      candidates: stableIdCandidates,
    })
    expect(stableAtV2.facts).toHaveLength(1)
    expect(stableAtV2.facts[0]?.itemCode.code).toBe('2160-0')
    expect(stableAtV2.facts[0]?.recordStatus).toBe('corrected')
    expect(stableAtV2.facts[0]?.eligibleForScoringAndRedLine).toBe(true)
    expect(stableAtV2.facts[0]?.relation.supersedesFactId).toContain('obs-stable-v1')
  })

  it('maps corrected reports and observations to recordStatus=corrected while keeping amended/appended as amended and scorable', () => {
    const candidates = transcribeLocalFhirFacts({
      diagnosticReports: [
        {
          id: 'dr-corr-lab',
          status: 'corrected',
          category: [{ coding: [{ code: 'LAB', display: 'Laboratory' }] }],
          code: { coding: [{ code: 'CBC', display: '血常规' }] },
          effectiveDateTime: '2026-08-24T09:00:00+08:00',
          issued: '2026-08-24T09:30:00+08:00',
          result: [{ reference: 'Observation/obs-corr-child-final' }],
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:30:00+08:00' },
        },
        {
          id: 'dr-append-img',
          status: 'appended',
          category: [{ coding: [{ code: 'RAD', display: 'Radiology' }] }],
          code: { coding: [{ code: 'CT-CHEST', display: '胸部CT平扫', system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/imaging-service' }] },
          effectiveDateTime: '2026-08-24T09:00:00+08:00',
          issued: '2026-08-24T09:35:00+08:00',
          conclusion: '补充说明：纵隔未见肿大淋巴结',
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:35:00+08:00' },
        },
        {
          id: 'dr-amend-img',
          status: 'amended',
          category: [{ coding: [{ code: 'RAD', display: 'Radiology' }] }],
          code: { coding: [{ code: 'CXR', display: '胸片', system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/imaging-service' }] },
          effectiveDateTime: '2026-08-24T09:00:00+08:00',
          issued: '2026-08-24T09:40:00+08:00',
          conclusion: '双肺纹理增粗',
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:40:00+08:00' },
        },
      ],
      observations: [
        {
          id: 'obs-corr-child-final',
          status: 'final',
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: { coding: [{ code: '6690-2', system: 'http://loinc.org', display: '白细胞计数' }] },
          effectiveDateTime: '2026-08-24T09:00:00+08:00',
          issued: '2026-08-24T09:30:00+08:00',
          valueQuantity: { value: 6.5, unit: '10^9/L' },
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:30:00+08:00' },
        },
        {
          id: 'obs-corr-standalone',
          status: 'corrected',
          category: [{ coding: [{ code: 'laboratory' }] }],
          code: { coding: [{ code: '2823-3', system: 'http://loinc.org', display: '血清钾' }] },
          effectiveDateTime: '2026-08-24T09:00:00+08:00',
          issued: '2026-08-24T09:32:00+08:00',
          valueQuantity: { value: 4.1, unit: 'mmol/L' },
          meta: { versionId: '1', lastUpdated: '2026-08-24T09:32:00+08:00' },
        },
      ],
    })
    const ledger = evaluateClinicalFactLedger({
      patientId: 'pat-1',
      subjectKind: 'patient',
      subjectId: 'pat-1',
      evaluatedAsOf: '2026-08-24T10:00:00+08:00',
      candidates,
    })
    const byRecord = new Map(ledger.facts.map(f => [f.provenance.recordId, f]))
    expect(byRecord.get('obs-corr-child-final')).toMatchObject({
      recordStatus: 'corrected',
      eligibleForScoringAndRedLine: true,
    })
    expect(byRecord.get('obs-corr-standalone')).toMatchObject({
      recordStatus: 'corrected',
      eligibleForScoringAndRedLine: true,
    })
    expect(byRecord.get('dr-append-img')).toMatchObject({
      recordStatus: 'amended',
      eligibleForScoringAndRedLine: true,
    })
    expect(byRecord.get('dr-amend-img')).toMatchObject({
      recordStatus: 'amended',
      eligibleForScoringAndRedLine: true,
    })
  })
})
