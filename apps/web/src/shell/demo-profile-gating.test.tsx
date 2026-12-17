// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import { CONTRACT_MODULE_IDS, type DemoProfileId } from '@clinmesh/contracts/runtime-assembly'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory } from '@tanstack/react-router'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StaffAccountsSettingsPage } from '../features/settings/index.ts'
import {
  isAppSectionEnabled,
  isPathEnabled,
  isRoleEnabled,
} from './module-availability.ts'
import {
  getAllowedWorkspaceRoutesForRole,
  isWorkspaceSectionAllowedForRole,
} from './routes.ts'
import { WebApp } from './web-app.tsx'

const clients: QueryClient[] = []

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

function makeDoctorSession(demoProfile: DemoProfileId): SessionContext {
  return {
    actor: {
      actorId: 'actor-outpatient-doctor',
      epoch: 'epoch-1',
      locationId: 'location-outpatient',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-outpatient-doctor',
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      roleCode: 'outpatient-doctor',
      scenarioRunId: 'run-1',
      workspaceId: 'workspace-demo',
    },
    availableRoles: [
      {
        code: 'outpatient-doctor',
        id: 'practitioner-role-outpatient-doctor',
        locationId: 'location-outpatient',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-outpatient-doctor',
        practitionerName: '张医生',
      },
      {
        code: 'followup-nurse',
        id: 'practitioner-role-followup-nurse',
        locationId: 'location-care-operations',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-followup-nurse',
        practitionerName: '张随访',
      },
      {
        code: 'inpatient-doctor',
        id: 'practitioner-role-inpatient-doctor',
        locationId: 'ward-general',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-inpatient-doctor',
        practitionerName: '李住院',
      },
      {
        code: 'ward-nurse',
        id: 'practitioner-role-ward-nurse',
        locationId: 'ward-general',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-ward-nurse',
        practitionerName: '王病房',
      },
      {
        code: 'medical-records',
        id: 'practitioner-role-medical-records',
        locationId: 'location-records',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-medical-records',
        practitionerName: '赵病案',
      },
      {
        code: 'medical-insurance',
        id: 'practitioner-role-medical-insurance',
        locationId: 'location-insurance',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-medical-insurance',
        practitionerName: '钱医保',
      },
    ],
    demoProfile,
    enabledModules: [...CONTRACT_MODULE_IDS],
    user: {
      email: 'doctor@demo.clinmesh.local',
      id: 'user-outpatient-doctor',
      name: '张医生',
    },
    worldMode: 'sandbox',
  }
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
    if (url.includes('/api/his/v1/identity/staff-accounts')) {
      return new Response(JSON.stringify({
        hospitalOrganizationId: 'organization-clinmesh',
        departments: [{ id: 'organization-clinmesh', name: '演示医院', isHospitalRoot: true }],
        wards: [],
        items: [],
      }), {
        headers: { 'content-type': 'application/json' },
        status: 200,
      })
    }
    return new Response(JSON.stringify({ items: [], page: 1, pageSize: 20, total: 0 }), {
      headers: { 'content-type': 'application/json' },
      status: 200,
    })
  })
}

describe('T04 首期演示配置前端路由、岗位卡与角色下拉双配置门禁', () => {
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

  it('m1-outpatient 与 full-hospital 下岗位、路由与工作区权限矩阵精确切换', () => {
    for (const disabledRole of ['followup-nurse', 'inpatient-doctor', 'ward-nurse', 'medical-records', 'medical-insurance'] as const) {
      expect(isRoleEnabled(disabledRole, CONTRACT_MODULE_IDS, [], 'm1-outpatient')).toBe(false)
      expect(isRoleEnabled(disabledRole, CONTRACT_MODULE_IDS, [], 'full-hospital')).toBe(true)
    }
    for (const keptRole of ['outpatient-doctor', 'registrar', 'triage-nurse', 'cashier', 'pharmacist', 'administrator'] as const) {
      expect(isRoleEnabled(keptRole, CONTRACT_MODULE_IDS, [], 'm1-outpatient')).toBe(true)
    }

    expect(isPathEnabled('/care-operations', CONTRACT_MODULE_IDS, [], 'm1-outpatient')).toBe(false)
    expect(isPathEnabled('/inpatient', CONTRACT_MODULE_IDS, [], 'm1-outpatient')).toBe(false)
    expect(isPathEnabled('/consultation', CONTRACT_MODULE_IDS, [], 'm1-outpatient')).toBe(true)
    expect(isPathEnabled('/care-operations', CONTRACT_MODULE_IDS, [], 'full-hospital')).toBe(true)
    expect(isPathEnabled('/inpatient', CONTRACT_MODULE_IDS, [], 'full-hospital')).toBe(true)

    expect(isAppSectionEnabled('careOperations', CONTRACT_MODULE_IDS, [], 'm1-outpatient')).toBe(false)
    expect(isAppSectionEnabled('inpatient', CONTRACT_MODULE_IDS, [], 'm1-outpatient')).toBe(false)
    expect(isAppSectionEnabled('careOperations', CONTRACT_MODULE_IDS, [], 'full-hospital')).toBe(true)
    expect(isAppSectionEnabled('inpatient', CONTRACT_MODULE_IDS, [], 'full-hospital')).toBe(true)

    expect(isWorkspaceSectionAllowedForRole('outpatient-doctor', 'careOperations', CONTRACT_MODULE_IDS, [], 'm1-outpatient')).toBe(false)
    expect(isWorkspaceSectionAllowedForRole('outpatient-doctor', 'careOperations', CONTRACT_MODULE_IDS, [], 'full-hospital')).toBe(true)
    expect(getAllowedWorkspaceRoutesForRole('outpatient-doctor', CONTRACT_MODULE_IDS, [], 'm1-outpatient').map(r => r.path)).toEqual(['/consultation'])
    expect(getAllowedWorkspaceRoutesForRole('outpatient-doctor', CONTRACT_MODULE_IDS, [], 'full-hospital').map(r => r.path)).toEqual(['/consultation', '/care-operations'])
  })

  it('WebApp 在 m1-outpatient 下隐藏随访与住院岗位并重定向 /care-operations，在 full-hospital 下恢复显示', async () => {
    installMatchMediaStub()
    const user = userEvent.setup()

    // 1. m1-outpatient：进入 /care-operations 自动回落 /consultation，用户菜单隐藏随访护士、4 个住院岗位和随访运营台
    mockWorkspaceFetch(makeDoctorSession('m1-outpatient'))
    const demoHistory = createMemoryHistory({ initialEntries: ['/care-operations'] })
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <WebApp history={demoHistory} />
      </QueryClientProvider>,
    )
    await waitFor(() => {
      expect(demoHistory.location.pathname).toBe('/consultation')
    })
    await user.click(await screen.findByRole('button', { name: '用户菜单' }))
    await waitFor(() => {
      expect(screen.getByRole('menuitemradio', { name: /门诊医生 · 张医生/ })).toBeTruthy()
    })
    expect(screen.queryByRole('menuitemradio', { name: /随访护士|住院医生|病区护士|病案人员|医保办人员/ })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: '随访运营台' })).toBeNull()
    cleanup()
    vi.restoreAllMocks()

    // 2. full-hospital：允许进入 /care-operations，且用户菜单显示随访护士、住院岗位与随访运营台
    mockWorkspaceFetch(makeDoctorSession('full-hospital'))
    const fullHistory = createMemoryHistory({ initialEntries: ['/care-operations'] })
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <WebApp history={fullHistory} />
      </QueryClientProvider>,
    )
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '用户菜单' })).toBeTruthy()
    })
    expect(fullHistory.location.pathname).toBe('/care-operations')
    await user.click(screen.getByRole('button', { name: '用户菜单' }))
    await waitFor(() => {
      expect(screen.getByRole('menuitemradio', { name: /随访护士 · 张随访/ })).toBeTruthy()
    })
    expect(screen.getByRole('menuitemradio', { name: /住院医生 · 李住院/ })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: '随访运营台' })).toBeTruthy()
  })

  it('职工账号创建岗位下拉在 m1-outpatient 下隐藏随访护士与住院岗位，在 full-hospital 下保留', async () => {
    const makeAdmin = (demoProfile: DemoProfileId): SessionContext => ({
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
      availableRoles: [{
        code: 'administrator',
        id: 'practitioner-role-administrator',
        locationId: 'location-administration',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-administrator',
        practitionerName: '系统管理员',
      }],
      demoProfile,
      enabledModules: [...CONTRACT_MODULE_IDS],
      user: { email: 'admin@demo.clinmesh.local', id: 'user-administrator', name: '系统管理员' },
      worldMode: 'sandbox',
    })

    const user = userEvent.setup()
    const demoSession = makeAdmin('m1-outpatient')
    mockWorkspaceFetch(demoSession)
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <StaffAccountsSettingsPage locale="zh-CN" session={demoSession} />
      </QueryClientProvider>,
    )
    await user.click(await screen.findByRole('combobox', { name: '执业岗位 #1' }))
    expect(await screen.findByRole('option', { name: '门诊医生' })).toBeTruthy()
    expect(screen.queryByRole('option', { name: '随访护士' })).toBeNull()
    expect(screen.queryByRole('option', { name: '住院医生' })).toBeNull()
    expect(screen.queryByRole('option', { name: '病区护士' })).toBeNull()
    expect(screen.queryByRole('option', { name: '病案人员' })).toBeNull()
    expect(screen.queryByRole('option', { name: '医保办人员' })).toBeNull()
    cleanup()
    vi.restoreAllMocks()

    const fullSession = makeAdmin('full-hospital')
    mockWorkspaceFetch(fullSession)
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <StaffAccountsSettingsPage locale="zh-CN" session={fullSession} />
      </QueryClientProvider>,
    )
    await user.click(await screen.findByRole('combobox', { name: '执业岗位 #1' }))
    expect(await screen.findByRole('option', { name: '随访护士' })).toBeTruthy()
    expect(screen.getByRole('option', { name: '住院医生' })).toBeTruthy()
  })
})
