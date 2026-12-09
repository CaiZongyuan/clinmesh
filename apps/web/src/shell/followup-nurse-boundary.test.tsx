// @vitest-environment jsdom
import { roleCodeSchema, type SessionContext } from '@clinmesh/contracts/his'
import { CONTRACT_MODULE_IDS } from '@clinmesh/contracts/runtime-assembly'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory } from '@tanstack/react-router'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StaffAccountsSettingsPage } from '../features/settings/index.ts'
import { isRoleEnabled } from './module-availability.ts'
import { RoleWorkspace } from './role-workspaces.tsx'
import {
  platformSpaceRoutes,
  resolveRoleHomePath,
  roleSections,
  settingsRoutes,
  workspaceRoutes,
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

describe('followup-nurse W3 frontend zero-entry boundary', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    while (clients.length > 0) {
      clients.pop()?.clear()
    }
  })

  it('does not expose any followup-nurse route, space, settings route, or enabled role entry', () => {
    const allRoutePaths = [
      ...workspaceRoutes.map(route => route.path),
      ...platformSpaceRoutes.map(route => route.path),
      ...settingsRoutes.map(route => route.path),
    ]
    const allRouteKeys = [
      ...workspaceRoutes.map(route => route.key),
      ...platformSpaceRoutes.map(route => route.key),
      ...settingsRoutes.map(route => route.key),
    ]

    expect(allRoutePaths.some(path => /follow-?up/i.test(path))).toBe(false)
    expect(allRouteKeys.some(key => /follow-?up/i.test(key))).toBe(false)
    expect(roleSections['followup-nurse']).toBe('overview')
    expect(resolveRoleHomePath('followup-nurse', 'sandbox')).toBe('/')
    expect(resolveRoleHomePath('followup-nurse', 'live')).toBe('/')

    // 即使启用全部模块，随访护士也不在前端导航或岗位切换器中启用
    expect(isRoleEnabled('followup-nurse', CONTRACT_MODULE_IDS)).toBe(false)
    expect(isRoleEnabled('followup-nurse', undefined)).toBe(false)
    // 对照既有已开放岗位正常启用
    expect(isRoleEnabled('outpatient-doctor', CONTRACT_MODULE_IDS)).toBe(true)
    expect(isRoleEnabled('inpatient-doctor', CONTRACT_MODULE_IDS)).toBe(true)
  })

  it('renders no empty placeholder workbench for followup-nurse', () => {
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
          practitionerName: '随访护士',
        },
      ],
      enabledModules: [...CONTRACT_MODULE_IDS],
      user: {
        email: 'followup-nurse@test.clinmesh.local',
        id: 'user-followup-nurse',
        name: '随访护士',
      },
      worldMode: 'sandbox',
    }

    const { container } = render(
      <RoleWorkspace activeSection="overview" locale="zh-CN" session={followupSession} />,
    )
    expect(container.textContent?.trim()).toBe('')
  })

  it('hides followup-nurse from the role switcher menu and exposes no quick-login entry on the sign-in screen', async () => {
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

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/auth/context')) {
        return new Response(JSON.stringify(multiRoleSession), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      if (url.includes('/api/his/v1/system/modules')) {
        return new Response(JSON.stringify({ bootedModules: [...CONTRACT_MODULE_IDS] }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      return new Response(JSON.stringify({ items: [], total: 0 }), {
        headers: { 'content-type': 'application/json' },
        status: 200,
      })
    })

    const user = userEvent.setup()
    const history = createMemoryHistory({ initialEntries: ['/settings'] })
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <WebApp history={history} />
      </QueryClientProvider>,
    )

    const userMenuButton = await screen.findByRole('button', { name: '用户菜单' })
    await user.click(userMenuButton)

    await waitFor(() => {
      expect(screen.getByText('当前岗位')).toBeTruthy()
      expect(screen.getByRole('menuitemradio', { name: /门诊医生 · 张医生/ })).toBeTruthy()
    })
    expect(screen.queryByText(/随访护士|张随访|Follow-up nurse/i)).toBeNull()

    cleanup()

    // 未登录界面同样不包含随访护士快捷登录或演示入口
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'AUTHENTICATION_REQUIRED', message: 'Sign in required' } }), {
        headers: { 'content-type': 'application/json' },
        status: 401,
      }),
    )
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <WebApp history={createMemoryHistory({ initialEntries: ['/'] })} />
      </QueryClientProvider>,
    )

    expect(await screen.findByLabelText('账户邮箱')).toBeTruthy()
    expect(screen.queryByText(/随访护士|followup-nurse|Follow-up nurse/i)).toBeNull()
  })

  it('does not expose followup-nurse in the staff-account creation role dropdown', async () => {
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

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/his/v1/identity/staff-accounts')) {
        return new Response(JSON.stringify({
          hospitalOrganizationId: 'organization-clinmesh',
          departments: [
            { id: 'organization-clinmesh', name: '演示医院', isHospitalRoot: true },
          ],
          wards: [],
          items: [],
        }), {
          headers: { 'content-type': 'application/json' },
          status: 200,
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const user = userEvent.setup()
    render(
      <QueryClientProvider client={makeQueryClient()}>
        <StaffAccountsSettingsPage locale="zh-CN" session={adminSession} />
      </QueryClientProvider>,
    )

    const roleTrigger = await screen.findByRole('combobox', { name: '执业岗位 #1' })
    await user.click(roleTrigger)

    expect(await screen.findByRole('option', { name: '门诊医生' })).toBeTruthy()
    const options = screen.getAllByRole('option')
    expect(options).toHaveLength(roleCodeSchema.options.filter(code => code !== 'followup-nurse').length)
    expect(screen.queryByRole('option', { name: /随访护士|followup-nurse|Follow-up nurse/i })).toBeNull()
  })
})
