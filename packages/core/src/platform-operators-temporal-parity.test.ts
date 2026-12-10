import { describe, expect, it } from 'vitest'
import type { ClinicalScoreId } from '@clinmesh/contracts/clinical-scores'
import type { PlatformOperatorInput, ScorableFact } from '@clinmesh/contracts/disease-pack-operators'
import { evaluateClinicalScores, type ClinicalScoreObjectiveFacts } from './clinical-scores.ts'
import { getPlatformOperator } from './platform-operators.ts'

const formulas = [
  ['ckd-epi-2021', 'ckd-epi-2021-egfr'], ['cockcroft-gault', 'cockcroft-gault-crcl'],
  ['grace-acs', 'grace-acs'], ['timi-ua-nstemi', 'timi-ua-nstemi'],
  ['precise-dapt', 'precise-dapt'], ['ascvd-ldl-target', 'ascvd-ldl-target'],
] as const
const start = '2026-12-08T08:00:00Z'
const first = '2026-12-08T09:00:00Z'
const surgery = '2026-12-08T12:00:00Z'
const later = '2026-12-09T09:00:00Z'
const source = { label: '合成事实', reference: 'Observation/parity', versionId: '1' }
function fact(code: string, value: ScorableFact['value']['normalizedValue'], category: ScorableFact['category'] = 'laboratory', effectiveAt: string | null = first, display = code): ScorableFact {
  return {
    category, effectiveAt, eligibleForScoringAndRedLine: true, factId: `${code}:${effectiveAt}`,
    ingestedAt: effectiveAt ?? first, institutionScope: 'local', itemCode: { code, display, system: 'test' },
    presence: 'present', recordStatus: 'final', reportedAt: null, specimenOrSite: null,
    value: { normalizedValue: value, rawText: '' },
    sourceContext: { encounterId: 'admission', codes: [code], text: display, clinicalStatus: null, onsetAt: null, ageYears: 70 },
  }
}
const q = (code: string, value: number, unit: string, category: ScorableFact['category'] = 'laboratory', at = first) => fact(code, { value, unit }, category, at)
function scenario(): { input: PlatformOperatorInput; expected: ClinicalScoreObjectiveFacts } {
  const facts = [
    q('2160-0', 1, 'mg/dL'), q('718-7', 140, 'g/L'), q('6690-2', 6, '10*9/L'),
    q('29463-7', 70, 'kg', 'vital-sign'), q('8867-4', 100, '/min', 'vital-sign'), q('8480-6', 160, 'mmHg', 'vital-sign'),
    q('8462-4', 80, 'mmHg', 'vital-sign'), q('8302-2', 170, 'cm', 'vital-sign'), q('13457-7', 5, 'mmol/L'),
    { ...q('89579-7', 50, 'ng/L'), abnormal: true },
    { ...fact('I21.4', null, 'diagnosis'), sourceContext: { ...fact('I21.4', null, 'diagnosis').sourceContext!, onsetAt: first } },
    { ...fact('36.0700', null, 'procedure', surgery), sourceStatus: 'completed' },
    ...Object.entries({ 'killip-class': 'I', 'cardiac-arrest-on-admission': false, 'st-segment-deviation': false,
      'aspirin-used-last-7-days': false, 'known-coronary-stenosis-ge-50': false, 'angina-episodes-24h': 0,
      'prior-bleeding-history': 'negative', 'smoking-status': 'never', 'family-history-premature-cad': false,
    }).map(([code, value]) => fact(code, value, 'bedside-questionnaire')),
    q('2160-0', 2, 'mg/dL', 'laboratory', later), q('718-7', 100, 'g/L', 'laboratory', later),
    q('6690-2', 14, '10*9/L', 'laboratory', later), q('29463-7', 90, 'kg', 'vital-sign', later),
    q('8867-4', 60, '/min', 'vital-sign', later), q('8480-6', 110, 'mmHg', 'vital-sign', later),
    q('13457-7', 2, 'mmol/L', 'laboratory', later), { ...q('89579-7', 1, 'ng/L', 'laboratory', later), abnormal: false },
  ]
  const input: PlatformOperatorInput = { asOf: '2026-12-10T00:00:00Z', params: {}, facts,
    subject: { ageYears: 70, sex: 'male', presentation: { encounterId: 'admission', kind: 'inpatient', startedAt: start,
      admissionAt: start, ageYears: 69, earliestSurgeryAt: surgery, earliestMedicationAt: null } } }
  const expected: ClinicalScoreObjectiveFacts = {
    confirmedDiagnoses: [{ code: 'I21.4', source }], ageYears: { value: 70 }, admissionAgeYears: { value: 69 }, sex: { value: 'male' },
    serumCreatinine: { value: { value: 2, unit: 'mg/dL' } }, ckdLt60Chronicity: { value: 'excluded' }, admissionSerumCreatinine: { value: { value: 1, unit: 'mg/dL' } },
    baselineSerumCreatinine: { value: { value: 1, unit: 'mg/dL' } }, weightKg: { value: 90 }, baselineWeightKg: { value: 70 },
    heartRateBpm: { value: 60 }, admissionHeartRateBpm: { value: 100 }, systolicBpMmHg: { value: 110 }, admissionSystolicBpMmHg: { value: 160 },
    diastolicBpMmHg: { value: 80 }, heightCm: { value: 170 },
    hemoglobin: { value: { value: 100, unit: 'g/L' } }, baselineHemoglobin: { value: { value: 140, unit: 'g/L' } },
    wbc: { value: { value: 14, unit: '10*9/L' } }, baselineWbc: { value: { value: 6, unit: '10*9/L' } },
    ldlCholesterol: { value: { value: 2, unit: 'mmol/L' } }, killipClass: { value: 'I' }, cardiacArrestOnAdmission: { value: false },
    stSegmentDeviation: { value: false }, aspirinUsedLast7Days: { value: false }, anginaEpisodes24h: { value: 0 },
    smokingStatus: { value: 'never' }, familyHistoryPrematureCad: { value: false }, priorBleedingHistory: { value: 'negative' },
    elevatedCardiacBiomarker: { value: true }, pciDaptIndication: { value: true },
    priorCoronaryRevascularization: { value: true }, knownCoronaryRevascularizationOrStenosisGe50: { value: true }, severeAscvdEventCount: { value: 1 }, cadOnsetAgeYears: { value: 70 },
  }
  return { input, expected }
}
function parity(id: string, scoreId: ClinicalScoreId, input: PlatformOperatorInput, expected: ClinicalScoreObjectiveFacts) {
  const score = evaluateClinicalScores(expected).find(s => s.id === scoreId)!
  const result = getPlatformOperator(id, 1)!.evaluate(input)
  expect(result).toMatchObject(score.status === 'incomplete' ? { kind: 'unavailable', reason: 'insufficient-input' }
    : { kind: 'score', value: score.value, band: score.tierCode, inputsMissing: score.missingInputs })
  expect(getPlatformOperator(id, 1)!.evaluate({ ...input, facts: input.facts.toReversed() })).toEqual(result)
}

describe('六公式复测与显示名编码对拍', () => {
  it.each(['grace-acs', 'precise-dapt'] as const)('%s：无 presentation 或只有就诊锚点时，入院后及 PCI 后复测不替代首份输入', id => {
    for (const withoutPresentation of [true, false]) {
      const { input, expected } = scenario()
      expected.admissionAgeYears = { value: withoutPresentation ? 70 : 69 }
      const prePci = '2026-12-08T11:00:00Z'
      const repeats = input.facts.filter(f => f.effectiveAt === later).map(f => ({ ...f, factId: `${f.factId}:pre-pci`, effectiveAt: prePci, ingestedAt: prePci }))
      const request = { ...input, facts: [...input.facts, ...repeats], subject: withoutPresentation ? { ageYears: 70, sex: 'male' as const } : input.subject! }
      parity(id, id, request, expected)
      const baselineOnly = { ...request, facts: input.facts.filter(f => f.effectiveAt !== later) }
      parity(id, id, baselineOnly, expected)
    }
  })
  it.each(['grace-acs', 'precise-dapt'] as const)('%s：显式缺失入院或基线字段时，不回退通用最新值', id => {
    const { input } = scenario()
    const presentation = { ...input.subject!.presentation!, admissionHeartRateBpm: null, admissionSystolicBpMmHg: null,
      admissionSerumCreatinine: null, baselineSerumCreatinine: null, baselineHemoglobin: null, baselineWbc: null, baselineWeightKg: null }
    expect(getPlatformOperator(id, 1)!.evaluate({ ...input, subject: { ...input.subject!, presentation } }))
      .toEqual({ kind: 'unavailable', reason: 'insufficient-input' })
  })
  it.each(formulas)('%s：复测后保留各自的最新值、入院值、术前基线和首份肌钙蛋白', (id, scoreId) => {
    const { input, expected } = scenario()
    if (id === 'timi-ua-nstemi') expected.knownCoronaryRevascularizationOrStenosisGe50 = { value: true }
    parity(id, scoreId, input, expected)
  })
  it.each(formulas)('%s：本地显示名、国家目录别名及次级编码在复测后仍与旧提取规则一致', (id, scoreId) => {
    const { input, expected } = scenario()
    const names: Record<string, string> = { '2160-0': '血清肌酐', '718-7': '血红蛋白', '6690-2': '白细胞计数',
      '13457-7': '低密度脂蛋白胆固醇', '89579-7': '高敏肌钙蛋白I', 'I21.4': '非ST段抬高型心肌梗死（NSTEMI）', '36.0700': '经皮冠状动脉介入' }
    const facts = input.facts.map(f => names[f.itemCode.code] === undefined ? f : { ...f,
      itemCode: { ...f.itemCode, code: `local-${f.itemCode.code}`, display: names[f.itemCode.code]! },
      sourceContext: { ...f.sourceContext!, codes: [`local-${f.itemCode.code}`], text: names[f.itemCode.code]! },
    })
    expected.confirmedDiagnoses = [{ code: 'I21', source }]
    expected.uaNstemiPresentation = { value: true }
    parity(id, scoreId, { ...input, facts }, expected)
  })
  it.each(['经皮冠状动脉介入', 'coronary stent', '冠脉支架', 'PCI', '药物洗脱支架'])('PRECISE-DAPT 识别完成的本地 PCI：%s', display => {
    const { input, expected } = scenario()
    parity('precise-dapt', 'precise-dapt', { ...input, facts: input.facts.map(f => f.category !== 'procedure' ? f : {
      ...f, itemCode: { code: 'local-pci', display, system: 'local' }, sourceContext: { ...f.sourceContext!, codes: ['local-pci'], text: display },
    }) }, expected)
  })
  it.each(['无经皮冠状动脉介入', '否认coronary stent', '排除PCI'])('否定显示名不能提供 PCI 适用性：%s', display => {
    const { input, expected } = scenario()
    expected.pciDaptIndication = { value: false }
    parity('precise-dapt', 'precise-dapt', { ...input, facts: input.facts.map(f => f.category !== 'procedure' ? f : {
      ...f, itemCode: { code: 'local-negative', display, system: 'local' }, sourceContext: { ...f.sourceContext!, codes: ['local-negative'], text: display },
    }) }, expected)
  })
  it.each(['grace-acs', 'precise-dapt'] as const)('%s：只有术后复测或无时间的测值时不能回退最新值', id => {
    const { input } = scenario()
    for (const missingTime of [false, true]) {
      const facts = input.facts.filter(f => !['laboratory', 'vital-sign'].includes(f.category) || f.effectiveAt === later)
        .map(f => !missingTime || !['laboratory', 'vital-sign'].includes(f.category) ? f : { ...f, effectiveAt: null })
      expect(getPlatformOperator(id, 1)!.evaluate({ ...input, facts })).toEqual({ kind: 'unavailable', reason: 'insufficient-input' })
    }
  })
  it.each([['2026-12-08T15:00:00Z', true], ['2026-12-08T15:00:00.001Z', false], [later, false]] as const)('GRACE/TIMI 首份阴性后的 6 小时复测阳性边界：%s', (positiveAt, elevated) => {
    for (const id of ['grace-acs', 'timi-ua-nstemi'] as const) {
      const { input, expected } = scenario()
      expected.elevatedCardiacBiomarker = { value: elevated }
      const facts = [...input.facts.filter(f => f.itemCode.code !== '89579-7'),
        { ...q('89579-7', 1, 'ng/L'), abnormal: false }, { ...q('89579-7', 50, 'ng/L', 'laboratory', positiveAt), abnormal: true }]
      parity(id, id, { ...input, subject: { ...input.subject!, presentation: { ...input.subject!.presentation!, earliestSurgeryAt: null } }, facts }, expected)
    }
  })
  it('GRACE 入院体征 6 小时、检验 24 小时与首次给药边界闭合；PRECISE-DAPT 可取 24 小时后但术前的基线', () => {
    const { input, expected } = scenario()
    const shifted = input.facts.filter(f => f.effectiveAt !== later).map(f => ['laboratory', 'vital-sign'].includes(f.category)
      ? { ...f, effectiveAt: '2026-12-09T10:00:00Z', ingestedAt: '2026-12-09T10:00:00Z' } : f)
    const presentation = { ...input.subject!.presentation!, earliestSurgeryAt: '2026-12-09T12:00:00Z' }
    const request = { ...input, subject: { ...input.subject!, presentation }, facts: shifted }
    expect(getPlatformOperator('grace-acs', 1)!.evaluate(request)).toEqual({ kind: 'unavailable', reason: 'insufficient-input' })
    parity('precise-dapt', 'precise-dapt', request, expected)
    expect(getPlatformOperator('precise-dapt', 1)!.evaluate({ ...request,
      subject: { ...request.subject, presentation: { ...presentation, earliestMedicationAt: '2026-12-09T09:59:59Z' } },
    })).toEqual({ kind: 'unavailable', reason: 'insufficient-input' })
  })
  it.each(formulas)('%s：次级编码与目录别名仍被选择并归一', (id, scoreId) => {
    const { input, expected } = scenario()
    const aliases: Record<string, string> = { '2160-0': '14682-9', '718-7': '0100401A', '6690-2': '26464-8', '13457-7': '2000404A', '89579-7': '49563-0' }
    parity(id, scoreId, { ...input, facts: input.facts.map(f => f.category !== 'laboratory' && f.category !== 'procedure' && f.category !== 'diagnosis' ? f : {
      ...f, itemCode: { code: 'unmapped', display: '合成非标准记录', system: 'local' },
      sourceContext: { ...f.sourceContext!, codes: ['unmapped', aliases[f.itemCode.code] ?? f.itemCode.code], text: '' },
    }) }, expected)
  })
  it.each([['2026-12-08T14:00:00Z', true], ['2026-12-08T14:00:00.001Z', false]] as const)('入院体征 6 小时边界：%s', (at, available) => {
    const { input, expected } = scenario()
    const facts = input.facts.filter(f => f.effectiveAt !== later).map(f => f.category === 'vital-sign' ? { ...f, effectiveAt: at, ingestedAt: at } : f)
    const request = { ...input, facts, subject: { ...input.subject!, presentation: { ...input.subject!.presentation!, earliestSurgeryAt: null } } }
    if (available) parity('grace-acs', 'grace-acs', request, expected)
    else expect(getPlatformOperator('grace-acs', 1)!.evaluate(request)).toEqual({ kind: 'unavailable', reason: 'insufficient-input' })
  })
  it.each([['2026-12-09T08:00:00Z', true], ['2026-12-09T08:00:00.001Z', false]] as const)('入院检验 24 小时边界：%s', (at, available) => {
    const { input, expected } = scenario()
    const facts = input.facts.filter(f => f.effectiveAt !== later).map(f => f.category === 'laboratory' ? { ...f, effectiveAt: at, ingestedAt: at } : f)
    const request = { ...input, facts, subject: { ...input.subject!, presentation: { ...input.subject!.presentation!, earliestSurgeryAt: null } } }
    if (available) parity('grace-acs', 'grace-acs', request, expected)
    else expect(getPlatformOperator('grace-acs', 1)!.evaluate(request)).toEqual({ kind: 'unavailable', reason: 'insufficient-input' })
  })
  it.each([false, true])('肌钙蛋白的低值异常或显式布尔阴性不视为升高，elevated=%s', elevated => {
    const { input, expected } = scenario()
    expected.elevatedCardiacBiomarker = { value: elevated }
    const facts = input.facts.map(f => f.itemCode.code !== '89579-7' ? f : { ...f, abnormal: true,
      sourceContext: { ...f.sourceContext!, cardiacBiomarkerElevated: elevated } })
    for (const id of ['grace-acs', 'timi-ua-nstemi'] as const) parity(id, id, { ...input, facts }, expected)
  })
  it.each(formulas)('%s：更正报告按原标本时间参与首份、基线与最新排序', (id, scoreId) => {
    const { input, expected } = scenario()
    const facts = input.facts.map(f => f.category !== 'laboratory' || f.effectiveAt !== first ? f : { ...f, effectiveAt: '2026-12-09T23:00:00Z', ingestedAt: '2026-12-09T23:00:00Z', recordStatus: 'corrected' as const,
      sourceContext: { ...f.sourceContext!, measuredAt: first } })
    parity(id, scoreId, { ...input, facts }, expected)
  })
  it('ASCVD 将同一事件的重复记录聚类，保留真实发病年龄', () => {
    const { input, expected } = scenario()
    const dx = input.facts.find(f => f.category === 'diagnosis')!
    const actual = { ...input, facts: [...input.facts, { ...dx, factId: 'duplicate-mi' }] }
    expected.confirmedDiagnoses.push({ code: 'I21.4', source })
    parity('ascvd-ldl-target', 'ascvd-ldl-target', actual, expected)
    expect(getPlatformOperator('ascvd-ldl-target', 1)!.evaluate(actual)).toMatchObject({ kind: 'score', value: 1.8 })
  })
  it.each(['confirmed', 'excluded'] as const)('ASCVD 低 eGFR 的慢性时间窗：%s', chronicity => {
    const { input, expected } = scenario()
    expected.confirmedDiagnoses = []
    delete expected.priorCoronaryRevascularization
    delete expected.severeAscvdEventCount
    delete expected.cadOnsetAgeYears
    expected.knownCoronaryRevascularizationOrStenosisGe50 = { value: false }
    expected.ckdLt60Chronicity = { value: chronicity }
    const old = q('2160-0', chronicity === 'confirmed' ? 2 : 0.8, 'mg/dL', 'laboratory', chronicity === 'confirmed' ? '2026-08-01T00:00:00Z' : '2026-12-01T00:00:00Z')
    const facts = [...input.facts.filter(f => f.category !== 'diagnosis' && f.category !== 'procedure' && !(f.itemCode.code === '2160-0' && f.effectiveAt === first)),
      { ...old, sourceContext: { ...old.sourceContext!, encounterId: 'previous' } }]
    parity('ascvd-ldl-target', 'ascvd-ldl-target', { ...input, facts }, expected)
  })
  it.each([false, true])('TIMI/ASCVD 仅将有实际给发药且仍在疗程的降压药作为治疗证据，delivered=%s', delivered => {
    const { input, expected } = scenario()
    expected.confirmedDiagnoses.push({ code: 'E11.9', source })
    expected.ldlCholesterol = { value: { value: 5, unit: 'mmol/L' } }
    if (delivered) expected.antihypertensiveMedicationActive = { value: true }
    const request = { ...fact('amlodipine', null, 'medication', surgery, '氨氯地平'), medicationExposure: {
      resourceType: 'MedicationRequest' as const, reference: 'MedicationRequest/htn', requestReference: null, status: 'active', startAt: surgery, endAt: null, durationMs: null,
    } }
    const dose = { ...fact('linked-dose', null, 'medication', surgery), medicationExposure: {
      resourceType: 'MedicationAdministration' as const, reference: 'MedicationAdministration/htn', requestReference: 'MedicationRequest/htn', status: 'completed', startAt: surgery, endAt: null, durationMs: null,
    } }
    const facts = [...input.facts.map(f => f.itemCode.code !== '13457-7' ? f : { ...f, value: { ...f.value, normalizedValue: { value: 5, unit: 'mmol/L' } } }),
      fact('E11.9', null, 'diagnosis'), request, ...(delivered ? [dose] : [])]
    for (const id of ['timi-ua-nstemi', 'ascvd-ldl-target'] as const) parity(id, id, { ...input, facts }, expected)
  })
  it.each([false, true])('既往 PCI 的 PRECISE-DAPT 需实际在用双联抗血小板药，delivered=%s', delivered => {
    const { input, expected } = scenario()
    expected.pciDaptIndication = { value: delivered }
    const meds = ['aspirin', 'clopidogrel'].flatMap(code => {
      const request = { ...fact(code, null, 'medication', surgery), medicationExposure: {
        resourceType: 'MedicationRequest' as const, reference: `MedicationRequest/${code}`, requestReference: null, status: 'active', startAt: surgery, endAt: null, durationMs: null,
      } }
      return [request, ...(delivered ? [{ ...fact(`${code}-dose`, null, 'medication', surgery), medicationExposure: {
        resourceType: 'MedicationAdministration' as const, reference: `MedicationAdministration/${code}`, requestReference: `MedicationRequest/${code}`, status: 'completed', startAt: surgery, endAt: null, durationMs: null,
      } }] : [])]
    })
    const facts = [...input.facts.map(f => f.category !== 'procedure' ? f : { ...f, sourceContext: { ...f.sourceContext!, encounterId: 'prior-pci' } }), ...meds]
    parity('precise-dapt', 'precise-dapt', { ...input, facts }, expected)
  })
  it.each([true, false, null])('GRACE/TIMI 只用首份心电图，明确结论优先于床旁记录：%s', stDeviation => {
    const { input, expected } = scenario()
    expected.stSegmentDeviation = { value: stDeviation ?? false }
    const ecg = { ...fact('11524-6', '合成首份心电图', 'examination'), sourceContext: { ...fact('11524-6', null).sourceContext!,
      ecg: { stDeviation, stElevation: false, explicitNonStElevation: stDeviation !== null } } }
    const facts = [...input.facts, ecg, { ...ecg, effectiveAt: later, factId: 'later-ecg', sourceContext: { ...ecg.sourceContext, ecg: { stDeviation: !stDeviation, stElevation: false, explicitNonStElevation: true } } }]
    for (const id of ['grace-acs', 'timi-ua-nstemi'] as const) parity(id, id, { ...input, facts }, expected)
  })

  it('入院血压顺序无效时不使用后续正常血压补齐 GRACE', () => {
    const { input } = scenario()
    const facts = input.facts.map(f => f.itemCode.code !== '8480-6' || f.effectiveAt !== first ? f : { ...f, value: { normalizedValue: { value: 70, unit: 'mmHg' }, rawText: '' } })
    expect(getPlatformOperator('grace-acs', 1)!.evaluate({ ...input, facts })).toEqual({ kind: 'unavailable', reason: 'insufficient-input' })
  })
  it('肌钙蛋白没有可判断升高的证据时，不把一般异常标志当作阳性', () => {
    const { input } = scenario()
    const facts = input.facts.map(f => f.itemCode.code !== '89579-7' ? f : { ...f, abnormal: true, sourceContext: { ...f.sourceContext!, cardiacBiomarkerElevated: null } })
    expect(getPlatformOperator('grace-acs', 1)!.evaluate({ ...input, facts })).toEqual({ kind: 'unavailable', reason: 'insufficient-input' })
  })
  it.each([false, true])('有限发药窗口不能无限提供既往 PCI 的 DAPT 适用性，expired=%s', expired => {
    const { input, expected } = scenario()
    expected.pciDaptIndication = { value: !expired }
    const meds = ['aspirin', 'clopidogrel'].flatMap(code => [
      { ...fact(code, null, 'medication', surgery), medicationExposure: { resourceType: 'MedicationRequest' as const,
        reference: `MedicationRequest/${code}`, requestReference: null, status: 'active', startAt: surgery, endAt: null, durationMs: null } },
      { ...fact(`${code}-dispense`, null, 'medication', surgery), medicationExposure: { resourceType: 'MedicationDispense' as const,
        reference: `MedicationDispense/${code}`, requestReference: `MedicationRequest/${code}`, status: 'completed', startAt: surgery,
        endAt: null, durationMs: (expired ? 1 : 5) * 86_400_000 } },
    ])
    const facts = [...input.facts.map(f => f.category !== 'procedure' ? f : { ...f, sourceContext: { ...f.sourceContext!, encounterId: 'prior' } }), ...meds]
    parity('precise-dapt', 'precise-dapt', { ...input, facts }, expected)
  })

  it.each(formulas)('%s：判断时点后的复测及其他就诊测值不覆盖本次就诊', (id, scoreId) => {
    const { input, expected } = scenario()
    const extra = input.facts.filter(f => f.category === 'laboratory' || f.category === 'vital-sign').map(f => ({ ...f,
      factId: `other-${f.factId}`, effectiveAt: '2026-12-09T23:00:00Z', sourceContext: { ...f.sourceContext!, encounterId: 'other-encounter' },
    }))
    parity(id, scoreId, { ...input, facts: [...input.facts, ...extra, { ...q('2160-0', 15, 'mg/dL', 'laboratory', '2026-12-11T00:00:00Z') }] }, expected)
  })
})
