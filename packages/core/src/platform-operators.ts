import type { ClinicalFactCategory } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  killipClassSchema, priorBleedingHistorySchema, smokingStatusSchema,
  type ClinicalScoreId,
} from '@clinmesh/contracts/clinical-scores'
import type {
  OperatorParamDeclaration, PlatformOperatorInput, PlatformOperatorOutputKind, PlatformOperatorResult, ScorableFact,
} from '@clinmesh/contracts/disease-pack-operators'
import { resolveCanonicalItemCode } from './clinical-fact-ledger.ts'
import { evaluateClinicalScores, LIPID_LOWERING_TEXT_PATTERN, type ClinicalScoreObjectiveFacts } from './clinical-scores.ts'
import { parseIsoTimestampMs } from './as-of-cutoff.ts'
import { LIPID_WASHOUT_MS } from './medication-exposure.ts'

export interface PlatformFormulaDefinition {
  readonly formulaId: string
  readonly version: number
  readonly titleZh: string
  readonly titleEn: string
  readonly category: 'renal' | 'cardiovascular-risk' | 'lipid'
}

export interface PlatformOperatorDefinition {
  readonly id: string
  readonly version: number
  readonly outputKind: PlatformOperatorOutputKind
  readonly inputCategories: ClinicalFactCategory[]
  readonly inputItemCodes: readonly string[]
  readonly maxInputFacts: number
  readonly params: OperatorParamDeclaration[]
  readonly formula?: PlatformFormulaDefinition
  evaluate(input: PlatformOperatorInput): PlatformOperatorResult
}

const insufficient: PlatformOperatorResult = { kind: 'unavailable', reason: 'insufficient-input' }
const troponinCodes = ['89579-7', '10839-9', '6597-9']
const lipidCodes = ['13457-7', '2093-3', '2085-9']
const riskCodes = [
  'killip-class', 'cardiac-arrest-on-admission', 'st-segment-deviation',
  'aspirin-used-last-7-days', 'known-coronary-stenosis-ge-50', 'angina-episodes-24h',
  'prior-bleeding-history', 'smoking-status', 'family-history-premature-cad',
]

function quantity(fact: ScorableFact | undefined): { unit: string; value: number } | undefined {
  const value = fact?.presence === 'present' ? fact.value.normalizedValue : undefined
  return value !== null && typeof value === 'object' && 'unit' in value ? value : undefined
}

function sourced<T>(value: T | undefined): { value: T } | undefined {
  return value === undefined ? undefined : { value }
}

function isLipidLoweringMedication(fact: Pick<ScorableFact, 'itemCode'>): boolean {
  return ['lipid-lowering', 'statin', 'ezetimibe', 'pcsk9-inhibitor', 'fibrate'].includes(fact.itemCode.code)
    || /^C10/i.test(fact.itemCode.code)
    || LIPID_LOWERING_TEXT_PATTERN.test(`${fact.itemCode.code} ${fact.itemCode.display}`)
}

export function selectPlatformOperatorFacts<T extends Pick<ScorableFact, 'category' | 'itemCode' | 'medicationExposure'>>(
  facts: readonly T[],
  operator: Pick<PlatformOperatorDefinition, 'id' | 'inputCategories' | 'inputItemCodes'>,
  params: PlatformOperatorInput['params'],
): T[] {
  const codes = operator.id === 'trend-slope'
    ? typeof params['itemCode'] === 'string' ? [resolveCanonicalItemCode(params['itemCode'])] : []
    : operator.inputItemCodes
  const lipidReferences = new Set(facts.filter(f => f.category === 'medication' && isLipidLoweringMedication(f)).map(f => f.medicationExposure?.reference))
  return facts.filter(f => operator.inputCategories.includes(f.category) && (
    operator.id !== 'trend-slope' && (f.category === 'diagnosis' || f.category === 'procedure'
      || f.category === 'medication' && (isLipidLoweringMedication(f)
        || f.medicationExposure?.requestReference != null && lipidReferences.has(f.medicationExposure.requestReference)))
    || codes.includes(resolveCanonicalItemCode(f.itemCode.code))
  ))
}

function lipids(facts: readonly ScorableFact[]) {
  const labs = facts.filter(f => f.category === 'laboratory')
  const tc = labs.find(f => resolveCanonicalItemCode(f.itemCode.code) === '2093-3')
  const hdl = labs.find(f => resolveCanonicalItemCode(f.itemCode.code) === '2085-9')
  const ldl = labs.find(f => resolveCanonicalItemCode(f.itemCode.code) === '13457-7')
  const pairedTc = labs.find(f => resolveCanonicalItemCode(f.itemCode.code) === '2093-3' && quantity(f) !== undefined
    && f.specimenOrSite?.specimenId != null
    && labs.some(h => resolveCanonicalItemCode(h.itemCode.code) === '2085-9' && quantity(h) !== undefined && h.specimenOrSite?.specimenId === f.specimenOrSite?.specimenId))
  const pairedHdl = pairedTc === undefined ? undefined : labs.find(f => resolveCanonicalItemCode(f.itemCode.code) === '2085-9' && quantity(f) !== undefined
    && f.specimenOrSite?.specimenId === pairedTc.specimenOrSite?.specimenId)
  return {
    tc: quantity(tc), hdl: quantity(hdl), ldl: quantity(ldl),
    sameSpecimen: tc?.specimenOrSite?.specimenId != null && tc.specimenOrSite.specimenId === hdl?.specimenOrSite?.specimenId,
    pairedTc: quantity(pairedTc), pairedHdl: quantity(pairedHdl),
  }
}

function lipidExposurePeriods(facts: readonly ScorableFact[], asOf: string) {
  const now = parseIsoTimestampMs(asOf)!
  const medications = facts.filter(f => f.category === 'medication' && f.presence === 'present' && f.medicationExposure !== undefined)
  const requests = new Map(medications.filter(f => f.medicationExposure!.resourceType === 'MedicationRequest')
    .map(f => [f.medicationExposure!.reference, f.medicationExposure!]))
  const exposures: Array<{ start: number | null; end: number }> = []
  for (const fact of medications) {
    const med = fact.medicationExposure!
    const isRequest = med.resourceType === 'MedicationRequest' || med.resourceType === 'MedicationStatement'
    if (isRequest ? !['active', 'intended', 'recorded', 'stopped', 'completed', 'on-hold'].includes(med.status)
      : med.resourceType === 'MedicationDispense' ? !['completed', 'in-progress', 'on-hold', 'stopped'].includes(med.status)
        : !['completed', 'in-progress', 'stopped', 'on-hold'].includes(med.status)) continue
    const parent = med.requestReference === null ? undefined : requests.get(med.requestReference)
    if (!isLipidLoweringMedication(fact) && (parent === undefined
      || !medications.some(f => f.medicationExposure === parent && isLipidLoweringMedication(f)))) continue
    if (isRequest && medications.some(f => f.medicationExposure!.requestReference === med.reference
      && ['completed', 'in-progress', 'stopped', 'on-hold'].includes(f.medicationExposure!.status))) continue
    const start = parseIsoTimestampMs(med.startAt)
    if (start !== null && start > now) continue
    const ends = [parseIsoTimestampMs(med.endAt), parseIsoTimestampMs(parent?.endAt)]
      .filter((time): time is number => time !== null)
    const duration = med.durationMs ?? parent?.durationMs
    if (duration != null && start !== null) ends.push(start + duration)
    const terminal = ['stopped', 'completed', 'on-hold'].includes(med.status) && parent?.status !== 'active'
    if (ends.length === 0 && terminal && start !== null) ends.push(start)
    if (ends.length === 0 && terminal && start === null) continue
    exposures.push({ start, end: ends.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...ends) + LIPID_WASHOUT_MS })
  }
  return exposures
}

function objectiveFacts(input: PlatformOperatorInput): ClinicalScoreObjectiveFacts {
  const facts = [...input.facts].sort((a, b) => {
    const time = (Date.parse(b.effectiveAt ?? '') || 0) - (Date.parse(a.effectiveAt ?? '') || 0)
    return time || (a.factId < b.factId ? -1 : a.factId > b.factId ? 1 : 0)
  })
  const latest = (category: ClinicalFactCategory, code: string) => facts.find(f => f.category === category && resolveCanonicalItemCode(f.itemCode.code) === code)
  const q = (category: ClinicalFactCategory, code: string) => {
    const f = latest(category, code)
    return f?.presence === 'present' ? quantity(f) : undefined
  }
  const bedside = (code: string) => latest('bedside-questionnaire', code)?.value.normalizedValue
  const boolean = (code: string) => {
    const v = bedside(code)
    return typeof v === 'boolean' ? v : undefined
  }
  const numeric = (code: string) => {
    const v = bedside(code)
    return typeof v === 'number' ? v : undefined
  }
  const diagnoses = facts.filter(f => f.category === 'diagnosis' && f.presence === 'present')
  const troponin = facts.find(f => f.category === 'laboratory' && troponinCodes.includes(resolveCanonicalItemCode(f.itemCode.code)) && f.presence === 'present')
  const pci = facts.find(f => f.category === 'procedure' && f.presence === 'present' && f.sourceStatus === 'completed' && /^(?:00\.66|36\.0[67])/.test(f.itemCode.code))
  const revascularization = facts.some(f => f.category === 'procedure' && f.presence === 'present' && f.sourceStatus === 'completed'
    && (/^(?:00\.66|36\.0[67]|36\.1)/i.test(f.itemCode.code)
      || /经皮冠状动脉|冠脉支架|冠脉搭桥|冠状动脉旁路|PCI|CABG|coronary stent|coronary angioplasty|coronary bypass/i.test(f.itemCode.display)))
  const killip = killipClassSchema.safeParse(bedside('killip-class'))
  const smoking = smokingStatusSchema.safeParse(bedside('smoking-status'))
  const bleeding = priorBleedingHistorySchema.safeParse(bedside('prior-bleeding-history'))
  const exposures = lipidExposurePeriods(facts, input.asOf)
  const treatedAt = (time: number | null) => exposures.some(exp => time === null || (exp.start === null || time > exp.start) && time <= exp.end)
  const latestLipid = facts.find(f => f.category === 'laboratory' && lipidCodes.includes(resolveCanonicalItemCode(f.itemCode.code)) && quantity(f) !== undefined)
  const now = parseIsoTimestampMs(input.asOf)!
  const treated = exposures.some(exp => (exp.start === null || exp.start <= now) && now <= exp.end)
    || latestLipid !== undefined && treatedAt(parseIsoTimestampMs(latestLipid.effectiveAt))
  const current = lipids(facts)
  const baseline = lipids(!treated ? [] : facts.filter(f => {
    const time = parseIsoTimestampMs(f.effectiveAt)
    return time !== null && !treatedAt(time)
  }))
  return {
    ...(input.subject?.ageYears == null ? {} : { ageYears: { value: input.subject.ageYears } }),
    ...(input.subject === undefined || input.subject.sex === 'unknown' ? {} : { sex: { value: input.subject.sex } }),
    confirmedDiagnoses: diagnoses.map(f => ({ code: f.itemCode.code, source: { label: f.itemCode.display, reference: f.factId, versionId: '1' } })),
    ...(current.tc === undefined || current.hdl === undefined ? {} : { sameSpecimenTcHdl: current.sameSpecimen }),
    ...(!treated ? {} : { lipidLoweringMedicationActive: { value: true } }),
    ...(baseline.tc === undefined || baseline.hdl === undefined ? {} : { pretreatmentSameSpecimenTcHdl: baseline.sameSpecimen }),
    ...Object.fromEntries(Object.entries({
      serumCreatinine: sourced(q('laboratory', '2160-0')),
      hemoglobin: sourced(q('laboratory', '718-7')),
      wbc: sourced(q('laboratory', '6690-2')),
      ldlCholesterol: sourced(current.ldl),
      totalCholesterol: sourced(current.tc),
      hdlCholesterol: sourced(current.hdl),
      nonHdlPairedTcCholesterol: sourced(current.pairedTc),
      nonHdlPairedHdlCholesterol: sourced(current.pairedHdl),
      pretreatmentLdlCholesterol: sourced(baseline.ldl),
      pretreatmentTotalCholesterol: sourced(baseline.tc),
      pretreatmentHdlCholesterol: sourced(baseline.hdl),
      pretreatmentNonHdlPairedTcCholesterol: sourced(baseline.pairedTc),
      pretreatmentNonHdlPairedHdlCholesterol: sourced(baseline.pairedHdl),
      heartRateBpm: sourced(q('vital-sign', '8867-4')?.unit === '/min' ? q('vital-sign', '8867-4')?.value : undefined),
      systolicBpMmHg: sourced(q('vital-sign', '8480-6')?.unit === 'mmHg' ? q('vital-sign', '8480-6')?.value : undefined),
      diastolicBpMmHg: sourced(q('vital-sign', '8462-4')?.unit === 'mmHg' ? q('vital-sign', '8462-4')?.value : undefined),
      weightKg: sourced(q('vital-sign', '29463-7')?.unit === 'kg' ? q('vital-sign', '29463-7')?.value : undefined),
      heightCm: sourced(q('vital-sign', '8302-2')?.unit === 'cm' ? q('vital-sign', '8302-2')?.value : undefined),
      killipClass: sourced(killip.success ? killip.data : undefined),
      smokingStatus: sourced(smoking.success ? smoking.data : undefined),
      priorBleedingHistory: sourced(bleeding.success ? bleeding.data : undefined),
      cardiacArrestOnAdmission: sourced(boolean('cardiac-arrest-on-admission')),
      stSegmentDeviation: sourced(boolean('st-segment-deviation')),
      aspirinUsedLast7Days: sourced(boolean('aspirin-used-last-7-days')),
      knownCoronaryRevascularizationOrStenosisGe50: sourced(revascularization || boolean('known-coronary-stenosis-ge-50')),
      priorCoronaryRevascularization: sourced(revascularization ? true : undefined),
      familyHistoryPrematureCad: sourced(boolean('family-history-premature-cad')),
      anginaEpisodes24h: sourced(numeric('angina-episodes-24h')),
      elevatedCardiacBiomarker: sourced(troponin?.abnormal ?? undefined),
      pciDaptIndication: sourced(pci === undefined ? undefined : true),
    } satisfies { [K in keyof ClinicalScoreObjectiveFacts]?: ClinicalScoreObjectiveFacts[K] | undefined }).filter(([, value]) => value !== undefined)),
  }
}

function formulaOperator(
  formula: PlatformFormulaDefinition,
  scoreId: ClinicalScoreId,
  inputCategories: ClinicalFactCategory[],
  inputItemCodes: readonly string[],
): PlatformOperatorDefinition {
  return {
    formula, id: formula.formulaId, inputCategories, inputItemCodes,
    maxInputFacts: 2000, outputKind: 'score', params: [], version: formula.version,
    evaluate(input) {
      const selected = selectPlatformOperatorFacts(input.facts, { id: formula.formulaId, inputCategories, inputItemCodes }, input.params)
      try {
        const mapped = objectiveFacts({ ...input, facts: selected })
        const result = evaluateClinicalScores(mapped).find(score => score.id === scoreId)!
        return result.status === 'incomplete' ? insufficient : {
          band: result.tierCode, inputsMissing: result.missingInputs,
          inputsUsed: Object.keys(mapped).filter(key => key !== 'confirmedDiagnoses' || mapped.confirmedDiagnoses.length > 0),
          kind: 'score', value: result.value,
        }
      } catch (error) {
        if (error instanceof RangeError) return insufficient
        throw error
      }
    },
  }
}

const operators: readonly PlatformOperatorDefinition[] = [
  formulaOperator({ category: 'renal', formulaId: 'ckd-epi-2021', titleEn: 'CKD-EPI 2021 eGFR', titleZh: 'CKD-EPI 2021 估算肾小球滤过率', version: 1 }, 'ckd-epi-2021-egfr', ['laboratory'], ['2160-0']),
  formulaOperator({ category: 'renal', formulaId: 'cockcroft-gault', titleEn: 'Cockcroft-Gault Creatinine Clearance', titleZh: 'Cockcroft-Gault 肌酐清除率', version: 1 }, 'cockcroft-gault-crcl', ['laboratory', 'vital-sign'], ['2160-0', '29463-7']),
  formulaOperator({ category: 'cardiovascular-risk', formulaId: 'grace-acs', titleEn: 'GRACE ACS Risk Score', titleZh: 'GRACE 急性冠脉综合征评分', version: 1 }, 'grace-acs', ['diagnosis', 'laboratory', 'vital-sign', 'bedside-questionnaire'], ['2160-0', '8867-4', '8480-6', ...troponinCodes, 'killip-class', 'cardiac-arrest-on-admission', 'st-segment-deviation']),
  formulaOperator({ category: 'cardiovascular-risk', formulaId: 'timi-ua-nstemi', titleEn: 'TIMI UA/NSTEMI Risk Score', titleZh: 'TIMI UA/NSTEMI 危险评分', version: 1 }, 'timi-ua-nstemi', ['diagnosis', 'laboratory', 'medication', 'procedure', 'bedside-questionnaire'], [...lipidCodes, ...troponinCodes, ...riskCodes]),
  formulaOperator({ category: 'cardiovascular-risk', formulaId: 'precise-dapt', titleEn: 'PRECISE-DAPT Bleeding Score', titleZh: 'PRECISE-DAPT 出血风险评分', version: 1 }, 'precise-dapt', ['laboratory', 'vital-sign', 'procedure', 'bedside-questionnaire'], ['2160-0', '718-7', '6690-2', '29463-7', 'prior-bleeding-history']),
  formulaOperator({ category: 'lipid', formulaId: 'ascvd-ldl-target', titleEn: 'ASCVD Risk & LDL-C Goal', titleZh: 'ASCVD 危险分层与 LDL-C 目标值', version: 1 }, 'ascvd-ldl-target', ['diagnosis', 'laboratory', 'medication', 'procedure', 'vital-sign', 'bedside-questionnaire'], ['2160-0', ...lipidCodes, '8480-6', '8462-4', '29463-7', '8302-2', 'smoking-status', 'known-coronary-stenosis-ge-50']),
  {
    id: 'trend-slope', version: 1, outputKind: 'trend',
    inputCategories: ['laboratory', 'vital-sign', 'examination', 'procedure', 'bedside-questionnaire'],
    inputItemCodes: [], maxInputFacts: 2000,
    params: [
      { key: 'itemCode', role: 'localization', valueType: 'string', defaultValue: '' },
      { key: 'minPoints', role: 'localization', valueType: 'number', defaultValue: 2 },
    ],
    evaluate(input) {
      const minimum = input.params['minPoints'] ?? 2
      if (typeof minimum !== 'number' || !Number.isInteger(minimum) || minimum < 2) return insufficient
      const points = input.facts
        .filter(f => typeof input.params['itemCode'] === 'string' && resolveCanonicalItemCode(f.itemCode.code) === resolveCanonicalItemCode(input.params['itemCode']) && f.presence === 'present' && f.effectiveAt !== null)
        .map(f => ({ time: Date.parse(f.effectiveAt!), quantity: quantity(f), id: f.factId }))
        .filter((point): point is typeof point & { quantity: { unit: string; value: number } } => (
          point.quantity !== undefined && Number.isFinite(point.time)
        ))
        .sort((a, b) => a.time - b.time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      const unit = points[0]?.quantity.unit
      if (points.length < minimum || unit === undefined || points.some(p => p.quantity.unit !== unit)) return insufficient
      const origin = points[0]!.time
      const xs = points.map(p => (p.time - origin) / (365 * 24 * 60 * 60 * 1000))
      const meanX = xs.reduce((sum, x) => sum + x, 0) / points.length
      const meanY = points.reduce((sum, p) => sum + p.quantity.value, 0) / points.length
      const denominator = xs.reduce((sum, x) => sum + (x - meanX) ** 2, 0)
      if (denominator === 0) return insufficient
      const slopePerYear = points.reduce((sum, p, i) => sum + (xs[i]! - meanX) * (p.quantity.value - meanY), 0) / denominator
      return Number.isFinite(slopePerYear) ? { kind: 'trend', points: points.length, slopePerYear, unit } : insufficient
    },
  },
]

export function getPlatformOperator(id: string, version: number): PlatformOperatorDefinition | undefined {
  return operators.find(operator => operator.id === id && operator.version === version)
}

export function listPlatformOperators(): readonly PlatformOperatorDefinition[] {
  return operators
}
