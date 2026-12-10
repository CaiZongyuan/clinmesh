import { describe, expect, it } from 'vitest'
import type { PlatformOperatorInput, ScorableFact } from '@clinmesh/contracts/disease-pack-operators'
import {
  calculateCkdEpi2021Egfr, calculateCockcroftGaultCrCl, calculateGraceAcs,
  calculateTimiUaNstemi, calculatePreciseDapt, calculateAscvdLdlTarget,
} from './clinical-scores.ts'
import { getPlatformOperator, listPlatformOperators } from './platform-operators.ts'
import { hasPlatformFormulaVersion, listPlatformFormulas } from './disease-pack.ts'

function fact(code: string, value: ScorableFact['value']['normalizedValue'], overrides: Partial<ScorableFact> = {}): ScorableFact {
  return {
    category: 'laboratory',
    effectiveAt: '2026-12-01T00:00:00Z',
    eligibleForScoringAndRedLine: true,
    factId: code,
    ingestedAt: '2026-12-01T00:00:00Z',
    institutionScope: 'local',
    itemCode: { code, display: code, system: 'http://loinc.org' },
    presence: 'present',
    recordStatus: 'final',
    reportedAt: null,
    specimenOrSite: null,
    value: { normalizedValue: value, rawText: '' },
    ...overrides,
  }
}

const input: PlatformOperatorInput = {
  asOf: '2026-12-10T00:00:00Z',
  facts: [fact('2160-0', { unit: 'mg/dL', value: 1.2 })],
  params: {},
  subject: { ageYears: 66, sex: 'female' },
}

describe('平台算子公共计算接口', () => {
  it('六个公式的统一结果保持各纯函数数值与分级，缺必需输入时不可用', () => {
    const fixture: PlatformOperatorInput = {
      ...input,
      facts: [
        ...input.facts,
        fact('29463-7', { unit: 'kg', value: 60 }, { category: 'vital-sign' }),
        fact('8867-4', { unit: '/min', value: 80 }, { category: 'vital-sign' }),
        fact('8480-6', { unit: 'mmHg', value: 130 }, { category: 'vital-sign' }),
        fact('718-7', { unit: 'g/dL', value: 11 }),
        fact('6690-2', { unit: '10*9/L', value: 8 }),
        fact('13457-7', { unit: 'mmol/L', value: 5 }),
        fact('I21.4', null, { category: 'diagnosis' }),
        fact('I10', null, { category: 'diagnosis' }),
        fact('E11.9', null, { category: 'diagnosis' }),
        fact('36.0700', null, { category: 'procedure', sourceStatus: 'completed' }),
        ...[
          ['killip-class', 'II'], ['cardiac-arrest-on-admission', false],
          ['st-segment-deviation', true], ['aspirin-used-last-7-days', true],
          ['known-coronary-stenosis-ge-50', true], ['angina-episodes-24h', 3],
          ['prior-bleeding-history', 'spontaneous'],
        ].map(([code, value]) => fact(String(code), value ?? null, { category: 'bedside-questionnaire' })),
        fact('89579-7', { unit: 'ng/L', value: 80 }, { abnormal: true }),
      ],
    }
    const crcl = calculateCockcroftGaultCrCl({ ageYears: 66, serumCreatinine: { unit: 'mg/dL', value: 1.2 }, sex: 'female', weightKg: 60 })
    const expected = [
      ['ckd-epi-2021', calculateCkdEpi2021Egfr({ ageYears: 66, serumCreatinine: { unit: 'mg/dL', value: 1.2 }, sex: 'female' })],
      ['cockcroft-gault', crcl],
      ['grace-acs', calculateGraceAcs({ ageYears: 66, cardiacArrestOnAdmission: false, elevatedCardiacBiomarker: true, heartRateBpm: 80, killipClass: 'II', serumCreatinine: { unit: 'mg/dL', value: 1.2 }, stSegmentDeviation: true, systolicBpMmHg: 130 })],
      ['timi-ua-nstemi', calculateTimiUaNstemi({ ageYears: 66, anginaEpisodes24h: 3, aspirinUsedLast7Days: true, cadRiskFactorCount: 3, elevatedCardiacBiomarker: true, knownCoronaryStenosisGe50Pct: true, stSegmentDeviation: true })],
      ['precise-dapt', calculatePreciseDapt({ ageYears: 66, creatinineClearanceMlMin: crcl.value, hemoglobin: { unit: 'g/dL', value: 11 }, priorBleedingHistory: 'spontaneous', wbc: { unit: '10*9/L', value: 8 } })],
      ['ascvd-ldl-target', calculateAscvdLdlTarget({ ageYears: 66, confirmedDiagnosisCodes: ['I21.4', 'I10', 'E11.9'], ldlCholesterol: { unit: 'mmol/L', value: 5 }, sex: 'female' })],
    ] as const
    for (const [id, direct] of expected) {
      if ('status' in direct && direct.status === 'incomplete') throw new Error('fixture must calculate')
      expect(getPlatformOperator(id, 1)?.evaluate(fixture), id).toMatchObject({ band: direct.tierCode, kind: 'score', value: direct.value })
      expect(getPlatformOperator(id, 1)?.evaluate({ ...fixture, facts: [], subject: undefined }), id).toEqual({ kind: 'unavailable', reason: 'insufficient-input' })
    }
  })

  it('公式清单由可执行算子生成，保留六个既有版本并拒绝未知版本', () => {
    const formulas = listPlatformFormulas()
    expect(formulas).toHaveLength(6)
    expect(formulas).toEqual(listPlatformOperators().flatMap(operator => operator.formula === undefined ? [] : [operator.formula]))
    expect(hasPlatformFormulaVersion('ckd-epi-2021', 99)).toBe(false)
    expect(hasPlatformFormulaVersion('trend-slope', 1)).toBe(true)
  })

  it.each([
    [['2024-01-01', 2], ['2024-12-31', 4], ['2025-12-31', 6]],
    [['2024-01-01', 2], ['2024-12-31', 4], ['2026-12-31', 8]],
  ])('趋势按实际生效时间计算每年斜率：%j', (...points) => {
    const facts = points.map(([date, value], index) => fact('13457-7', { unit: 'mmol/L', value: Number(value) }, {
      effectiveAt: `${date}T00:00:00Z`, factId: `point-${index}`,
    }))
    const operator = getPlatformOperator('trend-slope', 1)
    const request = { ...input, asOf: '2027-01-01T00:00:00Z', facts, params: { itemCode: '13457-7' } }
    expect(operator?.evaluate(request)).toEqual({ kind: 'trend', points: 3, slopePerYear: 2, unit: 'mmol/L' })
    const nonlinear = operator?.evaluate({ ...request, facts: facts.map((f, i) => i === 2 ? { ...f, effectiveAt: '2026-12-31T00:00:00Z', value: { rawText: '', normalizedValue: { unit: 'mmol/L', value: 4 } } } : f) })
    expect(nonlinear?.kind).toBe('trend')
    if (nonlinear?.kind === 'trend') expect(nonlinear.slopePerYear).toBeCloseTo(4 / 7, 12)
    expect(operator?.evaluate({ ...request, facts: facts.toReversed() })).toEqual(operator?.evaluate(request))
    for (const invalid of [
      { ...request, facts: facts.slice(0, 1) },
      { ...request, params: { itemCode: '13457-7', minPoints: 4 } },
      { ...request, facts: facts.map(f => ({ ...f, effectiveAt: facts[0]!.effectiveAt })) },
      { ...request, facts: [...facts.slice(0, 2), fact('13457-7', { unit: 'mg/dL', value: 6 })] },
    ]) {
      expect(operator?.evaluate(invalid)).toEqual({ kind: 'unavailable', reason: 'insufficient-input' })
    }
  })

  it('肌酐使用最新规范化值和目录编码映射，未知单位及缺人口学输入不可计算', () => {
    const operator = getPlatformOperator('ckd-epi-2021', 1)!
    const direct = calculateCkdEpi2021Egfr({ ageYears: 66, sex: 'female', serumCreatinine: { unit: 'umol/L', value: 106.08 } })
    const request = { ...input, facts: [
      fact('2160-0', { unit: 'mg/dL', value: 3 }, { effectiveAt: '2026-11-30T00:00:00Z' }),
      fact('1700404A', { unit: 'umol/L', value: 106.08 }),
    ] }
    expect(operator.evaluate(request)).toMatchObject({ kind: 'score', value: direct.value, band: direct.tierCode, inputsMissing: [] })
    for (const invalid of [
      { ...input, subject: { ageYears: null, sex: 'female' as const } },
      { ...input, subject: { ageYears: 66, sex: 'unknown' as const } },
      { ...input, facts: [fact('2160-0', { unit: 'bogus', value: 1.2 })] },
    ]) expect(operator.evaluate(invalid)).toEqual({ kind: 'unavailable', reason: 'insufficient-input' })
  })

  it('CKD-EPI 使用主体年龄与性别，并保持纯函数的数值和分级', () => {
    const direct = calculateCkdEpi2021Egfr({
      ageYears: 66, serumCreatinine: { unit: 'mg/dL', value: 1.2 }, sex: 'female',
    })
    expect(getPlatformOperator('ckd-epi-2021', 1)?.evaluate(input)).toMatchObject({
      band: direct.tierCode, inputsMissing: [], kind: 'score', value: direct.value,
    })
    expect(getPlatformOperator('ckd-epi-2021', 1)?.evaluate({ ...input, subject: undefined })).toEqual({
      kind: 'unavailable', reason: 'insufficient-input',
    })
  })
})
