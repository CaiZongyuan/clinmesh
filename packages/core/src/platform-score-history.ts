import type { ClinicalFact } from '@clinmesh/contracts/clinical-fact-ledger'
import type { PlatformOperatorSubject } from '@clinmesh/contracts/disease-pack-operators'
import { parseIsoTimestampMs, toShanghaiCalendarDate } from './as-of-cutoff.ts'
import { calculateCkdEpi2021Egfr } from './clinical-scores.ts'
import { clinicalScoreDiagnosisCodes, clinicalScoreLabCode, matchesCoronaryRevascularization } from './clinical-score-input-rules.ts'

type HistoryFact = Pick<ClinicalFact, 'category' | 'itemCode' | 'value' | 'sourceContext' | 'sourceStatus' | 'presence' | 'effectiveAt' | 'reportedAt'>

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

export function derivePlatformClinicalHistory(facts: readonly HistoryFact[], subject: PlatformOperatorSubject | undefined): NonNullable<PlatformOperatorSubject['clinicalHistory']> {
  const result: NonNullable<PlatformOperatorSubject['clinicalHistory']> = {}
  const coronaryDays: string[] = []
  const strokeDays: string[] = []
  let coronaryEvent = false
  let strokeEvent = false
  let subsequentMi = false
  let undatedCad = false
  let priorMiRecorded: string | undefined
  let activeMiRecorded: string | undefined
  let priorStrokeRecorded: string | undefined
  let activeStrokeRecorded: string | undefined
  const renal: Array<{ time: number; egfr: number }> = []
  const prematureCutoff = subject?.sex === 'female' ? 65 : 55
  for (const fact of facts) {
    if (fact.presence !== 'present') continue
    const codes = [fact.itemCode.code, ...(fact.sourceContext?.codes ?? [])]
    const text = `${fact.itemCode.display} ${fact.sourceContext?.text ?? ''}`
    const time = parseIsoTimestampMs(fact.sourceContext?.measuredAt ?? fact.effectiveAt)
    const age = fact.sourceContext?.ageYears
    if (fact.category === 'laboratory' && clinicalScoreLabCode(codes, text) === '2160-0' && time !== null
      && subject !== undefined && subject.sex !== 'unknown') {
      const value = fact.value.normalizedValue
      const ageYears = age ?? subject.ageYears
      if (value !== null && typeof value === 'object' && 'unit' in value && ageYears != null) {
        try { renal.push({ time, egfr: calculateCkdEpi2021Egfr({ ageYears, sex: subject.sex, serumCreatinine: value }).value }) } catch { /* Invalid historical quantities cannot establish chronicity. */ }
      }
    }
    if (fact.category === 'procedure' && fact.sourceStatus === 'completed' && matchesCoronaryRevascularization(codes, text)) {
      if (age != null && age < prematureCutoff) result.cadOnsetAgeYears = Math.min(result.cadOnsetAgeYears ?? age, age)
    }
    if (fact.category !== 'diagnosis') continue
    const effectiveCodes = clinicalScoreDiagnosisCodes(codes, text)
    if (effectiveCodes.some(code => /^(?:I2[0-5]|Z95\.[15]|Z98\.61)/i.test(code))) {
      if (fact.sourceContext?.onsetAt == null || age == null) undatedCad = true
      else result.cadOnsetAgeYears = Math.min(result.cadOnsetAgeYears ?? age, age)
    }
    const acute = effectiveCodes.some(code => /^(?:I20\.0|I2[1-4])/i.test(code))
    const priorMi = effectiveCodes.some(code => /^I25\.2/i.test(code))
    const stroke = effectiveCodes.some(code => /^I63/i.test(code))
    const active = !['inactive', 'resolved'].includes(fact.sourceContext?.clinicalStatus ?? '')
    const onset = toShanghaiCalendarDate(fact.sourceContext?.onsetAt ?? undefined)
    const recorded = toShanghaiCalendarDate(fact.reportedAt ?? undefined)
    if (acute || priorMi) {
      coronaryEvent = true
      subsequentMi ||= effectiveCodes.some(code => /^I22/i.test(code))
      if (onset) coronaryDays.push(onset)
      else if (acute && active && recorded) coronaryDays.push(recorded)
      if ((priorMi || !active) && recorded) priorMiRecorded = priorMiRecorded === undefined || recorded < priorMiRecorded ? recorded : priorMiRecorded
      if (acute && active && recorded) activeMiRecorded = activeMiRecorded === undefined || recorded > activeMiRecorded ? recorded : activeMiRecorded
    }
    if (stroke) {
      strokeEvent = true
      if (onset) strokeDays.push(onset)
      else if (active && recorded) strokeDays.push(recorded)
      if (!active && recorded) priorStrokeRecorded = priorStrokeRecorded === undefined || recorded < priorStrokeRecorded ? recorded : priorStrokeRecorded
      if (active && recorded) activeStrokeRecorded = activeStrokeRecorded === undefined || recorded > activeStrokeRecorded ? recorded : activeStrokeRecorded
    }
  }
  if (undatedCad && !(result.cadOnsetAgeYears !== undefined && result.cadOnsetAgeYears < prematureCutoff)) delete result.cadOnsetAgeYears
  const separated = (prior: string | undefined, current: string | undefined) => prior !== undefined && current !== undefined && Date.parse(current) - Date.parse(prior) > 28 * 86_400_000
  if (coronaryEvent || strokeEvent) result.severeAscvdEventCount = Math.max(countClusteredEventDays(coronaryDays), subsequentMi || separated(priorMiRecorded, activeMiRecorded) ? 2 : coronaryEvent ? 1 : 0)
    + Math.max(countClusteredEventDays(strokeDays), separated(priorStrokeRecorded, activeStrokeRecorded) ? 2 : strokeEvent ? 1 : 0)
  renal.sort((a, b) => a.time - b.time)
  const latest = renal.at(-1)
  if (latest !== undefined && renal.length >= 2) for (const [threshold, key] of [[30, 'ckdLt30Chronicity'], [60, 'ckdLt60Chronicity']] as const) {
    if (latest.egfr >= threshold) continue
    let firstLow = latest
    let lastNormal: (typeof renal)[number] | undefined
    for (const point of renal.toReversed()) {
      if (point.egfr >= threshold) { lastNormal = point; break }
      firstLow = point
    }
    if (lastNormal !== undefined && latest.time - lastNormal.time < 90 * 86_400_000) result[key] = 'excluded'
    else if (latest.time - firstLow.time >= 90 * 86_400_000) result[key] = 'confirmed'
  }
  return result
}
