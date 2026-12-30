import { describe, expect, it } from 'vitest'
import {
  NURSING_DAY_BOUNDARY_HOUR,
  calculateInpatientMews,
  classifyInpatientGlucose,
  deriveInpatientMonitoringSummary,
  resolveShanghaiBusinessDay,
  resolveShanghaiFluidStatDay,
  resolveShanghaiShiftCode,
  summarizeDailyFluidBalances,
  summarizeFluidBalancesByBoundary,
  summarizeRolling24hFluidBalance,
} from './inpatient-monitoring.ts'

describe('Inpatient monitoring pure domain engine (@clinmesh/core/inpatient-monitoring)', () => {
  it('calculates domestic 5-parameter MEWS boundaries accurately', () => {
    // Baseline normal
    expect(calculateInpatientMews({
      consciousness: 'alert',
      pulseBpm: 72,
      respirationBpm: 14,
      systolicMmHg: 120,
      temperatureC: 36.8,
    })).toMatchObject({
      breakdown: { consciousness: 0, heartRate: 0, respiratoryRate: 0, systolicBp: 0, temperature: 0 },
      riskLevel: 'low',
      singleParameterCritical: false,
      total: 0,
    })

    // Zhou Xiulan baseline (HR 51 -> 0, RR 17 -> +1, SBP 132 -> 0, T 36.6 -> 0, Alert -> 0)
    expect(calculateInpatientMews({
      consciousness: 'alert',
      pulseBpm: 51,
      respirationBpm: 17,
      systolicMmHg: 132,
      temperatureC: 36.6,
    })).toMatchObject({
      breakdown: { consciousness: 0, heartRate: 0, respiratoryRate: 1, systolicBp: 0, temperature: 0 },
      riskLevel: 'low',
      singleParameterCritical: false,
      total: 1,
    })

    // Watch tier (total 2-3, no single param === 3)
    expect(calculateInpatientMews({
      consciousness: 'alert',
      pulseBpm: 48, // +1
      respirationBpm: 18, // +1
      systolicMmHg: 96, // +1
      temperatureC: 36.6, // 0
    })).toMatchObject({
      breakdown: { consciousness: 0, heartRate: 1, respiratoryRate: 1, systolicBp: 1, temperature: 0 },
      riskLevel: 'watch',
      singleParameterCritical: false,
      total: 3,
    })

    // Single-parameter critical (total 3, but SBP <= 70 scores +3 => escalates to 'medium')
    expect(calculateInpatientMews({
      consciousness: 'alert',
      pulseBpm: 78,
      respirationBpm: 14,
      systolicMmHg: 68, // +3
      temperatureC: 36.8,
    })).toMatchObject({
      breakdown: { consciousness: 0, heartRate: 0, respiratoryRate: 0, systolicBp: 3, temperature: 0 },
      riskLevel: 'medium',
      singleParameterCritical: true,
      total: 3,
    })

    // Medium tier (total 4-5)
    expect(calculateInpatientMews({
      consciousness: 'voice', // +1
      pulseBpm: 118, // +2
      respirationBpm: 16, // +1
      systolicMmHg: 130, // 0
      temperatureC: 37.5, // 0
    })).toMatchObject({
      breakdown: { consciousness: 1, heartRate: 2, respiratoryRate: 1, systolicBp: 0, temperature: 0 },
      riskLevel: 'medium',
      singleParameterCritical: false,
      total: 4,
    })

    // High tier (total >= 6, extreme fever + tachycardia + tachypnea + pain)
    expect(calculateInpatientMews({
      consciousness: 'pain', // +2
      pulseBpm: 136, // +3
      respirationBpm: 32, // +3
      systolicMmHg: 205, // +2
      temperatureC: 39.2, // +2
    })).toMatchObject({
      breakdown: { consciousness: 2, heartRate: 3, respiratoryRate: 3, systolicBp: 2, temperature: 2 },
      riskLevel: 'high',
      singleParameterCritical: true,
      total: 12,
    })

    // Hypothermia + severe bradycardia + slow respiration + unresponsive
    expect(calculateInpatientMews({
      consciousness: 'unresponsive', // +3
      pulseBpm: 38, // +2
      respirationBpm: 8, // +2
      systolicMmHg: 78, // +2
      temperatureC: 34.8, // +2
    })).toMatchObject({
      breakdown: { consciousness: 3, heartRate: 2, respiratoryRate: 2, systolicBp: 2, temperature: 2 },
      riskLevel: 'high',
      singleParameterCritical: true,
      total: 11,
    })
  })

  it('classifies bedside POCT glucose thresholds for fasting/pre-meal vs post-meal/random slots', () => {
    expect(classifyInpatientGlucose(2.8, 'fasting')).toBe('critical-low')
    expect(classifyInpatientGlucose(3.5, 'random')).toBe('low')
    expect(classifyInpatientGlucose(7.5, 'fasting')).toBe('normal')
    expect(classifyInpatientGlucose(8.2, 'fasting')).toBe('high')
    expect(classifyInpatientGlucose(8.2, 'post-breakfast')).toBe('normal')
    expect(classifyInpatientGlucose(11.4, 'post-lunch')).toBe('high')
    expect(classifyInpatientGlucose(17.2, 'random')).toBe('critical-high')
  })

  it('resolves Shanghai calendar days and nursing shift codes cleanly across timezone offsets', () => {
    // 2026-08-23T17:30:00Z is 2026-08-24 01:30 Shanghai (night shift)
    expect(resolveShanghaiBusinessDay('2026-08-23T17:30:00Z')).toBe('2026-08-24')
    expect(resolveShanghaiShiftCode('2026-08-23T17:30:00Z')).toBe('night')

    expect(resolveShanghaiShiftCode('2026-08-24T09:15:00+08:00')).toBe('day')
    expect(resolveShanghaiShiftCode('2026-08-24T18:30:00+08:00')).toBe('evening')
    expect(resolveShanghaiShiftCode('2026-08-24T02:00:00+08:00')).toBe('night')
  })

  it('aggregates 24h fluid balances per Shanghai day and detects oliguria / overload', () => {
    const balances = summarizeDailyFluidBalances([
      { businessDay: '2026-08-23', category: 'oral', direction: 'intake', volumeMl: 650 },
      { businessDay: '2026-08-23', category: 'urine', direction: 'output', volumeMl: 300 },
      { businessDay: '2026-08-24', category: 'iv-infusion', direction: 'intake', volumeMl: 1800 },
      { businessDay: '2026-08-24', category: 'oral', direction: 'intake', volumeMl: 700 },
      { businessDay: '2026-08-24', category: 'urine', direction: 'output', volumeMl: 800 },
    ])

    expect(balances).toHaveLength(2)
    expect(balances[0]).toMatchObject({
      balanceAlert: 'none',
      businessDay: '2026-08-23',
      netBalanceMl: 350,
      oliguriaAlert: true,
      totalIntakeMl: 650,
      totalOutputMl: 300,
      urineMl: 300,
    })
    expect(balances[1]).toMatchObject({
      balanceAlert: 'positive-overload',
      businessDay: '2026-08-24',
      ivInfusionMl: 1800,
      netBalanceMl: 1700,
      oliguriaAlert: false,
      oralMl: 700,
      totalIntakeMl: 2500,
      totalOutputMl: 800,
      urineMl: 800,
    })
  })

  it('derives watch flags and clears pending escalations after a subsequent doctor-round entry', () => {
    const baseVital = {
      bloodPressure: { diastolicMmHg: 78, systolicMmHg: 132 },
      businessDay: '2026-08-24',
      mews: calculateInpatientMews({ pulseBpm: 51, respirationBpm: 17, systolicMmHg: 132, temperatureC: 36.6 }),
      observationId: 'obs-1',
      observationVersion: '1',
      oxygenSaturationPct: 98,
      provenanceId: 'prov-1',
      pulseBpm: 51,
      recordedAt: '2026-08-24T09:00:00+08:00',
      recordedBy: 'nurse-1',
      respirationBpm: 17,
      revision: 1,
      temperatureC: 36.6,
    }
    const escalatedCare = {
      admissionId: 'adm-1',
      businessDay: '2026-08-24',
      cathetersAndLines: [],
      entryKind: 'shift-handover' as const,
      escalateToDoctor: true,
      id: 'care-1',
      nursingLevel: 'level-1' as const,
      punctureSite: {
        bleedingOrHematoma: 'oozing' as const,
        distalPulse: 'normal' as const,
        dressingIntact: false,
        limbTemperatureColor: 'warm-normal' as const,
        siteLabel: '右桡动脉穿刺处',
      },
      recordedAt: '2026-08-24T09:30:00+08:00',
      recordedBy: 'nurse-1',
      recordedByDisplay: '病区护士',
      recordedByRole: 'ward-nurse' as const,
      sbarSummary: '穿刺处少量渗血，提请医生查看',
      shiftCode: 'day' as const,
    }

    const beforeRound = deriveInpatientMonitoringSummary({
      dailyCareEntries: [escalatedCare],
      dailyFluidBalances: [],
      glucoseReadings: [],
      nowIso: '2026-08-24T10:00:00+08:00',
      vitalSignsHistory: [baseVital],
    })
    expect(beforeRound.unacknowledgedEscalationCount).toBe(1)
    expect(beforeRound.watchFlags.map(f => f.code)).toEqual(
      expect.arrayContaining(['bradycardia', 'puncture-site-alert', 'nurse-escalation']),
    )

    const afterRound = deriveInpatientMonitoringSummary({
      dailyCareEntries: [
        escalatedCare,
        {
          ...escalatedCare,
          entryKind: 'doctor-round',
          escalateToDoctor: false,
          id: 'care-2',
          punctureSite: { ...escalatedCare.punctureSite, bleedingOrHematoma: 'none', dressingIntact: true },
          recordedAt: '2026-08-24T10:05:00+08:00',
          recordedBy: 'doctor-1',
          recordedByDisplay: '林海',
          recordedByRole: 'inpatient-doctor',
          sbarSummary: '床旁查看后加压换药，目前无活动性渗血',
        },
      ],
      dailyFluidBalances: [],
      glucoseReadings: [],
      nowIso: '2026-08-24T10:10:00+08:00',
      vitalSignsHistory: [baseVital],
    })
    expect(afterRound.unacknowledgedEscalationCount).toBe(0)
    expect(afterRound.watchFlags.map(f => f.code)).not.toContain('nurse-escalation')
    expect(afterRound.watchFlags.map(f => f.code)).not.toContain('puncture-site-alert')
  })

  it('supports configurable 07:00 tertiary nursing-day cutoff and rolling 24h 3-shift fluid balance', () => {
    // 06:59:59+08:00 belongs to previous nursing day; 07:00:00+08:00 starts the new nursing day
    expect(resolveShanghaiFluidStatDay('2026-08-25T06:59:59+08:00', NURSING_DAY_BOUNDARY_HOUR)).toBe('2026-08-24')
    expect(resolveShanghaiFluidStatDay('2026-08-25T07:00:00+08:00', NURSING_DAY_BOUNDARY_HOUR)).toBe('2026-08-25')
    expect(resolveShanghaiFluidStatDay('2026-08-25T06:59:59+08:00', 0)).toBe('2026-08-25')

    const entries = [
      // Outside rolling 24h window relative to 2026-08-25T12:00:00+08:00
      { businessDay: '2026-08-24', category: 'oral' as const, direction: 'intake' as const, recordedAt: '2026-08-24T10:00:00+08:00', shiftCode: 'day' as const, volumeMl: 500 },
      // Evening shift on 08-24 (inside rolling 24h AND in 08-24 07-07 nursing day)
      { businessDay: '2026-08-24', category: 'iv-infusion' as const, direction: 'intake' as const, recordedAt: '2026-08-24T18:00:00+08:00', shiftCode: 'evening' as const, volumeMl: 700 },
      // Night shift at 04:00 on 08-25 (natural day -> 08-25, nursing day 07-07 -> 08-24, rolling 24h -> night bucket)
      { businessDay: '2026-08-25', category: 'oral' as const, direction: 'intake' as const, recordedAt: '2026-08-25T04:00:00+08:00', shiftCode: 'night' as const, volumeMl: 400 },
      // Day shift at 09:00 on 08-25 (in 08-25 under both natural & 07-07 nursing day, rolling 24h -> day bucket)
      { businessDay: '2026-08-25', category: 'iv-infusion' as const, direction: 'intake' as const, recordedAt: '2026-08-25T09:00:00+08:00', shiftCode: 'day' as const, volumeMl: 900 },
      { businessDay: '2026-08-25', category: 'urine' as const, direction: 'output' as const, recordedAt: '2026-08-25T11:30:00+08:00', shiftCode: 'day' as const, volumeMl: 350 },
    ]

    const naturalDays = summarizeFluidBalancesByBoundary(entries, { boundaryHour: 0 })
    expect(naturalDays).toHaveLength(2)
    expect(naturalDays[0]).toMatchObject({ businessDay: '2026-08-24', totalIntakeMl: 1200, totalOutputMl: 0 })
    expect(naturalDays[1]).toMatchObject({ businessDay: '2026-08-25', totalIntakeMl: 1300, totalOutputMl: 350, urineMl: 350, oliguriaAlert: true })

    const nursingDays = summarizeFluidBalancesByBoundary(entries, { boundaryHour: NURSING_DAY_BOUNDARY_HOUR })
    expect(nursingDays).toHaveLength(2)
    // 08-24 nursing day (08-24 07:00 ~ 08-25 07:00) captures 10:00 + 18:00 + 04:00 = 1600 mL
    expect(nursingDays[0]).toMatchObject({ businessDay: '2026-08-24', totalIntakeMl: 1600, totalOutputMl: 0, balanceAlert: 'positive-overload' })
    // 08-25 nursing day (08-25 07:00 ~) captures 09:00 (900 mL) and 11:30 urine (350 mL)
    expect(nursingDays[1]).toMatchObject({ businessDay: '2026-08-25', totalIntakeMl: 900, totalOutputMl: 350, netBalanceMl: 550, oliguriaAlert: true })

    const rolling = summarizeRolling24hFluidBalance(entries, '2026-08-25T12:00:00+08:00')
    expect(rolling.windowStart).toBe('2026-08-24T12:00:00+08:00')
    expect(rolling.windowEnd).toBe('2026-08-25T12:00:00+08:00')
    // Excludes 08-24 10:00 (500 mL); includes 18:00 (700) + 04:00 (400) + 09:00 (900) = 2000 in, 350 out -> +1650 overload + oliguria
    expect(rolling).toMatchObject({
      balanceAlert: 'positive-overload',
      entryCount: 4,
      netBalanceMl: 1650,
      oliguriaAlert: true,
      totalIntakeMl: 2000,
      totalOutputMl: 350,
      urineMl: 350,
    })
    expect(rolling.byShift.day).toMatchObject({ entryCount: 2, intakeMl: 900, outputMl: 350, urineMl: 350, netBalanceMl: 550 })
    expect(rolling.byShift.evening).toMatchObject({ entryCount: 1, intakeMl: 700, outputMl: 0, netBalanceMl: 700 })
    expect(rolling.byShift.night).toMatchObject({ entryCount: 1, intakeMl: 400, outputMl: 0, netBalanceMl: 400 })
  })
})
