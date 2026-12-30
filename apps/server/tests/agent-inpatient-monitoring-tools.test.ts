import { getHisOperation } from '@clinmesh/contracts/his-operations'
import { isBuiltinAssistantAllowedOperation } from '@clinmesh/contracts/agent-capabilities'
import {
  inpatientMonitoringBundleSchema,
  inpatientWardMonitoringOverviewSchema,
} from '@clinmesh/contracts/inpatient-monitoring'
import { calculateInpatientMews } from '@clinmesh/core/inpatient-monitoring'
import { describe, expect, it } from 'vitest'
import { compactHisOperationOutput } from '../src/modules/agent-runtime/application/agent-his-tools.ts'

describe('Issue #1163: 住院监测只读压缩投影与高危写入门禁契约', () => {
  it('inpatient.ward-monitoring.read 压缩投影保留空床标识与在床风险/MEWS/出入量摘要', () => {
    const mews = calculateInpatientMews({
      consciousness: 'alert',
      pulseBpm: 114,
      respirationBpm: 24,
      systolicMmHg: 146,
      temperatureC: 37.1,
    })
    const overview = inpatientWardMonitoringOverviewSchema.parse({
      beds: [
        {
          admissionId: 'adm-2',
          admissionStatus: 'admitted',
          admittedAt: '2026-08-24T09:00:00+08:00',
          bedId: 'bed-general-2',
          bedName: '2床',
          currentNursingLevel: 'special',
          diagnosisCount: 2,
          firstVital: null,
          hasStandbyPciDecision: false,
          inpatientNumber: 'ZY-2',
          latestCareEntry: null,
          latestGlucose: null,
          latestMews: mews,
          latestVital: null,
          occupied: true,
          patientBirthDate: '1958-05-10',
          patientGender: 'male',
          patientId: 'pat-2',
          patientName: '赵德明',
          pendingInvestigationCount: 0,
          pendingSurgeryCount: 0,
          primaryDiagnosisDisplay: '冠心病合并 CKD 3b 期',
          recentVitals: [
            { mewsTotal: 4, oxygenSaturationPct: 91, pulseBpm: 114, recordedAt: '2026-08-25T12:00:00+08:00', systolicMmHg: 146, temperatureC: 37.1 },
          ],
          riskTier: 'high',
          roomId: 'room-1',
          stayDay: 2,
          todayFluidBalance: {
            balanceAlert: 'positive-overload',
            businessDay: '2026-08-25',
            drainageMl: 0,
            entryCount: 3,
            ivInfusionMl: 1100,
            netBalanceMl: 1570,
            oliguriaAlert: true,
            oralMl: 850,
            totalIntakeMl: 1950,
            totalOutputMl: 380,
            urineMl: 380,
          },
          unacknowledgedEscalationCount: 1,
          unacknowledgedReportCount: 0,
          wardId: 'ward-general',
          wardName: '心内一病区',
          watchFlags: [],
        },
        {
          admissionId: null,
          admissionStatus: null,
          admittedAt: null,
          bedId: 'bed-general-3',
          bedName: '3床',
          currentNursingLevel: null,
          diagnosisCount: 0,
          firstVital: null,
          hasStandbyPciDecision: false,
          inpatientNumber: null,
          latestCareEntry: null,
          latestGlucose: null,
          latestMews: null,
          latestVital: null,
          occupied: false,
          patientBirthDate: null,
          patientGender: null,
          patientId: null,
          patientName: null,
          pendingInvestigationCount: 0,
          pendingSurgeryCount: 0,
          primaryDiagnosisDisplay: null,
          recentVitals: [],
          riskTier: 'empty',
          roomId: 'room-1',
          stayDay: null,
          todayFluidBalance: null,
          unacknowledgedEscalationCount: 0,
          unacknowledgedReportCount: 0,
          wardId: 'ward-general',
          wardName: '心内一病区',
          watchFlags: [],
        },
      ],
      generatedAt: '2026-08-25T12:00:00+08:00',
      summary: {
        emptyBeds: 1,
        escalationCount: 1,
        highRiskCount: 1,
        occupiedBeds: 1,
        pendingDecisionCount: 1,
        totalBeds: 2,
        watchCount: 0,
      },
      wards: [{ id: 'ward-general', name: '心内一病区', organizationId: 'org-1' }],
    })

    const compacted = compactHisOperationOutput('inpatient.ward-monitoring.read', overview) as {
      beds: Array<Record<string, unknown>>
      summary: Record<string, unknown>
    }
    expect(compacted.summary).toEqual(overview.summary)
    expect(compacted.beds).toHaveLength(2)
    expect(compacted.beds[0]).toMatchObject({
      admissionId: 'adm-2',
      bedName: '2床',
      occupied: true,
      patientName: '赵德明',
      riskTier: 'high',
      unacknowledgedEscalationCount: 1,
    })
    expect(compacted.beds[0]).not.toHaveProperty('recentVitals')
    expect(compacted.beds[1]).toEqual({
      bedId: 'bed-general-3',
      bedName: '3床',
      occupied: false,
      riskTier: 'empty',
      wardId: 'ward-general',
    })
  })

  it('inpatient.monitoring.read 压缩投影按上限截断历史序列并保留汇总计数', () => {
    const vitals = Array.from({ length: 12 }, (_, idx) => ({
      bloodPressure: { diastolicMmHg: 80, systolicMmHg: 130 + idx },
      businessDay: '2026-08-25',
      consciousness: 'alert' as const,
      mews: calculateInpatientMews({ consciousness: 'alert', pulseBpm: 76 + idx, respirationBpm: 16, systolicMmHg: 130 + idx, temperatureC: 36.6 }),
      observationId: `obs-${idx}`,
      observationVersion: '1',
      oxygenSaturationPct: 97,
      oxygenSupport: 'room-air' as const,
      provenanceId: `prov-${idx}`,
      pulseBpm: 76 + idx,
      recordedAt: `2026-08-25T${String(idx).padStart(2, '0')}:00:00+08:00`,
      recordedBy: 'nurse-1',
      respirationBpm: 16,
      revision: idx + 1,
      temperatureC: 36.6,
    }))
    const bundle = inpatientMonitoringBundleSchema.parse({
      admissionId: 'adm-2',
      businessDays: ['2026-08-25'],
      clinicalEvents: [],
      dailyCareEntries: [],
      dailyFluidBalances: [],
      encounterId: 'adm-2',
      encounterVersion: '2',
      fluidEntries: [],
      glucoseReadings: [],
      readOnly: false,
      summary: {
        currentActivityLevel: null,
        currentDietStatus: null,
        currentNursingLevel: null,
        currentPunctureSite: null,
        currentSkinStatus: null,
        latestCareEntry: null,
        latestGlucose: null,
        latestMews: vitals.at(-1)!.mews,
        latestVital: vitals.at(-1)!,
        todayBusinessDay: '2026-08-25',
        todayFluidBalance: null,
        todayGlucoseAbnormalCount: 0,
        todayGlucoseMaxMmolL: null,
        todayGlucoseMinMmolL: null,
        unacknowledgedEscalationCount: 0,
        watchFlags: [],
      },
      vitalSignsHistory: vitals,
      vitalSignsRevision: 12,
    })

    const compacted = compactHisOperationOutput('inpatient.monitoring.read', bundle) as {
      vitalSignsCount: number
      vitalSignsHistory: unknown[]
    }
    expect(compacted.vitalSignsCount).toBe(12)
    expect(compacted.vitalSignsHistory).toHaveLength(8)
  })

  it('3 项新增住院监护写入操作均标记 high-risk-write，禁止内置助手直接无确认直写，而 2 项只读查询对住院医生开放', () => {
    for (const readOpId of ['inpatient.ward-monitoring.read', 'inpatient.monitoring.read'] as const) {
      const op = getHisOperation(readOpId)
      expect(op.risk).toBe('read')
      expect(isBuiltinAssistantAllowedOperation(op)).toBe(true)
    }
    for (const writeOpId of ['inpatient.fluid-io.record', 'inpatient.glucose.record', 'inpatient.daily-care.record'] as const) {
      const op = getHisOperation(writeOpId)
      expect(op.risk).toBe('high-risk-write')
    }
  })
})
