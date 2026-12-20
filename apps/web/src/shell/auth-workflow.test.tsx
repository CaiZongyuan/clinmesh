// @vitest-environment jsdom

import { Field, FieldLabel } from '@clinmesh/ui/components/field'
import { Input } from '@clinmesh/ui/components/input'
import { withSource } from '@clinmesh/ui/lib/ui-sdk-bridge'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useFloatingConsultationStore } from '../features/outpatient/floating-consultation-store.ts'
import { clinmeshUiAgentBridge } from './ui-agent-bridge.ts'
import { WebApp } from './web-app.tsx'

const registrarSession = {
  actor: {
    actorId: 'actor-registrar',
    epoch: 'epoch-1',
    locationId: 'location-registrar',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-registrar',
    practitionerRoleId: 'practitioner-role-registrar',
    roleCode: 'registrar',
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [{
    code: 'registrar',
    id: 'practitioner-role-registrar',
    locationId: 'location-registrar',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-registrar',
    practitionerName: '合成挂号员',
  }],
  user: {
    email: 'registrar@demo.clinmesh.local',
    id: 'user-registrar',
    name: '合成挂号员',
  },
}

const administratorSession = {
  actor: {
    actorId: 'actor-administrator',
    epoch: 'epoch-1',
    locationId: 'location-administrator',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-administrator',
    practitionerRoleId: 'practitioner-role-administrator',
    roleCode: 'administrator',
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [{
    code: 'administrator',
    id: 'practitioner-role-administrator',
    locationId: 'location-administrator',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-administrator',
    practitionerName: '合成管理员',
  }, {
    code: 'cashier',
    id: 'practitioner-role-cashier',
    locationId: 'location-cashier',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-cashier',
    practitionerName: '合成收费员',
  }, {
    code: 'outpatient-doctor',
    id: 'practitioner-role-outpatient-doctor',
    locationId: 'location-outpatient-doctor',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-outpatient-doctor',
    practitionerName: '合成周医生',
  }, {
    code: 'pharmacist',
    id: 'practitioner-role-pharmacist',
    locationId: 'location-pharmacist',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-pharmacist',
    practitionerName: '合成药师',
  }, {
    code: 'registrar',
    id: 'practitioner-role-registrar',
    locationId: 'location-registrar',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-registrar',
    practitionerName: '合成挂号员',
  }, {
    code: 'triage-nurse',
    id: 'practitioner-role-triage-nurse',
    locationId: 'location-triage-nurse',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-triage-nurse',
    practitionerName: '合成分诊护士',
  }, {
    code: 'inpatient-doctor', id: 'practitioner-role-inpatient-doctor',
    locationId: 'ward-general', locationName: '住院病区', organizationId: 'organization-inpatient-medicine',
    practitionerId: 'practitioner-inpatient-doctor', practitionerName: '合成住院医生',
  }, {
    code: 'inpatient-doctor', id: 'practitioner-role-inpatient-doctor-surgery',
    locationId: 'ward-surgery', locationName: '外科病区', organizationId: 'organization-inpatient-surgery',
    practitionerId: 'practitioner-inpatient-doctor', practitionerName: '合成住院医生',
  }, {
    code: 'ward-nurse', id: 'practitioner-role-ward-nurse',
    locationId: 'ward-general', locationName: '住院病区', organizationId: 'organization-inpatient-medicine',
    practitionerId: 'practitioner-ward-nurse', practitionerName: '合成病区护士',
  }, {
    code: 'ward-nurse', id: 'practitioner-role-ward-nurse-surgery',
    locationId: 'ward-surgery', locationName: '外科病区', organizationId: 'organization-inpatient-surgery',
    practitionerId: 'practitioner-ward-nurse', practitionerName: '合成病区护士',
  }],
  user: {
    email: 'admin@demo.clinmesh.local',
    id: 'user-administrator',
    name: '合成管理员',
  },
}

const administratorAsRegistrarSession = {
  ...administratorSession,
  actor: {
    ...administratorSession.actor,
    locationId: 'location-registrar',
    practitionerId: 'practitioner-registrar',
    practitionerRoleId: 'practitioner-role-registrar',
    roleCode: 'registrar',
  },
}

function createMediaQueryList(media: string): MediaQueryList {
  return {
    addEventListener: vi.fn(),
    addListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
    matches: false,
    media,
    onchange: null,
    removeEventListener: vi.fn(),
    removeListener: vi.fn(),
  }
}

describe('trusted Web session workflow', () => {
  beforeEach(() => {
    localStorage.clear()
    clinmeshUiAgentBridge.resetScope()
    window.history.replaceState(null, '', '/')
    vi.stubGlobal('matchMedia', vi.fn((query: string) => createMediaQueryList(query)))
    vi.stubGlobal('scrollTo', vi.fn())
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  })

  afterEach(() => {
    cleanup()
    clinmeshUiAgentBridge.resetScope()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    sessionStorage.clear()
  })

  it('authenticates before exposing only the granted role workspace', async () => {
    window.history.replaceState(null, '', '/registration')
    let authenticated = false
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/sim/v1/scenario-providers') return Response.json({ items: [] })
      if (path === '/api/sim/v1/synthetic-patients') return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
      if (path === '/api/auth/context') {
        return authenticated
          ? Response.json(registrarSession)
          : Response.json({ error: { code: 'AUTHENTICATION_REQUIRED', message: 'Sign in required' } }, { status: 401 })
      }
      if (path === '/api/auth/sign-in/email') {
        authenticated = true
        return Response.json({ user: registrarSession.user })
      }
      if (path === '/api/his/v1/catalogs/registration') {
        return Response.json({ departments: [], locations: [], virtualDate: '2026-08-24', visitTypes: [] })
      }
      if (path === '/api/his/v1/registrations') {
        return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
      }
      throw new Error(`Unexpected request: ${path}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    expect(await screen.findByRole('heading', { name: '登录科灵脉智' })).toBeTruthy()
    expect(screen.getByRole('img', { name: '科灵脉智标志' })).toBeTruthy()
    expect(screen.getByRole('img', { name: 'Clinmesh' })).toBeTruthy()
    expect(screen.getByText('科灵脉智')).toBeTruthy()
    expect(screen.getByText('医疗智能体平台')).toBeTruthy()
    await user.type(screen.getByLabelText('账户邮箱'), 'registrar@demo.clinmesh.local')
    await user.type(screen.getByLabelText('账户密码'), 'test-only-password')
    await user.click(screen.getByRole('button', { name: '登录' }))

    expect(await screen.findByRole('heading', { name: '门诊挂号' })).toBeTruthy()
    expect(window.location.pathname).toBe('/registration')
    expect(screen.queryByText('助手未连接')).toBeNull()
    await user.click(screen.getByRole('button', { name: '用户菜单' }))
    expect(await screen.findByRole('menuitem', { name: '门诊挂号' })).toBeTruthy()
    expect(screen.queryByRole('menuitemradio', { name: '分诊护士' })).toBeNull()
  })

  it('switches to a granted Practitioner Role and clears the previous role workspace', async () => {
    let scenarioRequests = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname
      const requestedRoleId = new Headers(init?.headers).get('X-ClinMesh-Practitioner-Role')
      if (path === '/api/auth/role') {
        throw new Error('Browser role switching must not call POST /api/auth/role')
      }
      if (path === '/api/sim/v1/scenario-providers') return Response.json({ items: [] })
      if (path === '/api/sim/v1/synthetic-patients') return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
      if (path === '/api/auth/context') {
        return Response.json(
          requestedRoleId === 'practitioner-role-registrar'
            ? administratorAsRegistrarSession
            : administratorSession,
        )
      }
      if (path === '/api/sim/v1/scenario-runs/current') {
        scenarioRequests += 1
        return Response.json({
          clinicalReview: null,
          epoch: 'epoch-1',
          initialStateHash: 'a'.repeat(64),
          kind: 'candidate',
          seed: 20260824,
          scenarioId: 'candidate-fever-outpatient-v1',
          scenarioRunId: 'scenario-run-1',
          status: 'active',
          virtualTime: '2026-08-24T08:00:00.000Z',
          workspaceId: 'workspace-demo',
        })
      }
      if (path === '/api/his/v1/catalogs/registration') {
        expect(requestedRoleId).toBe('practitioner-role-registrar')
        return Response.json({ departments: [], locations: [], virtualDate: '2026-08-24', visitTypes: [] })
      }
      if (path === '/api/his/v1/registrations') {
        expect(requestedRoleId).toBe('practitioner-role-registrar')
        return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
      }
      throw new Error(`Unexpected request: ${path}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    expect(await screen.findByRole('heading', { name: '模拟数据' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '用户菜单' }))
    for (const label of [
      '管理员',
      '收费员',
      '门诊医生 · 周医生',
      '药师',
      '挂号员',
      '分诊护士',
      '住院医生',
      '病区护士',
    ]) {
      expect(await screen.findByRole('menuitemradio', { name: label })).toBeTruthy()
    }
    await user.click(await screen.findByRole('menuitemradio', { name: '挂号员' }))

    expect(await screen.findByRole('heading', { name: '门诊挂号' })).toBeTruthy()
    expect(window.location.pathname).toBe('/registration')
    expect(screen.getByText('挂号员')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '用户菜单' }))
    expect(await screen.findByRole('menuitem', { name: '门诊挂号' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: '门诊收费' })).toBeNull()
    await user.keyboard('{Escape}')
    const requestsBeforeReturning = scenarioRequests

    await user.click(screen.getByRole('button', { name: '用户菜单' }))
    await user.click(await screen.findByRole('menuitemradio', { name: '管理员' }))

    expect(await screen.findByRole('heading', { name: '模拟数据' })).toBeTruthy()
    expect(window.location.pathname).toBe('/scenario-data')
    await waitFor(() => expect(scenarioRequests).toBeGreaterThan(requestsBeforeReturning))
  })

  it('hides legacy ward switching and keeps the inpatient workspace single-ward', async () => {
    window.history.replaceState(null, '', '/inpatient')
    const role = administratorSession.availableRoles.find(item => item.id === 'practitioner-role-inpatient-doctor')!
    let session = {
      ...administratorSession,
      actor: { ...administratorSession.actor, roleCode: 'inpatient-doctor', practitionerId: role.practitionerId,
        practitionerRoleId: role.id, organizationId: role.organizationId, locationId: role.locationId },
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/auth/context') return Response.json(session)
      if (path === '/api/his/v1/inpatient/catalog') return Response.json({ wards: [], beds: [] })
      if (path === '/api/his/v1/inpatient/admissions') return Response.json({ items: [] })
      throw new Error(`Unexpected request: ${path}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)
    expect(await screen.findByRole('heading', { name: '住院工作台' })).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: '工作病区' })).toBeNull()
    await user.click(screen.getByRole('button', { name: '用户菜单' }))
    const people = await screen.findAllByRole('menuitemradio', { name: '住院医生' })
    expect(people).toHaveLength(1)
    expect(people[0]?.getAttribute('aria-checked')).toBe('true')
  })

  it('shows a permission state when a stale role grant is rejected', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname
      const requestedRoleId = new Headers(init?.headers).get('X-ClinMesh-Practitioner-Role')
      if (path === '/api/auth/role') {
        throw new Error('Browser role switching must not call POST /api/auth/role')
      }
      if (path === '/api/sim/v1/scenario-providers') return Response.json({ items: [] })
      if (path === '/api/sim/v1/synthetic-patients') return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
      if (path === '/api/auth/context') {
        if (requestedRoleId === 'practitioner-role-registrar') {
          return Response.json({
            error: {
              code: 'ROLE_NOT_ALLOWED',
              message: 'The selected Practitioner Role is no longer available',
            },
          }, { status: 403 })
        }
        return Response.json(administratorSession)
      }
      if (path === '/api/sim/v1/scenario-runs/current') {
        return Response.json({
          clinicalReview: null,
          epoch: 'epoch-1',
          initialStateHash: 'a'.repeat(64),
          kind: 'candidate',
          seed: 20260824,
          scenarioId: 'candidate-fever-outpatient-v1',
          scenarioRunId: 'scenario-run-1',
          status: 'active',
          virtualTime: '2026-08-24T08:00:00.000Z',
          workspaceId: 'workspace-demo',
        })
      }
      throw new Error(`Unexpected request: ${path}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    expect(await screen.findByRole('heading', { name: '模拟数据' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '用户菜单' }))
    await user.click(await screen.findByRole('menuitemradio', { name: '挂号员' }))

    expect(await screen.findByText('当前岗位无权执行此操作')).toBeTruthy()
    expect(screen.getByText('请切换到有权限的岗位后重试。')).toBeTruthy()
    expect(screen.getByRole('heading', { name: '模拟数据' })).toBeTruthy()
  })

  it.each(['正常存储', '禁止访问', '禁止删除'] as const)('退出登录后移除已认证工作区，会话存储%s', async storageMode => {
    window.history.replaceState(null, '', '/registration')
    let authenticated = true
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/sim/v1/scenario-providers') return Response.json({ items: [] })
      if (path === '/api/sim/v1/synthetic-patients') return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
      if (path === '/api/auth/context') {
        return authenticated
          ? Response.json(registrarSession)
          : Response.json({ error: { code: 'AUTHENTICATION_REQUIRED', message: 'Sign in required' } }, { status: 401 })
      }
      if (path === '/api/auth/sign-out') {
        authenticated = false
        return Response.json({ success: true })
      }
      if (path === '/api/his/v1/catalogs/registration') {
        return Response.json({ departments: [], locations: [], virtualDate: '2026-08-24', visitTypes: [] })
      }
      if (path === '/api/his/v1/registrations') {
        return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
      }
      throw new Error(`Unexpected request: ${path}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    expect(await screen.findByRole('heading', { name: '门诊挂号' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '用户菜单' }))
    sessionStorage.setItem('clinmesh.surgery-draft:v1:synthetic-sign-out', '{}')
    sessionStorage.setItem('clinmesh.inpatient-investigation-drafts:v1:synthetic-sign-out', '{}')
    sessionStorage.setItem('clinmesh.inpatient-order-drafts:v1:synthetic-sign-out', '{}')
    sessionStorage.setItem('clinmesh.multi-charge-draft:v1:synthetic-sign-out', '{}')
    sessionStorage.setItem('clinmesh.outpatient-investigation.manual:synthetic-sign-out', '{}')
    sessionStorage.setItem('clinmesh.outpatient-investigation.preferences:synthetic-sign-out', '{}')
    sessionStorage.setItem('clinmesh.outpatient-investigation.confirmation:synthetic-sign-out', 'original-intent')
    sessionStorage.setItem('synthetic-unrelated', 'keep')
    if (storageMode === '禁止访问') {
      vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => { throw new DOMException('Synthetic storage policy', 'SecurityError') })
    } else if (storageMode === '禁止删除') {
      vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new DOMException('Synthetic storage policy', 'SecurityError') })
    }
    await user.click(await screen.findByRole('menuitem', { name: '退出登录' }))

    expect(await screen.findByRole('heading', { name: '登录科灵脉智' })).toBeTruthy()
    expect(screen.queryByRole('link', { name: '门诊挂号' })).toBeNull()
    expect(authenticated).toBe(false)
    if (storageMode === '正常存储') {
      expect(sessionStorage.getItem('clinmesh.surgery-draft:v1:synthetic-sign-out')).toBeNull()
      expect(sessionStorage.getItem('clinmesh.inpatient-investigation-drafts:v1:synthetic-sign-out')).toBeNull()
      expect(sessionStorage.getItem('clinmesh.inpatient-order-drafts:v1:synthetic-sign-out')).toBeNull()
      expect(sessionStorage.getItem('clinmesh.multi-charge-draft:v1:synthetic-sign-out')).toBeNull()
      expect(sessionStorage.getItem('clinmesh.outpatient-investigation.manual:synthetic-sign-out')).toBeNull()
      expect(sessionStorage.getItem('clinmesh.outpatient-investigation.preferences:synthetic-sign-out')).toBeNull()
      expect(sessionStorage.getItem('clinmesh.outpatient-investigation.confirmation:synthetic-sign-out')).toBe('original-intent')
      expect(sessionStorage.getItem('synthetic-unrelated')).toBe('keep')
    }
  })

  it('does not reuse role data after one account signs out and another signs in', async () => {
    window.history.replaceState(null, '', '/registration')
    const secondSession = {
      ...registrarSession,
      actor: {
        ...registrarSession.actor,
        actorId: 'actor-registrar-second',
        practitionerId: 'practitioner-registrar-second',
      },
      user: {
        email: 'registrar.second@demo.clinmesh.local',
        id: 'user-registrar-second',
        name: '合成挂号员乙',
      },
    }
    let account: 'first' | 'second' | undefined = 'first'
    const queueAccounts: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/sim/v1/scenario-providers') return Response.json({ items: [] })
      if (path === '/api/sim/v1/synthetic-patients') return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
      if (path === '/api/auth/context') {
        if (account === undefined) {
          return Response.json({
            error: { code: 'AUTHENTICATION_REQUIRED', message: 'Sign in required' },
          }, { status: 401 })
        }
        return Response.json(account === 'first' ? registrarSession : secondSession)
      }
      if (path === '/api/auth/sign-out') {
        account = undefined
        return Response.json({ success: true })
      }
      if (path === '/api/auth/sign-in/email') {
        const body = JSON.parse(String(init?.body)) as { email: string }
        expect(body.email).toBe(secondSession.user.email)
        account = 'second'
        return Response.json({ user: secondSession.user })
      }
      if (path === '/api/his/v1/catalogs/registration') {
        return Response.json({ departments: [], locations: [], virtualDate: '2026-08-24', visitTypes: [] })
      }
      if (path === '/api/his/v1/registrations') {
        if (account === undefined) {
          return Response.json({
            error: { code: 'AUTHENTICATION_REQUIRED', message: 'Sign in required' },
          }, { status: 401 })
        }
        queueAccounts.push(account)
        const sequence = account === 'first' ? 'A' : 'B'
        return Response.json({
          items: [{
            arrivedAt: '2026-08-24T09:00:00+08:00',
            caseId: `case-${sequence}`,
            encounterId: `encounter-${sequence}`,
            encounterVersion: '1',
            patient: {
              id: `patient-${sequence}`,
              identifier: `CM-SYN-${sequence}`,
              name: `合成患者${sequence}`,
              synthetic: true,
              versionId: '1',
            },
            registrationId: `registration-${sequence}`,
            registrationNumber: `CM-OP-${sequence}`,
            registrationStatus: 'registered',
            status: 'awaiting-triage',
            taskId: `task-${sequence}`,
            taskVersion: '1',
          }],
          page: 1,
          pageSize: 20,
          total: 1,
        })
      }
      throw new Error(`Unexpected request: ${path}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    expect(await screen.findByText('CM-OP-A')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '用户菜单' }))
    await user.click(await screen.findByRole('menuitem', { name: '退出登录' }))
    await user.type(await screen.findByLabelText('账户邮箱'), secondSession.user.email)
    await user.type(screen.getByLabelText('账户密码'), 'test-only-password')
    await user.click(screen.getByRole('button', { name: '登录' }))

    expect(await screen.findByText('CM-OP-B')).toBeTruthy()
    expect(screen.queryByText('CM-OP-A')).toBeNull()
    expect(queueAccounts).toEqual(['first', 'second'])
  })

  it('resets UI-SDK bridge human edits on epoch transition (scenario reset)', async () => {
    window.history.replaceState(null, '', '/scenario-data')
    let activeEpoch = 'epoch-1'

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const path = url.pathname
      const method = init?.method ?? 'GET'
      if (path === '/api/auth/context') {
        return Response.json({
          ...administratorSession,
          actor: { ...administratorSession.actor, epoch: activeEpoch },
        })
      }
      if (path === '/api/sim/v1/scenario-runs/current') {
        return Response.json({
          clinicalReview: null,
          epoch: activeEpoch,
          initialStateHash: 'a'.repeat(64),
          kind: 'candidate',
          seed: 20260824,
          scenarioId: 'candidate-fever-outpatient-v1',
          scenarioRunId: 'scenario-run-1',
          status: 'active',
          virtualTime: '2026-08-24T08:00:00.000Z',
          workspaceId: 'workspace-demo',
        })
      }
      if (path === '/api/sim/v1/scenario-runs/scenario-run-1/actions/reset' && method === 'POST') {
        activeEpoch = 'epoch-2'
        return Response.json({
          auditId: 'audit-reset-1',
          data: {
            clinicalReview: null,
            epoch: activeEpoch,
            initialStateHash: 'b'.repeat(64),
            kind: 'candidate',
            seed: 20260824,
            scenarioId: 'candidate-fever-outpatient-v1',
            scenarioRunId: 'scenario-run-2',
            status: 'active',
            virtualTime: '2026-08-24T08:00:00.000Z',
            workspaceId: 'workspace-demo',
          },
          effects: [],
          requestId: 'req-reset-1',
          warnings: [],
        })
      }
      if (path === '/api/sim/v1/scenario-providers') return Response.json({ items: [] })
      if (path === '/api/sim/v1/synthetic-patients') return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
      if (path === '/api/his/v1/reference-data/releases') return Response.json({ activeReleaseId: null, releases: [] })
      if (path === '/api/sim/v1/admin/authored-case-packs/cardiorenal') return Response.json({ available: false, cases: [], prepared: false })
      if (path === '/api/sim/v1/admin/authored-case-packs/dsap-golden') return Response.json({ available: false, cases: [], prepared: false })
      if (path === '/api/his/v1/admin/pci-case-source') return Response.json({ prepared: false })
      if (method === 'GET' && path.startsWith('/api/')) return Response.json({ items: [], total: 0 })
      throw new Error(`Unexpected request: ${method} ${path}`)
    }))

    const user = userEvent.setup()
    // Render a persistent sibling input alongside WebApp so its DOM value never clears on unmount;
    // this proves resetScope() itself fires on epoch transition.
    render(
      <>
        <Field>
          <FieldLabel htmlFor="persistent-probe-epoch">持久化探测字段</FieldLabel>
          <Input defaultValue="" id="persistent-probe-epoch" />
        </Field>
        <WebApp />
      </>,
    )

    // 管理员首页已降噪，通过首页「数据与环境管理」入口进入二级页使用虚拟时钟与重置数据
    await user.click(await screen.findByRole('button', { name: '数据与环境管理' }))
    const timeInput = await screen.findByLabelText<HTMLInputElement>('推进到（北京时间）')
    const probeInput = screen.getByLabelText<HTMLInputElement>('持久化探测字段')
    withSource('keyboard', () => {
      fireEvent.input(timeInput, { target: { value: '2026-08-24 10:00' } })
      fireEvent.change(timeInput, { target: { value: '2026-08-24 10:00' } })
      fireEvent.input(probeInput, { target: { value: '心电图我看了，没有问题' } })
      fireEvent.change(probeInput, { target: { value: '心电图我看了，没有问题' } })
    })
    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).toContain('持久化探测字段')
    useFloatingConsultationStore.getState().setDraft('scope-case', '重置前未发送的问诊')
    useFloatingConsultationStore.getState().setExpanded(true)

    await user.click(await screen.findByRole('button', { name: '重置数据' }))
    await user.click(await screen.findByRole('button', { name: '确认重置' }))

    await waitFor(() => expect(activeEpoch).toBe('epoch-2'))
    await waitFor(() => expect(clinmeshUiAgentBridge.getHumanEditedLabels()).toEqual([]))
    expect(clinmeshUiAgentBridge.drainHumanChanges()).toEqual([])
    expect(useFloatingConsultationStore.getState().draftsByCaseId).toEqual({})
    expect(useFloatingConsultationStore.getState().expanded).toBe(false)
  })

  it('resets UI-SDK bridge human edits on role switch and sign-out', async () => {
    window.history.replaceState(null, '', '/scenario-data')
    let authenticated = true

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const path = url.pathname
      const method = init?.method ?? 'GET'
      if (path === '/api/auth/context') {
        if (!authenticated) {
          return Response.json({
            error: { code: 'AUTHENTICATION_REQUIRED', message: 'Sign in required' },
          }, { status: 401 })
        }
        const requestedRoleId = new Headers(init?.headers).get('X-ClinMesh-Practitioner-Role')
        return Response.json(requestedRoleId === 'practitioner-role-registrar'
          ? administratorAsRegistrarSession
          : administratorSession)
      }
      if (path === '/api/auth/role' && method === 'POST') {
        throw new Error('Browser role switching must not call POST /api/auth/role')
      }
      if (path === '/api/auth/sign-out' && method === 'POST') {
        authenticated = false
        return Response.json({ success: true })
      }
      if (path === '/api/sim/v1/scenario-runs/current') {
        return Response.json({
          clinicalReview: null,
          epoch: 'epoch-1',
          initialStateHash: 'a'.repeat(64),
          kind: 'candidate',
          seed: 20260824,
          scenarioId: 'candidate-fever-outpatient-v1',
          scenarioRunId: 'scenario-run-1',
          status: 'active',
          virtualTime: '2026-08-24T08:00:00.000Z',
          workspaceId: 'workspace-demo',
        })
      }
      if (path === '/api/his/v1/catalogs/registration') {
        return Response.json({ departments: [], locations: [], virtualDate: '2026-08-24', visitTypes: [] })
      }
      if (path === '/api/his/v1/registration/synthetic-cases' || path === '/api/his/v1/registrations') {
        return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
      }
      if (path === '/api/sim/v1/scenario-providers') return Response.json({ items: [] })
      if (path === '/api/sim/v1/synthetic-patients') return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
      if (path === '/api/his/v1/reference-data/releases') return Response.json({ activeReleaseId: null, releases: [] })
      if (path === '/api/sim/v1/admin/authored-case-packs/cardiorenal') return Response.json({ available: false, cases: [], prepared: false })
      if (path === '/api/sim/v1/admin/authored-case-packs/dsap-golden') return Response.json({ available: false, cases: [], prepared: false })
      if (path === '/api/his/v1/admin/pci-case-source') return Response.json({ prepared: false })
      if (method === 'GET' && path.startsWith('/api/')) return Response.json({ items: [], total: 0 })
      throw new Error(`Unexpected request: ${method} ${path}`)
    }))

    const user = userEvent.setup()
    render(
      <>
        <Field>
          <FieldLabel htmlFor="persistent-probe-auth">角色登出探测字段</FieldLabel>
          <Input defaultValue="" id="persistent-probe-auth" />
        </Field>
        <WebApp />
      </>,
    )

    expect(await screen.findByRole('heading', { name: '模拟数据' })).toBeTruthy()
    const probeInput = screen.getByLabelText<HTMLInputElement>('角色登出探测字段')
    withSource('keyboard', () => {
      fireEvent.input(probeInput, { target: { value: '上一角色残留输入' } })
      fireEvent.change(probeInput, { target: { value: '上一角色残留输入' } })
    })
    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).toContain('角色登出探测字段')
    useFloatingConsultationStore.getState().setDraft('scope-case', '上一角色未发送的问诊')
    useFloatingConsultationStore.getState().setExpanded(true)

    await user.click(screen.getByRole('button', { name: '用户菜单' }))
    await user.click(await screen.findByRole('menuitemradio', { name: '挂号员' }))
    expect(await screen.findByRole('heading', { name: '门诊挂号' })).toBeTruthy()
    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).toEqual([])
    expect(clinmeshUiAgentBridge.drainHumanChanges()).toEqual([])
    expect(useFloatingConsultationStore.getState().draftsByCaseId).toEqual({})
    expect(useFloatingConsultationStore.getState().expanded).toBe(false)

    withSource('keyboard', () => {
      fireEvent.input(probeInput, { target: { value: '登出前残留输入' } })
      fireEvent.change(probeInput, { target: { value: '登出前残留输入' } })
    })
    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).toContain('角色登出探测字段')
    useFloatingConsultationStore.getState().setDraft('scope-case', '登出前未发送的问诊')
    useFloatingConsultationStore.getState().setExpanded(true)

    await user.click(screen.getByRole('button', { name: '用户菜单' }))
    await user.click(await screen.findByRole('menuitem', { name: '退出登录' }))
    expect(await screen.findByRole('heading', { name: '登录科灵脉智' })).toBeTruthy()
    expect(clinmeshUiAgentBridge.getHumanEditedLabels()).toEqual([])
    expect(clinmeshUiAgentBridge.drainHumanChanges()).toEqual([])
    expect(useFloatingConsultationStore.getState().draftsByCaseId).toEqual({})
    expect(useFloatingConsultationStore.getState().expanded).toBe(false)
  })
})
