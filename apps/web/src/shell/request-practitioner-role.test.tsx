// @vitest-environment jsdom
import { PRACTITIONER_ROLE_HEADER, type SessionContext } from '@clinmesh/contracts/his'
import { createMemoryHistory } from '@tanstack/react-router'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  apiGet,
  apiMutation,
  getSession,
  resolveAdministratorRoleId,
  selectRole,
  signIn,
  signOut,
} from './api-client.ts'
import {
  PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX,
  clearPagePractitionerRole,
  consumeLaunchPractitionerRole,
  getPagePractitionerRole,
  setPagePractitionerRole,
} from './page-practitioner-role.ts'
import { WebApp } from './web-app.tsx'

function buildSession(roleCode: 'administrator' | 'outpatient-doctor' | 'registrar'): SessionContext {
  const availableRoles: SessionContext['availableRoles'] = [
    {
      code: 'administrator',
      id: 'practitioner-role-administrator',
      locationId: 'location-admin',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-admin',
      practitionerName: '合成管理员',
    },
    {
      code: 'outpatient-doctor',
      id: 'practitioner-role-outpatient-doctor',
      locationId: 'location-clinic',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-doctor',
      practitionerName: '合成门诊医生',
    },
    {
      code: 'registrar',
      id: 'practitioner-role-registrar',
      locationId: 'location-front',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-registrar',
      practitionerName: '合成挂号员',
    },
  ]
  const current = availableRoles.find(role => role.code === roleCode)!
  return {
    actor: {
      actorId: 'actor-multi-role',
      epoch: 'epoch-1',
      locationId: current.locationId,
      organizationId: current.organizationId,
      practitionerId: current.practitionerId,
      practitionerRoleId: current.id,
      roleCode: current.code,
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    },
    availableRoles,
    user: {
      email: 'multi@demo.clinmesh.local',
      id: 'user-multi-role',
      name: '合成多岗位用户',
    },
  }
}

beforeEach(() => {
  sessionStorage.clear()
  clearPagePractitionerRole()
  window.history.replaceState(null, '', '/')
})

afterEach(() => {
  cleanup()
  sessionStorage.clear()
  clearPagePractitionerRole()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('请求级 PractitionerRole 协议与页面级角色隔离', () => {
  it('所有业务读/写请求附带页面级 X-ClinMesh-Practitioner-Role，登录/登出/健康检查不附带', async () => {
    const captured: Array<{ method: string; path: string; roleHeader: string | null }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname
      const method = init?.method ?? 'GET'
      const roleHeader = new Headers(init?.headers).get(PRACTITIONER_ROLE_HEADER)
      captured.push({ method, path, roleHeader })
      if (path === '/api/auth/sign-in/email') return Response.json({ user: { id: 'user-multi-role' } })
      if (path === '/api/auth/sign-out') return Response.json({ success: true })
      if (path === '/api/auth/context') {
        if (roleHeader === 'practitioner-role-outpatient-doctor') return Response.json(buildSession('outpatient-doctor'))
        return Response.json(buildSession('registrar'))
      }
      return Response.json({ ok: true })
    }))

    // 首次新标签页读取会话：无页面级角色时不带头，返回后自动写入本页状态（使用 window.name 且不污染 sessionStorage）
    const initial = await getSession()
    expect(initial.actor.practitionerRoleId).toBe('practitioner-role-registrar')
    expect(getPagePractitionerRole()).toBe('practitioner-role-registrar')
    expect(window.name).toBe(`${PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX}practitioner-role-registrar`)
    expect(sessionStorage.length).toBe(0)

    // 后续业务读写均携带页面级角色头
    await apiGet('/api/his/v1/workspace/clock', z.object({ ok: z.boolean() }))
    await apiMutation('/api/his/v1/patients', z.object({ ok: z.boolean() }), { name: '合成患者' })

    // 切换本页岗位：只调用 GET /api/auth/context，不触发 POST /api/auth/role
    const switched = await selectRole('practitioner-role-outpatient-doctor')
    expect(switched.actor.practitionerRoleId).toBe('practitioner-role-outpatient-doctor')
    expect(getPagePractitionerRole()).toBe('practitioner-role-outpatient-doctor')
    await apiMutation('/api/his/v1/patients', z.object({ ok: z.boolean() }), { name: '医生写请求' })

    // 管理员单次覆盖写请求：仅该次请求携带管理员岗位，不污染页面级医生岗位
    const adminRoleId = resolveAdministratorRoleId(switched)
    expect(adminRoleId).toBe('practitioner-role-administrator')
    await apiMutation(
      '/api/his/v1/laboratory-requests/req-1/reports/rep-1/actions/correct',
      z.object({ ok: z.boolean() }),
      {},
      { practitionerRoleId: adminRoleId },
    )
    expect(getPagePractitionerRole()).toBe('practitioner-role-outpatient-doctor')
    await apiGet('/api/his/v1/doctor/queue', z.object({ ok: z.boolean() }))

    // 登出与重新登录不附带 X-ClinMesh-Practitioner-Role，且清空页面级角色
    await signOut()
    expect(getPagePractitionerRole()).toBeNull()
    await signIn('multi@demo.clinmesh.local', 'SyntheticPass123!')
    expect(getPagePractitionerRole()).toBeNull()

    expect(captured).toEqual([
      { method: 'GET', path: '/api/auth/context', roleHeader: null },
      { method: 'GET', path: '/api/his/v1/workspace/clock', roleHeader: 'practitioner-role-registrar' },
      { method: 'POST', path: '/api/his/v1/patients', roleHeader: 'practitioner-role-registrar' },
      { method: 'GET', path: '/api/auth/context', roleHeader: 'practitioner-role-outpatient-doctor' },
      { method: 'POST', path: '/api/his/v1/patients', roleHeader: 'practitioner-role-outpatient-doctor' },
      {
        method: 'POST',
        path: '/api/his/v1/laboratory-requests/req-1/reports/rep-1/actions/correct',
        roleHeader: 'practitioner-role-administrator',
      },
      { method: 'GET', path: '/api/his/v1/doctor/queue', roleHeader: 'practitioner-role-outpatient-doctor' },
      { method: 'POST', path: '/api/auth/sign-out', roleHeader: null },
      { method: 'POST', path: '/api/auth/sign-in/email', roleHeader: null },
    ])
  })

  it('resolveAdministratorRoleId 在无管理员岗位时直接抛出 403 ROLE_NOT_ALLOWED', () => {
    const doctorOnly: SessionContext = {
      ...buildSession('outpatient-doctor'),
      availableRoles: buildSession('outpatient-doctor').availableRoles.filter(role => role.code !== 'administrator'),
    }
    expect(() => resolveAdministratorRoleId(doctorOnly)).toThrowError(/An administrator role is required/)
    try {
      resolveAdministratorRoleId(doctorOnly)
    } catch (error) {
      expect(error).toMatchObject({ code: 'ROLE_NOT_ALLOWED', status: 403 })
    }
  })

  it('临床 SSO 拉起落地页消费 URL 中的 practitionerRoleId 初始化本页岗位并立即剥离该参数，同时保留 caseId/encounterId/patientId', async () => {
    const contextHeaders: Array<string | null> = []
    const queueHeaders: Array<string | null> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname
      const roleHeader = new Headers(init?.headers).get(PRACTITIONER_ROLE_HEADER)
      if (path === '/api/auth/role') {
        throw new Error('SSO launch handoff must not call POST /api/auth/role')
      }
      if (path === '/api/auth/context') {
        contextHeaders.push(roleHeader)
        return Response.json(buildSession('outpatient-doctor'))
      }
      if (path === '/api/his/v1/catalogs/clinical') {
        return Response.json({ diagnoses: [], laboratory: [], medications: [], prescriptionConclusionSupported: true })
      }
      if (path === '/api/his/v1/doctor/queue') {
        queueHeaders.push(roleHeader)
        return Response.json({ items: [], page: 1, pageSize: 20, total: 0 })
      }
      if (path === '/api/his/v1/doctor/completed-cases') {
        return Response.json({ items: [], page: 1, pageSize: 10, total: 0 })
      }
      if (path === '/api/his/v1/runtime/modules') {
        return Response.json({ modules: [] })
      }
      return Response.json({})
    }))

    // 模拟浏览器落在 303 重定向目标 URL（带 practitionerRoleId + caseId + encounterId + patientId）
    const history = createMemoryHistory({
      initialEntries: [
        '/consultation?practitionerRoleId=practitioner-role-outpatient-doctor&caseId=case-launch-1&encounterId=enc-1&patientId=pat-1#detail',
      ],
    })
    render(<WebApp history={history} />)

    // URL 中的 practitionerRoleId 已被立即剥离，其余业务参数与 hash 完整保留
    const remainingParams = new URLSearchParams(history.location.search)
    expect(remainingParams.get('practitionerRoleId')).toBeNull()
    expect(remainingParams.get('caseId')).toBe('case-launch-1')
    expect(remainingParams.get('encounterId')).toBe('enc-1')
    expect(remainingParams.get('patientId')).toBe('pat-1')
    expect(history.location.hash).toBe('#detail')
    expect(getPagePractitionerRole()).toBe('practitioner-role-outpatient-doctor')

    await waitFor(() => {
      expect(contextHeaders[0]).toBe('practitioner-role-outpatient-doctor')
      expect(queueHeaders[0]).toBe('practitioner-role-outpatient-doctor')
    })
    expect(await screen.findByRole('heading', { name: '门诊诊疗', level: 1 })).toBeTruthy()
  })

  it('浏览器 window.location 落地页同样剥离 practitionerRoleId 并保留其余参数', () => {
    window.history.replaceState(
      null,
      '',
      '/consultation?practitionerRoleId=practitioner-role-outpatient-doctor&caseId=case-win-1&encounterId=enc-win-1',
    )
    const consumed = consumeLaunchPractitionerRole()
    expect(consumed).toBe('practitioner-role-outpatient-doctor')
    expect(getPagePractitionerRole()).toBe('practitioner-role-outpatient-doctor')
    const params = new URLSearchParams(window.location.search)
    expect(params.get('practitionerRoleId')).toBeNull()
    expect(params.get('caseId')).toBe('case-win-1')
    expect(params.get('encounterId')).toBe('enc-win-1')
  })

  it('在外部命名窗口或 window.name 受限的环境中回退到内存态且支持正常清空', () => {
    window.name = 'external-his-host-frame'
    setPagePractitionerRole('practitioner-role-registrar')
    expect(getPagePractitionerRole()).toBe('practitioner-role-registrar')
    expect(window.name).toBe('external-his-host-frame')
    clearPagePractitionerRole()
    expect(getPagePractitionerRole()).toBeNull()
    expect(window.name).toBe('external-his-host-frame')
    window.name = ''
  })

  it('当同浏览器切换账号导致页面缓存岗位返回 403 ROLE_NOT_ALLOWED 时，getSession 清除陈旧岗位并按会话默认岗位恢复，但显式 selectRole 仍严格拒绝', async () => {
    const requestedHeaders: Array<string | null> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname
      const roleHeader = new Headers(init?.headers).get(PRACTITIONER_ROLE_HEADER)
      if (path === '/api/auth/context') {
        requestedHeaders.push(roleHeader)
        if (roleHeader === 'practitioner-role-stale-other-user') {
          return Response.json(
            { error: { code: 'ROLE_NOT_ALLOWED', message: 'The requested Practitioner Role is not granted or active for this account' } },
            { status: 403 },
          )
        }
        return Response.json(buildSession('registrar'))
      }
      return Response.json({})
    }))

    setPagePractitionerRole('practitioner-role-stale-other-user')
    const recovered = await getSession()
    expect(recovered.actor.practitionerRoleId).toBe('practitioner-role-registrar')
    expect(getPagePractitionerRole()).toBe('practitioner-role-registrar')
    expect(requestedHeaders).toEqual(['practitioner-role-stale-other-user', null])

    await expect(selectRole('practitioner-role-stale-other-user')).rejects.toMatchObject({
      code: 'ROLE_NOT_ALLOWED',
      status: 403,
    })
    expect(getPagePractitionerRole()).toBe('practitioner-role-registrar')
  })

  it('getSession 收到 401 时清空 window.name 中的页面级岗位', async () => {
    setPagePractitionerRole('practitioner-role-outpatient-doctor')
    expect(window.name).toBe(`${PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX}practitioner-role-outpatient-doctor`)
    expect(getPagePractitionerRole()).toBe('practitioner-role-outpatient-doctor')

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/auth/context') {
        return Response.json(
          { error: { code: 'AUTHENTICATION_REQUIRED', message: 'Sign in required' } },
          { status: 401 },
        )
      }
      return Response.json({})
    }))

    await expect(getSession()).rejects.toMatchObject({
      code: 'AUTHENTICATION_REQUIRED',
      status: 401,
    })
    expect(window.name).toBe('')
    expect(getPagePractitionerRole()).toBeNull()
  })

  it('signOut 请求返回 401 失败时仍通过 finally 清空 window.name 中的页面级岗位', async () => {
    setPagePractitionerRole('practitioner-role-outpatient-doctor')
    expect(window.name).toBe(`${PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX}practitioner-role-outpatient-doctor`)

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/auth/sign-out') {
        return Response.json(
          { error: { code: 'AUTHENTICATION_REQUIRED', message: 'Session already expired' } },
          { status: 401 },
        )
      }
      return Response.json({})
    }))

    await expect(signOut()).rejects.toMatchObject({
      code: 'AUTHENTICATION_REQUIRED',
      status: 401,
    })
    expect(window.name).toBe('')
    expect(getPagePractitionerRole()).toBeNull()
  })

  it('在途 getSession 晚于 selectRole 返回时，不以陈旧岗位覆写 window.name', async () => {
    let resolveStaleGetSession!: (response: Response) => void
    const staleGetSessionPromise = new Promise<Response>((resolve) => {
      resolveStaleGetSession = resolve
    })
    let getSessionRequestStarted = false

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname
      const roleHeader = new Headers(init?.headers).get(PRACTITIONER_ROLE_HEADER)
      if (path === '/api/auth/context') {
        if (roleHeader === 'practitioner-role-outpatient-doctor') {
          return Promise.resolve(Response.json(buildSession('outpatient-doctor')))
        }
        getSessionRequestStarted = true
        return staleGetSessionPromise
      }
      return Promise.resolve(Response.json({}))
    }))

    const inFlightSession = getSession()
    expect(getSessionRequestStarted).toBe(true)

    const switched = await selectRole('practitioner-role-outpatient-doctor')
    expect(switched.actor.practitionerRoleId).toBe('practitioner-role-outpatient-doctor')
    expect(window.name).toBe(`${PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX}practitioner-role-outpatient-doctor`)
    expect(getPagePractitionerRole()).toBe('practitioner-role-outpatient-doctor')

    // 早期发起的 getSession 晚到并返回旧默认岗位 registrar，受 roleSelectionRevision 保护不得回写 window.name
    resolveStaleGetSession(Response.json(buildSession('registrar')))
    const staleSession = await inFlightSession
    expect(staleSession.actor.practitionerRoleId).toBe('practitioner-role-registrar')
    expect(window.name).toBe(`${PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX}practitioner-role-outpatient-doctor`)
    expect(getPagePractitionerRole()).toBe('practitioner-role-outpatient-doctor')
  })

  it('setPagePractitionerRole 写入 window.name 后若外部将 window.name 清空为空串，getPagePractitionerRole 返回 null 而非陈旧内存态', () => {
    setPagePractitionerRole('practitioner-role-registrar')
    expect(window.name).toBe(`${PAGE_PRACTITIONER_ROLE_WINDOW_NAME_PREFIX}practitioner-role-registrar`)
    expect(getPagePractitionerRole()).toBe('practitioner-role-registrar')

    window.name = ''
    expect(getPagePractitionerRole()).toBeNull()
    expect(getPagePractitionerRole()).toBeNull()
  })
})
