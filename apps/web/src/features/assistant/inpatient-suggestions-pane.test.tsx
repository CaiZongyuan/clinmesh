// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { calculateInpatientMews } from '@clinmesh/core/inpatient-monitoring'
import type { InpatientWardMonitoringOverview } from '@clinmesh/contracts/inpatient-monitoring'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useInpatientCopilotBridgeStore } from '../../shell/inpatient-copilot-bridge.ts'
import type { InpatientCopilotSnapshot } from './inpatient-copilot-data.ts'
import { InpatientSuggestionsPane } from './inpatient-suggestions-pane.tsx'

const nowIso = '2026-08-24T10:00:00+08:00'

function makeSnapshot(overrides: Partial<InpatientCopilotSnapshot> = {}): InpatientCopilotSnapshot {
  const mews = calculateInpatientMews({
    consciousness: 'alert',
    pulseBpm: 51,
    respirationBpm: 17,
    systolicMmHg: 132,
    temperatureC: 36.6,
  })
  return {
    abnormalLabs: [
      {
        code: '2160-0',
        display: '血肌酐',
        interpretation: 'high',
        numericValue: 168,
        refText: '57–111',
        unit: 'μmol/L',
        valueText: '168',
      },
    ],
    activeOrderDisplays: ['阿司匹林肠溶片 100 mg QD'],
    admissionId: 'adm-1',
    admissionStatus: 'admitted',
    bedName: '1床',
    creatinineUmolL: 168,
    egfrValue: 38,
    encounterVersion: '3',
    hasStandbyPciDecision: true,
    latestEscalationSummary: 'S：造影术后基础心率 51 次/分，提请管床医生评估。',
    latestMews: mews,
    latestVital: {
      bloodPressure: { diastolicMmHg: 78, systolicMmHg: 132 },
      businessDay: '2026-08-24',
      consciousness: 'alert',
      mews,
      observationId: 'obs-1',
      observationVersion: '1',
      oxygenSaturationPct: 98,
      oxygenSupport: 'room-air',
      provenanceId: 'prov-1',
      pulseBpm: 51,
      recordedAt: nowIso,
      recordedBy: 'nurse-1',
      respirationBpm: 17,
      revision: 1,
      temperatureC: 36.6,
    },
    patientName: '周秀兰',
    pciPreparedReadyCount: 2,
    potassiumMmolL: 4.4,
    primaryDiagnosisDisplay: '不稳定型心绞痛',
    readOnly: false,
    standbyPciLabel: '冠状动脉造影（备选同台 PCI）',
    todayFluidBalance: null,
    unacknowledgedEscalationCount: 1,
    wardName: '心内一病区',
    watchFlags: [],
    ...overrides,
  }
}

beforeEach(() => {
  useInpatientCopilotBridgeStore.setState({
    activeAdmissionId: null,
    adoptedIdsByAdmission: {},
    dismissedIdsByAdmission: {},
    pciPreparedCountByAdmission: {},
    pendingActionRequest: null,
    pendingOpenRequest: null,
    scopeSignature: null,
    writeBlocked: false,
  })
})

afterEach(() => {
  cleanup()
})

describe('InpatientSuggestionsPane (#1034)', () => {
  it('确定性展示心率偏缓 β-blocker 红线与 CKD 3b+ 红线，并支持一键采纳查房 SBAR 与实时对账', async () => {
    const user = userEvent.setup()
    const onAskAi = vi.fn()
    const snapshot = makeSnapshot()

    const { rerender } = render(
      <InpatientSuggestionsPane
        approvalPending={false}
        onAskAi={onAskAi}
        onResolveApproval={() => undefined}
        pendingApprovals={[]}
        snapshot={snapshot}
        wardOverview={null}
        zh={true}
      />,
    )

    // Deterministic safety redlines render for HR < 55 & CKD 3b+
    const redlines = screen.getByTestId('inpatient-safety-redlines')
    expect(redlines.textContent).toContain('β 受体阻滞剂')
    expect(redlines.textContent).toContain('CKD 3b+')

    // Adopt SBAR bedside round response -> publishes ack-round bridge action (server commit marks adopted)
    await user.click(screen.getByTestId('inpatient-suggestion-adopt-round'))
    const action = useInpatientCopilotBridgeStore.getState().pendingActionRequest
    expect(action).not.toBeNull()
    expect(action?.kind).toBe('ack-round')
    expect(action?.admissionId).toBe('adm-1')
    expect(action?.sbarSummary).toContain('周秀兰')

    // Once middle workspace confirms server commit and unacknowledgedEscalationCount drops to 0, card reconciles live
    useInpatientCopilotBridgeStore.getState().setSuggestionAdopted('adm-1', action!.suggestionId!, true)
    rerender(
      <InpatientSuggestionsPane
        approvalPending={false}
        onAskAi={onAskAi}
        onResolveApproval={() => undefined}
        pendingApprovals={[]}
        snapshot={makeSnapshot({ unacknowledgedEscalationCount: 0 })}
        wardOverview={null}
        zh={true}
      />,
    )
    expect(screen.getByText('已写入查房 ✓')).toBeDefined()

    // Clicking "前往手术决策" dispatches open-stage surgery action
    await user.click(screen.getByRole('button', { name: /前往手术决策/ }))
    const stageAction = useInpatientCopilotBridgeStore.getState().pendingActionRequest
    expect(stageAction?.kind).toBe('open-stage')
    expect(stageAction?.stage).toBe('surgery')
  })

  it('高危低氧与少尿超负荷患者展示低氧/少尿红线并可一键触发 AI 核查', async () => {
    const user = userEvent.setup()
    const onAskAi = vi.fn()
    const highMews = calculateInpatientMews({
      consciousness: 'alert',
      pulseBpm: 114,
      respirationBpm: 24,
      systolicMmHg: 162,
      temperatureC: 37.4,
    })

    render(
      <InpatientSuggestionsPane
        approvalPending={false}
        onAskAi={onAskAi}
        onResolveApproval={() => undefined}
        pendingApprovals={[]}
        snapshot={makeSnapshot({
          admissionId: 'adm-2',
          bedName: '2床',
          hasStandbyPciDecision: false,
          latestMews: highMews,
          latestVital: {
            bloodPressure: { diastolicMmHg: 96, systolicMmHg: 162 },
            businessDay: '2026-08-24',
            consciousness: 'alert',
            mews: highMews,
            observationId: 'obs-2',
            observationVersion: '1',
            oxygenSaturationPct: 91,
            oxygenSupport: 'nasal-cannula',
            provenanceId: 'prov-2',
            pulseBpm: 114,
            recordedAt: nowIso,
            recordedBy: 'nurse-1',
            respirationBpm: 24,
            revision: 1,
            temperatureC: 37.4,
          },
          patientName: '赵德明',
          potassiumMmolL: 5.5,
          todayFluidBalance: {
            balanceAlert: 'positive-overload',
            businessDay: '2026-08-24',
            drainageMl: 0,
            entryCount: 3,
            ivInfusionMl: 1400,
            netBalanceMl: 1250,
            oliguriaAlert: true,
            oralMl: 200,
            totalIntakeMl: 1600,
            totalOutputMl: 350,
            urineMl: 350,
          },
        })}
        wardOverview={null}
        zh={true}
      />,
    )

    const redlines = screen.getByTestId('inpatient-safety-redlines')
    expect(redlines.textContent).toContain('低氧血症警示')
    expect(redlines.textContent).toContain('容量正平衡 / 少尿红线')
    expect(redlines.textContent).toContain('高钾血症红线')

    const auditButtons = screen.getAllByRole('button', { name: /AI 核查医嘱冲突/ })
    await user.click(auditButtons[0]!)
    expect(onAskAi).toHaveBeenCalledTimes(1)
    expect(onAskAi.mock.calls[0]?.[0]).toContain('赵德明')
  })

  it('点击生成全病区查房巡检简报时原位留在智能建议区归纳展示，不跳转至 AI 助手页签', async () => {
    const user = userEvent.setup()
    const onAskAi = vi.fn()
    const onGenerateBrief = vi.fn()
    const onOpenChat = vi.fn()
    const onClearBrief = vi.fn()

    const { rerender } = render(
      <InpatientSuggestionsPane
        approvalPending={false}
        brief={null}
        onAskAi={onAskAi}
        onClearBrief={onClearBrief}
        onGenerateBrief={onGenerateBrief}
        onOpenChat={onOpenChat}
        onResolveApproval={() => undefined}
        pendingApprovals={[]}
        snapshot={null}
        wardOverview={null}
        zh={true}
      />,
    )

    // Clicking the ward brief button calls onGenerateBrief (in-place) and does NOT jump to AI chat (onAskAi)
    await user.click(screen.getByTestId('inpatient-generate-brief-btn'))
    expect(onGenerateBrief).toHaveBeenCalledTimes(1)
    expect(onGenerateBrief.mock.calls[0]?.[1]).toBe('ward')
    expect(onAskAi).not.toHaveBeenCalled()

    // While running, shows live synthesis status inside Smart Suggestions
    rerender(
      <InpatientSuggestionsPane
        approvalPending={false}
        brief={{
          activityLabel: '正在读取全病区实时监护数据…',
          content: '',
          errorText: null,
          generatedAt: null,
          isRunning: true,
          kind: 'ward',
        }}
        onAskAi={onAskAi}
        onClearBrief={onClearBrief}
        onGenerateBrief={onGenerateBrief}
        onOpenChat={onOpenChat}
        onResolveApproval={() => undefined}
        pendingApprovals={[]}
        snapshot={null}
        wardOverview={null}
        zh={true}
      />,
    )
    expect(screen.getByTestId('inpatient-ai-brief-card')).toBeDefined()
    expect(screen.getByTestId('inpatient-ai-brief-status').textContent).toContain('正在读取全病区实时监护数据')

    // Once completed, renders summarized Markdown directly inside the Smart Suggestions brief card
    rerender(
      <InpatientSuggestionsPane
        approvalPending={false}
        brief={{
          activityLabel: null,
          content: '1. **病区整体态势**：在床 3 床，高危 1 床（2床赵德明 MEWS 4）。\n2. **查房优先级清单**：P1 2床赵德明限液利尿；P2 1床周秀兰确认同台 PCI。',
          errorText: null,
          generatedAt: nowIso,
          isRunning: false,
          kind: 'ward',
        }}
        onAskAi={onAskAi}
        onClearBrief={onClearBrief}
        onGenerateBrief={onGenerateBrief}
        onOpenChat={onOpenChat}
        onResolveApproval={() => undefined}
        pendingApprovals={[]}
        snapshot={null}
        wardOverview={null}
        zh={true}
      />,
    )
    const content = screen.getByTestId('inpatient-ai-brief-content')
    expect(content.textContent).toContain('病区整体态势')
    expect(content.textContent).toContain('2床赵德明')

    // Optional explicit handoff to AI chat works only when user explicitly clicks it
    await user.click(screen.getByTestId('inpatient-ai-brief-open-chat'))
    expect(onOpenChat).toHaveBeenCalledTimes(1)
  })

  it('病区模式统一按 P1 高危 → P2 待决策 → P3 平稳待出院排序并纳入全部在床患者', async () => {
    const user = userEvent.setup()
    const onAskAi = vi.fn()
    const onGenerateBrief = vi.fn()
    const lowMews = calculateInpatientMews({ consciousness: 'alert', pulseBpm: 68, respirationBpm: 16, systolicMmHg: 122, temperatureC: 36.5 })
    const bradyMews = calculateInpatientMews({ consciousness: 'alert', pulseBpm: 51, respirationBpm: 17, systolicMmHg: 132, temperatureC: 36.6 })
    const highMews = calculateInpatientMews({ consciousness: 'alert', pulseBpm: 114, respirationBpm: 24, systolicMmHg: 146, temperatureC: 37.1 })

    const wardOverview: InpatientWardMonitoringOverview = {
      beds: [
        // Intentionally out of priority order (1床 warning, 2床 high-risk, 3床 stable)
        {
          admissionId: 'adm-1',
          admissionStatus: 'admitted',
          admittedAt: nowIso,
          bedId: 'bed-1',
          bedName: '1床',
          currentNursingLevel: 'level-1',
          diagnosisCount: 1,
          firstVital: null,
          hasStandbyPciDecision: true,
          inpatientNumber: 'ZY-001',
          latestCareEntry: null,
          latestGlucose: null,
          latestMews: bradyMews,
          latestVital: {
            bloodPressure: { diastolicMmHg: 78, systolicMmHg: 132 },
            businessDay: '2026-08-25',
            consciousness: 'alert',
            mews: bradyMews,
            observationId: 'obs-1',
            observationVersion: '1',
            oxygenSaturationPct: 98,
            oxygenSupport: 'room-air',
            provenanceId: 'prov-1',
            pulseBpm: 51,
            recordedAt: nowIso,
            recordedBy: 'nurse-1',
            respirationBpm: 17,
            revision: 1,
            temperatureC: 36.6,
          },
          occupied: true,
          patientBirthDate: '1967-04-12',
          patientGender: 'female',
          patientId: 'pat-1',
          patientName: '周秀兰',
          pendingInvestigationCount: 0,
          pendingSurgeryCount: 1,
          primaryDiagnosisDisplay: '冠状动脉粥样硬化性心脏病',
          recentVitals: [],
          riskTier: 'watch',
          roomId: 'room-1',
          stayDay: 2,
          todayFluidBalance: null,
          unacknowledgedEscalationCount: 1,
          unacknowledgedReportCount: 0,
          wardId: 'ward-1',
          wardName: '心内一病区',
          watchFlags: [],
        },
        {
          admissionId: 'adm-2',
          admissionStatus: 'admitted',
          admittedAt: nowIso,
          bedId: 'bed-2',
          bedName: '2床',
          currentNursingLevel: 'special',
          diagnosisCount: 1,
          firstVital: null,
          hasStandbyPciDecision: false,
          inpatientNumber: 'ZY-002',
          latestCareEntry: null,
          latestGlucose: null,
          latestMews: highMews,
          latestVital: {
            bloodPressure: { diastolicMmHg: 86, systolicMmHg: 146 },
            businessDay: '2026-08-25',
            consciousness: 'alert',
            mews: highMews,
            observationId: 'obs-2',
            observationVersion: '1',
            oxygenSaturationPct: 91,
            oxygenSupport: 'nasal-cannula',
            provenanceId: 'prov-2',
            pulseBpm: 114,
            recordedAt: nowIso,
            recordedBy: 'nurse-1',
            respirationBpm: 24,
            revision: 1,
            temperatureC: 37.1,
          },
          occupied: true,
          patientBirthDate: '1958-01-10',
          patientGender: 'male',
          patientId: 'pat-2',
          patientName: '赵德明',
          pendingInvestigationCount: 0,
          pendingSurgeryCount: 0,
          primaryDiagnosisDisplay: '冠状动脉粥样硬化性心脏病',
          recentVitals: [],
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
          wardId: 'ward-1',
          wardName: '心内一病区',
          watchFlags: [],
        },
        {
          admissionId: 'adm-3',
          admissionStatus: 'admitted',
          admittedAt: nowIso,
          bedId: 'bed-3',
          bedName: '3床',
          currentNursingLevel: 'level-2',
          diagnosisCount: 1,
          firstVital: null,
          hasStandbyPciDecision: false,
          inpatientNumber: 'ZY-003',
          latestCareEntry: null,
          latestGlucose: null,
          latestMews: lowMews,
          latestVital: {
            bloodPressure: { diastolicMmHg: 74, systolicMmHg: 122 },
            businessDay: '2026-08-25',
            consciousness: 'alert',
            mews: lowMews,
            observationId: 'obs-3',
            observationVersion: '1',
            oxygenSaturationPct: 99,
            oxygenSupport: 'room-air',
            provenanceId: 'prov-3',
            pulseBpm: 68,
            recordedAt: nowIso,
            recordedBy: 'nurse-1',
            respirationBpm: 16,
            revision: 1,
            temperatureC: 36.5,
          },
          occupied: true,
          patientBirthDate: '1964-06-02',
          patientGender: 'male',
          patientId: 'pat-3',
          patientName: '林建国',
          pendingInvestigationCount: 0,
          pendingSurgeryCount: 0,
          primaryDiagnosisDisplay: '冠状动脉粥样硬化性心脏病',
          recentVitals: [],
          riskTier: 'low',
          roomId: 'room-2',
          stayDay: 2,
          todayFluidBalance: null,
          unacknowledgedEscalationCount: 0,
          unacknowledgedReportCount: 0,
          wardId: 'ward-1',
          wardName: '心内一病区',
          watchFlags: [],
        },
      ],
      generatedAt: nowIso,
      summary: {
        emptyBeds: 1,
        escalationCount: 2,
        highRiskCount: 1,
        occupiedBeds: 3,
        pendingDecisionCount: 2,
        totalBeds: 4,
        watchCount: 1,
      },
      wards: [{ id: 'ward-1', name: '心内一病区', organizationId: 'org-1' }],
    }

    render(
      <InpatientSuggestionsPane
        approvalPending={false}
        brief={null}
        onAskAi={onAskAi}
        onGenerateBrief={onGenerateBrief}
        onResolveApproval={() => undefined}
        pendingApprovals={[]}
        snapshot={null}
        wardOverview={wardOverview}
        zh={true}
      />,
    )

    const priorityBadges = screen.getAllByTestId('inpatient-suggestion-priority')
    expect(priorityBadges.map(el => el.textContent?.trim())).toEqual(['P1', 'P2', 'P3'])

    const listText = screen.getByTestId('inpatient-suggestions-list').textContent ?? ''
    const idxZhao = listText.indexOf('2床 赵德明')
    const idxZhou = listText.indexOf('1床 周秀兰')
    const idxLin = listText.indexOf('3床 林建国')
    expect(idxZhao).toBeGreaterThan(-1)
    expect(idxZhou).toBeGreaterThan(idxZhao)
    expect(idxLin).toBeGreaterThan(idxZhou)

    // Single ward brief trigger in top ward banner triggers in-place ward brief without jumping to chat
    await user.click(screen.getByTestId('inpatient-generate-brief-btn'))
    expect(onGenerateBrief).toHaveBeenCalledTimes(1)
    expect(onGenerateBrief.mock.calls[0]?.[1]).toBe('ward')
    expect(onAskAi).not.toHaveBeenCalled()

    // Clicking P3 stable bed navigates directly to discharge evaluation stage
    await user.click(screen.getByRole('button', { name: /前往出院评估/ }))
    const action = useInpatientCopilotBridgeStore.getState().pendingActionRequest
    expect(action?.kind).toBe('select-admission')
    expect(action?.admissionId).toBe('adm-3')
    expect(action?.stage).toBe('discharge')
  })
})
