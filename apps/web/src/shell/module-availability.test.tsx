// @vitest-environment jsdom
import type { DoctorCaseDetail, SessionContext } from '@clinmesh/contracts/his'
import { inpatientAdmissionSchema } from '@clinmesh/contracts/inpatient'
import { inpatientFullCatalogSchema } from '@clinmesh/contracts/inpatient-clinical'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory } from '@tanstack/react-router'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AssistantComposer } from '../features/assistant/assistant-composer.tsx'
import { InpatientDrgHeader } from '../features/billing-drg/inpatient-drg-progress.tsx'
import { useInpatientDrgQuery } from '../features/billing-drg/inpatient-drg-query.ts'
import { InpatientDrgReviewPanel } from '../features/billing-drg/inpatient-drg-review.tsx'
import { InpatientDrgPanel } from '../features/billing-drg/inpatient-drg.tsx'
import { InpatientPatientWorkspace } from '../features/inpatient/inpatient-patient-workspace.tsx'
import { ConsultationPageHarness as ConsultationPage } from '../features/outpatient/consultation-page.fixture.tsx'
import { InpatientOrderComposer } from '../features/pharmacy/inpatient-order-composer.tsx'
import { VoiceSettingsCard } from '../features/voice/voice-settings-card.tsx'
import { DEFAULT_VOICE_SETTINGS, writeVoiceSettings } from '../features/voice/voice-settings-storage.ts'
import { useInpatientWriteIntent } from './inpatient-write-intent.ts'
import { resetRuntimeDisabledModules } from './module-availability.ts'
import { WebApp } from './web-app.tsx'
import { getWorkspaceMessages } from './workspace-i18n.ts'

const NOW = '2026-12-08T10:00:00+08:00'

const baseDoctorSession: SessionContext = {
  actor: {
    actorId: 'actor-inpatient-doctor',
    epoch: 'epoch-1',
    locationId: 'ward-general',
    organizationId: 'organization-inpatient-general',
    practitionerId: 'practitioner-inpatient-doctor',
    practitionerRoleId: 'practitioner-role-inpatient-doctor',
    roleCode: 'inpatient-doctor',
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [
    {
      code: 'inpatient-doctor',
      id: 'practitioner-role-inpatient-doctor',
      locationId: 'ward-general',
      organizationId: 'organization-inpatient-general',
      practitionerId: 'practitioner-inpatient-doctor',
      practitionerName: '合成住院医生',
    },
    {
      code: 'medical-insurance',
      id: 'practitioner-role-medical-insurance',
      locationId: 'location-medical-insurance',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-medical-insurance',
      practitionerName: '合成医保办',
    },
    {
      code: 'administrator',
      id: 'practitioner-role-administrator',
      locationId: 'location-administrator',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-administrator',
      practitionerName: '合成管理员',
    },
  ],
  user: {
    email: 'inpatient-doctor@demo.clinmesh.local',
    id: 'user-inpatient-doctor',
    name: '合成住院医生',
  },
}

const sampleAdmission = inpatientAdmissionSchema.parse({
  id: 'admission-w2-6',
  patientId: 'patient-w2-6',
  patientName: '合成可选模块患者',
  patientGender: 'female',
  patientBirthDate: '1970-06-01',
  inpatientNumber: 'ZY-W26',
  admissionRoute: 'direct',
  wardId: 'ward-general',
  bedId: 'bed-general-1',
  organizationId: 'organization-inpatient-general',
  status: 'admitted',
  financialStatus: 'open',
  recordStatus: 'open',
  registeredAt: NOW,
  admittedAt: NOW,
  depositFen: 500_000,
  chargesFen: 120_000,
  versionId: '2',
})

const clients: QueryClient[] = []

function makeQueryClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  clients.push(client)
  return client
}

function moduleDisabledResponse(moduleId: string) {
  return Response.json(
    {
      error: {
        code: 'MODULE_DISABLED',
        message: `Optional module "${moduleId}" is disabled in the active Runtime Assembly Profile`,
      },
    },
    { status: 503 },
  )
}

function installMatchMediaStub() {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
  })))
}

beforeEach(() => {
  resetRuntimeDisabledModules()
  writeVoiceSettings(DEFAULT_VOICE_SETTINGS)
})

afterEach(() => {
  cleanup()
  resetRuntimeDisabledModules()
  writeVoiceSettings(DEFAULT_VOICE_SETTINGS)
  clients.splice(0).forEach(client => client.clear())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('W2-6 前端 503 MODULE_DISABLED 停轮询、语音降级与按模块启用态展示入口', () => {
  it('遇到 503 MODULE_DISABLED 立即停止 DRG 3 秒轮询，不重复报错并隐藏 DRG 头部入口', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false })
    const drgCalls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost')
      if (url.pathname.endsWith('/surgeries')) {
        return Response.json({
          admissionId: sampleAdmission.id,
          encounterVersion: '2',
          virtualTime: NOW,
          requests: [],
          executions: [],
          inProgress: [],
        })
      }
      if (url.pathname.endsWith('/material-reservations')) {
        return Response.json({
          admissionId: sampleAdmission.id,
          encounterVersion: '2',
          reservations: [],
        })
      }
      if (url.pathname.includes('/drg/')) {
        drgCalls.push(url.pathname)
        return moduleDisabledResponse('drg-cn')
      }
      return Response.json({ error: { code: 'NOT_FOUND', message: 'not found' } }, { status: 404 })
    }))

    const client = makeQueryClient()
    // 刻意不预先传入 enabledModules，验证完全靠运行时 503 MODULE_DISABLED 自动识别并停轮询
    function Harness() {
      const query = useInpatientDrgQuery({ admission: sampleAdmission, session: baseDoctorSession, active: true })
      const write = useInpatientWriteIntent(baseDoctorSession, () => client.invalidateQueries({ queryKey: ['inpatient'] }))
      return (
        <div>
          <InpatientDrgHeader
            admission={sampleAdmission}
            locale="zh-CN"
            onOpenDrg={vi.fn()}
            query={query}
            session={baseDoctorSession}
          />
          <InpatientDrgPanel
            admission={sampleAdmission}
            locale="zh-CN"
            query={query}
            session={baseDoctorSession}
            write={write}
          />
          <InpatientDrgReviewPanel
            active
            admission={sampleAdmission}
            locale="zh-CN"
            session={baseDoctorSession}
            write={write}
          />
        </div>
      )
    }

    render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>)

    // 让初始请求与状态更新完成
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })

    const initialDrgCallCount = drgCalls.length
    expect(initialDrgCallCount).toBeGreaterThan(0)
    // DRG 头部按钮已隐藏，DRG 面板显示温和状态提示，无报错 alert
    expect(screen.queryByRole('button', { name: /DRG 费用进度/ })).toBeNull()
    expect(screen.getByRole('status').textContent).toContain('未启用 CHS-DRG')
    expect(screen.queryByRole('alert')).toBeNull()

    // 推进 15 秒（相当于 5 个 3 秒轮询周期）：确认零重复轮询
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
    })
    expect(drgCalls).toHaveLength(initialDrgCallCount)
  })

  it('关闭 drg-cn 时住院工作台隐藏 DRG 页签、零 /drg/* 请求，医嘱编辑器隐藏费用预计入口', async () => {
    const requestedPaths: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost')
      requestedPaths.push(url.pathname)
      if (url.pathname === '/api/his/v1/workspace/clock') {
        return Response.json({
          mode: 'virtual',
          now: NOW,
          revision: 1,
        })
      }
      if (url.pathname.endsWith('/clinical')) {
        return Response.json({
          admissionId: sampleAdmission.id,
          encounterVersion: '2',
          diagnosis: { revision: 1, entries: [] },
          orders: [],
          executions: [],
          charges: [],
          chargesFen: 120_000,
        })
      }
      if (url.pathname.endsWith('/investigations')) {
        return Response.json({
          admissionId: sampleAdmission.id,
          encounterVersion: '2',
          laboratoryRequests: [],
          examinationRequests: [],
          imagingRequests: [],
          sent: [],
        })
      }
      if (url.pathname.endsWith('/surgeries')) {
        return Response.json({
          admissionId: sampleAdmission.id,
          encounterVersion: '2',
          virtualTime: NOW,
          requests: [],
          executions: [],
          inProgress: [],
        })
      }
      if (url.pathname.endsWith('/transfers')) {
        return Response.json({
          admissionId: sampleAdmission.id,
          encounterVersion: '2',
          transfers: [],
        })
      }
      if (url.pathname.endsWith('/clinical-catalog')) {
        return Response.json(inpatientFullCatalogSchema.parse({ diagnoses: [], medications: [], services: [] }))
      }
      if (url.pathname.includes('/disease-packs')) {
        return Response.json({ items: [] })
      }
      if (url.pathname.includes('/clinical-prompt-cards')) {
        return Response.json({ cards: [], dismissedCardIds: [] })
      }
      return Response.json({ error: { code: 'NOT_FOUND', message: url.pathname } }, { status: 404 })
    }))

    const noDrgSession: SessionContext = {
      ...baseDoctorSession,
      enabledModules: [
        'identity',
        'hospital-catalog',
        'data-governance',
        'clinical-evidence',
        'cds',
        'diagnostics',
        'pharmacy',
        'billing',
        'outpatient',
        'inpatient',
        'case-simulation',
        'agent-runtime',
      ],
    }

    const client = makeQueryClient()
    function WorkspaceHarness() {
      const write = useInpatientWriteIntent(noDrgSession, () => client.invalidateQueries({ queryKey: ['inpatient'] }))
      return (
        <>
          <InpatientPatientWorkspace
            admission={sampleAdmission}
            admissions={[sampleAdmission]}
            allowTransfers
            catalog={{
              wards: [{ id: 'ward-general', name: '心内科病区', organizationId: 'organization-inpatient-general' }],
              beds: [{ id: 'bed-general-1', wardId: 'ward-general', roomId: 'room-general-1', name: '101室1床', dailyPriceFen: 5_000, admissionId: sampleAdmission.id }],
            }}
            locale="zh-CN"
            session={noDrgSession}
            write={write}
          />
          <InpatientOrderComposer
            active
            admission={sampleAdmission}
            catalogError={null}
            diagnosed
            loading={false}
            locale="zh-CN"
            medications={[]}
            onOpenChange={vi.fn()}
            onReload={vi.fn()}
            open
            services={[]}
            session={noDrgSession}
            surgeries={[]}
            write={write}
          />
        </>
      )
    }

    render(<QueryClientProvider client={client}><WorkspaceHarness /></QueryClientProvider>)

    // 患者页头直接展示性别与年龄，不请求 /fhir/R5/*，也不请求任何 /drg/*
    expect(await screen.findByText('合成可选模块患者')).toBeTruthy()
    expect(await screen.findByText(/女 · 56 岁/)).toBeTruthy()
    expect(requestedPaths.some(path => path.startsWith('/fhir/R5/'))).toBe(false)
    expect(requestedPaths.some(path => path.includes('/drg/'))).toBe(false)
    // DRG 页签与费用预计入口均已隐藏
    expect(screen.queryByRole('tab', { name: /DRG/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '费用预计' })).toBeNull()
  })

  it('关闭 voice 且浏览器残留历史语音密钥时正确降级：隐藏语音设置、问诊语音栏与助手听写按钮，零报错', async () => {
    // 模拟浏览器残留历史语音密钥（升级前旧版本写入 localStorage 的明文 apiKey）
    window.localStorage.setItem(
      'clinmesh.voice-settings:v1',
      JSON.stringify({
        ...DEFAULT_VOICE_SETTINGS,
        apiKey: 'sk-legacy-stale-voice-key',
        workspace: 'ws-legacy',
        autoSpeakPatient: true,
      }),
    )

    const voiceCalls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost')
      if (url.pathname.startsWith('/api/voice/')) {
        voiceCalls.push(url.pathname)
        return moduleDisabledResponse('voice')
      }
      return Response.json({ error: { code: 'NOT_FOUND', message: url.pathname } }, { status: 404 })
    }))

    const consultation: NonNullable<DoctorCaseDetail['consultation']> = {
      turns: [{
        id: 'turn-1',
        kind: 'text',
        speaker: 'patient',
        messageText: '医生您好，我最近胸闷两天。',
        recordedAt: NOW,
        actorId: null,
        practitionerId: null,
        personaRevision: 1,
        reportReference: null,
        sequence: 1,
        source: 'patient-agent',
      }],
      version: 1,
    }

    const client = makeQueryClient()
    render(
      <QueryClientProvider client={client}>
        <VoiceSettingsCard locale="zh-CN" />
        <ConsultationPage
          action={{ error: null, onAsk: vi.fn(), onRetry: vi.fn(), pending: false }}
          caseId="case-voice-disabled"
          consultation={consultation}
          locale="zh-CN"
          messages={getWorkspaceMessages('zh-CN')}
          patientBirthDate="1975-02-10"
          patientGender="male"
          patientName="合成患者"
          readOnly={false}
        />
        <AssistantComposer
          voiceScopeKey="module-availability-test"
          attachedEntities={[]}
          catalog={undefined}
          catalogFetching={false}
          clinicalEntities={[]}
          contextInspectorOpen={false}
          isRunning={false}
          onAttachEntity={vi.fn()}
          onChange={vi.fn()}
          onClearQuote={vi.fn()}
          onCompact={vi.fn()}
          onExport={vi.fn()}
          onOpenContextInspector={vi.fn()}
          onOpenInstructions={vi.fn()}
          onOpenSideChat={vi.fn()}
          onRecallQueuedInput={vi.fn()}
          onRefreshCatalog={vi.fn()}
          onRemoveEntity={vi.fn()}
          onReset={vi.fn()}
          onSend={vi.fn()}
          onStop={vi.fn()}
          queuedInputs={[]}
          quotedText={null}
          recallPending={false}
          sendPending={false}
          stopPending={false}
          value=""
          zh
        />
      </QueryClientProvider>,
    )

    // 收到 503 MODULE_DISABLED 后所有语音入口均自动隐藏且无报错弹窗
    await waitFor(() => {
      expect(voiceCalls.length).toBeGreaterThan(0)
      expect(screen.queryByTestId('voice-settings-card')).toBeNull()
      expect(screen.queryByRole('toolbar', { name: '问诊语音控制' })).toBeNull()
      expect(screen.queryByTestId('patient-turn-speak-turn-1')).toBeNull()
      expect(screen.queryByTestId('assistant-voice-dictate-btn')).toBeNull()
    })
    expect(screen.queryByRole('alert')).toBeNull()
    // 确认未因残留密钥误发 /api/voice/synthesize 请求
    expect(voiceCalls.every(path => path === '/api/voice/config')).toBe(true)
  })

  it('导航轨、设置页、角色切换器、命令面板与受限路由按当前已启用模块状态展示入口', async () => {
    installMatchMediaStub()
    const slicedSession: SessionContext = {
      ...baseDoctorSession,
      // 关闭 agent-runtime、drg-cn、voice、fhir-interop
      enabledModules: [
        'identity',
        'hospital-catalog',
        'data-governance',
        'clinical-evidence',
        'cds',
        'diagnostics',
        'pharmacy',
        'billing',
        'outpatient',
        'inpatient',
        'case-simulation',
        'lakehouse',
      ],
    }

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost')
      if (url.pathname === '/api/auth/context') return Response.json(slicedSession)
      if (url.pathname === '/api/assembly/v1/modules') {
        return Response.json({ bootedModules: slicedSession.enabledModules ?? [] })
      }
      if (url.pathname === '/api/his/v1/inpatient/admissions') return Response.json({ items: [], total: 0 })
      if (url.pathname === '/api/his/v1/inpatient/catalog') return Response.json({ wards: [], beds: [] })
      if (url.pathname === '/api/his/v1/inpatient/referrals') return Response.json({ items: [] })
      if (url.pathname === '/api/his/v1/workspace/clock') {
        return Response.json({ mode: 'virtual', now: NOW, revision: 1 })
      }
      return Response.json({ error: { code: 'NOT_FOUND', message: url.pathname } }, { status: 404 })
    }))

    const user = userEvent.setup()
    const history = createMemoryHistory({ initialEntries: ['/inpatient'] })
    render(<WebApp history={history} />)

    await screen.findByRole('heading', { level: 1 })

    // 1. 左侧主导航轨隐藏 chat / agents（agent-runtime 已关闭），保留 clinical / research 与左下角用户菜单
    const rail = screen.getByRole('navigation', { name: '应用顶层空间导航' })
    expect(within(rail).getByRole('button', { name: '临床工作台' })).toBeTruthy()
    expect(within(rail).getByRole('button', { name: '临床科研' })).toBeTruthy()
    expect(within(rail).getByRole('button', { name: '用户菜单' })).toBeTruthy()
    expect(within(rail).queryByRole('button', { name: '设置中心' })).toBeNull()
    expect(within(rail).queryByRole('button', { name: '全屏聊天' })).toBeNull()
    expect(within(rail).queryByRole('button', { name: '个人智能体' })).toBeNull()

    // 顶栏不再展示临床助手展开按钮
    expect(screen.queryByRole('button', { name: /临床助手/ })).toBeNull()

    // 2. 用户菜单隐藏医保办岗位（drg-cn 已关闭）及全屏聊天/个人智能体链接
    await user.click(screen.getByRole('button', { name: '用户菜单' }))
    expect(screen.queryByText(/医保办/)).toBeNull()
    expect(screen.queryByText('全屏聊天')).toBeNull()
    expect(screen.queryByText('个人智能体')).toBeNull()
    await user.keyboard('{Escape}')

    // 3. 命令面板隐藏已禁用空间与依赖 agent-runtime 的设置项
    await user.click(within(rail).getByRole('button', { name: '打开命令面板 (Ctrl+K)' }))
    const palette = await screen.findByRole('dialog')
    const search = await within(palette).findByLabelText('搜索命令、空间、主题或设置项')
    expect(document.activeElement).toBe(search)
    expect(within(palette).queryByText('前往全屏聊天页')).toBeNull()
    expect(within(palette).queryByText('前往个人智能体工作台')).toBeNull()
    expect(within(palette).queryByText(/模型 Token 用量/)).toBeNull()
    expect(within(palette).queryByText(/模型连接/)).toBeNull()
    expect(within(palette).getByText('前往临床工作台')).toBeTruthy()
    expect(within(palette).getByText(/代码模块装配/)).toBeTruthy()
    await user.keyboard('{Escape}')

    // 4. 设置页侧边栏按启用态隐藏依赖 agent-runtime 的设置项
    await user.click(within(rail).getByRole('button', { name: '用户菜单' }))
    await user.click(await screen.findByRole('menuitem', { name: '设置' }))
    const settingsNav = await screen.findByRole('navigation', { name: '设置导航' })
    expect(within(settingsNav).getByText('通用')).toBeTruthy()
    expect(within(settingsNav).getByText('模块与数据包')).toBeTruthy()
    expect(within(settingsNav).queryByText('模型用量')).toBeNull()
    expect(within(settingsNav).queryByText('模型与服务商')).toBeNull()
    expect(within(settingsNav).queryByText('协作画布')).toBeNull()

    // 5. 直接访问已关闭模块路由 /chat 呈现降级提示，不崩溃也不触发 503 报错
    await act(async () => {
      history.push('/chat')
    })
    expect(await screen.findByText('所属模块当前未启用')).toBeTruthy()
  })
})
