import type { ClinicalFact, ClinicalFactCategory } from '@clinmesh/contracts/clinical-fact-ledger'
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
import { derivePlatformClinicalHistory } from './platform-score-history.ts'
export { countClusteredEventDays, derivePlatformClinicalHistory } from './platform-score-history.ts'
import {
  clinicalScoreDiagnosisCodes, clinicalScoreLabCode, clinicalScorePresentation, EARLY_TROPONIN_WINDOW_MS,
  ANTIHYPERTENSIVE_TEXT_PATTERN, PURE_ANTIHYPERTENSIVE_TEXT_PATTERN, P2Y12_TEXT_PATTERN, ASPIRIN_TEXT_PATTERN,
  hasPositiveStDeviationText, hasPositiveStElevationText,
  matchesCoronaryRevascularization, matchesCoronaryStent, qualifiesClinicalScoreMeasurement,
  type ClinicalScoreTimingGate,
} from './clinical-score-input-rules.ts'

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

function quantity(fact: Pick<ClinicalFact, 'presence' | 'value'> | undefined): { unit: string; value: number } | undefined {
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

function isScoreMedication(fact: Pick<ScorableFact, 'itemCode'>): boolean {
  return isLipidLoweringMedication(fact) || ANTIHYPERTENSIVE_TEXT_PATTERN.test(`${fact.itemCode.code} ${fact.itemCode.display}`)
    || PURE_ANTIHYPERTENSIVE_TEXT_PATTERN.test(`${fact.itemCode.code} ${fact.itemCode.display}`)
    || P2Y12_TEXT_PATTERN.test(`${fact.itemCode.code} ${fact.itemCode.display}`) || ASPIRIN_TEXT_PATTERN.test(`${fact.itemCode.code} ${fact.itemCode.display}`)
}

function itemCodes(fact: Pick<ScorableFact, 'itemCode' | 'sourceContext'>): string[] {
  return [...new Set([fact.itemCode.code, ...(fact.sourceContext?.codes ?? [])])]
}

function itemText(fact: Pick<ScorableFact, 'itemCode' | 'sourceContext'>): string {
  return [...new Set([fact.itemCode.display, fact.sourceContext?.text].filter(Boolean))].join(' ')
}

function canonicalCode(fact: Pick<ScorableFact, 'category' | 'itemCode' | 'sourceContext'>): string {
  return fact.category === 'laboratory' ? clinicalScoreLabCode(itemCodes(fact), itemText(fact)) ?? resolveCanonicalItemCode(fact.itemCode.code)
    : resolveCanonicalItemCode(fact.itemCode.code)
}

export function selectPlatformOperatorFacts<T extends Pick<ScorableFact, 'category' | 'itemCode' | 'medicationExposure' | 'sourceContext'>>(
  facts: readonly T[],
  operator: Pick<PlatformOperatorDefinition, 'id' | 'inputCategories' | 'inputItemCodes'>,
  params: PlatformOperatorInput['params'],
): T[] {
  const codes = operator.id === 'trend-slope'
    ? typeof params['itemCode'] === 'string' ? [resolveCanonicalItemCode(params['itemCode'])] : []
    : operator.inputItemCodes
  const medicationReferences = new Set(facts.filter(f => f.category === 'medication' && isScoreMedication(f)).map(f => f.medicationExposure?.reference))
  return facts.filter(f => operator.inputCategories.includes(f.category) && (
    operator.id !== 'trend-slope' && (f.category === 'diagnosis' || f.category === 'procedure'
      || f.category === 'medication' && (isScoreMedication(f)
        || f.medicationExposure?.requestReference != null && medicationReferences.has(f.medicationExposure.requestReference)))
    || codes.includes(operator.id === 'trend-slope' ? resolveCanonicalItemCode(f.itemCode.code) : canonicalCode(f))
  ))
}

function specimenKey(fact: ScorableFact | undefined): string | undefined {
  return fact?.specimenOrSite?.specimenId ?? fact?.sourceContext?.specimenGroup
}

function lipids(facts: readonly ScorableFact[]) {
  const labs = facts.filter(f => f.category === 'laboratory' && quantity(f) !== undefined)
  const tc = labs.find(f => canonicalCode(f) === '2093-3')
  const hdl = labs.find(f => canonicalCode(f) === '2085-9')
  const ldl = labs.find(f => canonicalCode(f) === '13457-7')
  const pairedTc = labs.find(f => canonicalCode(f) === '2093-3' && specimenKey(f) !== undefined
    && labs.some(h => canonicalCode(h) === '2085-9' && specimenKey(h) === specimenKey(f)))
  const pairedHdl = pairedTc === undefined ? undefined : labs.find(f => canonicalCode(f) === '2085-9'
    && specimenKey(f) === specimenKey(pairedTc))
  return {
    tc: quantity(tc), hdl: quantity(hdl), ldl: quantity(ldl),
    sameSpecimen: specimenKey(tc) !== undefined && specimenKey(tc) === specimenKey(hdl),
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

function hasActiveDeliveredMedication(facts: readonly ScorableFact[], pattern: RegExp, now: number): boolean {
  return facts.some(f => {
    const request = f.medicationExposure
    if (f.category !== 'medication' || f.presence !== 'present' || request?.resourceType !== 'MedicationRequest' || request.status !== 'active'
      || !pattern.test(itemText(f))) return false
    const deliveries = facts.filter(d => d.presence === 'present' && d.medicationExposure?.requestReference === request.reference
      && ['completed', 'in-progress', 'on-hold', 'stopped'].includes(d.medicationExposure.status)
      && (parseIsoTimestampMs(d.medicationExposure.startAt) ?? Number.POSITIVE_INFINITY) <= now)
    if (deliveries.length === 0) return false
    const start = Math.min(...deliveries.map(d => parseIsoTimestampMs(d.medicationExposure!.startAt)!))
    const bound = parseIsoTimestampMs(request.endAt) ?? (request.durationMs === null ? undefined : start + request.durationMs)
    const openEnded = deliveries.some(d => d.medicationExposure!.resourceType === 'MedicationAdministration' || d.medicationExposure!.durationMs === null)
    if (now >= start && (bound === undefined ? openEnded : now <= bound)) return true
    return deliveries.some(d => {
      const exposure = d.medicationExposure!
      const deliveredAt = parseIsoTimestampMs(exposure.startAt)!
      return exposure.resourceType === 'MedicationDispense' && exposure.durationMs !== null && now >= deliveredAt && now <= deliveredAt + exposure.durationMs
    })
  })
}

function timingGate(presentation: NonNullable<NonNullable<PlatformOperatorInput['subject']>['presentation']> | undefined): ClinicalScoreTimingGate | undefined {
  return presentation?.kind !== 'inpatient' ? undefined : {
    admissionAnchorMs: parseIsoTimestampMs(presentation.admissionAt ?? presentation.startedAt) ?? undefined,
    earliestSurgeryMs: parseIsoTimestampMs(presentation.earliestSurgeryAt) ?? undefined,
    earliestMedExecMs: parseIsoTimestampMs(presentation.earliestMedicationAt) ?? undefined,
  }
}

type MeasurementFact = Pick<ClinicalFact, 'category' | 'presence' | 'value' | 'effectiveAt' | 'sourceContext' | 'factId' | 'itemCode' | 'abnormal' | 'institutionScope'>

export function deriveAcuteMeasurementInputs(facts: readonly MeasurementFact[], presentation: NonNullable<PlatformOperatorInput['subject']>['presentation']) {
  const chronological = facts.filter(f => f.category === 'laboratory'
    && (presentation === undefined || f.sourceContext?.encounterId == null || f.sourceContext.encounterId === presentation.encounterId))
    .toSorted((a, b) => (parseIsoTimestampMs(a.sourceContext?.measuredAt ?? a.effectiveAt) ?? 0) - (parseIsoTimestampMs(b.sourceContext?.measuredAt ?? b.effectiveAt) ?? 0) || b.factId.localeCompare(a.factId))
  const timestamp = (f: MeasurementFact) => parseIsoTimestampMs(f.sourceContext?.measuredAt ?? f.effectiveAt) ?? undefined
  const gate = timingGate(presentation)
  const initial = (code: string, role: 'admission-lab' | 'baseline') => {
    const first = chronological.find(f => canonicalCode(f) === code && quantity(f) !== undefined)
    return first !== undefined && qualifiesClinicalScoreMeasurement(timestamp(first), gate, role) ? quantity(first) ?? null : null
  }
  const elevated = (f: MeasurementFact): boolean | undefined => {
    const explicit = f.sourceContext?.cardiacBiomarkerElevated
    if (typeof explicit === 'boolean') return explicit
    const value = f.value.normalizedValue
    if (f.institutionScope === 'external') {
      if (typeof value === 'boolean') return value
      if (typeof value === 'string') return /阳性|升高|positive|elevated|high/i.test(value)
      if (value !== null && typeof value === 'object' && 'unit' in value) return value.value > (canonicalCode(f) === '10839-9' ? 0.04 : 14)
    }
    return explicit === null ? undefined : f.abnormal ?? undefined
  }
  const troponins = chronological.filter(f => troponinCodes.includes(canonicalCode(f)) && f.presence === 'present' && elevated(f) !== undefined)
  const first = troponins[0]
  const firstTime = first === undefined ? undefined : timestamp(first)
  const earlyPositive = first !== undefined && elevated(first) === true || firstTime !== undefined && troponins.some(f => elevated(f) === true
    && timestamp(f) !== undefined && timestamp(f)! - firstTime <= EARLY_TROPONIN_WINDOW_MS && qualifiesClinicalScoreMeasurement(timestamp(f), gate, 'admission-lab'))
  return {
    admissionSerumCreatinine: initial('2160-0', 'admission-lab'), baselineSerumCreatinine: initial('2160-0', 'baseline'),
    baselineHemoglobin: initial('718-7', 'baseline'), baselineWbc: initial('6690-2', 'baseline'),
    elevatedCardiacBiomarker: first === undefined || !qualifiesClinicalScoreMeasurement(firstTime, gate, 'admission-lab') ? null : earlyPositive,
  }
}

export function deriveAdmissionVitalInputs(
  facts: readonly Pick<ClinicalFact, 'category' | 'presence' | 'value' | 'effectiveAt' | 'sourceContext' | 'factId' | 'itemCode'>[],
  presentation: NonNullable<PlatformOperatorInput['subject']>['presentation'],
): Pick<NonNullable<typeof presentation>, 'admissionHeartRateBpm' | 'admissionSystolicBpMmHg' | 'baselineWeightKg'> {
  const gate = timingGate(presentation)
  const chronological = facts.filter(f => f.category === 'vital-sign' && (presentation === undefined || f.sourceContext?.encounterId == null || f.sourceContext.encounterId === presentation.encounterId))
    .toSorted((a, b) => (parseIsoTimestampMs(a.effectiveAt) ?? 0) - (parseIsoTimestampMs(b.effectiveAt) ?? 0)
      || (a.sourceContext?.vitalRevision ?? 0) - (b.sourceContext?.vitalRevision ?? 0) || a.factId.localeCompare(b.factId))
  const initial = (code: string, unit: string, role: 'admission-vital' | 'baseline') => {
    const first = chronological.find(f => canonicalCode(f) === code && quantity(f) !== undefined)
    const value = quantity(first)
    const diastolic = code !== '8480-6' || first === undefined ? undefined : quantity(chronological.find(f => canonicalCode(f) === '8462-4'
      && (first.sourceContext?.recordId === undefined ? f.effectiveAt === first.effectiveAt : f.sourceContext?.recordId === first.sourceContext.recordId)))
    if (value !== undefined && diastolic !== undefined && value.value <= diastolic.value) return null
    return first !== undefined && value?.unit === unit && qualifiesClinicalScoreMeasurement(parseIsoTimestampMs(first.effectiveAt) ?? undefined, gate, role) ? value.value : null
  }
  return { admissionHeartRateBpm: initial('8867-4', '/min', 'admission-vital'),
    admissionSystolicBpMmHg: initial('8480-6', 'mmHg', 'admission-vital'), baselineWeightKg: initial('29463-7', 'kg', 'baseline') }
}

function objectiveFacts(input: PlatformOperatorInput): ClinicalScoreObjectiveFacts {
  const facts = [...input.facts].filter(f => (f.effectiveAt === null || Date.parse(f.effectiveAt) <= Date.parse(input.asOf))
    && Date.parse(f.ingestedAt) <= Date.parse(input.asOf) && (f.reportedAt === null || Date.parse(f.reportedAt) <= Date.parse(input.asOf))).sort((a, b) => {
    const time = (Date.parse(b.sourceContext?.measuredAt ?? b.effectiveAt ?? '') || 0) - (Date.parse(a.sourceContext?.measuredAt ?? a.effectiveAt ?? '') || 0)
    return time || (b.sourceContext?.vitalRevision ?? 0) - (a.sourceContext?.vitalRevision ?? 0) || (a.factId < b.factId ? -1 : a.factId > b.factId ? 1 : 0)
  })
  const presentation = input.subject?.presentation
  const currentEncounter = (fact: ScorableFact) => presentation === undefined || fact.sourceContext?.encounterId == null || fact.sourceContext.encounterId === presentation.encounterId
  const measurements = facts.filter(f => f.institutionScope === 'external' || currentEncounter(f))
  const latest = (category: ClinicalFactCategory, code: string) => measurements.find(f => f.category === category && canonicalCode(f) === code)
  const q = (category: ClinicalFactCategory, code: string) => quantity(measurements.find(f => f.category === category && canonicalCode(f) === code && quantity(f) !== undefined))
  const admissionVitals = deriveAdmissionVitalInputs(measurements, presentation)
  const measured = deriveAcuteMeasurementInputs(measurements, presentation)
  const acute = {
    admissionSerumCreatinine: presentation?.admissionSerumCreatinine === undefined ? measured.admissionSerumCreatinine : presentation.admissionSerumCreatinine,
    baselineSerumCreatinine: presentation?.baselineSerumCreatinine === undefined ? measured.baselineSerumCreatinine : presentation.baselineSerumCreatinine,
    baselineHemoglobin: presentation?.baselineHemoglobin === undefined ? measured.baselineHemoglobin : presentation.baselineHemoglobin,
    baselineWbc: presentation?.baselineWbc === undefined ? measured.baselineWbc : presentation.baselineWbc,
    elevatedCardiacBiomarker: presentation?.elevatedCardiacBiomarker === undefined ? measured.elevatedCardiacBiomarker : presentation.elevatedCardiacBiomarker,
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
    .filter(f => !['inactive', 'resolved'].includes(f.sourceContext?.clinicalStatus ?? '')
      || itemCodes(f).some(code => /^(?:I2[0-5]|I6[356]|I70|I73\.9|G45|Z95\.[158]|Z98\.61|Z89|Z82\.4)/i.test(code))
      || /冠心病|冠状动脉|心绞痛|心肌梗死|脑梗死|缺血性卒中|短暂性脑缺血|支架植入|冠脉搭桥|经皮冠状动脉介入|外周动脉|coronary|myocardial infarction|ischemic stroke/i.test(itemText(f)))
  const pci = facts.find(f => f.category === 'procedure' && f.presence === 'present' && (f.sourceStatus === 'completed' || presentation !== undefined && f.sourceStatus === 'in-progress') && currentEncounter(f) && matchesCoronaryStent(itemCodes(f), itemText(f)))
  const revascularization = facts.some(f => f.category === 'procedure' && f.presence === 'present' && f.sourceStatus === 'completed'
    && matchesCoronaryRevascularization(itemCodes(f), itemText(f)))
    || diagnoses.some(f => itemCodes(f).some(code => /^(?:Z95\.[15]|Z98\.61)/i.test(code)) || /支架植入|冠脉搭桥|经皮冠状动脉介入|coronary angioplasty|coronary bypass/i.test(itemText(f)))
  const stenoses = measurements.filter(f => canonicalCode(f) === 'stenosis-percent' && quantity(f)?.unit === '%')
  const knownCad = revascularization || diagnoses.some(f => itemCodes(f).some(code => /^I25\.2/i.test(code)) || /陈旧性心肌梗死/i.test(itemText(f)))
    || stenoses.some(f => quantity(f)!.value >= 50)
  const killip = killipClassSchema.safeParse(bedside('killip-class'))
  const smoking = smokingStatusSchema.safeParse(bedside('smoking-status'))
  const bleeding = priorBleedingHistorySchema.safeParse(bedside('prior-bleeding-history'))
  const exposures = lipidExposurePeriods(facts, input.asOf)
  const treatedAt = (time: number | null) => exposures.some(exp => time === null || (exp.start === null || time > exp.start) && time <= exp.end)
  const latestLipid = measurements.find(f => f.category === 'laboratory' && lipidCodes.includes(canonicalCode(f)) && quantity(f) !== undefined)
  const now = parseIsoTimestampMs(input.asOf)!
  const treated = exposures.some(exp => (exp.start === null || exp.start <= now) && now <= exp.end)
    || latestLipid !== undefined && treatedAt(parseIsoTimestampMs(latestLipid.sourceContext?.measuredAt ?? latestLipid.effectiveAt))
  const historicalStent = diagnoses.some(f => itemCodes(f).some(code => /^(?:Z95\.5|Z98\.61)/i.test(code))
    || /冠脉支架置入术后|支架植入术后|PCI术后|coronary stent/i.test(itemText(f)) && !/(?:无|否认|排除)/i.test(itemText(f)))
    || facts.some(f => f.category === 'procedure' && f.presence === 'present' && f.sourceStatus === 'completed' && matchesCoronaryStent(itemCodes(f), itemText(f)))
  const dapt = hasActiveDeliveredMedication(facts, P2Y12_TEXT_PATTERN, now) && hasActiveDeliveredMedication(facts, ASPIRIN_TEXT_PATTERN, now)
  const htn = diagnoses.some(f => clinicalScoreDiagnosisCodes(itemCodes(f), itemText(f)).some(code => /^I1[0-5]/i.test(code)))
  const antihypertensive = hasActiveDeliveredMedication(facts, htn ? ANTIHYPERTENSIVE_TEXT_PATTERN : PURE_ANTIHYPERTENSIVE_TEXT_PATTERN, now)
  const current = lipids(measurements)
  const baseline = lipids(!treated ? [] : facts.filter(f => {
    const time = parseIsoTimestampMs(f.sourceContext?.measuredAt ?? f.effectiveAt)
    return time !== null && !treatedAt(time)
  }))
  const firstEcg = measurements.findLast(f => f.category === 'examination' && canonicalCode(f) === '11524-6' && f.presence === 'present')
  const ecgText = firstEcg?.value.rawText ?? ''
  const ecg = firstEcg?.sourceContext?.ecg
  const presentations = diagnoses.filter(f => currentEncounter(f) && !['inactive', 'resolved'].includes(f.sourceContext?.clinicalStatus ?? ''))
    .map(f => clinicalScorePresentation(itemCodes(f), itemText(f)))
  const stemi = presentations.includes('stemi') || ecg?.stElevation === true || hasPositiveStElevationText(ecgText)
  const acs = stemi || presentations.includes('ua-nstemi') || presentations.includes('acs')
  const uaNstemi = !stemi && (presentations.includes('ua-nstemi') || presentations.includes('acs') && ecg?.explicitNonStElevation === true)
  const ecgStDeviation = ecg?.stDeviation ?? (hasPositiveStDeviationText(ecgText) ? true : undefined)
  const history = { ...derivePlatformClinicalHistory(facts, input.subject), ...input.subject?.clinicalHistory }
  return {
    acsPresentation: { value: acs }, uaNstemiPresentation: { value: uaNstemi },
    ...(history.cadOnsetAgeYears === undefined ? {} : { cadOnsetAgeYears: { value: history.cadOnsetAgeYears } }),
    ...(history.severeAscvdEventCount === undefined ? {} : { severeAscvdEventCount: { value: history.severeAscvdEventCount } }),
    ...(history.ckdLt30Chronicity === undefined ? {} : { ckdLt30Chronicity: { value: history.ckdLt30Chronicity } }),
    ...(history.ckdLt60Chronicity === undefined ? {} : { ckdLt60Chronicity: { value: history.ckdLt60Chronicity } }),
    ...(input.subject?.ageYears == null ? {} : { ageYears: { value: input.subject.ageYears } }),
    ...(input.subject === undefined || input.subject.sex === 'unknown' ? {} : { sex: { value: input.subject.sex } }),
    confirmedDiagnoses: diagnoses.flatMap(f => clinicalScoreDiagnosisCodes(itemCodes(f), itemText(f)).map(code => ({ code, source: { label: f.itemCode.display, reference: f.factId, versionId: '1' } }))),
    admissionAgeYears: presentation === undefined ? sourced(input.subject?.ageYears ?? undefined) ?? null : sourced(presentation.ageYears ?? undefined) ?? null,
    admissionHeartRateBpm: sourced((presentation?.admissionHeartRateBpm === undefined ? admissionVitals.admissionHeartRateBpm : presentation.admissionHeartRateBpm) ?? undefined) ?? null,
    admissionSystolicBpMmHg: sourced((presentation?.admissionSystolicBpMmHg === undefined ? admissionVitals.admissionSystolicBpMmHg : presentation.admissionSystolicBpMmHg) ?? undefined) ?? null,
    admissionSerumCreatinine: sourced(acute.admissionSerumCreatinine ?? undefined) ?? null,
    baselineSerumCreatinine: sourced(acute.baselineSerumCreatinine ?? undefined) ?? null,
    baselineHemoglobin: sourced(acute.baselineHemoglobin ?? undefined) ?? null,
    baselineWbc: sourced(acute.baselineWbc ?? undefined) ?? null,
    baselineWeightKg: sourced((presentation?.baselineWeightKg === undefined ? admissionVitals.baselineWeightKg : presentation.baselineWeightKg) ?? undefined) ?? null,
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
      stSegmentDeviation: sourced(ecgStDeviation ?? boolean('st-segment-deviation')),
      aspirinUsedLast7Days: sourced(boolean('aspirin-used-last-7-days')),
      knownCoronaryRevascularizationOrStenosisGe50: sourced((knownCad || boolean('known-coronary-stenosis-ge-50')) ?? (stenoses.length > 0 ? false : undefined)),
      priorCoronaryRevascularization: sourced(revascularization ? true : undefined),
      familyHistoryPrematureCad: sourced(boolean('family-history-premature-cad')),
      anginaEpisodes24h: sourced(numeric('angina-episodes-24h')),
      elevatedCardiacBiomarker: sourced(acute.elevatedCardiacBiomarker ?? undefined),
      pciDaptIndication: sourced(presentation?.pciDaptIndication === true || pci !== undefined || historicalStent && dapt ? true : undefined),
      antihypertensiveMedicationActive: sourced(antihypertensive ? true : undefined),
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
  formulaOperator({ category: 'cardiovascular-risk', formulaId: 'grace-acs', titleEn: 'GRACE ACS Risk Score', titleZh: 'GRACE 急性冠脉综合征评分', version: 1 }, 'grace-acs', ['diagnosis', 'laboratory', 'vital-sign', 'examination', 'bedside-questionnaire'], ['2160-0', '8867-4', '8480-6', '8462-4', '11524-6', ...troponinCodes, 'killip-class', 'cardiac-arrest-on-admission', 'st-segment-deviation']),
  formulaOperator({ category: 'cardiovascular-risk', formulaId: 'timi-ua-nstemi', titleEn: 'TIMI UA/NSTEMI Risk Score', titleZh: 'TIMI UA/NSTEMI 危险评分', version: 1 }, 'timi-ua-nstemi', ['diagnosis', 'laboratory', 'vital-sign', 'medication', 'procedure', 'examination', 'bedside-questionnaire'], ['11524-6', 'stenosis-percent', ...lipidCodes, ...troponinCodes, ...riskCodes]),
  formulaOperator({ category: 'cardiovascular-risk', formulaId: 'precise-dapt', titleEn: 'PRECISE-DAPT Bleeding Score', titleZh: 'PRECISE-DAPT 出血风险评分', version: 1 }, 'precise-dapt', ['diagnosis', 'laboratory', 'vital-sign', 'medication', 'procedure', 'bedside-questionnaire'], ['2160-0', '718-7', '6690-2', '29463-7', 'prior-bleeding-history']),
  formulaOperator({ category: 'lipid', formulaId: 'ascvd-ldl-target', titleEn: 'ASCVD Risk & LDL-C Goal', titleZh: 'ASCVD 危险分层与 LDL-C 目标值', version: 1 }, 'ascvd-ldl-target', ['diagnosis', 'laboratory', 'medication', 'procedure', 'vital-sign', 'bedside-questionnaire'], ['2160-0', ...lipidCodes, 'stenosis-percent', '8480-6', '8462-4', '29463-7', '8302-2', 'smoking-status', 'known-coronary-stenosis-ge-50']),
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
