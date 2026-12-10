import type {
  BedsideQuestionnaireValueInput,
  ClinicalRiskAssessmentFieldsInput,
  ClinicalRiskAssessmentValues,
  ClinicalScoreSourceReference,
} from '@clinmesh/contracts/clinical-scores'
import { shanghaiBusinessDate } from '@clinmesh/contracts/scenario'
import { LEGACY_BEDSIDE_QUESTIONNAIRE_FIELDS, normalizeBedsideItemCode } from '@clinmesh/core/clinical-fact-ledger'
import { z } from 'zod'
import type { GuidelinePatientPopulation } from './guideline-corpus-policy.ts'

export const RISK_ASSESSMENT_SYSTEM = 'urn:clinmesh:clinical-risk-assessment'

export const ANTIHYPERTENSIVE_CLASSES: ReadonlySet<string> = new Set([
  'acei',
  'arb',
  'arni',
  'beta-blocker',
  'calcium-channel-blocker',
  'loop-diuretic',
  'mra',
  'thiazide',
])

export const ANTIHYPERTENSIVE_TEXT_PATTERN = /氨氯地平|硝苯地平|非洛地平|培哚普利|依那普利|贝那普利|雷米普利|缬沙坦|氯沙坦|厄贝沙坦|替米沙坦|奥美沙坦|沙库巴曲缬沙坦|美托洛尔|比索洛尔|卡维地洛|呋塞米|托拉塞米|螺内酯|氢氯噻嗪|吲达帕胺|amlodipine|nifedipine|perindopril|valsartan|losartan|irbesartan|telmisartan|metoprolol|bisoprolol|carvedilol|furosemide|spironolactone|hydrochlorothiazide|indapamide/i
export const PURE_ANTIHYPERTENSIVE_TEXT_PATTERN = /氨氯地平|硝苯地平|非洛地平|拉西地平|氢氯噻嗪|吲达帕胺|amlodipine|nifedipine|felodipine|lacidipine|hydrochlorothiazide|indapamide|chlorthalidone/i

export const LIPID_LOWERING_CLASSES: ReadonlySet<string> = new Set([
  'cholesterol-absorption-inhibitor',
  'ezetimibe',
  'fibrate',
  'pcsk9-inhibitor',
  'statin',
])

export const LIPID_LOWERING_TEXT_PATTERN =
  /他汀|阿托伐他汀|瑞舒伐他汀|辛伐他汀|匹伐他汀|普伐他汀|氟伐他汀|洛伐他汀|依折麦布|海博麦布|依洛尤单抗|阿利西尤单抗|英克司兰|血脂康|非诺贝特|吉非罗齐|苯扎贝特|statin|atorvastatin|rosuvastatin|simvastatin|pravastatin|pitavastatin|fluvastatin|lovastatin|ezetimibe|evolocumab|alirocumab|inclisiran|fenofibrate|gemfibrozil|bezafibrate/i

export const LIPID_WASHOUT_MS = 28 * 86_400_000

export const EMPTY_RISK_VALUES: ClinicalRiskAssessmentValues = Object.freeze({
  anginaEpisodes24h: null,
  aspirinUsedLast7Days: null,
  cardiacArrestOnAdmission: null,
  familyHistoryPrematureCad: null,
  killipClass: null,
  knownCoronaryStenosisGe50: null,
  priorBleedingHistory: null,
  smokingStatus: null,
  stSegmentDeviation: null,
})

const calendarDateSchema = z.iso.date()

/** Shanghai (UTC+8, no DST) business calendar date (YYYY-MM-DD). */
export function businessDate(time: string): string {
  return new Date(Date.parse(time) + 28_800_000).toISOString().slice(0, 10)
}

/** 年龄：以医院当地（Asia/Shanghai）日期计算整岁和日龄；非法、缺失或晚于参考日期时返回 ageYears: -1。 */
export function ageAt(birthDate: string, at: string | undefined): { ageYears: number; ageDays: number | null } {
  if (!calendarDateSchema.safeParse(birthDate).success) return { ageYears: -1, ageDays: null }
  let referenceDate: string
  if (at !== undefined && calendarDateSchema.safeParse(at).success) {
    referenceDate = at
  } else {
    const referenceTime = at === undefined ? new Date() : new Date(at)
    if (Number.isNaN(referenceTime.getTime())) return { ageYears: -1, ageDays: null }
    referenceDate = shanghaiBusinessDate(referenceTime.toISOString())
  }
  const birth = new Date(birthDate)
  const reference = new Date(referenceDate)
  if (birth > reference) return { ageYears: -1, ageDays: null }
  const days = Math.max(0, Math.floor((reference.getTime() - birth.getTime()) / 86_400_000))
  let years = reference.getUTCFullYear() - birth.getUTCFullYear()
  if (
    reference.getUTCMonth() < birth.getUTCMonth()
    || (reference.getUTCMonth() === birth.getUTCMonth() && reference.getUTCDate() < birth.getUTCDate())
  ) {
    years -= 1
  }
  return { ageYears: Math.min(150, Math.max(0, years)), ageDays: years === 0 ? days : null }
}

export function resolvePatientGuidelinePopulation(
  birthDate: string | undefined,
  referenceTime: string | undefined,
): GuidelinePatientPopulation {
  if (!birthDate || !referenceTime) return 'all-only'
  const { ageYears } = ageAt(birthDate, referenceTime)
  if (ageYears < 0) return 'all-only'
  return ageYears >= 18 ? 'adult' : 'pediatric'
}

export function completedAgeYears(birthDate: string | undefined, referenceDate: string): number | undefined {
  if (!birthDate || !/^\d{4}-\d{2}-\d{2}$/.test(birthDate)) return undefined
  const [by, bm, bd] = birthDate.split('-').map(Number)
  const [ry, rm, rd] = referenceDate.split('-').map(Number)
  if (by === undefined || bm === undefined || bd === undefined || ry === undefined || rm === undefined || rd === undefined) {
    return undefined
  }
  let age = ry - by
  if (rm < bm || (rm === bm && rd < bd)) age -= 1
  return age >= 0 && age <= 130 ? age : undefined
}

export function mergeRiskValues(
  previous: ClinicalRiskAssessmentValues,
  patch: ClinicalRiskAssessmentFieldsInput,
): ClinicalRiskAssessmentValues {
  return {
    anginaEpisodes24h: patch.anginaEpisodes24h === undefined ? previous.anginaEpisodes24h : patch.anginaEpisodes24h,
    aspirinUsedLast7Days: patch.aspirinUsedLast7Days === undefined ? previous.aspirinUsedLast7Days : patch.aspirinUsedLast7Days,
    cardiacArrestOnAdmission: patch.cardiacArrestOnAdmission === undefined ? previous.cardiacArrestOnAdmission : patch.cardiacArrestOnAdmission,
    familyHistoryPrematureCad: patch.familyHistoryPrematureCad === undefined ? previous.familyHistoryPrematureCad : patch.familyHistoryPrematureCad,
    killipClass: patch.killipClass === undefined ? previous.killipClass : patch.killipClass,
    knownCoronaryStenosisGe50: patch.knownCoronaryStenosisGe50 === undefined ? previous.knownCoronaryStenosisGe50 : patch.knownCoronaryStenosisGe50,
    priorBleedingHistory: patch.priorBleedingHistory === undefined ? previous.priorBleedingHistory : patch.priorBleedingHistory,
    smokingStatus: patch.smokingStatus === undefined ? previous.smokingStatus : patch.smokingStatus,
    stSegmentDeviation: patch.stSegmentDeviation === undefined ? previous.stSegmentDeviation : patch.stSegmentDeviation,
  }
}

export function riskFieldsToQuestionnaireAnswers(
  fields: ClinicalRiskAssessmentFieldsInput,
  answers: readonly BedsideQuestionnaireValueInput[] = [],
): BedsideQuestionnaireValueInput[] {
  const byCode = new Map<string, BedsideQuestionnaireValueInput>(answers.map(answer => [normalizeBedsideItemCode(answer.code), answer]))
  const effectiveFields = mergeQuestionnaireAnswersIntoLegacyFields(fields, answers)
  for (const { code, key } of LEGACY_BEDSIDE_QUESTIONNAIRE_FIELDS) {
    const value = effectiveFields[key]
    if (value === undefined || byCode.get(code)?.presence === 'unknown') continue
    byCode.set(code, { code, ...(typeof value === 'boolean' ? { booleanValue: value } : typeof value === 'number' ? { numberValue: value } : { textValue: value }) })
  }
  return [...byCode.values()]
}

export function mergeQuestionnaireAnswersIntoLegacyFields(
  baseFields: ClinicalRiskAssessmentFieldsInput,
  answers: readonly BedsideQuestionnaireValueInput[] | undefined,
): ClinicalRiskAssessmentFieldsInput {
  if (answers === undefined || answers.length === 0) return baseFields
  const next: ClinicalRiskAssessmentFieldsInput = { ...baseFields }
  for (const ans of answers) {
    const code = normalizeBedsideItemCode(ans.code)
    const descriptor = LEGACY_BEDSIDE_QUESTIONNAIRE_FIELDS.find(field => field.code === code)
    if (ans.presence === 'unknown' || (ans.booleanValue == null && ans.numberValue == null && ans.textValue == null)) {
      if (descriptor !== undefined) next[descriptor.key] = null
      continue
    }
    if (code === 'killip-class' && next.killipClass === undefined) {
      if (ans.textValue === 'I' || ans.textValue === 'II' || ans.textValue === 'III' || ans.textValue === 'IV' || ans.textValue === null) {
        next.killipClass = ans.textValue
      }
    } else if (code === 'cardiac-arrest-on-admission' && next.cardiacArrestOnAdmission === undefined) {
      if (ans.booleanValue !== undefined) next.cardiacArrestOnAdmission = ans.booleanValue
    } else if (code === 'angina-episodes-24h' && next.anginaEpisodes24h === undefined) {
      if (ans.numberValue === null || (typeof ans.numberValue === 'number' && Number.isInteger(ans.numberValue))) {
        next.anginaEpisodes24h = ans.numberValue
      }
    } else if (code === 'st-segment-deviation' && next.stSegmentDeviation === undefined) {
      if (ans.booleanValue !== undefined) next.stSegmentDeviation = ans.booleanValue
    } else if (code === 'aspirin-used-last-7-days' && next.aspirinUsedLast7Days === undefined) {
      if (ans.booleanValue !== undefined) next.aspirinUsedLast7Days = ans.booleanValue
    } else if (code === 'smoking-status' && next.smokingStatus === undefined) {
      if (ans.textValue === 'current' || ans.textValue === 'former' || ans.textValue === 'never' || ans.textValue === null) {
        next.smokingStatus = ans.textValue
      }
    } else if (code === 'family-history-premature-cad' && next.familyHistoryPrematureCad === undefined) {
      if (ans.booleanValue !== undefined) next.familyHistoryPrematureCad = ans.booleanValue
    } else if (code === 'known-coronary-stenosis-ge-50' && next.knownCoronaryStenosisGe50 === undefined) {
      if (ans.booleanValue !== undefined) next.knownCoronaryStenosisGe50 = ans.booleanValue
    } else if (code === 'prior-bleeding-history' && next.priorBleedingHistory === undefined) {
      if (ans.textValue === 'spontaneous' || ans.textValue === 'non-spontaneous' || ans.textValue === 'negative' || ans.textValue === null) {
        next.priorBleedingHistory = ans.textValue
      }
    }
  }
  return next
}

export function buildVitalObservationComponents(vitals: {
  bloodPressure: { diastolicMmHg: number; systolicMmHg: number }
  heightCm?: number | undefined
  oxygenSaturationPct: number
  pulseBpm: number
  respirationBpm: number
  temperatureC: number
  weightKg?: number | undefined
}) {
  return [
    { code: { coding: [{ code: '8310-5', system: 'http://loinc.org' }] }, valueQuantity: { code: 'Cel', system: 'http://unitsofmeasure.org', unit: '°C', value: vitals.temperatureC } },
    { code: { coding: [{ code: '8867-4', system: 'http://loinc.org' }] }, valueQuantity: { code: '/min', system: 'http://unitsofmeasure.org', unit: '/min', value: vitals.pulseBpm } },
    { code: { coding: [{ code: '9279-1', system: 'http://loinc.org' }] }, valueQuantity: { code: '/min', system: 'http://unitsofmeasure.org', unit: '/min', value: vitals.respirationBpm } },
    { code: { coding: [{ code: '8480-6', system: 'http://loinc.org' }] }, valueQuantity: { code: 'mm[Hg]', system: 'http://unitsofmeasure.org', unit: 'mmHg', value: vitals.bloodPressure.systolicMmHg } },
    { code: { coding: [{ code: '8462-4', system: 'http://loinc.org' }] }, valueQuantity: { code: 'mm[Hg]', system: 'http://unitsofmeasure.org', unit: 'mmHg', value: vitals.bloodPressure.diastolicMmHg } },
    { code: { coding: [{ code: '59408-5', system: 'http://loinc.org' }] }, valueQuantity: { code: '%', system: 'http://unitsofmeasure.org', unit: '%', value: vitals.oxygenSaturationPct } },
    ...(vitals.weightKg === undefined
      ? []
      : [{ code: { coding: [{ code: '29463-7', system: 'http://loinc.org' }] }, valueQuantity: { code: 'kg', system: 'http://unitsofmeasure.org', unit: 'kg', value: vitals.weightKg } }]),
    ...(vitals.heightCm === undefined
      ? []
      : [{ code: { coding: [{ code: '8302-2', system: 'http://loinc.org' }] }, valueQuantity: { code: 'cm', system: 'http://unitsofmeasure.org', unit: 'cm', value: vitals.heightCm } }]),
  ]
}

export function buildRiskObservationComponents(values: ClinicalRiskAssessmentValues) {
  const components: Array<Record<string, unknown>> = []
  if (values.killipClass !== null) {
    components.push({
      code: { coding: [{ code: 'killip-class', system: RISK_ASSESSMENT_SYSTEM }] },
      valueCodeableConcept: { coding: [{ code: values.killipClass, system: RISK_ASSESSMENT_SYSTEM }], text: `Killip ${values.killipClass}` },
    })
  }
  if (values.cardiacArrestOnAdmission !== null) {
    components.push({
      code: { coding: [{ code: 'cardiac-arrest-on-admission', system: RISK_ASSESSMENT_SYSTEM }] },
      valueBoolean: values.cardiacArrestOnAdmission,
    })
  }
  if (values.anginaEpisodes24h !== null) {
    components.push({
      code: { coding: [{ code: 'angina-episodes-24h', system: RISK_ASSESSMENT_SYSTEM }] },
      valueInteger: values.anginaEpisodes24h,
    })
  }
  if (values.stSegmentDeviation !== null) {
    components.push({
      code: { coding: [{ code: 'st-segment-deviation-bedside', system: RISK_ASSESSMENT_SYSTEM }] },
      valueBoolean: values.stSegmentDeviation,
    })
  }
  if (values.aspirinUsedLast7Days !== null) {
    components.push({
      code: { coding: [{ code: 'aspirin-used-last-7-days', system: RISK_ASSESSMENT_SYSTEM }] },
      valueBoolean: values.aspirinUsedLast7Days,
    })
  }
  if (values.smokingStatus !== null) {
    components.push({
      code: { coding: [{ code: 'smoking-status', system: RISK_ASSESSMENT_SYSTEM }] },
      valueCodeableConcept: { coding: [{ code: values.smokingStatus, system: RISK_ASSESSMENT_SYSTEM }], text: values.smokingStatus },
    })
  }
  if (values.priorBleedingHistory !== null) {
    components.push({
      code: { coding: [{ code: 'prior-bleeding-history', system: RISK_ASSESSMENT_SYSTEM }], text: '既往自发性出血史' },
      valueCodeableConcept: { coding: [{ code: values.priorBleedingHistory, system: RISK_ASSESSMENT_SYSTEM }], text: values.priorBleedingHistory },
    })
  }
  if (values.familyHistoryPrematureCad !== null) {
    components.push({
      code: { coding: [{ code: 'family-history-premature-cad', system: RISK_ASSESSMENT_SYSTEM }], text: '早发冠心病家族史' },
      valueBoolean: values.familyHistoryPrematureCad,
    })
  }
  if (values.knownCoronaryStenosisGe50 !== null) {
    components.push({
      code: { coding: [{ code: 'known-coronary-stenosis-ge50', system: RISK_ASSESSMENT_SYSTEM }], text: '已知冠脉狭窄 ≥50%' },
      valueBoolean: values.knownCoronaryStenosisGe50,
    })
  }
  return components
}

export function extractEncounterStartIso(rawEncounter: unknown): string | undefined {
  const parsed = z.object({
    actualPeriod: z.object({ start: z.string().optional() }).loose().optional(),
    period: z.object({ start: z.string().optional() }).loose().optional(),
    plannedStartDate: z.string().optional(),
  }).loose().safeParse(rawEncounter)
  if (!parsed.success) return undefined
  return parsed.data.actualPeriod?.start ?? parsed.data.period?.start ?? parsed.data.plannedStartDate
}

export function extractEncounterEndIso(rawEncounter: unknown): string | undefined {
  const parsed = z.object({
    actualPeriod: z.object({ end: z.string().optional() }).loose().optional(),
    period: z.object({ end: z.string().optional() }).loose().optional(),
  }).loose().safeParse(rawEncounter)
  if (!parsed.success) return undefined
  return parsed.data.actualPeriod?.end ?? parsed.data.period?.end
}

export function normalizeCutoffIso(iso: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T23:59:59.999+08:00` : iso
}

export function parseResourceTimestampMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? Date.parse(`${iso}T00:00:00+08:00`) : Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : undefined
}

export function hasPositiveStDeviationText(text: string): boolean {
  const positivePattern = /ST\s*段?\s*(?:抬高|压低|下移|上抬|偏移|移位)|ST[- ]?(?:segment\s*)?(?:elevation|depression|deviation)/gi
  for (const clause of text.split(/[，。；,;！!\r\n]+/)) {
    const trimmed = clause.trim()
    if (!trimmed) continue
    for (const stMatch of trimmed.matchAll(positivePattern)) {
      const idx = stMatch.index ?? 0
      const prefix = trimmed.slice(0, idx)
      const negMatches = [...prefix.matchAll(/(?:无|未见|否认|排除|\bno\b|\bwithout\b)/gi)]
      const lastNeg = negMatches.at(-1)
      if (lastNeg !== undefined) {
        const between = prefix.slice(lastNeg.index ?? 0)
        if (!/(?:但|而|可见|伴|提示|呈|\bbut\b|\bwith\b)/i.test(between)) {
          continue
        }
      }
      return true
    }
  }
  return false
}

const FHIR_DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  a: 365.25 * 86_400_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  h: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  hr: 3_600_000,
  millisecond: 1,
  milliseconds: 1,
  min: 60_000,
  minute: 60_000,
  minutes: 60_000,
  mo: 30.4375 * 86_400_000,
  month: 30.4375 * 86_400_000,
  months: 30.4375 * 86_400_000,
  ms: 1,
  s: 1_000,
  sec: 1_000,
  second: 1_000,
  seconds: 1_000,
  w: 7 * 86_400_000,
  week: 7 * 86_400_000,
  weeks: 7 * 86_400_000,
  wk: 7 * 86_400_000,
  y: 365.25 * 86_400_000,
  year: 365.25 * 86_400_000,
  years: 365.25 * 86_400_000,
  yr: 365.25 * 86_400_000,
}

export function resolveMedicationBoundsDurationMs(
  bounds: { code?: string | undefined; unit?: string | undefined; value?: number | undefined } | undefined,
): number | 'invalid' | undefined {
  if (bounds?.value === undefined) return undefined
  if (!Number.isFinite(bounds.value) || bounds.value <= 0) return 'invalid'
  const rawUnit = (bounds.code ?? bounds.unit ?? '').trim().toLowerCase()
  const multiplierMs = FHIR_DURATION_UNIT_MS[rawUnit]
  if (multiplierMs === undefined) return 'invalid'
  return bounds.value * multiplierMs
}

export function countClusteredEventDays(days: readonly string[]): number {
  const sorted = [...new Set(days)].sort()
  let clusters = 0
  let anchorMs: number | undefined
  for (const day of sorted) {
    const ms = Date.parse(day)
    if (!Number.isFinite(ms)) continue
    if (anchorMs === undefined || (ms - anchorMs) / 86_400_000 > 28) {
      clusters += 1
      anchorMs = ms
    }
  }
  return clusters
}

export function hasPositiveStElevationText(text: string): boolean {
  const positivePattern = /ST\s*段?\s*(?:抬高|上抬|弓背向上)|ST[- ]?(?:segment\s*)?elevation/gi
  for (const clause of text.split(/[，。；,;！!\r\n]+/)) {
    const trimmed = clause.trim()
    if (!trimmed) continue
    for (const stMatch of trimmed.matchAll(positivePattern)) {
      const idx = stMatch.index ?? 0
      const prefix = trimmed.slice(0, idx)
      if (/(?:非|non[- ]?)\s*$/i.test(prefix)) continue
      const negMatches = [...prefix.matchAll(/(?:无|未见|否认|排除|\bno\b|\bwithout\b)/gi)]
      const lastNeg = negMatches.at(-1)
      if (lastNeg !== undefined) {
        const between = prefix.slice(lastNeg.index ?? 0)
        if (!/(?:但|而|可见|伴|提示|呈|\bbut\b|\bwith\b)/i.test(between)) {
          continue
        }
      }
      return true
    }
  }
  return false
}

export function isExplicitNormalStLead(value: unknown, interpretation?: string): boolean {
  if (typeof value !== 'string') return false
  if (interpretation === 'abnormal' || interpretation === 'high' || interpretation === 'low' || interpretation === 'critical') {
    return false
  }
  const trimmed = value.trim()
  if (!trimmed || hasPositiveStDeviationText(trimmed)) return false
  return /^(?:未见明显异常|正常|大致正常|(?:未见|无|否认)(?:明显)?\s*ST(?:[- ]?T|\s*段)?(?:\s*(?:改变|异常|抬高|压低|下移|上抬|偏移|移位|或|及|、|ST(?:\s*段)?))+)$/i.test(trimmed)
}

export function findLatestSameSpecimenTcHdlPair<
  TTc extends { source: ClinicalScoreSourceReference; specimenKey: string; value: { unit: string; value: number } },
  THdl extends { source: ClinicalScoreSourceReference; specimenKey: string; value: { unit: string; value: number } },
>(
  tcChronological: readonly TTc[],
  hdlChronological: readonly THdl[],
): { hdl: THdl; tc: TTc } | undefined {
  const latestHdlBySpecimen = new Map<string, THdl>()
  for (const hdl of hdlChronological) {
    latestHdlBySpecimen.set(hdl.specimenKey, hdl)
  }
  for (let i = tcChronological.length - 1; i >= 0; i--) {
    const tc = tcChronological[i]!
    const hdl = latestHdlBySpecimen.get(tc.specimenKey)
    if (hdl !== undefined) {
      return { hdl, tc }
    }
  }
  return undefined
}
