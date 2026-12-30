// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import { inpatientAdmissionSchema, inpatientCatalogSchema } from '@clinmesh/contracts/inpatient'
import { inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import {
  inpatientMonitoringBundleSchema,
  inpatientWardMonitoringOverviewSchema,
} from '@clinmesh/contracts/inpatient-monitoring'
import { calculateInpatientMews } from '@clinmesh/core/inpatient-monitoring'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useInpatientCopilotBridgeStore } from '../../shell/inpatient-copilot-bridge.ts'
import { inpatientScopeKey } from '../../shell/inpatient-scope.ts'
import type { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { InpatientAdviceRail } from './inpatient-advice-rail.tsx'

const nowIso = '2026-08-25T12:00:00+08:00'

const doctorSession: SessionContext = {
  actor: {
    actorId: 'doctor-1',
    epoch: 'epoch-advice',
    practitionerRoleId: 'role-ip-doc',
    roleCode: 'inpatient-doctor',
    scenarioRunId: 'run-1',
    workspaceId: 'ws-1',
  },
  availableRoles: [],
  user: { email: 'inpatient-doctor@demo.clinmesh.local', id: 'doctor-1', name: '住院医生' },
}

function makeFakeWrite(mutateSpy = vi.fn()) {
  return {
    blocked: false,
    mutation: {
      error: null,
      isError: false,
      isPending: false,
      isSuccess: false,
      mutate: mutateSpy,
      reset: vi.fn(),
      submittedAt: 0,
    },
    pending: null,
    storageFailure: null,
  } as unknown as ReturnType<typeof useInpatientWriteIntent>
}

afterEach(() => {
  cleanup()
  useInpatientCopilotBridgeStore.getState().syncScopeSignature(`reset-${Math.random()}`)
})

describe('Issue #1163: 住院右栏红线预警、SBAR 人工确认写入与病区查房优先级', () => {
  it('床旁模式展示窦缓/低氧/少尿/肾功/高钾红线，SBAR 查房回应须经医生二次确认并携带 data-agent-confirm 后才写入', async () => {
    const user = userEvent.setup()
    const mutateSpy = vi.fn()
    const onAskAi = vi.fn()
    const admission = inpatientAdmissionSchema.parse({
      admissionRoute: 'direct',
      admittedAt: '2026-08-24T09:00:00+08:00',
      bedId: 'bed-general-2',
      chargesFen: 15000,
      depositFen: 100000,
      financialStatus: 'open',
      id: 'adm-zhao',
      inpatientNumber: 'ZY-2026-002',
      organizationId: 'org-1',
      outstandingFen: 0,
      patientId: 'pat-zhao',
      patientName: '赵德明',
      recordStatus: 'open',
      registeredAt: '2026-08-24T08:30:00+08:00',
      status: 'admitted',
      versionId: '4',
      wardId: 'ward-general',
    })
    const catalog = inpatientCatalogSchema.parse({
      beds: [{ dailyPriceFen: 1000, id: 'bed-general-2', name: '2床', roomId: 'room-1', wardId: 'ward-general' }],
      wards: [{ id: 'ward-general', name: '心内一病区', organizationId: 'org-1' }],
    })
    const vital = {
      bloodPressure: { diastolicMmHg: 86, systolicMmHg: 146 },
      businessDay: '2026-08-25',
      consciousness: 'alert' as const,
      mews: calculateInpatientMews({ consciousness: 'alert', pulseBpm: 50, respirationBpm: 24, systolicMmHg: 146, temperatureC: 37.1 }),
      observationId: 'obs-v1',
      observationVersion: '1',
      oxygenSaturationPct: 91,
      oxygenSupport: 'nasal-cannula' as const,
      provenanceId: 'prov-v1',
      pulseBpm: 50,
      recordedAt: nowIso,
      recordedBy: 'nurse-1',
      respirationBpm: 24,
      revision: 1,
      temperatureC: 37.1,
    }
    const monitoring = inpatientMonitoringBundleSchema.parse({
      admissionId: 'adm-zhao',
      businessDays: ['2026-08-25'],
      clinicalEvents: [],
      dailyCareEntries: [{
        admissionId: 'adm-zhao',
        businessDay: '2026-08-25',
        cathetersAndLines: [],
        entryKind: 'escalation',
        escalateToDoctor: true,
        id: 'care-esc-1',
        recordedAt: nowIso,
        recordedBy: 'nurse-1',
        recordedByDisplay: '病区护士',
        recordedByRole: 'ward-nurse',
        sbarSummary: 'S：2床血氧 91%，少尿 380 mL，请立即评估。',
        shiftCode: 'day',
      }],
      dailyFluidBalances: [{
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
      }],
      encounterId: 'adm-zhao',
      encounterVersion: '4',
      fluidEntries: [],
      glucoseReadings: [],
      readOnly: false,
      summary: {
        currentActivityLevel: null,
        currentDietStatus: null,
        currentNursingLevel: 'special',
        currentPunctureSite: null,
        currentSkinStatus: null,
        latestCareEntry: null,
        latestGlucose: null,
        latestMews: vital.mews,
        latestVital: vital,
        todayBusinessDay: '2026-08-25',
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
        todayGlucoseAbnormalCount: 0,
        todayGlucoseMaxMmolL: null,
        todayGlucoseMinMmolL: null,
        unacknowledgedEscalationCount: 1,
        watchFlags: [],
      },
      vitalSignsHistory: [vital],
      vitalSignsRevision: 1,
    })
    const investigations = inpatientInvestigationsSchema.parse({
      admissionId: 'adm-zhao',
      imagingRequests: [],
      laboratoryRequests: [{
        catalogItemId: 'lab-panel',
        id: 'lab-req-1',
        indicationCode: 'clinical-evaluation',
        report: {
          conclusion: '肌酐与血钾升高',
          diagnosticReportId: 'dr-1',
          diagnosticReportVersion: '1',
          issuedAt: nowIso,
          results: [
            { code: '2160-0', display: '血清肌酐', interpretation: 'high', observationId: 'o1', referenceRange: { high: 106, low: 57, text: '57-106' }, unit: { code: 'umol/L', display: 'μmol/L', system: 'http://unitsofmeasure.org' }, value: 175 },
            { code: '2823-3', display: '血清钾', interpretation: 'high', observationId: 'o2', referenceRange: { high: 5.3, low: 3.5, text: '3.5-5.3' }, unit: { code: 'mmol/L', display: 'mmol/L', system: 'http://unitsofmeasure.org' }, value: 5.5 },
          ],
          revisionNumber: 1,
          specimenId: 'spec-1',
          status: 'final',
        },
        serviceRequestId: 'sr-1',
        serviceRequestVersion: '1',
        status: 'reported',
        taskId: 't-1',
        taskVersion: '1',
        version: 1,
      }],
      sent: [],
    })

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const scope = inpatientScopeKey(doctorSession)
    client.setQueryData([...scope, 'adm-zhao', 'monitoring'], monitoring)
    client.setQueryData([...scope, 'adm-zhao', 'investigations'], investigations)

    const { rerender } = render(
      <QueryClientProvider client={client}>
        <InpatientAdviceRail
          admission={admission}
          catalog={catalog}
          locale="zh-CN"
          onAskAi={onAskAi}
          onSelectAdmission={() => undefined}
          session={doctorSession}
          wardOverview={null}
          write={makeFakeWrite(mutateSpy)}
        />
      </QueryClientProvider>,
    )

    // 5 条确定性红线全部显现
    const redlines = screen.getByTestId('inpatient-redlines-section')
    expect(redlines.textContent).toContain('拦截/慎用 β 受体阻滞剂')
    expect(redlines.textContent).toContain('低氧血症警示')
    expect(redlines.textContent).toContain('容量正平衡 / 少尿红线')
    expect(redlines.textContent).toContain('CKD 3b+')
    expect(redlines.textContent).toContain('高钾血症红线')

    // 点击「核对并写入查房回应」仅打开二次确认区，绝不静默直接写入
    await user.click(screen.getByTestId('inpatient-sbar-open-confirm-btn'))
    expect(mutateSpy).not.toHaveBeenCalled()

    const confirmBtn = screen.getByTestId('inpatient-sbar-confirm-submit')
    expect(confirmBtn.getAttribute('data-agent-confirm')).toBeTruthy()
    expect(confirmBtn.getAttribute('data-agent-responsibility')).toBe('')

    // 医生本人点击确认按钮后才调用 inpatient.daily-care.record
    await user.click(confirmBtn)
    expect(mutateSpy).toHaveBeenCalledTimes(1)
    expect(mutateSpy.mock.calls[0]?.[0]).toMatchObject({
      operation: 'inpatient.daily-care.record',
      input: {
        admissionId: 'adm-zhao',
        encounterVersion: '4',
        entryKind: 'doctor-round',
      },
    })

    // 服务端状态更新（未回应升级归零）后，对账呈现「已核实生效」
    client.setQueryData([...scope, 'adm-zhao', 'monitoring'], {
      ...monitoring,
      summary: { ...monitoring.summary, unacknowledgedEscalationCount: 0 },
    })
    rerender(
      <QueryClientProvider client={client}>
        <InpatientAdviceRail
          admission={admission}
          catalog={catalog}
          locale="zh-CN"
          onAskAi={onAskAi}
          onSelectAdmission={() => undefined}
          session={doctorSession}
          wardOverview={null}
          write={makeFakeWrite(mutateSpy)}
        />
      </QueryClientProvider>,
    )
    expect(screen.getByText('已核实生效')).toBeDefined()

    // 点击「AI 深入分析」触发只读归因透传
    const askButtons = screen.getAllByRole('button', { name: 'AI 深入分析' })
    await user.click(askButtons[0]!)
    expect(onAskAi).toHaveBeenCalledTimes(1)
    expect(onAskAi.mock.calls[0]?.[1]).toBe('adm-zhao')
  })

  it('病区全景模式按高危 P1 → 待决策/关注 P2 → 平稳 P3 确定性排序并支持直达床位页签', async () => {
    const user = userEvent.setup()
    const onSelectAdmission = vi.fn()
    const overview = inpatientWardMonitoringOverviewSchema.parse({
      beds: [
        {
          admissionId: 'adm-3', admissionStatus: 'admitted', admittedAt: nowIso, bedId: 'bed-3', bedName: '3床',
          currentNursingLevel: 'level-2', diagnosisCount: 1, firstVital: null, hasStandbyPciDecision: false,
          inpatientNumber: 'ZY-3', latestCareEntry: null, latestGlucose: null,
          latestMews: calculateInpatientMews({ consciousness: 'alert', pulseBpm: 68, respirationBpm: 14, systolicMmHg: 122, temperatureC: 36.5 }),
          latestVital: null, occupied: true, patientBirthDate: '1964-06-22', patientGender: 'male',
          patientId: 'p-3', patientName: '林建国', pendingInvestigationCount: 0, pendingSurgeryCount: 0,
          primaryDiagnosisDisplay: '冠心病', recentVitals: [], riskTier: 'low', roomId: 'r-1', stayDay: 2,
          todayFluidBalance: null, unacknowledgedEscalationCount: 0, unacknowledgedReportCount: 0,
          wardId: 'ward-general', wardName: '心内一病区', watchFlags: [],
        },
        {
          admissionId: 'adm-2', admissionStatus: 'admitted', admittedAt: nowIso, bedId: 'bed-2', bedName: '2床',
          currentNursingLevel: 'special', diagnosisCount: 2, firstVital: null, hasStandbyPciDecision: false,
          inpatientNumber: 'ZY-2', latestCareEntry: null, latestGlucose: null,
          latestMews: calculateInpatientMews({ consciousness: 'alert', pulseBpm: 114, respirationBpm: 24, systolicMmHg: 146, temperatureC: 37.1 }),
          latestVital: null, occupied: true, patientBirthDate: '1958-05-10', patientGender: 'male',
          patientId: 'p-2', patientName: '赵德明', pendingInvestigationCount: 0, pendingSurgeryCount: 0,
          primaryDiagnosisDisplay: '冠心病合并 CKD 3b 期', recentVitals: [], riskTier: 'high', roomId: 'r-1', stayDay: 2,
          todayFluidBalance: null, unacknowledgedEscalationCount: 1, unacknowledgedReportCount: 0,
          wardId: 'ward-general', wardName: '心内一病区', watchFlags: [],
        },
        {
          admissionId: 'adm-1', admissionStatus: 'admitted', admittedAt: nowIso, bedId: 'bed-1', bedName: '1床',
          currentNursingLevel: 'level-1', diagnosisCount: 1, firstVital: null, hasStandbyPciDecision: true,
          inpatientNumber: 'ZY-1', latestCareEntry: null, latestGlucose: null,
          latestMews: calculateInpatientMews({ consciousness: 'alert', pulseBpm: 51, respirationBpm: 17, systolicMmHg: 132, temperatureC: 36.6 }),
          latestVital: null, occupied: true, patientBirthDate: '1966-11-05', patientGender: 'female',
          patientId: 'p-1', patientName: '周秀兰', pendingInvestigationCount: 0, pendingSurgeryCount: 1,
          primaryDiagnosisDisplay: '临界病变', recentVitals: [], riskTier: 'medium', roomId: 'r-1', stayDay: 1,
          todayFluidBalance: null, unacknowledgedEscalationCount: 1, unacknowledgedReportCount: 0,
          wardId: 'ward-general', wardName: '心内一病区', watchFlags: [],
        },
      ],
      generatedAt: nowIso,
      summary: { emptyBeds: 0, escalationCount: 2, highRiskCount: 1, occupiedBeds: 3, pendingDecisionCount: 2, totalBeds: 3, watchCount: 1 },
      wards: [{ id: 'ward-general', name: '心内一病区', organizationId: 'org-1' }],
    })

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <InpatientAdviceRail
          admission={undefined}
          catalog={undefined}
          locale="zh-CN"
          onAskAi={() => undefined}
          onSelectAdmission={onSelectAdmission}
          session={doctorSession}
          wardOverview={overview}
          write={makeFakeWrite()}
        />
      </QueryClientProvider>,
    )

    const section = screen.getByTestId('inpatient-suggestions-section')
    const zhaoIdx = section.textContent!.indexOf('2床 赵德明')
    const zhouIdx = section.textContent!.indexOf('1床 周秀兰')
    const linIdx = section.textContent!.indexOf('3床 林建国')
    expect(zhaoIdx).toBeGreaterThan(-1)
    expect(zhouIdx).toBeGreaterThan(zhaoIdx)
    expect(linIdx).toBeGreaterThan(zhouIdx)

    await user.click(screen.getByRole('button', { name: '前往手术决策' }))
    expect(onSelectAdmission).toHaveBeenCalledWith('adm-1', 'surgery')
  })
})
