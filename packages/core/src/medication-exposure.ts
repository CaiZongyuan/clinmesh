const DAY_MS = 86_400_000

export const LIPID_WASHOUT_MS = 28 * DAY_MS

const FHIR_DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  a: 365.25 * DAY_MS,
  d: DAY_MS,
  day: DAY_MS,
  days: DAY_MS,
  h: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  hr: 3_600_000,
  millisecond: 1,
  milliseconds: 1,
  min: 60_000,
  minute: 60_000,
  minutes: 60_000,
  mo: 30.4375 * DAY_MS,
  month: 30.4375 * DAY_MS,
  months: 30.4375 * DAY_MS,
  ms: 1,
  s: 1_000,
  sec: 1_000,
  second: 1_000,
  seconds: 1_000,
  w: 7 * DAY_MS,
  week: 7 * DAY_MS,
  weeks: 7 * DAY_MS,
  wk: 7 * DAY_MS,
  y: 365.25 * DAY_MS,
  year: 365.25 * DAY_MS,
  years: 365.25 * DAY_MS,
  yr: 365.25 * DAY_MS,
}

export function resolveMedicationBoundsDurationMs(
  bounds: { code?: string | undefined; unit?: string | undefined; value?: number | undefined } | undefined,
): number | 'invalid' | undefined {
  if (bounds?.value === undefined) return undefined
  if (!Number.isFinite(bounds.value) || bounds.value <= 0) return 'invalid'
  const multiplierMs = FHIR_DURATION_UNIT_MS[(bounds.code ?? bounds.unit ?? '').trim().toLowerCase()]
  if (multiplierMs === undefined) return 'invalid'
  return bounds.value * multiplierMs
}
