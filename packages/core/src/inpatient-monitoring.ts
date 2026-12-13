import type {
  InpatientDailyCareEntry,
  InpatientDailyFluidBalance,
  InpatientFluidIoEntry,
  InpatientGlucoseFlag,
  InpatientGlucoseReading,
  InpatientGlucoseSlot,
  InpatientMewsBreakdown,
  InpatientMewsRiskLevel,
  InpatientMewsScore,
  InpatientMonitoringSummary,
  InpatientMonitoringWatchFlag,
  InpatientShiftCode,
  InpatientVitalSignsHistoryItem,
  VitalConsciousness,
} from '@clinmesh/contracts/inpatient-monitoring'

export const SHANGHAI_TIME_ZONE = 'Asia/Shanghai'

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

export function summarizeDailyFluidBalances(
  entries: readonly Pick<InpatientFluidIoEntry, 'businessDay' | 'category' | 'direction' | 'volumeMl'>[],
): InpatientDailyFluidBalance[] {
  const byDay = new Map<string, {
    drainageMl: number
    entryCount: number
    ivInfusionMl: number
    oralMl: number
    totalIntakeMl: number
    totalOutputMl: number
    urineMl: number
  }>()

  for (const entry of entries) {
    const acc = byDay.get(entry.businessDay) ?? {
      drainageMl: 0,
      entryCount: 0,
      ivInfusionMl: 0,
      oralMl: 0,
      totalIntakeMl: 0,
      totalOutputMl: 0,
      urineMl: 0,
    }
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
    byDay.set(entry.businessDay, acc)
  }

  return [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([businessDay, acc]) => {
      const netBalanceMl = acc.totalIntakeMl - acc.totalOutputMl
      const balanceAlert =
        netBalanceMl > 1500
          ? 'positive-overload'
          : netBalanceMl < -1500
            ? 'negative-deficit'
            : 'none'
      const oliguriaAlert = acc.urineMl > 0 && acc.urineMl < 400
      return {
        balanceAlert,
        businessDay,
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
    })
}

export interface DeriveInpatientMonitoringSummaryInput {
  dailyCareEntries: readonly InpatientDailyCareEntry[]
  dailyFluidBalances: readonly InpatientDailyFluidBalance[]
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
    todayBusinessDay,
    todayFluidBalance,
    todayGlucoseAbnormalCount,
    todayGlucoseMaxMmolL,
    todayGlucoseMinMmolL,
    unacknowledgedEscalationCount,
    watchFlags,
  }
}
