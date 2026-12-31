import type {
  InpatientDailyCareEntry,
  InpatientDailyFluidBalance,
  InpatientFluidIoEntry,
  InpatientFluidShiftBucket,
  InpatientGlucoseFlag,
  InpatientGlucoseReading,
  InpatientGlucoseSlot,
  InpatientMewsBreakdown,
  InpatientMewsRiskLevel,
  InpatientMewsScore,
  InpatientMonitoringSummary,
  InpatientMonitoringWatchFlag,
  InpatientRollingFluidBalance,
  InpatientShiftCode,
  InpatientVitalSignsHistoryItem,
  VitalConsciousness,
} from '@clinmesh/contracts/inpatient-monitoring'

export const SHANGHAI_TIME_ZONE = 'Asia/Shanghai'
export const NURSING_DAY_BOUNDARY_HOUR = 7

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

const shanghaiDayFormatter = new Intl.DateTimeFormat('en-CA', {
  day: '2-digit',
  month: '2-digit',
  timeZone: SHANGHAI_TIME_ZONE,
  year: 'numeric',
})

const shanghaiHourFormatter = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  hourCycle: 'h23',
  timeZone: SHANGHAI_TIME_ZONE,
})

export function resolveShanghaiBusinessDay(isoTimestamp: string): string {
  const date = new Date(isoTimestamp)
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid ISO timestamp for Shanghai business day: ${isoTimestamp}`)
  }
  return shanghaiDayFormatter.format(date)
}

/**
 * Resolves the statistical calendar day (`YYYY-MM-DD`, Asia/Shanghai) under a configurable
 * daily cutoff hour (`boundaryHour` in 0..23).
 * - `boundaryHour = 0`: natural calendar day (00:00–24:00 Asia/Shanghai)
 * - `boundaryHour = 7`: Chinese tertiary-hospital nursing day (07:00–next day 07:00 Asia/Shanghai)
 */
export function resolveShanghaiFluidStatDay(isoTimestamp: string, boundaryHour = 0): string {
  if (!Number.isInteger(boundaryHour) || boundaryHour < 0 || boundaryHour > 23) {
    throw new Error(`Invalid Shanghai fluid boundary hour: ${boundaryHour}`)
  }
  const ms = Date.parse(isoTimestamp)
  if (Number.isNaN(ms)) {
    throw new Error(`Invalid ISO timestamp for Shanghai fluid stat day: ${isoTimestamp}`)
  }
  return shanghaiDayFormatter.format(new Date(ms - boundaryHour * HOUR_MS))
}

function formatShanghaiIso(ms: number): string {
  const shanghai = new Date(ms + 8 * HOUR_MS)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${shanghai.getUTCFullYear()}-${pad(shanghai.getUTCMonth() + 1)}-${pad(shanghai.getUTCDate())}T${pad(shanghai.getUTCHours())}:${pad(shanghai.getUTCMinutes())}:${pad(shanghai.getUTCSeconds())}+08:00`
}

export function resolveShanghaiShiftCode(isoTimestamp: string): InpatientShiftCode {
  const date = new Date(isoTimestamp)
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid ISO timestamp for Shanghai shift code: ${isoTimestamp}`)
  }
  const hour = Number(shanghaiHourFormatter.format(date))
  if (hour >= 8 && hour < 16) return 'day'
  if (hour >= 16) return 'evening'
  return 'night'
}

export interface InpatientMewsInput {
  consciousness?: VitalConsciousness | undefined
  pulseBpm: number
  respirationBpm: number
  systolicMmHg: number
  temperatureC: number
}

function scoreSystolicBp(systolicMmHg: number): number {
  if (systolicMmHg <= 70) return 3
  if (systolicMmHg <= 80) return 2
  if (systolicMmHg <= 100) return 1
  if (systolicMmHg >= 200) return 2
  return 0
}

function scoreHeartRate(pulseBpm: number): number {
  if (pulseBpm <= 40) return 2
  if (pulseBpm <= 50) return 1
  if (pulseBpm <= 100) return 0
  if (pulseBpm <= 110) return 1
  if (pulseBpm <= 129) return 2
  return 3
}

function scoreRespiratoryRate(respirationBpm: number): number {
  if (respirationBpm < 9) return 2
  if (respirationBpm <= 14) return 0
  if (respirationBpm <= 20) return 1
  if (respirationBpm <= 29) return 2
  return 3
}

function scoreTemperature(temperatureC: number): number {
  if (temperatureC < 35.0) return 2
  if (temperatureC >= 38.5) return 2
  return 0
}

function scoreConsciousness(consciousness: VitalConsciousness | undefined): number {
  switch (consciousness ?? 'alert') {
    case 'alert':
      return 0
    case 'voice':
      return 1
    case 'pain':
      return 2
    case 'unresponsive':
      return 3
  }
}

export function calculateInpatientMews(input: InpatientMewsInput): InpatientMewsScore {
  const breakdown: InpatientMewsBreakdown = {
    consciousness: scoreConsciousness(input.consciousness),
    heartRate: scoreHeartRate(input.pulseBpm),
    respiratoryRate: scoreRespiratoryRate(input.respirationBpm),
    systolicBp: scoreSystolicBp(input.systolicMmHg),
    temperature: scoreTemperature(input.temperatureC),
  }

  const total =
    breakdown.systolicBp
    + breakdown.heartRate
    + breakdown.respiratoryRate
    + breakdown.temperature
    + breakdown.consciousness

  const singleParameterCritical =
    breakdown.systolicBp >= 3
    || breakdown.heartRate >= 3
    || breakdown.respiratoryRate >= 3
    || breakdown.temperature >= 3
    || breakdown.consciousness >= 3

  let riskLevel: InpatientMewsRiskLevel
  if (total >= 6) {
    riskLevel = 'high'
  } else if (total >= 4 || singleParameterCritical) {
    riskLevel = 'medium'
  } else if (total >= 2) {
    riskLevel = 'watch'
  } else {
    riskLevel = 'low'
  }

  const triggersZh: string[] = []
  const triggersEn: string[] = []
  if (breakdown.systolicBp > 0) {
    triggersZh.push(`收缩压 ${input.systolicMmHg} mmHg (+${breakdown.systolicBp})`)
    triggersEn.push(`SBP ${input.systolicMmHg} mmHg (+${breakdown.systolicBp})`)
  }
  if (breakdown.heartRate > 0) {
    triggersZh.push(`心率 ${input.pulseBpm} 次/分 (+${breakdown.heartRate})`)
    triggersEn.push(`HR ${input.pulseBpm} bpm (+${breakdown.heartRate})`)
  }
  if (breakdown.respiratoryRate > 0) {
    triggersZh.push(`呼吸 ${input.respirationBpm} 次/分 (+${breakdown.respiratoryRate})`)
    triggersEn.push(`RR ${input.respirationBpm}/min (+${breakdown.respiratoryRate})`)
  }
  if (breakdown.temperature > 0) {
    triggersZh.push(`体温 ${input.temperatureC.toFixed(1)} °C (+${breakdown.temperature})`)
    triggersEn.push(`Temp ${input.temperatureC.toFixed(1)} °C (+${breakdown.temperature})`)
  }
  if (breakdown.consciousness > 0) {
    const labelMap: Record<VitalConsciousness, { en: string; zh: string }> = {
      alert: { en: 'Alert', zh: '清醒' },
      pain: { en: 'Pain response', zh: '疼痛刺激有反应' },
      unresponsive: { en: 'Unresponsive', zh: '无反应' },
      voice: { en: 'Voice response', zh: '呼唤睁眼' },
    }
    const label = labelMap[input.consciousness ?? 'alert']
    triggersZh.push(`意识 ${label.zh} (+${breakdown.consciousness})`)
    triggersEn.push(`AVPU ${label.en} (+${breakdown.consciousness})`)
  }

  let actionZh: string
  let actionEn: string
  if (riskLevel === 'high') {
    actionZh = '高度预警：立即通知值班医生床旁评估，启动连续监护与抢救预案。'
    actionEn = 'High alert: notify on-call physician immediately for bedside evaluation and continuous monitoring.'
  } else if (riskLevel === 'medium') {
    actionZh = singleParameterCritical
      ? '单项危急（3 分）：请 30 分钟内通知管床/值班医生床旁评估并复测体征。'
      : '中度预警：请 30 分钟内通知管床/值班医生床旁评估并加强复测。'
    actionEn = singleParameterCritical
      ? 'Single-parameter critical (score 3): request bedside physician review within 30 min and re-check vitals.'
      : 'Moderate alert: notify attending/on-call physician for bedside review within 30 min.'
  } else if (riskLevel === 'watch') {
    actionZh = '需重点观察：建议加强床旁复测（q2h–q4h），关注趋势变化并在交班中重点提醒。'
    actionEn = 'Watch tier: increase bedside re-check frequency (q2h–q4h) and highlight trends during shift handover.'
  } else {
    actionZh = '低风险：维持当前护理级别与常规班次监测。'
    actionEn = 'Low risk: continue routine shift monitoring per current nursing level.'
  }

  return {
    actionEn,
    actionZh,
    breakdown,
    riskLevel,
    singleParameterCritical,
    total,
    triggersEn,
    triggersZh,
  }
}

export function classifyInpatientGlucose(
  valueMmolL: number,
  slot?: InpatientGlucoseSlot | undefined,
): InpatientGlucoseFlag {
  if (valueMmolL < 3.0) return 'critical-low'
  if (valueMmolL < 3.9) return 'low'
  if (valueMmolL > 16.7) return 'critical-high'
  const preMealUpper = slot === 'fasting' || slot === 'pre-lunch' || slot === 'pre-dinner' ? 7.8 : 10.0
  if (valueMmolL > preMealUpper) return 'high'
  return 'normal'
}

interface FluidAccumulator {
  drainageMl: number
  entryCount: number
  ivInfusionMl: number
  oralMl: number
  totalIntakeMl: number
  totalOutputMl: number
  urineMl: number
}

function createFluidAccumulator(): FluidAccumulator {
  return {
    drainageMl: 0,
    entryCount: 0,
    ivInfusionMl: 0,
    oralMl: 0,
    totalIntakeMl: 0,
    totalOutputMl: 0,
    urineMl: 0,
  }
}

function addEntryToFluidAccumulator(
  acc: FluidAccumulator,
  entry: Pick<InpatientFluidIoEntry, 'category' | 'direction' | 'volumeMl'>,
): void {
  acc.entryCount += 1
  if (entry.direction === 'intake') {
    acc.totalIntakeMl += entry.volumeMl
    if (entry.category === 'iv-infusion') acc.ivInfusionMl += entry.volumeMl
    if (entry.category === 'oral') acc.oralMl += entry.volumeMl
  } else {
    acc.totalOutputMl += entry.volumeMl
    if (entry.category === 'urine') acc.urineMl += entry.volumeMl
    if (entry.category === 'drainage') acc.drainageMl += entry.volumeMl
  }
}

function finalizeFluidAccumulator(acc: FluidAccumulator) {
  const netBalanceMl = acc.totalIntakeMl - acc.totalOutputMl
  const balanceAlert =
    netBalanceMl > 1500
      ? ('positive-overload' as const)
      : netBalanceMl < -1500
        ? ('negative-deficit' as const)
        : ('none' as const)
  const oliguriaAlert = acc.urineMl > 0 && acc.urineMl < 400
  return {
    balanceAlert,
    drainageMl: acc.drainageMl,
    entryCount: acc.entryCount,
    ivInfusionMl: acc.ivInfusionMl,
    netBalanceMl,
    oliguriaAlert,
    oralMl: acc.oralMl,
    totalIntakeMl: acc.totalIntakeMl,
    totalOutputMl: acc.totalOutputMl,
    urineMl: acc.urineMl,
  }
}

export function summarizeFluidBalancesByBoundary(
  entries: readonly (
    Pick<InpatientFluidIoEntry, 'businessDay' | 'category' | 'direction' | 'volumeMl'>
    & { readonly recordedAt?: string | undefined }
  )[],
  options?: { readonly boundaryHour?: number | undefined },
): InpatientDailyFluidBalance[] {
  const boundaryHour = options?.boundaryHour ?? 0
  if (!Number.isInteger(boundaryHour) || boundaryHour < 0 || boundaryHour > 23) {
    throw new Error(`Invalid Shanghai fluid boundary hour: ${boundaryHour}`)
  }
  const byDay = new Map<string, FluidAccumulator>()

  for (const entry of entries) {
    const statDay =
      boundaryHour === 0
        ? (entry.recordedAt !== undefined ? resolveShanghaiFluidStatDay(entry.recordedAt, 0) : entry.businessDay)
        : entry.recordedAt !== undefined
          ? resolveShanghaiFluidStatDay(entry.recordedAt, boundaryHour)
          : entry.businessDay
    const acc = byDay.get(statDay) ?? createFluidAccumulator()
    addEntryToFluidAccumulator(acc, entry)
    byDay.set(statDay, acc)
  }

  return [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([businessDay, acc]) => ({
      ...finalizeFluidAccumulator(acc),
      businessDay,
    }))
}

export function summarizeDailyFluidBalances(
  entries: readonly Pick<InpatientFluidIoEntry, 'businessDay' | 'category' | 'direction' | 'volumeMl'>[],
): InpatientDailyFluidBalance[] {
  return summarizeFluidBalancesByBoundary(entries, { boundaryHour: 0 })
}

function createShiftBucket(): {
  entryCount: number
  intakeMl: number
  outputMl: number
  urineMl: number
} {
  return { entryCount: 0, intakeMl: 0, outputMl: 0, urineMl: 0 }
}

function finalizeShiftBucket(raw: ReturnType<typeof createShiftBucket>): InpatientFluidShiftBucket {
  return {
    entryCount: raw.entryCount,
    intakeMl: raw.intakeMl,
    netBalanceMl: raw.intakeMl - raw.outputMl,
    outputMl: raw.outputMl,
    urineMl: raw.urineMl,
  }
}

/**
 * Summarizes fluid I/O over the exact rolling 24-hour window `[asOfIso - 24h, asOfIso]`,
 * including 3-shift (day 08-16 / evening 16-24 / night 00-08 Asia/Shanghai) sub-totals.
 */
export function summarizeRolling24hFluidBalance(
  entries: readonly (
    Pick<InpatientFluidIoEntry, 'category' | 'direction' | 'recordedAt' | 'volumeMl'>
    & { readonly shiftCode?: InpatientShiftCode | undefined }
  )[],
  asOfIso: string,
): InpatientRollingFluidBalance {
  const endMs = Date.parse(asOfIso)
  if (Number.isNaN(endMs)) {
    throw new Error(`Invalid asOfIso for rolling 24h fluid balance: ${asOfIso}`)
  }
  const startMs = endMs - DAY_MS
  const acc = createFluidAccumulator()
  const shifts = {
    day: createShiftBucket(),
    evening: createShiftBucket(),
    night: createShiftBucket(),
  }

  for (const entry of entries) {
    const ts = Date.parse(entry.recordedAt)
    if (Number.isNaN(ts) || ts < startMs || ts > endMs) continue
    addEntryToFluidAccumulator(acc, entry)
    const shiftCode = entry.shiftCode ?? resolveShanghaiShiftCode(entry.recordedAt)
    const bucket = shifts[shiftCode]
    bucket.entryCount += 1
    if (entry.direction === 'intake') {
      bucket.intakeMl += entry.volumeMl
    } else {
      bucket.outputMl += entry.volumeMl
      if (entry.category === 'urine') bucket.urineMl += entry.volumeMl
    }
  }

  return {
    ...finalizeFluidAccumulator(acc),
    byShift: {
      day: finalizeShiftBucket(shifts.day),
      evening: finalizeShiftBucket(shifts.evening),
      night: finalizeShiftBucket(shifts.night),
    },
    windowEnd: formatShanghaiIso(endMs),
    windowStart: formatShanghaiIso(startMs),
  }
}

export interface DeriveInpatientMonitoringSummaryInput {
  dailyCareEntries: readonly InpatientDailyCareEntry[]
  dailyFluidBalances: readonly InpatientDailyFluidBalance[]
  fluidEntries?: readonly InpatientFluidIoEntry[] | undefined
  glucoseReadings: readonly InpatientGlucoseReading[]
  nowIso: string
  vitalSignsHistory: readonly InpatientVitalSignsHistoryItem[]
}

export function deriveInpatientMonitoringSummary(
  input: DeriveInpatientMonitoringSummaryInput,
): InpatientMonitoringSummary {
  const todayBusinessDay = resolveShanghaiBusinessDay(input.nowIso)
  const latestVital = input.vitalSignsHistory.at(-1) ?? null
  const latestMews = latestVital?.mews ?? null

  const todayFluidBalance =
    input.dailyFluidBalances.find(item => item.businessDay === todayBusinessDay)
    ?? input.dailyFluidBalances.at(-1)
    ?? null

  const latestGlucose = input.glucoseReadings.at(-1) ?? null
  const glucoseDay =
    input.glucoseReadings.some(item => item.businessDay === todayBusinessDay)
      ? todayBusinessDay
      : latestGlucose?.businessDay ?? todayBusinessDay
  const activeDayGlucose = input.glucoseReadings.filter(item => item.businessDay === glucoseDay)
  const todayGlucoseMinMmolL =
    activeDayGlucose.length > 0 ? Math.min(...activeDayGlucose.map(item => item.valueMmolL)) : null
  const todayGlucoseMaxMmolL =
    activeDayGlucose.length > 0 ? Math.max(...activeDayGlucose.map(item => item.valueMmolL)) : null
  const todayGlucoseAbnormalCount = activeDayGlucose.filter(item => item.flag !== 'normal').length

  // Latest known structured care attributes (scan backwards from newest entry)
  const latestCareEntry = input.dailyCareEntries.at(-1) ?? null
  let currentNursingLevel = null as InpatientMonitoringSummary['currentNursingLevel']
  let currentDietStatus = null as InpatientMonitoringSummary['currentDietStatus']
  let currentActivityLevel = null as InpatientMonitoringSummary['currentActivityLevel']
  let currentSkinStatus = null as InpatientMonitoringSummary['currentSkinStatus']
  let currentPunctureSite = null as InpatientMonitoringSummary['currentPunctureSite']

  for (let i = input.dailyCareEntries.length - 1; i >= 0; i -= 1) {
    const entry = input.dailyCareEntries[i]!
    if (currentNursingLevel === null && entry.nursingLevel !== undefined) currentNursingLevel = entry.nursingLevel
    if (currentDietStatus === null && entry.dietStatus !== undefined) currentDietStatus = entry.dietStatus
    if (currentActivityLevel === null && entry.activityLevel !== undefined) currentActivityLevel = entry.activityLevel
    if (currentSkinStatus === null && entry.skinStatus !== undefined) currentSkinStatus = entry.skinStatus
    if (currentPunctureSite === null && entry.punctureSite !== undefined) currentPunctureSite = entry.punctureSite
  }

  // Count escalations that occurred after the most recent doctor-round entry
  let lastDoctorRoundIndex = -1
  for (let i = input.dailyCareEntries.length - 1; i >= 0; i -= 1) {
    if (input.dailyCareEntries[i]!.entryKind === 'doctor-round') {
      lastDoctorRoundIndex = i
      break
    }
  }
  const unacknowledgedEscalationCount = input.dailyCareEntries
    .slice(lastDoctorRoundIndex + 1)
    .filter(entry => entry.escalateToDoctor || entry.entryKind === 'escalation')
    .length

  const watchFlags: InpatientMonitoringWatchFlag[] = []

  if (latestMews) {
    if (latestMews.riskLevel === 'high') {
      watchFlags.push({
        code: 'mews-high',
        labelEn: `MEWS ${latestMews.total} (High alert)`,
        labelZh: `MEWS ${latestMews.total} 分（高度预警）`,
        severity: 'critical',
      })
    } else if (latestMews.riskLevel === 'medium') {
      watchFlags.push({
        code: 'mews-medium',
        labelEn: latestMews.singleParameterCritical
          ? `MEWS ${latestMews.total} (Single-parameter 3)`
          : `MEWS ${latestMews.total} (Moderate alert)`,
        labelZh: latestMews.singleParameterCritical
          ? `MEWS ${latestMews.total} 分（单项危急 3 分）`
          : `MEWS ${latestMews.total} 分（中度预警）`,
        severity: latestMews.singleParameterCritical ? 'critical' : 'warning',
      })
    }
  }

  if (latestVital) {
    if (latestVital.oxygenSaturationPct < 90) {
      watchFlags.push({
        code: 'spo2-critical',
        labelEn: `SpO2 ${latestVital.oxygenSaturationPct}%`,
        labelZh: `血氧偏低 ${latestVital.oxygenSaturationPct}%`,
        severity: 'critical',
      })
    } else if (latestVital.oxygenSaturationPct < 94) {
      watchFlags.push({
        code: 'spo2-low',
        labelEn: `SpO2 ${latestVital.oxygenSaturationPct}%`,
        labelZh: `血氧关注 ${latestVital.oxygenSaturationPct}%`,
        severity: 'warning',
      })
    }
    if (latestVital.pulseBpm < 55) {
      watchFlags.push({
        code: 'bradycardia',
        labelEn: `Bradycardia ${latestVital.pulseBpm} bpm`,
        labelZh: `心率偏缓 ${latestVital.pulseBpm} 次/分`,
        severity: latestVital.pulseBpm <= 45 ? 'critical' : 'warning',
      })
    } else if (latestVital.pulseBpm >= 110) {
      watchFlags.push({
        code: 'tachycardia',
        labelEn: `Tachycardia ${latestVital.pulseBpm} bpm`,
        labelZh: `心率偏快 ${latestVital.pulseBpm} 次/分`,
        severity: latestVital.pulseBpm >= 130 ? 'critical' : 'warning',
      })
    }
    if (latestVital.temperatureC >= 38.5) {
      watchFlags.push({
        code: 'fever',
        labelEn: `Fever ${latestVital.temperatureC.toFixed(1)} °C`,
        labelZh: `发热 ${latestVital.temperatureC.toFixed(1)} °C`,
        severity: 'warning',
      })
    } else if (latestVital.temperatureC < 35.5) {
      watchFlags.push({
        code: 'hypothermia',
        labelEn: `Hypothermia ${latestVital.temperatureC.toFixed(1)} °C`,
        labelZh: `低体温 ${latestVital.temperatureC.toFixed(1)} °C`,
        severity: 'warning',
      })
    }
    if (latestVital.bloodPressure.systolicMmHg < 90) {
      watchFlags.push({
        code: 'hypotension',
        labelEn: `Hypotension ${latestVital.bloodPressure.systolicMmHg}/${latestVital.bloodPressure.diastolicMmHg} mmHg`,
        labelZh: `低血压 ${latestVital.bloodPressure.systolicMmHg}/${latestVital.bloodPressure.diastolicMmHg} mmHg`,
        severity: 'critical',
      })
    } else if (latestVital.bloodPressure.systolicMmHg >= 160) {
      watchFlags.push({
        code: 'hypertension',
        labelEn: `BP ${latestVital.bloodPressure.systolicMmHg}/${latestVital.bloodPressure.diastolicMmHg} mmHg`,
        labelZh: `血压偏高 ${latestVital.bloodPressure.systolicMmHg}/${latestVital.bloodPressure.diastolicMmHg} mmHg`,
        severity: 'warning',
      })
    }
  }

  if (currentPunctureSite) {
    const severePuncture =
      currentPunctureSite.bleedingOrHematoma === 'hematoma'
      || currentPunctureSite.distalPulse === 'absent'
      || currentPunctureSite.limbTemperatureColor === 'swollen-cyanotic'
    const warningPuncture =
      !currentPunctureSite.dressingIntact
      || currentPunctureSite.bleedingOrHematoma === 'oozing'
      || currentPunctureSite.distalPulse === 'weakened'
      || currentPunctureSite.limbTemperatureColor === 'cool-pale'
    if (severePuncture || warningPuncture) {
      watchFlags.push({
        code: 'puncture-site-alert',
        labelEn: `Access site check: ${currentPunctureSite.siteLabel}`,
        labelZh: `穿刺/伤口关注：${currentPunctureSite.siteLabel}`,
        severity: severePuncture ? 'critical' : 'warning',
      })
    }
  }

  if (todayFluidBalance?.oliguriaAlert) {
    watchFlags.push({
      code: 'oliguria',
      labelEn: `Low urine output (${todayFluidBalance.urineMl} mL)`,
      labelZh: `尿量偏少（${todayFluidBalance.urineMl} mL）`,
      severity: 'warning',
    })
  }
  if (todayFluidBalance && todayFluidBalance.balanceAlert !== 'none') {
    watchFlags.push({
      code: `fluid-${todayFluidBalance.balanceAlert}`,
      labelEn:
        todayFluidBalance.balanceAlert === 'positive-overload'
          ? `Fluid net +${todayFluidBalance.netBalanceMl} mL`
          : `Fluid net ${todayFluidBalance.netBalanceMl} mL`,
      labelZh:
        todayFluidBalance.balanceAlert === 'positive-overload'
          ? `24h 明显正平衡 +${todayFluidBalance.netBalanceMl} mL`
          : `24h 明显负平衡 ${todayFluidBalance.netBalanceMl} mL`,
      severity: 'warning',
    })
  }

  if (latestGlucose && latestGlucose.flag !== 'normal') {
    const isCritical = latestGlucose.flag === 'critical-low' || latestGlucose.flag === 'critical-high'
    watchFlags.push({
      code: `glucose-${latestGlucose.flag}`,
      labelEn: `POCT Glucose ${latestGlucose.valueMmolL.toFixed(1)} mmol/L`,
      labelZh: `床旁血糖 ${latestGlucose.valueMmolL.toFixed(1)} mmol/L`,
      severity: isCritical ? 'critical' : 'warning',
    })
  }

  if (unacknowledgedEscalationCount > 0) {
    watchFlags.push({
      code: 'nurse-escalation',
      labelEn: `${unacknowledgedEscalationCount} nursing escalation${unacknowledgedEscalationCount > 1 ? 's' : ''}`,
      labelZh: `${unacknowledgedEscalationCount} 条护理交班提请医生关注`,
      severity: 'warning',
    })
  }

  const rolling24hFluidBalance =
    input.fluidEntries !== undefined
      ? summarizeRolling24hFluidBalance(input.fluidEntries, input.nowIso)
      : undefined

  return {
    currentActivityLevel,
    currentDietStatus,
    currentNursingLevel,
    currentPunctureSite,
    currentSkinStatus,
    latestCareEntry,
    latestGlucose,
    latestMews,
    latestVital,
    ...(rolling24hFluidBalance === undefined ? {} : { rolling24hFluidBalance }),
    todayBusinessDay,
    todayFluidBalance,
    todayGlucoseAbnormalCount,
    todayGlucoseMaxMmolL,
    todayGlucoseMinMmolL,
    unacknowledgedEscalationCount,
    watchFlags,
  }
}
