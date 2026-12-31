// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { SessionContext } from '@clinmesh/contracts/his'
import { inpatientAdmissionSchema, inpatientCatalogSchema } from '@clinmesh/contracts/inpatient'
import { inpatientFullCatalogSchema, inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import { inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import { inpatientMonitoringBundleSchema, inpatientWardMonitoringOverviewSchema, type InpatientMonitoringBundle } from '@clinmesh/contracts/inpatient-monitoring'
import { inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import { calculateInpatientMews } from '@clinmesh/core/inpatient-monitoring'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { inpatientScopeKey } from '../../shell/inpatient-scope.ts'
import { useInpatientWriteIntent } from '../../shell/inpatient-write-intent.ts'
import { InpatientDoctorPatientList } from './inpatient-doctor-patient-list.tsx'
import { InpatientMonitoring, InpatientMonitoringHeaderAnchor } from './inpatient-monitoring.tsx'
import { useMonitoringTrackPrefsStore } from './inpatient-monitoring-track-registry.ts'
import { InpatientPatientWorkspace } from './inpatient-patient-workspace.tsx'
import { useInpatientQueueSortStore } from './inpatient-queue-sort.ts'
import { InpatientWardBoard } from './inpatient-ward-board.tsx'

const nowIso = '2026-08-24T10:00:00+08:00'

function makeMonitoringBundle(overrides: Partial<InpatientMonitoringBundle> = {}): InpatientMonitoringBundle {
  const vital1 = {
    bloodPressure: { diastolicMmHg: 84, systolicMmHg: 138 },
    businessDay: '2026-08-23',
    consciousness: 'alert' as const,
    mews: calculateInpatientMews({ consciousness: 'alert', pulseBpm: 58, respirationBpm: 18, systolicMmHg: 138, temperatureC: 36.7 }),
    note: '入院初测',
    observationId: 'obs-v1',
    observationVersion: '1',
    oxygenSaturationPct: 97,
    oxygenSupport: 'room-air' as const,
    painNrs: 2,
    provenanceId: 'prov-v1',
    pulseBpm: 58,
    recordedAt: '2026-08-23T14:00:00+08:00',
    recordedBy: 'nurse-1',
    recordedByDisplay: '病区护士',
    respirationBpm: 18,
    revision: 1,
    shiftCode: 'day' as const,
    temperatureC: 36.7,
  }
  const vital2 = {
    bloodPressure: { diastolicMmHg: 78, systolicMmHg: 132 },
    businessDay: '2026-08-24',
    consciousness: 'alert' as const,
    heightCm: 162,
    mews: calculateInpatientMews({ consciousness: 'alert', pulseBpm: 51, respirationBpm: 17, systolicMmHg: 132, temperatureC: 36.6 }),
    note: '术后复测，窦性心率偏缓',
    observationId: 'obs-v2',
    observationVersion: '1',
    oxygenSaturationPct: 98,
    oxygenSupport: 'room-air' as const,
    painNrs: 1,
    provenanceId: 'prov-v2',
    pulseBpm: 51,
    recordedAt: nowIso,
    recordedBy: 'doctor-1',
    recordedByDisplay: '林海',
    respirationBpm: 17,
    revision: 2,
    shiftCode: 'day' as const,
    temperatureC: 36.6,
    weightKg: 60,
  }
  const careEntry = {
    activityLevel: 'bed-rest-with-bathroom' as const,
    admissionId: 'adm-mon-1',
    bowelBladderSummary: '术后已排尿 850 mL',
    businessDay: '2026-08-24',
    cathetersAndLines: ['左前臂留置针（通畅）'],
    dietStatus: 'low-salt-low-fat' as const,
    entryKind: 'shift-handover' as const,
    escalateToDoctor: true,
    id: 'care-1',
    nursingLevel: 'level-1' as const,
    punctureSite: {
      bleedingOrHematoma: 'none' as const,
      compressionBandNote: '气囊压迫止血器已首次放气 2 mL',
      distalPulse: 'normal' as const,
      dressingIntact: true,
      limbTemperatureColor: 'warm-normal' as const,
      siteLabel: '右桡动脉穿刺处',
    },
    recordedAt: '2026-08-24T09:30:00+08:00',
    recordedBy: 'nurse-1',
    recordedByDisplay: '病区护士',
    recordedByRole: 'ward-nurse' as const,
    sbarSummary: 'S：造影术后平稳。B：基础心率偏缓 51 次/分。A：右桡动脉穿刺处干燥无渗血。R：提请医生注意心率偏缓。',
    shiftCode: 'day' as const,
    skinStatus: 'intact' as const,
    sleepSummary: '精神可',
    symptomStatus: '穿刺处轻度胀感',
  }
  const balance = {
    balanceAlert: 'none' as const,
    businessDay: '2026-08-24',
    drainageMl: 0,
    entryCount: 2,
    ivInfusionMl: 500,
    netBalanceMl: 250,
    oliguriaAlert: false,
    oralMl: 600,
    totalIntakeMl: 1100,
    totalOutputMl: 850,
    urineMl: 850,
  }
  const glucose = {
    admissionId: 'adm-mon-1',
    businessDay: '2026-08-24',
    flag: 'normal' as const,
    id: 'glu-1',
    note: '术前空腹',
    observationId: 'obs-g1',
    observationVersion: '1',
    provenanceId: 'prov-g1',
    recordedAt: '2026-08-24T07:00:00+08:00',
    recordedBy: 'nurse-1',
    recordedByDisplay: '病区护士',
    recordedByRole: 'ward-nurse' as const,
    slot: 'fasting' as const,
    valueMmolL: 6.2,
  }

  return inpatientMonitoringBundleSchema.parse({
    admissionId: 'adm-mon-1',
    businessDays: ['2026-08-23', '2026-08-24'],
    clinicalEvents: [{
      businessDay: '2026-08-24',
      id: 'ev-1',
      kind: 'surgery-started',
      labelEn: 'Procedure: CAG',
      labelZh: '实施：冠状动脉造影',
      occurredAt: '2026-08-24T08:30:00+08:00',
    }],
    dailyCareEntries: [careEntry],
    dailyFluidBalances: [balance],
    encounterId: 'adm-mon-1',
    encounterVersion: '3',
    fluidEntries: [
      {
        admissionId: 'adm-mon-1',
        businessDay: '2026-08-24',
        category: 'iv-infusion',
        direction: 'intake',
        id: 'f-1',
        note: '水化输液',
        observationId: 'obs-f1',
        observationVersion: '1',
        provenanceId: 'prov-f1',
        recordedAt: '2026-08-24T08:00:00+08:00',
        recordedBy: 'nurse-1',
        recordedByDisplay: '病区护士',
        recordedByRole: 'ward-nurse',
        shiftCode: 'day',
        volumeMl: 500,
      },
      {
        admissionId: 'adm-mon-1',
        businessDay: '2026-08-24',
        category: 'urine',
        direction: 'output',
        id: 'f-2',
        note: '排尿通畅',
        observationId: 'obs-f2',
        observationVersion: '1',
        provenanceId: 'prov-f2',
        recordedAt: '2026-08-24T09:15:00+08:00',
        recordedBy: 'nurse-1',
        recordedByDisplay: '病区护士',
        recordedByRole: 'ward-nurse',
        shiftCode: 'day',
        volumeMl: 850,
      },
    ],
    glucoseReadings: [glucose],
    readOnly: false,
    summary: {
      currentActivityLevel: 'bed-rest-with-bathroom',
      currentDietStatus: 'low-salt-low-fat',
      currentNursingLevel: 'level-1',
      currentPunctureSite: careEntry.punctureSite,
      currentSkinStatus: 'intact',
      latestCareEntry: careEntry,
      latestGlucose: glucose,
      latestMews: vital2.mews,
      latestVital: vital2,
      todayBusinessDay: '2026-08-24',
      todayFluidBalance: balance,
      todayGlucoseAbnormalCount: 0,
      todayGlucoseMaxMmolL: 6.2,
      todayGlucoseMinMmolL: 6.2,
      unacknowledgedEscalationCount: 1,
      watchFlags: [
        { code: 'bradycardia', labelEn: 'Bradycardia 51 bpm', labelZh: '心率偏缓 51 次/分', severity: 'warning' },
        { code: 'nurse-escalation', labelEn: '1 nursing escalation', labelZh: '1 条护理交班提请医生关注', severity: 'warning' },
      ],
    },
    vitalSignsHistory: [vital1, vital2],
    vitalSignsRevision: 2,
    ...overrides,
  })
}

const doctorSession: SessionContext = {
  actor: {
    actorId: 'doctor-1',
    epoch: 'epoch-mon',
    practitionerRoleId: 'role-doctor-mon',
    roleCode: 'inpatient-doctor',
    scenarioRunId: 'run-mon',
    workspaceId: 'ws-mon',
  },
  availableRoles: [],
  user: { email: 'doctor@demo.clinmesh.local', id: 'doctor-1', name: '林海' },
}

beforeEach(() => {
  sessionStorage.clear()
  localStorage.clear()
  useMonitoringTrackPrefsStore.getState().resetDefaults()
  useInpatientQueueSortStore.getState().hydrateFromStorage()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  sessionStorage.clear()
  localStorage.clear()
  useMonitoringTrackPrefsStore.getState().resetDefaults()
  useInpatientQueueSortStore.getState().hydrateFromStorage()
})

describe('Inpatient Daily Care & Health Monitoring UI (#970)', () => {
  it('住院医生打开在床患者保留默认诊断医嘱页签、支持直达「照料与监测」并在患者头部展示持久照料锚点', async () => {
    const bundle = makeMonitoringBundle()
    const admission = inpatientAdmissionSchema.parse({
      admissionRoute: 'direct',
      admittedAt: '2026-08-23T12:00:00+08:00',
      bedId: 'bed-1',
      chargesFen: 12000,
      depositFen: 200000,
      financialStatus: 'open',
      id: 'adm-mon-1',
      inpatientNumber: 'ZY-2026-009',
      organizationId: 'org-1',
      outstandingFen: 0,
      patientId: 'pat-1',
      patientName: '周秀兰',
      recordStatus: 'open',
      registeredAt: '2026-08-23T11:30:00+08:00',
      status: 'admitted',
      versionId: '3',
      wardId: 'ward-1',
    })
    const catalog = inpatientCatalogSchema.parse({
      beds: [{ dailyPriceFen: 1000, id: 'bed-1', name: '1床', roomId: 'room-1', wardId: 'ward-1' }],
      wards: [{ id: 'ward-1', name: '心内一病区', organizationId: 'org-1' }],
    })
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false, staleTime: Infinity } } })
    const scope = inpatientScopeKey(doctorSession)
    const scenario = { clinicalReview: null, epoch: doctorSession.actor.epoch, initialStateHash: 'h', kind: 'golden', scenarioId: 's', scenarioRunId: 'run-mon', seed: 1, status: 'active', virtualTime: nowIso, workspaceId: 'ws-mon' }
    const identity = { birthDate: '1960-05-10', gender: 'female', id: 'pat-1', resourceType: 'Patient' }
    const clinical = inpatientFullClinicalSchema.parse({ admissionId: 'adm-mon-1', charges: [], chargesFen: 0, diagnosis: { entries: [], revision: 0 }, dispenses: [], encounterVersion: '3', executions: [], orders: [] })
    const investigations = inpatientInvestigationsSchema.parse({ admissionId: 'adm-mon-1', imagingRequests: [], laboratoryRequests: [], sent: [] })
    const surgery = inpatientSurgerySchema.parse({ admissionId: 'adm-mon-1', encounterVersion: '3', executions: [], requests: [], virtualTime: nowIso })
    const clinicalCatalog = inpatientFullCatalogSchema.parse({ diagnoses: [], medications: [], services: [] })

    client.setQueryData(['scenario', 'virtual-time'], scenario)
    client.setQueryData([...scope, 'clinical-catalog'], clinicalCatalog)
    client.setQueryData([...scope, 'pat-1', 'patient-identity'], identity)
    client.setQueryData([...scope, 'adm-mon-1', 'clinical'], clinical)
    client.setQueryData([...scope, 'adm-mon-1', 'monitoring'], bundle)
    client.setQueryData([...scope, 'adm-mon-1', 'investigations'], investigations)
    client.setQueryData([...scope, 'adm-mon-1', 'surgeries'], surgery)

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/disease-packs')) return Response.json({ evaluatedAt: nowIso, packs: [], subjectId: 'adm-mon-1', subjectKind: 'inpatient' })
      if (url.endsWith('/drg/simulation')) return Response.json({ error: { code: 'DRG_RULES_NOT_CONFIGURED', message: '未配置' } }, { status: 409 })
      return Response.json({})
    }))

    function Harness() {
      const write = useInpatientWriteIntent(doctorSession, async () => undefined)
      return (
        <InpatientPatientWorkspace
          admission={admission}
          admissions={[admission]}
          allowTransfers={false}
          catalog={catalog}
          initialStage="monitoring"
          locale="zh-CN"
          session={doctorSession}
          write={write}
        />
      )
    }

    render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>)

    // 支持由病区看板指定 initialStage="monitoring" 直达「照料与监测」页签
    const monitoringTab = await screen.findByRole('tab', { name: /照料与监测/, selected: true })
    expect(monitoringTab).toBeDefined()

    // 头部监测胶囊仅展示异常预警，隐藏常规护理级别、低风险 MEWS 与正常 24h 净平衡
    const anchor = screen.getByRole('region', { name: '每日照料与监测摘要锚点' })
    expect(anchor.textContent).not.toContain('一级护理')
    expect(anchor.textContent).not.toContain('MEWS 1')
    expect(anchor.textContent).not.toContain('24h 净平衡 +250 mL')
    expect(anchor.textContent).toContain('心率偏缓 51 次/分')
    expect(anchor.textContent).toContain('1 条护理交班提请医生关注')
  })

  it('头部监测胶囊仅在特级护理、非低风险 MEWS、异常 24h 净平衡或存在预警时展示，全正常时完全隐藏', () => {
    const base = makeMonitoringBundle()
    const abnormalBundle: InpatientMonitoringBundle = {
      ...base,
      summary: {
        ...base.summary,
        currentNursingLevel: 'special',
        latestMews: {
          ...base.summary.latestMews!,
          riskLevel: 'medium',
          total: 4,
        },
        todayFluidBalance: {
          ...base.summary.todayFluidBalance!,
          balanceAlert: 'positive-overload',
          netBalanceMl: 1570,
          oliguriaAlert: true,
        },
        watchFlags: [
          { code: 'mews-medium', labelEn: 'MEWS 4', labelZh: 'MEWS 4 分（中度预警）', severity: 'warning' },
          { code: 'fluid-positive-overload', labelEn: 'Fluid net +1570 mL', labelZh: '24h 明显正平衡 +1570 mL', severity: 'warning' },
          { code: 'spo2-warning', labelEn: 'SpO2 watch 91%', labelZh: '血氧关注 91%', severity: 'warning' },
        ],
      },
    }
    const { rerender } = render(
      <InpatientMonitoringHeaderAnchor
        bundle={abnormalBundle}
        locale="zh-CN"
        onOpenMonitoring={() => undefined}
      />,
    )
    const anchor = screen.getByRole('region', { name: '每日照料与监测摘要锚点' })
    expect(anchor.textContent).toContain('特级护理')
    expect(anchor.textContent).toContain('MEWS 4 · 中度预警')
    expect(anchor.textContent).toContain('24h 净平衡 +1570 mL')
    expect(anchor.textContent).toContain('血氧关注 91%')
    expect(anchor.textContent).not.toContain('MEWS 4 分')
    expect(anchor.textContent).not.toContain('24h 明显正平衡')

    const normalBundle: InpatientMonitoringBundle = {
      ...base,
      summary: {
        ...base.summary,
        currentNursingLevel: 'level-2',
        latestMews: {
          ...base.summary.latestMews!,
          riskLevel: 'low',
          total: 0,
        },
        todayFluidBalance: {
          ...base.summary.todayFluidBalance!,
          balanceAlert: 'none',
          netBalanceMl: 100,
          oliguriaAlert: false,
        },
        watchFlags: [],
      },
    }
    rerender(
      <InpatientMonitoringHeaderAnchor
        bundle={normalBundle}
        locale="zh-CN"
        onOpenMonitoring={() => undefined}
      />,
    )
    expect(screen.queryByRole('region', { name: '每日照料与监测摘要锚点' })).toBeNull()
  })

  it('支持 SVG 趋势图/分班表格切换、按住院日筛选、只读态隐藏录入以及打开体征弹窗实时预览 MEWS', async () => {
    const user = userEvent.setup()
    const bundle = makeMonitoringBundle()
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })

    function InteractiveHarness({ currentBundle }: { currentBundle: InpatientMonitoringBundle }) {
      const write = useInpatientWriteIntent(doctorSession, async () => undefined)
      return (
        <InpatientMonitoring
          bundle={currentBundle}
          error={null}
          isPending={false}
          locale="zh-CN"
          onRetry={() => undefined}
          session={doctorSession}
          write={write}
        />
      )
    }

    const { rerender } = render(
      <QueryClientProvider client={client}><InteractiveHarness currentBundle={bundle} /></QueryClientProvider>,
    )

    // 验证懒加载趋势图与核心卡片
    expect(await screen.findByRole('img', { name: /住院生命体征趋势图/ })).toBeDefined()
    expect(screen.getAllByText(/右桡动脉穿刺处/).length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText(/提请医生关注/).length).toBeGreaterThanOrEqual(1)

    // 切换至分班表格视图
    await user.click(screen.getByRole('button', { name: '分班表格' }))
    expect(screen.getByRole('table')).toBeDefined()
    expect(screen.getAllByText(/132\/78/).length).toBeGreaterThanOrEqual(1)

    // 打开录体征弹窗并检验实时 MEWS 预览
    await user.click(screen.getByRole('button', { name: '录体征' }))
    expect(await screen.findByText('录入住院生命体征')).toBeDefined()
    expect(screen.getByText(/实时 MEWS 预览/)).toBeDefined()
    await user.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByText('录入住院生命体征')).toBeNull())

    // 只读态隐藏写按钮
    rerender(
      <QueryClientProvider client={client}>
        <InteractiveHarness currentBundle={makeMonitoringBundle({ readOnly: true })} />
      </QueryClientProvider>,
    )
    expect(screen.queryByRole('button', { name: '录体征' })).toBeNull()
    expect(screen.getByText(/只读查阅/)).toBeDefined()
  })

  it('支持标准三测单 6 时段切换、MEWS 五维拆解、防重叠事件/MAR 泳道及一键 SBAR 查房回应 (#1033)', async () => {
    const user = userEvent.setup()
    const bundle = makeMonitoringBundle()
    const clinical = inpatientFullClinicalSchema.parse({
      admissionId: 'adm-mon-1',
      charges: [],
      chargesFen: 0,
      diagnosis: { entries: [], revision: 0 },
      dispenses: [],
      encounterVersion: '3',
      executions: [{
        id: 'exec-1',
        orderId: 'ord-med-1',
        scheduledFor: '2026-08-24T08:00:00+08:00',
        status: 'completed',
        version: 1,
      }],
      orders: [{
        admissionId: 'adm-mon-1',
        catalogItemId: 'med-aspirin',
        catalogVersion: 1,
        display: '阿司匹林肠溶片',
        doseQuantity: 100,
        doseText: '100 mg',
        duration: 'long',
        frequencyCode: 'QD',
        id: 'ord-med-1',
        kind: 'medication',
        organizationId: 'org-1',
        requestVersion: '1',
        routeCode: 'PO',
        signedAt: '2026-08-23T13:00:00+08:00',
        signedBy: 'doctor-1',
        state: 'verified',
        unit: 'mg',
        version: 1,
      }],
    })
    const mutateSpy = vi.fn()
    const fakeWrite = {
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
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })

    render(
      <QueryClientProvider client={client}>
        <InpatientMonitoring
          bundle={bundle}
          clinical={clinical}
          error={null}
          isPending={false}
          locale="zh-CN"
          onRetry={() => undefined}
          session={doctorSession}
          write={fakeWrite}
        />
      </QueryClientProvider>,
    )

    // MEWS 5-axis breakdown renders all 5 dimensions (lazy-loaded chart module)
    const breakdown = await screen.findByTestId('mews-breakdown-grid')
    expect(breakdown.textContent).toContain('收缩压')
    expect(breakdown.textContent).toContain('心率')
    expect(breakdown.textContent).toContain('呼吸')
    expect(breakdown.textContent).toContain('体温')
    expect(breakdown.textContent).toContain('意识')

    // Staggered clinical events + MAR swimlane displays procedure and completed MAR execution
    const swimlane = await screen.findByTestId('inpatient-monitoring-swimlane')
    expect(swimlane.textContent).toContain('实施：冠状动脉造影')
    expect(swimlane.textContent).toContain('阿司匹林肠溶片')

    // Switch to Standard 6-slot Three-Test Sheet (标准三测单)
    await user.click(screen.getByRole('button', { name: '标准三测单' }))
    const threeTest = await screen.findByTestId('inpatient-three-test-sheet')
    expect(threeTest.textContent).toContain('标准 6 时点')
    expect(threeTest.textContent).toContain('06')
    expect(threeTest.textContent).toContain('10')
    expect(threeTest.textContent).toContain('14')
    expect(threeTest.textContent).toContain('22')
    expect(threeTest.textContent).toContain('132/78')

    // 1-click SBAR doctor round acknowledgement button triggers real inpatient.daily-care.record command
    await user.click(screen.getByTestId('sbar-quick-ack-btn'))
    expect(mutateSpy).toHaveBeenCalledTimes(1)
    const callArg = mutateSpy.mock.calls[0]?.[0] as { operation: string; input: { entryKind: string; admissionId: string } }
    expect(callArg.operation).toBe('inpatient.daily-care.record')
    expect(callArg.input.entryKind).toBe('doctor-round')
    expect(callArg.input.admissionId).toBe('adm-mon-1')
  })

  it('病区床位全景监护板展示 4 床分布、风险筛选与直达监护/手术决策 (#1032)', async () => {
    const user = userEvent.setup()
    const onSelectAdmission = vi.fn()
    const bed2FirstMews = calculateInpatientMews({ consciousness: 'alert', pulseBpm: 92, respirationBpm: 20, systolicMmHg: 152, temperatureC: 36.8 })
    const bed2LatestMews = calculateInpatientMews({ consciousness: 'alert', pulseBpm: 112, respirationBpm: 24, systolicMmHg: 162, temperatureC: 37.3 })
    const bed1LatestMews = calculateInpatientMews({ consciousness: 'alert', pulseBpm: 51, respirationBpm: 17, systolicMmHg: 132, temperatureC: 36.6 })
    const overview = inpatientWardMonitoringOverviewSchema.parse({
      beds: [
        {
          admissionId: 'adm-2',
          admissionStatus: 'admitted',
          admittedAt: '2026-08-23T08:00:00+08:00',
          bedId: 'bed-2',
          bedName: '2床',
          currentNursingLevel: 'special',
          diagnosisCount: 2,
          firstVital: {
            bloodPressure: { diastolicMmHg: 90, systolicMmHg: 152 },
            businessDay: '2026-08-23',
            consciousness: 'alert',
            mews: bed2FirstMews,
            observationId: 'obs-b2-1',
            observationVersion: '1',
            oxygenSaturationPct: 95,
            oxygenSupport: 'room-air',
            provenanceId: 'prov-b2-1',
            pulseBpm: 92,
            recordedAt: '2026-08-23T10:00:00+08:00',
            recordedBy: 'nurse-1',
            respirationBpm: 20,
            revision: 1,
            temperatureC: 36.8,
          },
          hasStandbyPciDecision: false,
          inpatientNumber: 'ZY-2026-002',
          latestCareEntry: null,
          latestGlucose: null,
          latestMews: bed2LatestMews,
          latestVital: {
            bloodPressure: { diastolicMmHg: 96, systolicMmHg: 162 },
            businessDay: '2026-08-24',
            consciousness: 'alert',
            mews: bed2LatestMews,
            observationId: 'obs-b2-2',
            observationVersion: '1',
            oxygenSaturationPct: 92,
            oxygenSupport: 'nasal-cannula',
            provenanceId: 'prov-b2-2',
            pulseBpm: 112,
            recordedAt: nowIso,
            recordedBy: 'nurse-1',
            respirationBpm: 24,
            revision: 2,
            temperatureC: 37.3,
          },
          occupied: true,
          patientBirthDate: '1954-02-14',
          patientGender: 'male',
          patientId: 'pat-2',
          patientName: '赵德明',
          pendingInvestigationCount: 1,
          pendingSurgeryCount: 0,
          primaryDiagnosisDisplay: '冠心病合并心衰及CKD 3b期',
          recentVitals: [
            { mewsTotal: 2, oxygenSaturationPct: 95, pulseBpm: 92, recordedAt: '2026-08-23T10:00:00+08:00', systolicMmHg: 152, temperatureC: 36.8 },
            { mewsTotal: 4, oxygenSaturationPct: 92, pulseBpm: 112, recordedAt: nowIso, systolicMmHg: 162, temperatureC: 37.3 },
          ],
          riskTier: 'high',
          roomId: 'room-1',
          stayDay: 2,
          todayFluidBalance: {
            balanceAlert: 'positive-overload',
            businessDay: '2026-08-24',
            drainageMl: 0,
            entryCount: 3,
            ivInfusionMl: 1200,
            netBalanceMl: 1150,
            oliguriaAlert: true,
            oralMl: 300,
            totalIntakeMl: 1500,
            totalOutputMl: 350,
            urineMl: 350,
          },
          unacknowledgedEscalationCount: 1,
          unacknowledgedReportCount: 0,
          wardId: 'ward-general',
          wardName: '心内一病区',
          watchFlags: [
            { code: 'mews-high', labelEn: 'MEWS 4', labelZh: 'MEWS 4 高危', severity: 'critical' },
            { code: 'oliguria', labelEn: 'Oliguria', labelZh: '少尿预警 350 mL', severity: 'critical' },
          ],
        },
        {
          admissionId: 'adm-1',
          admissionStatus: 'admitted',
          admittedAt: '2026-08-23T12:00:00+08:00',
          bedId: 'bed-1',
          bedName: '1床',
          currentNursingLevel: 'level-1',
          diagnosisCount: 1,
          firstVital: null,
          hasStandbyPciDecision: true,
          inpatientNumber: 'ZY-2026-001',
          latestCareEntry: null,
          latestGlucose: null,
          latestMews: bed1LatestMews,
          latestVital: {
            bloodPressure: { diastolicMmHg: 78, systolicMmHg: 132 },
            businessDay: '2026-08-24',
            consciousness: 'alert',
            mews: bed1LatestMews,
            observationId: 'obs-b1-1',
            observationVersion: '1',
            oxygenSaturationPct: 98,
            oxygenSupport: 'room-air',
            provenanceId: 'prov-b1-1',
            pulseBpm: 51,
            recordedAt: nowIso,
            recordedBy: 'nurse-1',
            respirationBpm: 17,
            revision: 1,
            temperatureC: 36.6,
          },
          occupied: true,
          patientBirthDate: '1960-05-10',
          patientGender: 'female',
          patientId: 'pat-1',
          patientName: '周秀兰',
          pendingInvestigationCount: 0,
          pendingSurgeryCount: 1,
          primaryDiagnosisDisplay: '不稳定型心绞痛',
          recentVitals: [],
          riskTier: 'medium',
          roomId: 'room-1',
          stayDay: 2,
          todayFluidBalance: null,
          unacknowledgedEscalationCount: 1,
          unacknowledgedReportCount: 0,
          wardId: 'ward-general',
          wardName: '心内一病区',
          watchFlags: [
            { code: 'bradycardia', labelEn: 'Bradycardia 51 bpm', labelZh: '心率偏缓 51 次/分', severity: 'warning' },
          ],
        },
        {
          admissionId: null,
          admissionStatus: null,
          admittedAt: null,
          bedId: 'bed-4',
          bedName: '4床',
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
          roomId: 'room-2',
          stayDay: null,
          todayFluidBalance: null,
          unacknowledgedEscalationCount: 0,
          unacknowledgedReportCount: 0,
          wardId: 'ward-general',
          wardName: '心内一病区',
          watchFlags: [],
        },
      ],
      generatedAt: nowIso,
      summary: {
        emptyBeds: 1,
        escalationCount: 2,
        highRiskCount: 1,
        occupiedBeds: 2,
        pendingDecisionCount: 1,
        totalBeds: 3,
        watchCount: 1,
      },
      wards: [{ id: 'ward-general', name: '心内一病区', organizationId: 'org-1' }],
    })

    render(
      <InpatientWardBoard
        admissions={[]}
        catalog={undefined}
        isPending={false}
        locale="zh-CN"
        onRefresh={() => undefined}
        onSelectAdmission={onSelectAdmission}
        virtualTime={nowIso}
        wardMonitoring={overview}
      />,
    )

    expect(screen.getByText(/心内一病区/)).toBeDefined()
    expect(screen.getByText('赵德明')).toBeDefined()
    expect(screen.getByText('周秀兰')).toBeDefined()
    // Empty bed collapses into the single-line bottom capsule bar instead of wasting a full grid card
    const emptyBar = screen.getByTestId('ward-empty-beds-bar')
    expect(emptyBar.textContent).toContain('空床 1 张')
    expect(emptyBar.textContent).toContain('4床')

    // Search by bed/patient/diagnosis filters instantly
    const searchInput = screen.getByTestId('ward-board-search')
    await user.type(searchInput, '周秀兰')
    expect(screen.getByText('周秀兰')).toBeDefined()
    expect(screen.queryByText('赵德明')).toBeNull()
    await user.clear(searchInput)

    // Switch to Compact electronic ward board & Telemetry Table views
    await user.click(screen.getByRole('button', { name: '紧凑床头卡视图' }))
    expect(screen.getByTestId('ward-board-compact-view')).toBeDefined()
    await user.click(screen.getByRole('button', { name: '监护表格视图' }))
    const tableView = screen.getByTestId('ward-board-table-view')
    expect(tableView.textContent).toContain('赵德明')
    expect(tableView.textContent).toContain('周秀兰')
    await user.click(screen.getByRole('button', { name: '详卡视图' }))

    // Filter to High Risk only
    await user.click(screen.getByRole('button', { name: /高危预警/ }))
    expect(screen.getByText('赵德明')).toBeDefined()
    expect(screen.queryByText('周秀兰')).toBeNull()

    // Filter to Perioperative only and click quick-jump to surgery decision
    await user.click(screen.getByRole('button', { name: /围术期/ }))
    expect(screen.getByText('周秀兰')).toBeDefined()
    expect(screen.queryByText('赵德明')).toBeNull()

    await user.click(screen.getByRole('button', { name: /去手术决策/ }))
    expect(onSelectAdmission).toHaveBeenCalledWith('adm-1', 'surgery')
  })

  it('支持时间窗口翻段、7 日/页跨周三测单、可插拔轨道显隐配置与补录自定义时间 (#1061)', async () => {
    const user = userEvent.setup()
    const days = [
      '2026-08-15',
      '2026-08-16',
      '2026-08-17',
      '2026-08-18',
      '2026-08-19',
      '2026-08-20',
      '2026-08-21',
      '2026-08-22',
      '2026-08-23',
      '2026-08-24',
    ]
    const vitals = days.map((day, idx) => ({
      bloodPressure: { diastolicMmHg: 78 + (idx % 4), systolicMmHg: 128 + idx * 2 },
      businessDay: day,
      consciousness: 'alert' as const,
      mews: calculateInpatientMews({ consciousness: 'alert', pulseBpm: 72 + idx * 3, respirationBpm: 16 + Math.floor(idx / 3), systolicMmHg: 128 + idx * 2, temperatureC: 36.6 + idx * 0.05 }),
      note: `第 ${idx + 1} 日测`,
      observationId: `obs-d-${idx}`,
      observationVersion: '1',
      oxygenSaturationPct: 98 - Math.floor(idx / 3),
      oxygenSupport: 'room-air' as const,
      painNrs: idx % 5,
      provenanceId: `prov-d-${idx}`,
      pulseBpm: 72 + idx * 3,
      recordedAt: `${day}T10:00:00+08:00`,
      recordedBy: 'nurse-1',
      recordedByDisplay: '病区护士',
      respirationBpm: 16 + Math.floor(idx / 3),
      revision: idx + 1,
      shiftCode: 'day' as const,
      temperatureC: Number((36.6 + idx * 0.05).toFixed(1)),
    }))
    const multiDayBundle = makeMonitoringBundle({
      businessDays: days,
      vitalSignsHistory: vitals,
      vitalSignsRevision: vitals.length,
    })

    const investigations = inpatientInvestigationsSchema.parse({
      admissionId: 'adm-mon-1',
      imagingRequests: [],
      laboratoryRequests: [
        {
          catalogItemId: 'lab-cr',
          id: 'lab-req-1',
          indicationCode: 'clinical-evaluation',
          report: {
            conclusion: '肌酐升高',
            diagnosticReportId: 'dr-1',
            diagnosticReportVersion: '1',
            issuedAt: '2026-08-23T09:00:00+08:00',
            results: [{
              code: '2160-0',
              display: '血清肌酐',
              interpretation: 'high',
              observationId: 'obs-lab-1',
              referenceRange: { high: 106, low: 57, text: '57–106' },
              unit: { code: 'umol/L', display: 'μmol/L', system: 'http://unitsofmeasure.org' },
              value: 162,
            }],
            revisionNumber: 1,
            specimenId: 'spec-1',
            status: 'final',
          },
          serviceRequestId: 'sr-lab-1',
          serviceRequestVersion: '1',
          status: 'reported',
          taskId: 'task-lab-1',
          taskVersion: '1',
          version: 1,
        },
        {
          catalogItemId: 'lab-cr',
          id: 'lab-req-2',
          indicationCode: 'clinical-evaluation',
          report: {
            conclusion: '肌酐复查仍升高',
            diagnosticReportId: 'dr-2',
            diagnosticReportVersion: '1',
            issuedAt: '2026-08-24T09:00:00+08:00',
            results: [{
              code: '2160-0',
              display: '血清肌酐',
              interpretation: 'high',
              observationId: 'obs-lab-2',
              referenceRange: { high: 106, low: 57, text: '57–106' },
              unit: { code: 'umol/L', display: 'μmol/L', system: 'http://unitsofmeasure.org' },
              value: 175,
            }],
            revisionNumber: 1,
            specimenId: 'spec-2',
            status: 'final',
          },
          serviceRequestId: 'sr-lab-2',
          serviceRequestVersion: '1',
          status: 'reported',
          taskId: 'task-lab-2',
          taskVersion: '1',
          version: 1,
        },
      ],
      sent: [],
    })

    const mutateSpy = vi.fn()
    const fakeWrite = {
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
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })

    render(
      <QueryClientProvider client={client}>
        <InpatientMonitoring
          bundle={multiDayBundle}
          error={null}
          investigations={investigations}
          isPending={false}
          locale="zh-CN"
          onRetry={() => undefined}
          session={doctorSession}
          virtualTime={nowIso}
          write={fakeWrite}
        />
      </QueryClientProvider>,
    )

    // 1. 复用 @clinmesh/ui DateRangePickerField：默认近 7 天（7 / 7），打开日历预设可切「近 3 天」「全部住院日」
    expect((await screen.findByTestId('vital-point-indicator')).textContent).toContain('7 / 7')
    await user.click(screen.getByRole('button', { name: '打开监测日期日历' }))
    await user.click(await screen.findByRole('button', { name: '近 3 天' }))
    expect(screen.getByTestId('vital-point-indicator').textContent).toContain('3 / 3')
    await user.click(screen.getByRole('button', { name: '打开监测日期日历' }))
    await user.click(await screen.findByRole('button', { name: '全部住院日' }))
    expect(screen.getByTestId('vital-point-indicator').textContent).toContain('10 / 10')

    // 2. 声明式扩展轨道在有数据时自动呈现（NRS / 出入量 / 血糖 / 关键检验），且可通过「轨道显示」开关与恢复默认
    expect(screen.getByTestId('monitoring-track-pain-nrs')).toBeDefined()
    expect(screen.getByTestId('monitoring-track-fluid-io')).toBeDefined()
    expect(screen.getByTestId('monitoring-track-poct-glucose')).toBeDefined()
    expect(screen.getByTestId('monitoring-track-key-labs')).toBeDefined()

    await user.click(screen.getByTestId('monitoring-tracks-toggle'))
    const painCheckbox = await screen.findByRole('checkbox', { name: '疼痛评分趋势 (NRS)' })
    await user.click(painCheckbox)
    expect(screen.queryByTestId('monitoring-track-pain-nrs')).toBeNull()
    await user.click(screen.getByTestId('monitoring-tracks-reset'))
    expect(screen.getByTestId('monitoring-track-pain-nrs')).toBeDefined()

    // 3. 标准三测单支持 7 日/页跨周翻页与清洁打印隔离（10 天分 2 周：第 2 周 08-22 ~ 08-24，点上一周看第 1 周 08-15 ~ 08-21）
    await user.click(screen.getByRole('button', { name: '标准三测单' }))
    const sheet = await screen.findByTestId('inpatient-three-test-sheet')
    expect(sheet.getAttribute('data-three-test-sheet')).toBe('printable')
    expect(screen.getByTestId('three-test-week-label').textContent).toContain('第 2 / 2 周')
    await user.click(screen.getByTestId('three-test-prev-week'))
    expect(screen.getByTestId('three-test-week-label').textContent).toContain('第 1 / 2 周')
    expect(sheet.textContent).toContain('2026-08-15')
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => undefined)
    await user.click(screen.getByRole('button', { name: '打印三测单' }))
    expect(printSpy).toHaveBeenCalledTimes(1)
    printSpy.mockRestore()

    // 4. 录体征弹窗复用 DatePickerField + 时刻输入，修改补录日期与时刻后携带 +08:00 ISO measuredAt 提交
    await user.click(screen.getByRole('button', { name: '录体征' }))
    const dateInput = await screen.findByLabelText('记录日期')
    await user.clear(dateInput)
    await user.type(dateInput, '2026/08/22{Enter}')
    const clockInput = screen.getByLabelText('记录时刻')
    fireEvent.change(clockInput, { target: { value: '08:30' } })
    await user.click(screen.getByRole('button', { name: '保存生命体征' }))
    expect(mutateSpy).toHaveBeenCalledTimes(1)
    const vitalCall = mutateSpy.mock.calls[0]?.[0] as { operation: string; input: { measuredAt?: string } }
    expect(vitalCall.operation).toBe('inpatient.vital-signs.record')
    expect(vitalCall.input.measuredAt).toBe('2026-08-22T08:30:00+08:00')
  })

  it('无专科扩展数据时扩展轨道自动隐藏，保持主监护区零空框干扰 (#1061)', async () => {
    const bareVitals = makeMonitoringBundle().vitalSignsHistory.map(({ painNrs: _unused, ...rest }) => rest)
    const bareBundle = makeMonitoringBundle({
      dailyFluidBalances: [],
      fluidEntries: [],
      glucoseReadings: [],
      vitalSignsHistory: bareVitals,
    })
    const fakeWrite = {
      blocked: false,
      mutation: { error: null, isError: false, isPending: false, isSuccess: false, mutate: vi.fn(), reset: vi.fn(), submittedAt: 0 },
      pending: null,
      storageFailure: null,
    } as unknown as ReturnType<typeof useInpatientWriteIntent>
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })

    render(
      <QueryClientProvider client={client}>
        <InpatientMonitoring
          bundle={bareBundle}
          error={null}
          isPending={false}
          locale="zh-CN"
          onRetry={() => undefined}
          session={doctorSession}
          virtualTime={nowIso}
          write={fakeWrite}
        />
      </QueryClientProvider>,
    )

    expect(await screen.findByTestId('monitoring-track-vitals-core')).toBeDefined()
    expect(screen.queryByTestId('monitoring-track-pain-nrs')).toBeNull()
    expect(screen.queryByTestId('monitoring-track-fluid-io')).toBeNull()
    expect(screen.queryByTestId('monitoring-track-poct-glucose')).toBeNull()
    expect(screen.queryByTestId('monitoring-track-key-labs')).toBeNull()
  })

  it('左侧住院患者队列支持 5 种排序维度、正倒序翻转与 localStorage 持久化 (#1032)', async () => {
    const user = userEvent.setup()
    const makeAdmission = (id: string, name: string, bedId: string | undefined, admittedAt: string, status: 'admitted' | 'registered' = 'admitted') =>
      inpatientAdmissionSchema.parse({
        admissionRoute: 'direct',
        ...(status === 'admitted' ? { admittedAt } : {}),
        ...(bedId ? { bedId } : {}),
        chargesFen: 1000,
        depositFen: 10000,
        financialStatus: 'open',
        id,
        inpatientNumber: `ZY-${id}`,
        organizationId: 'org-1',
        outstandingFen: 0,
        patientId: `pat-${id}`,
        patientName: name,
        recordStatus: 'open',
        registeredAt: admittedAt,
        status,
        versionId: '1',
        wardId: 'ward-general',
      })

    const admissions = [
      makeAdmission('adm-10', '林建国', 'bed-10', '2026-08-21T09:00:00+08:00'),
      makeAdmission('adm-1', '周秀兰', 'bed-1', '2026-08-23T09:00:00+08:00'),
      makeAdmission('adm-2', '赵德明', 'bed-2', '2026-08-22T09:00:00+08:00'),
      makeAdmission('adm-new', '新入院', undefined, '2026-08-24T08:00:00+08:00', 'registered'),
    ]

    const highMews = calculateInpatientMews({ consciousness: 'alert', pulseBpm: 114, respirationBpm: 24, systolicMmHg: 162, temperatureC: 37.4 })
    const midMews = calculateInpatientMews({ consciousness: 'alert', pulseBpm: 51, respirationBpm: 17, systolicMmHg: 132, temperatureC: 36.6 })
    const lowMews = calculateInpatientMews({ consciousness: 'alert', pulseBpm: 68, respirationBpm: 16, systolicMmHg: 122, temperatureC: 36.5 })

    const wardMonitoring = inpatientWardMonitoringOverviewSchema.parse({
      beds: [
        {
          admissionId: 'adm-10',
          admissionStatus: 'admitted',
          admittedAt: '2026-08-21T09:00:00+08:00',
          bedId: 'bed-10',
          bedName: '10床',
          currentNursingLevel: 'level-2',
          diagnosisCount: 1,
          firstVital: null,
          hasStandbyPciDecision: false,
          inpatientNumber: 'ZY-adm-10',
          latestCareEntry: null,
          latestGlucose: null,
          latestMews: lowMews,
          latestVital: null,
          occupied: true,
          patientBirthDate: '1964-01-01',
          patientGender: 'male',
          patientId: 'pat-adm-10',
          patientName: '林建国',
          pendingInvestigationCount: 0,
          pendingSurgeryCount: 0,
          primaryDiagnosisDisplay: '冠心病',
          recentVitals: [],
          riskTier: 'low',
          roomId: 'room-2',
          stayDay: 4,
          todayFluidBalance: null,
          unacknowledgedEscalationCount: 0,
          unacknowledgedReportCount: 0,
          wardId: 'ward-general',
          wardName: '心内一病区',
          watchFlags: [],
        },
        {
          admissionId: 'adm-1',
          admissionStatus: 'admitted',
          admittedAt: '2026-08-23T09:00:00+08:00',
          bedId: 'bed-1',
          bedName: '1床',
          currentNursingLevel: 'level-1',
          diagnosisCount: 1,
          firstVital: null,
          hasStandbyPciDecision: true,
          inpatientNumber: 'ZY-adm-1',
          latestCareEntry: null,
          latestGlucose: null,
          latestMews: midMews,
          latestVital: null,
          occupied: true,
          patientBirthDate: '1966-01-01',
          patientGender: 'female',
          patientId: 'pat-adm-1',
          patientName: '周秀兰',
          pendingInvestigationCount: 0,
          pendingSurgeryCount: 1,
          primaryDiagnosisDisplay: '不稳定型心绞痛',
          recentVitals: [],
          riskTier: 'watch',
          roomId: 'room-1',
          stayDay: 2,
          todayFluidBalance: null,
          unacknowledgedEscalationCount: 1,
          unacknowledgedReportCount: 0,
          wardId: 'ward-general',
          wardName: '心内一病区',
          watchFlags: [],
        },
        {
          admissionId: 'adm-2',
          admissionStatus: 'admitted',
          admittedAt: '2026-08-22T09:00:00+08:00',
          bedId: 'bed-2',
          bedName: '2床',
          currentNursingLevel: 'special',
          diagnosisCount: 1,
          firstVital: null,
          hasStandbyPciDecision: false,
          inpatientNumber: 'ZY-adm-2',
          latestCareEntry: null,
          latestGlucose: null,
          latestMews: highMews,
          latestVital: null,
          occupied: true,
          patientBirthDate: '1958-01-01',
          patientGender: 'male',
          patientId: 'pat-adm-2',
          patientName: '赵德明',
          pendingInvestigationCount: 0,
          pendingSurgeryCount: 0,
          primaryDiagnosisDisplay: '急性冠脉综合征',
          recentVitals: [],
          riskTier: 'high',
          roomId: 'room-1',
          stayDay: 3,
          todayFluidBalance: null,
          unacknowledgedEscalationCount: 1,
          unacknowledgedReportCount: 0,
          wardId: 'ward-general',
          wardName: '心内一病区',
          watchFlags: [],
        },
      ],
      generatedAt: nowIso,
      summary: {
        emptyBeds: 0,
        escalationCount: 2,
        highRiskCount: 1,
        occupiedBeds: 3,
        pendingDecisionCount: 2,
        totalBeds: 3,
        watchCount: 1,
      },
      wards: [{ id: 'ward-general', name: '心内一病区', organizationId: 'org-1' }],
    })

    const readOrder = () =>
      [...document.querySelectorAll('[data-inpatient-queue-items] > li')].map(el => el.getAttribute('data-admission-id'))

    const { unmount } = render(
      <InpatientDoctorPatientList
        admissions={admissions}
        catalog={undefined}
        locale="zh-CN"
        onSelect={() => undefined}
        viewedId=""
        virtualTime={nowIso}
        wardMonitoring={wardMonitoring}
      />,
    )

    // 1. Default: risk priority (high -> watch -> low, unassigned at bottom)
    expect(readOrder()).toEqual(['adm-2', 'adm-1', 'adm-10', 'adm-new'])

    // 2. Switch to "按床号" -> natural numeric order 1床 -> 2床 -> 10床, unassigned stays at bottom
    await user.click(screen.getByTestId('inpatient-queue-sort-select'))
    await user.click(await screen.findByRole('option', { name: '按床号' }))
    expect(readOrder()).toEqual(['adm-1', 'adm-2', 'adm-10', 'adm-new'])

    // Toggle direction -> descending bed order 10床 -> 2床 -> 1床, unassigned STILL at bottom
    await user.click(screen.getByTestId('inpatient-queue-sort-dir'))
    expect(readOrder()).toEqual(['adm-10', 'adm-2', 'adm-1', 'adm-new'])

    // 3. Switch to "待办优先" -> 周秀兰 (PCI+escalation+surgery = 9) > 赵德明 (escalation = 3) > 林建国 (0)
    await user.click(screen.getByTestId('inpatient-queue-sort-select'))
    await user.click(await screen.findByRole('option', { name: '待办优先' }))
    expect(readOrder()).toEqual(['adm-1', 'adm-2', 'adm-10', 'adm-new'])

    // 4. Switch to "护理级别" -> special (赵德明) -> level-1 (周秀兰) -> level-2 (林建国) -> unassigned
    await user.click(screen.getByTestId('inpatient-queue-sort-select'))
    await user.click(await screen.findByRole('option', { name: '护理级别' }))
    expect(readOrder()).toEqual(['adm-2', 'adm-1', 'adm-10', 'adm-new'])

    // 5. Switch to "入院时间" -> newest first (08-24 -> 08-23 -> 08-22 -> 08-21)
    await user.click(screen.getByTestId('inpatient-queue-sort-select'))
    await user.click(await screen.findByRole('option', { name: '入院时间' }))
    expect(readOrder()).toEqual(['adm-new', 'adm-1', 'adm-2', 'adm-10'])

    // 6. Remount restores persisted sort state from localStorage
    unmount()
    render(
      <InpatientDoctorPatientList
        admissions={admissions}
        catalog={undefined}
        locale="zh-CN"
        onSelect={() => undefined}
        viewedId=""
        virtualTime={nowIso}
        wardMonitoring={wardMonitoring}
      />,
    )
    expect(screen.getByTestId('inpatient-queue-sort-select').getAttribute('data-sort-key')).toBe('admitted')
    expect(readOrder()).toEqual(['adm-new', 'adm-1', 'adm-2', 'adm-10'])
  })

  it('出入量支持切换「自然日 00–24 / 护理日 07–07 / 滚动 24h」三种统计口径并实时重算汇总与三班拆解', async () => {
    const user = userEvent.setup()
    const fluidEntries = [
      {
        admissionId: 'adm-mon-1',
        businessDay: '2026-08-23',
        category: 'iv-infusion' as const,
        direction: 'intake' as const,
        id: 'f-prev-evening',
        observationId: 'obs-f1',
        observationVersion: '1',
        provenanceId: 'prov-f1',
        recordedAt: '2026-08-23T18:00:00+08:00',
        recordedBy: 'nurse-1',
        recordedByDisplay: '病区护士',
        recordedByRole: 'ward-nurse' as const,
        shiftCode: 'evening' as const,
        volumeMl: 700,
      },
      {
        admissionId: 'adm-mon-1',
        businessDay: '2026-08-24',
        category: 'oral' as const,
        direction: 'intake' as const,
        id: 'f-night-04',
        observationId: 'obs-f2',
        observationVersion: '1',
        provenanceId: 'prov-f2',
        recordedAt: '2026-08-24T04:00:00+08:00',
        recordedBy: 'nurse-1',
        recordedByDisplay: '病区护士',
        recordedByRole: 'ward-nurse' as const,
        shiftCode: 'night' as const,
        volumeMl: 400,
      },
      {
        admissionId: 'adm-mon-1',
        businessDay: '2026-08-24',
        category: 'iv-infusion' as const,
        direction: 'intake' as const,
        id: 'f-day-09',
        observationId: 'obs-f3',
        observationVersion: '1',
        provenanceId: 'prov-f3',
        recordedAt: '2026-08-24T09:00:00+08:00',
        recordedBy: 'nurse-1',
        recordedByDisplay: '病区护士',
        recordedByRole: 'ward-nurse' as const,
        shiftCode: 'day' as const,
        volumeMl: 900,
      },
      {
        admissionId: 'adm-mon-1',
        businessDay: '2026-08-24',
        category: 'urine' as const,
        direction: 'output' as const,
        id: 'f-day-11',
        observationId: 'obs-f4',
        observationVersion: '1',
        provenanceId: 'prov-f4',
        recordedAt: '2026-08-24T11:30:00+08:00',
        recordedBy: 'nurse-1',
        recordedByDisplay: '病区护士',
        recordedByRole: 'ward-nurse' as const,
        shiftCode: 'day' as const,
        volumeMl: 350,
      },
    ]
    const base = makeMonitoringBundle()
    const customBundle = inpatientMonitoringBundleSchema.parse({
      ...base,
      businessDays: ['2026-08-23', '2026-08-24'],
      dailyFluidBalances: [
        { balanceAlert: 'none', businessDay: '2026-08-23', drainageMl: 0, entryCount: 1, ivInfusionMl: 700, netBalanceMl: 700, oliguriaAlert: false, oralMl: 0, totalIntakeMl: 700, totalOutputMl: 0, urineMl: 0 },
        { balanceAlert: 'none', businessDay: '2026-08-24', drainageMl: 0, entryCount: 3, ivInfusionMl: 900, netBalanceMl: 950, oliguriaAlert: true, oralMl: 400, totalIntakeMl: 1300, totalOutputMl: 350, urineMl: 350 },
      ],
      fluidEntries,
      summary: {
        ...base.summary,
        todayBusinessDay: '2026-08-24',
        todayFluidBalance: { balanceAlert: 'none', businessDay: '2026-08-24', drainageMl: 0, entryCount: 3, ivInfusionMl: 900, netBalanceMl: 950, oliguriaAlert: true, oralMl: 400, totalIntakeMl: 1300, totalOutputMl: 350, urineMl: 350 },
      },
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

    function Harness() {
      const write = useInpatientWriteIntent(doctorSession, async () => undefined)
      return (
        <InpatientMonitoring
          bundle={customBundle}
          error={null}
          isPending={false}
          locale="zh-CN"
          onRetry={() => undefined}
          session={doctorSession}
          virtualTime="2026-08-24T12:00:00+08:00"
          write={write}
        />
      )
    }

    render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>)

    // 1. 默认「自然日 00–24」：08-24 含 04:00 (400) + 09:00 (900) - 11:30 (350) = +950 mL
    const fluidCard = screen.getByTestId('inpatient-fluid-io-card')
    expect(fluidCard.textContent).toContain('08-24')
    expect(fluidCard.textContent).toContain('净 +950 mL')

    // 2. 切至「护理日 07–07」：04:00 归入前一日 08-23（700 + 400 = +1100），08-24 仅含 09:00 - 11:30 = +550 mL
    await user.click(screen.getByRole('button', { name: '护理日 07–07' }))
    expect(screen.getByTestId('fluid-kpi-mode-badge').textContent).toBe('08-24 07–07')
    expect(fluidCard.textContent).toContain('07:00–次日07:00')
    expect(fluidCard.textContent).toContain('净 +1100 mL')
    expect(fluidCard.textContent).toContain('净 +550 mL')

    // 3. 切至「滚动 24h」：覆盖 08-23 12:00 ~ 08-24 12:00，总入 2000 / 总出 350 / 净 +1650，并按三班拆解
    await user.click(screen.getByRole('button', { name: '滚动 24h' }))
    expect(screen.getByTestId('fluid-kpi-mode-badge').textContent).toBe('滚动 24h')
    const rollingPanel = screen.getByTestId('fluid-rolling-24h-panel')
    expect(rollingPanel.textContent).toContain('净平衡 +1650 mL')
    expect(screen.getByTestId('fluid-rolling-shift-day').textContent).toContain('净 +550 mL')
    expect(screen.getByTestId('fluid-rolling-shift-evening').textContent).toContain('净 +700 mL')
    expect(screen.getByTestId('fluid-rolling-shift-night').textContent).toContain('净 +400 mL')
  })
})
