// @vitest-environment jsdom
import { roleCodeSchema, type SessionContext } from '@clinmesh/contracts/his'
import { CONTRACT_MODULE_IDS } from '@clinmesh/contracts/runtime-assembly'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory } from '@tanstack/react-router'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StaffAccountsSettingsPage } from '../features/settings/index.ts'
import { isAppSectionEnabled, isPathEnabled, isRoleEnabled } from './module-availability.ts'
import {
  isWorkspaceSectionAllowedForRole,
  platformSpaceRoutes,
  resolveRoleHomePath,
  roleSections,
  roleWorkspaceAccess,
  settingsRoutes,
  workspaceRoutes,
} from './routes.ts'
import { WebApp } from './web-app.tsx'

const clients: QueryClient[] = []
const MODULES_WITHOUT_LONGITUDINAL = CONTRACT_MODULE_IDS.filter(id => id !== 'longitudinal-care')

function makeQueryClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  clients.push(client)
  return client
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

function mockWorkspaceFetch(session: SessionContext) {
  const bootedModules = session.enabledModules ?? [...CONTRACT_MODULE_IDS]
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/api/auth/context')) {
      return new Response(JSON.stringify(session), {
        headers: { 'content-type': 'application/json' },
        status: 200,
      })
    }
    if (url.includes('/api/his/v1/system/modules') || url.includes('/api/his/v1/operations')) {
      return new Response(JSON.stringify({ bootedModules, worldMode: session.worldMode ?? 'sandbox' }), {
        headers: { 'content-type': 'application/json' },
        status: 200,
      })
    }
    if (url.includes('/api/his/v1/workspace/clock')) {
      return new Response(JSON.stringify({ mode: 'virtual', now: '2026-06-10T02:00:00.000Z', revision: 1 }), {
        headers: { 'content-type': 'application/json' },
        status: 200,
      })
    }
    if (url.includes('/api/his/v1/longitudinal/work-items')) {
      return new Response(JSON.stringify({ workItems: [] }), {
        headers: { 'content-type': 'application/json' },
        status: 200,
      })
    }
    if (url.includes('/api/his/v1/workspace/events')) {
      return new Response(null, { status: 404 })
    }
    return new Response(JSON.stringify({ items: [], page: 1, pageSize: 20, total: 0 }), {
      headers: { 'content-type': 'application/json' },
      status: 200,
    })
  })
}

describe('followup-nurse W4-24a multi-workspace entry, route guards, and module availability', () => {
  afterEach(async () => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    while (clients.length > 0) {
      clients.pop()?.clear()
    }
    await act(async () => {
      await Promise.resolve()
    })
  })

  it('exposes /care-operations route, multi-workspace allowed sets, and longitudinal-care module gates', () => {
    const allRoutePaths = [
      ...workspaceRoutes.map(route => route.path),
      ...platformSpaceRoutes.map(route => route.path),
      ...settingsRoutes.map(route => route.path),
    ]

    expect(allRoutePaths).toContain('/care-operations')
    expect(roleSections['followup-nurse']).toBe('careOperations')
    expect(resolveRoleHomePath('followup-nurse', 'sandbox')).toBe('/care-operations')
    expect(resolveRoleHomePath('followup-nurse', 'live')).toBe('/care-operations')

    // 默认工作区 + 允许进入工作区集合
    expect(roleWorkspaceAccess['followup-nurse']).toEqual({
      defaultSection: 'careOperations',
      allowedSections: ['careOperations'],
    })
    expect(roleWorkspaceAccess['outpatient-doctor']).toEqual({
      defaultSection: 'consultation',
      allowedSections: ['consultation', 'careOperations'],
    })

    // longitudinal-care 启用时放行随访护士与门诊医生跨工作区查看
    expect(isRoleEnabled('followup-nurse', CONTRACT_MODULE_IDS)).toBe(true)
    expect(isAppSectionEnabled('careOperations', CONTRACT_MODULE_IDS)).toBe(true)
    expect(isPathEnabled('/care-operations', CONTRACT_MODULE_IDS)).toBe(true)
    expect(isWorkspaceSectionAllowedForRole('followup-nurse', 'careOperations', CONTRACT_MODULE_IDS)).toBe(true)
    expect(isWorkspaceSectionAllowedForRole('followup-nurse', 'consultation', CONTRACT_MODULE_IDS)).toBe(false)
    expect(isWorkspaceSectionAllowedForRole('followup-nurse', 'inpatient', CONTRACT_MODULE_IDS)).toBe(false)
    expect(isWorkspaceSectionAllowedForRole('outpatient-doctor', 'consultation', CONTRACT_MODULE_IDS)).toBe(true)
    expect(isWorkspaceSectionAllowedForRole('outpatient-doctor', 'careOperations', CONTRACT_MODULE_IDS)).toBe(true)

    // longitudinal-care 关闭（如 P-01）时自动隐藏/拦截随访入口
    expect(isRoleEnabled('followup-nurse', MODULES_WITHOUT_LONGITUDINAL)).toBe(false)
    expect(isAppSectionEnabled('careOperations', MODULES_WITHOUT_LONGITUDINAL)).toBe(false)
    expect(isPathEnabled('/care-operations', MODULES_WITHOUT_LONGITUDINAL)).toBe(false)
    expect(isWorkspaceSectionAllowedForRole('followup-nurse', 'careOperations', MODULES_WITHOUT_LONGITUDINAL)).toBe(false)
    expect(isWorkspaceSectionAllowedForRole('outpatient-doctor', 'careOperations', MODULES_WITHOUT_LONGITUDINAL)).toBe(false)
    expect(isRoleEnabled('outpatient-doctor', MODULES_WITHOUT_LONGITUDINAL)).toBe(true)
  })

  it('redirects followup-nurse from /consultation and /inpatient back to /care-operations, and blocks /care-operations when longitudinal-care is disabled', async () => {
    installMatchMediaStub()
    const followupSession: SessionContext = {
      actor: {
        actorId: 'actor-followup-nurse',
        epoch: 'epoch-1',
        locationId: 'location-followup-nurse',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-followup-nurse',
        practitionerRoleId: 'practitioner-role-followup-nurse',
        roleCode: 'followup-nurse',
        scenarioRunId: 'run-1',
        workspaceId: 'workspace-demo',
      },
      availableRoles: [
        {
          code: 'followup-nurse',
          id: 'practitioner-role-followup-nurse',
          locationId: 'location-followup-nurse',
          organizationId: 'organization-clinmesh',
          practitionerId: 'practitioner-followup-nurse',
          practitionerName: '合成随访护士',
        },
      ],
      enabledModules: [...CONTRACT_MODULE_IDS],
      user: {
        email: 'followup@demo.clinmesh.local',
        id: 'user-followup-nurse',
        name: '合成随访护士',
      },
      worldMode: 'sandbox',
    }

    mockWorkspaceFetch(followupSession)
    const history = createMemoryHistory({ initialEntries: ['/consultation'] })
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <WebApp history={history} />
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(history.location.pathname).toBe('/care-operations')
    })
    expect(await screen.findByRole('heading', { level: 1, name: '随访运营台' })).toBeTruthy()

    cleanup()
    vi.restoreAllMocks()

    // 尝试访问 /inpatient 同样回落至 /care-operations
    mockWorkspaceFetch(followupSession)
    const inpatientHistory = createMemoryHistory({ initialEntries: ['/inpatient'] })
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <WebApp history={inpatientHistory} />
      </QueryClientProvider>,
    )
    await waitFor(() => {
      expect(inpatientHistory.location.pathname).toBe('/care-operations')
    })

    cleanup()
    vi.restoreAllMocks()

    // P-01 关闭 longitudinal-care 时进入 /care-operations 拦截展示模块未启用提示
    mockWorkspaceFetch({ ...followupSession, enabledModules: MODULES_WITHOUT_LONGITUDINAL })
    const p01History = createMemoryHistory({ initialEntries: ['/care-operations'] })
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <WebApp history={p01History} />
      </QueryClientProvider>,
    )
    expect(await screen.findByText('所属模块当前未启用')).toBeTruthy()
  })

  it('allows outpatient-doctor to view /care-operations read-only and return to /consultation, and hides followup entry when longitudinal-care is disabled', async () => {
    installMatchMediaStub()
    const multiRoleSession: SessionContext = {
      actor: {
        actorId: 'actor-doc-multi',
        epoch: 'epoch-1',
        locationId: 'location-outpatient-doctor',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-doc-multi',
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        roleCode: 'outpatient-doctor',
        scenarioRunId: 'run-1',
        workspaceId: 'workspace-demo',
      },
      availableRoles: [
        {
          code: 'outpatient-doctor',
          id: 'practitioner-role-outpatient-doctor',
          locationId: 'location-outpatient-doctor',
          locationName: '门诊诊室',
          organizationId: 'organization-clinmesh',
          practitionerId: 'practitioner-doc-multi',
          practitionerName: '张医生',
        },
        {
          code: 'followup-nurse',
          id: 'practitioner-role-followup-nurse',
          locationId: 'location-followup-nurse',
          locationName: '随访工作区',
          organizationId: 'organization-clinmesh',
          practitionerId: 'practitioner-doc-multi',
          practitionerName: '张随访',
        },
      ],
      enabledModules: [...CONTRACT_MODULE_IDS],
      user: {
        email: 'doctor@demo.clinmesh.local',
        id: 'user-doc-multi',
        name: '张医生',
      },
      worldMode: 'sandbox',
    }

    mockWorkspaceFetch(multiRoleSession)
    const user = userEvent.setup()
    const history = createMemoryHistory({ initialEntries: ['/care-operations'] })
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <WebApp history={history} />
      </QueryClientProvider>,
    )

    // 门诊医生停留在 /care-operations 且不被强跳
    expect(await screen.findByRole('heading', { level: 1, name: '随访运营台' })).toBeTruthy()
    expect(history.location.pathname).toBe('/care-operations')
    expect(await screen.findByText('只读查看')).toBeTruthy()

    // 岗位切换器与菜单显示随访护士与随访运营台入口
    await user.click(await screen.findByRole('button', { name: '用户菜单' }))
    await waitFor(() => {
      expect(screen.getByRole('menuitemradio', { name: /随访护士 · 张随访/ })).toBeTruthy()
      expect(screen.getByRole('menuitem', { name: '随访运营台' })).toBeTruthy()
    })
    await user.keyboard('{Escape}')

    // 点击“返回接诊台”返回 /consultation
    await user.click(await screen.findByRole('button', { name: '返回接诊台' }))
    await waitFor(() => {
      expect(history.location.pathname).toBe('/consultation')
    })

    cleanup()
    vi.restoreAllMocks()

    // longitudinal-care 关闭时，门诊医生进入 /care-operations 自动回落 /consultation，且菜单隐藏随访护士与随访运营台
    mockWorkspaceFetch({ ...multiRoleSession, enabledModules: MODULES_WITHOUT_LONGITUDINAL })
    const p01History = createMemoryHistory({ initialEntries: ['/care-operations'] })
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <WebApp history={p01History} />
      </QueryClientProvider>,
    )
    await waitFor(() => {
      expect(p01History.location.pathname).toBe('/consultation')
    })
    await user.click(await screen.findByRole('button', { name: '用户菜单' }))
    await waitFor(() => {
      expect(screen.getByRole('menuitemradio', { name: /门诊医生 · 张医生/ })).toBeTruthy()
    })
    expect(screen.queryByRole('menuitemradio', { name: /随访护士|张随访/ })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: '随访运营台' })).toBeNull()
  })

  it('exposes followup-nurse in the staff-account creation role dropdown only when longitudinal-care is enabled', async () => {
    const adminSession: SessionContext = {
      actor: {
        actorId: 'actor-administrator',
        epoch: 'epoch-1',
        locationId: 'location-administration',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-administrator',
        practitionerRoleId: 'practitioner-role-administrator',
        roleCode: 'administrator',
        scenarioRunId: 'run-1',
        workspaceId: 'workspace-demo',
      },
      availableRoles: [
        {
          code: 'administrator',
          id: 'practitioner-role-administrator',
          locationId: 'location-administration',
          organizationId: 'organization-clinmesh',
          practitionerId: 'practitioner-administrator',
          practitionerName: '系统管理员',
        },
      ],
      enabledModules: [...CONTRACT_MODULE_IDS],
      user: {
        email: 'admin@demo.clinmesh.local',
        id: 'user-administrator',
        name: '系统管理员',
      },
      worldMode: 'sandbox',
    }

    const mockStaffFetch = () => vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/his/v1/identity/staff-accounts')) {
        return new Response(JSON.stringify({
          hospitalOrganizationId: 'organization-clinmesh',
          departments: [{ id: 'organization-clinmesh', name: '演示医院', isHospitalRoot: true }],
          wards: [],
          items: [],
        }), { headers: { 'content-type': 'application/json' }, status: 200 })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    mockStaffFetch()
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <StaffAccountsSettingsPage locale="zh-CN" session={adminSession} />
      </QueryClientProvider>,
    )

    await user.click(await screen.findByRole('combobox', { name: '执业岗位 #1' }))
    expect(await screen.findByRole('option', { name: '随访护士' })).toBeTruthy()
    expect(screen.getAllByRole('option')).toHaveLength(roleCodeSchema.options.length)

    cleanup()
    vi.restoreAllMocks()

    // longitudinal-care 关闭时隐藏随访护士选项
    mockStaffFetch()
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <StaffAccountsSettingsPage
          locale="zh-CN"
          session={{ ...adminSession, enabledModules: MODULES_WITHOUT_LONGITUDINAL }}
        />
      </QueryClientProvider>,
    )

    await user.click(await screen.findByRole('combobox', { name: '执业岗位 #1' }))
    expect(await screen.findByRole('option', { name: '门诊医生' })).toBeTruthy()
    expect(screen.queryByRole('option', { name: '随访护士' })).toBeNull()
    expect(screen.getAllByRole('option')).toHaveLength(roleCodeSchema.options.length - 1)
  })
})
