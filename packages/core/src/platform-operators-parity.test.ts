import { describe, expect, it } from 'vitest'
import type { ClinicalScoreId } from '@clinmesh/contracts/clinical-scores'
import type { PlatformOperatorInput, ScorableFact } from '@clinmesh/contracts/disease-pack-operators'
import { evaluateClinicalScores, type ClinicalScoreObjectiveFacts } from './clinical-scores.ts'
import { transcribeLocalFhirFacts, type FhirMedicationLike } from './clinical-fact-ledger.ts'
import { getPlatformOperator } from './platform-operators.ts'

function fact(code: string, value: ScorableFact['value']['normalizedValue'], overrides: Partial<ScorableFact> = {}): ScorableFact {
  return {
    category: 'laboratory', effectiveAt: '2026-12-09T00:00:00Z', eligibleForScoringAndRedLine: true,
    factId: code, ingestedAt: '2026-12-09T00:00:00Z', institutionScope: 'local',
    itemCode: { code, display: code, system: 'http://loinc.org' }, presence: 'present', recordStatus: 'final',
    reportedAt: null, specimenOrSite: null, value: { normalizedValue: value, rawText: '' }, ...overrides,
  }
}
const q = (code: string, value: number, unit: string, overrides: Partial<ScorableFact> = {}) => fact(code, { value, unit }, overrides)
const bedside = (code: string, value: string | number | boolean) => fact(code, value, { category: 'bedside-questionnaire' })
const diagnosis = (code: string) => fact(code, null, { category: 'diagnosis' })
const medication = (effectiveAt: string | null = '2026-12-05T00:00:00Z', presence: ScorableFact['presence'] = 'present') => fact('atorvastatin', { code: 'atorvastatin', display: '阿托伐他汀', system: 'test' }, {
  category: 'medication', effectiveAt, presence,
  medicationExposure: { resourceType: 'MedicationRequest', reference: 'MedicationRequest/statin', requestReference: null, status: 'active', startAt: effectiveAt, endAt: null, durationMs: null },
})
const specimen = (specimenId: string) => ({ label: '血清', specimenId })
const source = { label: '合成对拍', reference: 'Observation/parity', versionId: '1' }

function compare(id: string, scoreId: ClinicalScoreId, request: PlatformOperatorInput, objective: ClinicalScoreObjectiveFacts): void {
  const old = evaluateClinicalScores(objective).find(score => score.id === scoreId)!
  const actual = getPlatformOperator(id, 1)!.evaluate(request)
  if (old.status === 'incomplete') {
    expect(actual).toEqual({ kind: 'unavailable', reason: 'insufficient-input' })
  } else {
    expect(actual).toMatchObject({ kind: 'score', value: old.value, band: old.tierCode, inputsMissing: old.missingInputs })
  }
  expect(getPlatformOperator(id, 1)!.evaluate({ ...request, facts: request.facts.toReversed() })).toEqual(actual)
}

const formulas = [
  ['ckd-epi-2021', 'ckd-epi-2021-egfr'], ['cockcroft-gault', 'cockcroft-gault-crcl'],
  ['grace-acs', 'grace-acs'], ['timi-ua-nstemi', 'timi-ua-nstemi'],
  ['precise-dapt', 'precise-dapt'], ['ascvd-ldl-target', 'ascvd-ldl-target'],
] as const

describe('六公式迁移前后逐项对拍', () => {
  it.each(formulas)('%s 保留边界值、单位、显式阴性与逐项缺失的原函数结果', (id, scoreId) => {
    for (const ageYears of [18, 65, 120]) for (const sex of ['male', 'female'] as const) for (const creatinine of [0.1, 0.9, 30]) {
      const scr = { value: creatinine * 88.4, unit: 'umol/L' }
      const objective: ClinicalScoreObjectiveFacts = {
        ageYears: { value: ageYears }, sex: { value: sex }, serumCreatinine: { value: scr },
        confirmedDiagnoses: ['I21.4', 'I10', 'E11.9'].map(code => ({ code, source })),
        weightKg: { value: 60 }, heartRateBpm: { value: 80 }, systolicBpMmHg: { value: 130 },
        hemoglobin: { value: { value: 110, unit: 'g/L' } }, wbc: { value: { value: 8, unit: '10*9/L' } },
        ldlCholesterol: { value: { value: 5, unit: 'mmol/L' } }, killipClass: { value: 'I' },
        cardiacArrestOnAdmission: { value: false }, stSegmentDeviation: { value: false },
        aspirinUsedLast7Days: { value: false }, knownCoronaryRevascularizationOrStenosisGe50: { value: false },
        anginaEpisodes24h: { value: 0 }, priorBleedingHistory: { value: 'negative' },
        elevatedCardiacBiomarker: { value: false }, pciDaptIndication: { value: true },
      }
      const facts = [
        q('2160-0', scr.value, scr.unit), q('29463-7', 60, 'kg', { category: 'vital-sign' }),
        q('8867-4', 80, '/min', { category: 'vital-sign' }), q('8480-6', 130, 'mmHg', { category: 'vital-sign' }),
        q('718-7', 110, 'g/L'), q('6690-2', 8, '10*9/L'), q('13457-7', 5, 'mmol/L'),
        ...['I21.4', 'I10', 'E11.9'].map(diagnosis), fact('36.0700', null, { category: 'procedure', sourceStatus: 'completed' }),
        bedside('killip-class', 'I'), bedside('cardiac-arrest-on-admission', false), bedside('st-segment-deviation', false),
        bedside('aspirin-used-last-7-days', false), bedside('known-coronary-stenosis-ge-50', false),
        bedside('angina-episodes-24h', 0), bedside('prior-bleeding-history', 'negative'), q('89579-7', 1, 'ng/L', { abnormal: false }),
      ]
      if (id === 'ascvd-ldl-target' || id === 'timi-ua-nstemi') {
        objective.priorCoronaryRevascularization = { value: true }
        objective.knownCoronaryRevascularizationOrStenosisGe50 = { value: true }
      }
      const request = { asOf: '2026-12-10T00:00:00Z', facts, params: {}, subject: { ageYears, sex } }
      compare(id, scoreId, request, objective)
      compare(id, scoreId, { ...request, facts: facts.filter(f => f.category !== 'diagnosis') }, { ...objective, confirmedDiagnoses: [] })
      const missingByCode = [
        ['2160-0', 'serumCreatinine'], ['29463-7', 'weightKg'], ['8867-4', 'heartRateBpm'], ['8480-6', 'systolicBpMmHg'],
        ['718-7', 'hemoglobin'], ['6690-2', 'wbc'], ['13457-7', 'ldlCholesterol'], ['killip-class', 'killipClass'],
        ['cardiac-arrest-on-admission', 'cardiacArrestOnAdmission'], ['st-segment-deviation', 'stSegmentDeviation'],
        ['aspirin-used-last-7-days', 'aspirinUsedLast7Days'], ['known-coronary-stenosis-ge-50', 'knownCoronaryRevascularizationOrStenosisGe50'],
        ['angina-episodes-24h', 'anginaEpisodes24h'], ['prior-bleeding-history', 'priorBleedingHistory'], ['89579-7', 'elevatedCardiacBiomarker'],
        ['36.0700', 'pciDaptIndication'],
      ] as const
      for (const [code, key] of missingByCode) {
        const missing = { ...objective }
        delete missing[key]
        if (id === 'ascvd-ldl-target' || id === 'timi-ua-nstemi') {
          if (code === '36.0700') {
            delete missing.priorCoronaryRevascularization
            missing.knownCoronaryRevascularizationOrStenosisGe50 = { value: false }
          } else if (key === 'knownCoronaryRevascularizationOrStenosisGe50') {
            missing.knownCoronaryRevascularizationOrStenosisGe50 = { value: true }
          }
        }
        compare(id, scoreId, { ...request, facts: facts.filter(f => f.itemCode.code !== code) }, missing)
      }
      const noAge = { ...objective }
      delete noAge.ageYears
      compare(id, scoreId, { ...request, subject: { ageYears: null, sex } }, noAge)
      const noSex = { ...objective }
      delete noSex.sex
      compare(id, scoreId, { ...request, subject: { ageYears, sex: 'unknown' } }, noSex)
    }
  })
})

function primaryPrevention(ageYears: number, smoking: 'current' | 'never', systolic: number, tc: number, hdl: number, ldl: number) {
  const objective: ClinicalScoreObjectiveFacts = {
    ageYears: { value: ageYears }, sex: { value: 'female' }, confirmedDiagnoses: [{ code: 'I10', source }],
    serumCreatinine: { value: { value: 0.8, unit: 'mg/dL' } }, weightKg: { value: 70 }, heightCm: { value: 172 },
    systolicBpMmHg: { value: systolic }, diastolicBpMmHg: { value: 78 }, smokingStatus: { value: smoking },
    ldlCholesterol: { value: { value: ldl, unit: 'mmol/L' } }, totalCholesterol: { value: { value: tc, unit: 'mmol/L' } },
    hdlCholesterol: { value: { value: hdl, unit: 'mmol/L' } },
  }
  const request: PlatformOperatorInput = {
    asOf: '2026-12-10T00:00:00Z', subject: { ageYears, sex: 'female' }, params: {}, facts: [
      diagnosis('I10'), q('2160-0', 0.8, 'mg/dL'), q('29463-7', 70, 'kg', { category: 'vital-sign' }),
      q('8302-2', 172, 'cm', { category: 'vital-sign' }), q('8480-6', systolic, 'mmHg', { category: 'vital-sign' }),
      q('8462-4', 78, 'mmHg', { category: 'vital-sign' }), bedside('smoking-status', smoking),
      q('13457-7', ldl, 'mmol/L'), q('2093-3', tc, 'mmol/L', { specimenOrSite: specimen('tc') }),
      q('2085-9', hdl, 'mmol/L', { specimenOrSite: specimen('hdl') }),
    ],
  }
  return { objective, request }
}

describe('ASCVD 标本与降脂治疗语义对拍', () => {
  it.each([false, true])('原生同源报告的标本组保留旧提取器配对，显式不同 Specimen 仍不配对：%s', different => {
    const { objective, request } = primaryPrevention(50, 'current', 148, 6.5, 1.1, 2.2)
    objective.sameSpecimenTcHdl = !different
    const facts = request.facts.map(f => !['2093-3', '2085-9'].includes(f.itemCode.code) ? f : { ...f,
      specimenOrSite: different ? f.specimenOrSite : null,
      sourceContext: { encounterId: null, codes: [f.itemCode.code], text: f.itemCode.display, clinicalStatus: null, onsetAt: null, specimenGroup: 'DiagnosticReport/original' },
    })
    compare('ascvd-ldl-target', 'ascvd-ldl-target', { ...request, facts }, objective)
  })
  it('重复用药记录仍以首次治疗前的血脂作为基线，不把治疗后结果当作基线', () => {
    const { objective, request } = primaryPrevention(52, 'never', 122, 3.9, 1.3, 2.1)
    objective.lipidLoweringMedicationActive = { value: true }
    objective.pretreatmentLdlCholesterol = { value: { value: 5.2, unit: 'mmol/L' } }
    compare('ascvd-ldl-target', 'ascvd-ldl-target', { ...request, facts: [
      ...request.facts, medication(), { ...medication('2026-12-08T00:00:00Z'), factId: 'repeat-dose' },
      q('13457-7', 5.2, 'mmol/L', { effectiveAt: '2026-12-01T00:00:00Z', factId: 'baseline-ldl' }),
      q('13457-7', 2.4, 'mmol/L', { effectiveAt: '2026-12-06T00:00:00Z', factId: 'treated-ldl' }),
    ] }, objective)
  })

  it.each([false, true])('TIMI 同样沿用降脂治疗及治疗前血脂语义，treated=%s', treated => {
    const { objective, request } = primaryPrevention(52, 'current', 122, 3.9, 1.3, 2.1)
    objective.confirmedDiagnoses.push({ code: 'I21.4', source })
    objective.familyHistoryPrematureCad = { value: false }
    objective.knownCoronaryRevascularizationOrStenosisGe50 = { value: false }
    objective.aspirinUsedLast7Days = { value: false }
    objective.anginaEpisodes24h = { value: 0 }
    objective.stSegmentDeviation = { value: false }
    objective.elevatedCardiacBiomarker = { value: false }
    if (treated) objective.lipidLoweringMedicationActive = { value: true }
    compare('timi-ua-nstemi', 'timi-ua-nstemi', { ...request, facts: [
      ...request.facts, diagnosis('I21.4'), ...(treated ? [medication()] : []),
      bedside('family-history-premature-cad', false), bedside('known-coronary-stenosis-ge-50', false),
      bedside('aspirin-used-last-7-days', false), bedside('angina-episodes-24h', 0), bedside('st-segment-deviation', false),
      q('89579-7', 1, 'ng/L', { abnormal: false }),
    ] }, objective)
  })

  it.each(['different', 'unknown', 'same'] as const)('TC/HDL 配对 %s，不以标签或采血时间推断同标本', pairing => {
    const { objective, request } = primaryPrevention(50, 'current', 148, 6.5, 1.1, 2.2)
    objective.sameSpecimenTcHdl = pairing === 'same'
    const facts = request.facts.map(f => ['2093-3', '2085-9'].includes(f.itemCode.code)
      ? { ...f, specimenOrSite: pairing === 'unknown' ? { label: '血清', specimenId: null } : specimen(pairing === 'same' ? 'paired' : f.itemCode.code) } : f)
    compare('ascvd-ldl-target', 'ascvd-ldl-target', { ...request, facts }, objective)
  })

  it.each(['untreated', 'no-baseline', 'baseline', 'unknown-start', 'absent'] as const)('治疗状态 %s 保留治疗前基线及缺项', state => {
    const { objective, request } = primaryPrevention(52, 'never', 122, 3.9, 1.3, 2.1)
    objective.sameSpecimenTcHdl = false
    const facts = [...request.facts]
    if (state !== 'untreated') facts.push(medication(state === 'unknown-start' ? null : '2026-12-05T00:00:00Z', state === 'absent' ? 'absent' : 'present'))
    if (state !== 'untreated' && state !== 'absent') objective.lipidLoweringMedicationActive = { value: true }
    if (state === 'baseline') {
      const value = { value: 5.2, unit: 'mmol/L' }
      objective.pretreatmentLdlCholesterol = { value }
      facts.push(q('13457-7', value.value, value.unit, { effectiveAt: '2026-12-01T00:00:00Z', factId: 'pre-ldl' }))
    }
    compare('ascvd-ldl-target', 'ascvd-ldl-target', { ...request, facts }, objective)
  })

  it('治疗前最新 TC 单点不挤掉较早同标本 TC/HDL 对，治疗开始时点仍可作为基线', () => {
    const { objective, request } = primaryPrevention(50, 'current', 148, 3.9, 1.3, 2.1)
    objective.lipidLoweringMedicationActive = { value: true }
    objective.pretreatmentLdlCholesterol = { value: { value: 3.5, unit: 'mmol/L' } }
    objective.pretreatmentTotalCholesterol = { value: { value: 5.4, unit: 'mmol/L' } }
    objective.pretreatmentHdlCholesterol = { value: { value: 1.1, unit: 'mmol/L' } }
    objective.pretreatmentSameSpecimenTcHdl = false
    objective.pretreatmentNonHdlPairedTcCholesterol = { value: { value: 6.5, unit: 'mmol/L' } }
    objective.pretreatmentNonHdlPairedHdlCholesterol = { value: { value: 1.1, unit: 'mmol/L' } }
    compare('ascvd-ldl-target', 'ascvd-ldl-target', { ...request, facts: [
      ...request.facts, medication(),
      q('13457-7', 3.5, 'mmol/L', { effectiveAt: '2026-12-05T00:00:00Z', factId: 'pre-ldl' }),
      q('2093-3', 6.5, 'mmol/L', { effectiveAt: '2026-12-01T00:00:00Z', factId: 'pre-tc', specimenOrSite: specimen('baseline') }),
      q('2085-9', 1.1, 'mmol/L', { effectiveAt: '2026-12-01T00:00:00Z', factId: 'pre-hdl', specimenOrSite: specimen('baseline') }),
      q('2093-3', 5.4, 'mmol/L', { effectiveAt: '2026-12-03T00:00:00Z', factId: 'pre-tc-later', specimenOrSite: specimen('later') }),
    ] }, objective)
  })
})


function medicationFacts(medications: FhirMedicationLike[]): ScorableFact[] {
  return transcribeLocalFhirFacts({ medications }).map(f => fact(f.itemCode.code, f.value.normalizedValue, {
    category: f.category, factId: f.factId, effectiveAt: f.effectiveAt, itemCode: f.itemCode,
    presence: f.presence === 'absent' ? 'absent' : 'present',
    ...(f.medicationExposure === undefined ? {} : { medicationExposure: f.medicationExposure }),
  }))
}
const statinOrder: FhirMedicationLike = {
  resourceType: 'MedicationRequest', id: 'statin', status: 'active', authoredOn: '2026-12-05T00:00:00Z',
  medication: { concept: { coding: [{ code: 'atorvastatin', display: '阿托伐他汀', system: 'test' }] } },
}

function compareLipidExposure(medications: FhirMedicationLike[], treated: boolean, withBaseline: boolean, asOf = '2026-12-10T00:00:00Z', sampledAt = '2026-12-09T00:00:00Z') {
  for (const id of ['ascvd-ldl-target', 'timi-ua-nstemi'] as const) {
    const timi = id === 'timi-ua-nstemi'
    const { objective, request } = primaryPrevention(52, timi ? 'current' : 'never', 122, 3.9, 1.3, 2.1)
    if (timi) {
      objective.confirmedDiagnoses.push({ code: 'I21.4', source })
      Object.assign(objective, {
        familyHistoryPrematureCad: { value: false }, knownCoronaryRevascularizationOrStenosisGe50: { value: false },
        aspirinUsedLast7Days: { value: false }, anginaEpisodes24h: { value: 0 },
        stSegmentDeviation: { value: false }, elevatedCardiacBiomarker: { value: false },
      })
    }
    if (treated) objective.lipidLoweringMedicationActive = { value: true }
    if (treated && withBaseline) objective.pretreatmentLdlCholesterol = { value: { value: 5.2, unit: 'mmol/L' } }
    const facts = [...request.facts.map(f => f.category === 'laboratory' ? { ...f, effectiveAt: sampledAt } : f), ...medicationFacts(medications), ...(withBaseline
      ? [q('13457-7', 5.2, 'mmol/L', { factId: 'old-ldl', effectiveAt: '2026-08-01T00:00:00Z' })] : [])]
    if (timi) facts.push(diagnosis('I21.4'), bedside('family-history-premature-cad', false), bedside('known-coronary-stenosis-ge-50', false),
      bedside('aspirin-used-last-7-days', false), bedside('angina-episodes-24h', 0), bedside('st-segment-deviation', false),
      q('89579-7', 1, 'ng/L', { abnormal: false }))
    const input = { ...request, asOf, facts }
    compare(id, id, input, objective)
    expect(getPlatformOperator(id, 1)!.evaluate(input)).toMatchObject(treated && !withBaseline
      ? { kind: 'unavailable', reason: 'insufficient-input' }
      : { kind: 'score', value: timi ? treated ? 1 : 0 : treated ? 2.6 : 3.4, band: timi ? 'low' : treated ? 'high' : 'low' })
  }
}

describe('ASCVD/TIMI 按状态、疗程、实际给发药与判断时点解析降脂暴露', () => {
  const oldCourse = { authoredOn: '2026-09-01T00:00:00Z', effectiveDosePeriod: { start: '2026-09-01T00:00:00Z', end: '2026-09-10T00:00:00Z' } }
  it.each(['cancelled', 'stopped', 'completed', 'on-hold', 'not-taken'] as const)('%s 历史处方不污染当前血脂或旧高 LDL', status => {
    for (const baseline of [false, true]) compareLipidExposure([{ ...statinOrder, ...oldCourse, status }], false, baseline)
  })
  it.each([
    { ...oldCourse },
    { authoredOn: '2026-09-01T00:00:00Z', dosageInstruction: [{ timing: { repeat: { boundsDuration: { value: 9, code: 'd' } } } }] },
    { authoredOn: '2026-09-01T00:00:00Z', dispenseRequest: { expectedSupplyDuration: { value: 9, code: 'd' } } },
    { authoredOn: '2026-09-01T00:00:00Z', status: 'stopped', statusChanged: '2026-09-10T00:00:00Z' },
    { authoredOn: '2026-09-01T00:00:00Z', status: 'completed' },
  ])('过期疗程或终态记录不会无限延长暴露：%j', course => {
    for (const baseline of [false, true]) compareLipidExposure([{ ...statinOrder, ...course }], false, baseline)
  })
  it('开始时间未知但明确结束且已过洗脱期的记录不污染当前指标', () => {
    compareLipidExposure([{
      resourceType: 'MedicationRequest', id: 'undated-start', status: 'active', medication: { concept: { text: '阿托伐他汀' } },
      effectiveDosePeriod: { end: '2026-09-10T00:00:00Z' },
    }], false, true)
  })
  it.each([false, true])('有效在用治疗保留基线/缺项，baseline=%s', baseline => compareLipidExposure([statinOrder], true, baseline))
  it('停用疗程的 28 天洗脱边界闭合，下一毫秒使用未治疗指标', () => {
    const order = { ...statinOrder, status: 'stopped', effectiveDosePeriod: { start: '2026-11-01T00:00:00Z', end: '2026-11-12T00:00:00Z' } }
    compareLipidExposure([order], true, true, '2026-12-10T00:00:00Z', '2026-12-10T00:00:00Z')
    compareLipidExposure([order], false, true, '2026-12-10T00:00:00.001Z', '2026-12-10T00:00:00.001Z')
  })
  it.each(['MedicationDispense', 'MedicationAdministration'] as const)('%s 的有效执行时间替代开方时间，有限供应不无限续期', resourceType => {
    const delivery: FhirMedicationLike = {
      resourceType, id: 'delivery', status: 'completed',
      ...(resourceType === 'MedicationDispense'
        ? { authorizingPrescription: [{ reference: 'MedicationRequest/statin' }], whenHandedOver: '2026-09-01T00:00:00Z', daysSupply: { value: 9, code: 'd' } }
        : { request: { reference: 'MedicationRequest/statin' }, occurrencePeriod: { start: '2026-09-01T00:00:00Z', end: '2026-09-10T00:00:00Z' } }),
    }
    compareLipidExposure([{ ...statinOrder, authoredOn: '2026-08-31T00:00:00Z' }, delivery], false, true)
    const recent = resourceType === 'MedicationDispense'
      ? { ...delivery, whenHandedOver: '2026-12-08T00:00:00Z' }
      : { ...delivery, occurrencePeriod: { start: '2026-12-08T00:00:00Z', end: '2026-12-08T00:00:00Z' } }
    compareLipidExposure([statinOrder, recent], true, true)
  })
  it('已经停药但最近标本仍处于暴露窗口时，继续使用未治疗基线', () => {
    compareLipidExposure([{ ...statinOrder, status: 'stopped', effectiveDosePeriod: { start: '2026-12-01T00:00:00Z', end: '2026-12-09T00:00:00Z' } }], true, true, '2027-02-01T00:00:00Z')
  })
  it('重启治疗可用前一疗程洗脱后的最新未治疗血脂，不能固定取最早开方之前', () => {
    const { objective, request } = primaryPrevention(52, 'never', 122, 3.9, 1.3, 2.1)
    objective.lipidLoweringMedicationActive = { value: true }
    objective.pretreatmentLdlCholesterol = { value: { value: 5.2, unit: 'mmol/L' } }
    compare('ascvd-ldl-target', 'ascvd-ldl-target', { ...request, facts: [...request.facts,
      ...medicationFacts([{ ...statinOrder, id: 'old', ...oldCourse, status: 'completed' }, statinOrder]),
      q('13457-7', 5.2, 'mmol/L', { factId: 'restart-baseline', effectiveAt: '2026-12-01T00:00:00Z' }),
    ] }, objective)
  })
})

describe('冠脉血运重建 Procedure 证据', () => {
  it.each(['00.66', '36.0700', '36.1000', 'CABG'] as const)('%s 无 ASCVD 诊断或狭窄阳性仍进入二级预防', code => {
    const { objective, request } = primaryPrevention(52, 'never', 122, 3.9, 1.3, 2.1)
    objective.confirmedDiagnoses = []
    objective.priorCoronaryRevascularization = { value: true }
    objective.knownCoronaryRevascularizationOrStenosisGe50 = { value: true }
    const input = { ...request, facts: [...request.facts.filter(f => f.category !== 'diagnosis'),
      bedside('known-coronary-stenosis-ge-50', false), fact(code, null, { category: 'procedure', sourceStatus: 'completed' })] }
    compare('ascvd-ldl-target', 'ascvd-ldl-target', input, objective)
    expect(getPlatformOperator('ascvd-ldl-target', 1)!.evaluate(input)).toMatchObject({ kind: 'score', band: 'very-high', value: 1.8 })
  })
  it.each(['in-progress', 'not-done', 'stopped', 'preparation', undefined])('未完成手术 %s 不能当作既往血运重建', status => {
    const { objective, request } = primaryPrevention(52, 'never', 122, 3.9, 1.3, 2.1)
    compare('ascvd-ldl-target', 'ascvd-ldl-target', { ...request, facts: [...request.facts,
      fact('36.1000', null, { category: 'procedure', ...(status === undefined ? {} : { sourceStatus: status }) })] }, objective)
  })
})
