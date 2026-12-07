import type { SessionContext } from '@clinmesh/contracts/his'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiClientError, runWithAdministratorRole } from './api-client.ts'

function sessionFor(roleCode: 'administrator' | 'outpatient-doctor', overrides?: Partial<SessionContext>): SessionContext {
  const practitionerRoleId = roleCode === 'administrator'
    ? 'practitioner-role-administrator'
    : 'practitioner-role-outpatient-doctor'
  return {
    actor: {
      actorId: 'actor-administrator',
      epoch: 'epoch-1',
      locationId: roleCode === 'administrator' ? 'location-administrator' : 'location-clinic',
      organizationId: 'organization-clinmesh',
      practitionerId: roleCode === 'administrator' ? 'practitioner-administrator' : 'practitioner-outpatient-doctor',
      practitionerRoleId,
      roleCode,
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    },
    availableRoles: [
      {
        code: 'administrator',
        id: 'practitioner-role-administrator',
        locationId: 'location-administrator',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-administrator',
        practitionerName: '合成管理员',
      },
      {
        code: 'outpatient-doctor',
        id: 'practitioner-role-outpatient-doctor',
        locationId: 'location-clinic',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-outpatient-doctor',
        practitionerName: '合成门诊医生',
      },
    ],
    user: {
      email: 'admin@demo.clinmesh.local',
      id: 'user-administrator',
      name: '合成管理员',
    },
    ...overrides,
  }
}

interface RoleCall {
  body: unknown
  method: string
  path: string
}

function stubRoleFetch(handler: (call: RoleCall) => Response): RoleCall[] {
  const calls: RoleCall[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: RoleCall = {
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      method: init?.method ?? 'GET',
      path: new URL(String(input), 'http://localhost').pathname,
    }
    calls.push(call)
    return handler(call)
  }))
  return calls
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('runWithAdministratorRole', () => {
  it('runs action directly without switching role when already administrator', async () => {
    const calls = stubRoleFetch(() => new Response('{}', { status: 500 }))
    const action = vi.fn(async () => 'done')
    const result = await runWithAdministratorRole(sessionFor('administrator'), action)
    expect(result).toBe('done')
    expect(action).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([])
  })

  it('rejects with 403 ROLE_NOT_ALLOWED without calling fetch when administrator role is unavailable', async () => {
    const calls = stubRoleFetch(() => new Response('{}', { status: 500 }))
    const doctorOnly = sessionFor('outpatient-doctor', {
      availableRoles: [sessionFor('outpatient-doctor').availableRoles[1]!],
    })
    const action = vi.fn(async () => 'never')
    await expect(runWithAdministratorRole(doctorOnly, action)).rejects.toMatchObject({
      code: 'ROLE_NOT_ALLOWED',
      status: 403,
    })
    expect(action).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it('rejects with 403 ROLE_NOT_ALLOWED without calling fetch when previous practitionerRoleId is missing', async () => {
    const calls = stubRoleFetch(() => new Response('{}', { status: 500 }))
    const base = sessionFor('outpatient-doctor')
    const missingRoleId: SessionContext = {
      ...base,
      actor: { ...base.actor, practitionerRoleId: '' },
    }
    const action = vi.fn(async () => 'never')
    await expect(runWithAdministratorRole(missingRoleId, action)).rejects.toMatchObject({
      code: 'ROLE_NOT_ALLOWED',
      status: 403,
    })
    expect(action).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it('switches to administrator, runs action, and restores previous doctor role in exact sequence', async () => {
    const events: string[] = []
    const calls = stubRoleFetch((call) => {
      const roleId = (call.body as { practitionerRoleId: string }).practitionerRoleId
      events.push(`role:${roleId}`)
      return Response.json(sessionFor(roleId === 'practitioner-role-administrator' ? 'administrator' : 'outpatient-doctor'))
    })
    const result = await runWithAdministratorRole(sessionFor('outpatient-doctor'), async () => {
      events.push('action')
      return { ok: true }
    })
    expect(result).toEqual({ ok: true })
    expect(events).toEqual([
      'role:practitioner-role-administrator',
      'action',
      'role:practitioner-role-outpatient-doctor',
    ])
    expect(calls).toEqual([
      { body: { practitionerRoleId: 'practitioner-role-administrator' }, method: 'POST', path: '/api/auth/role' },
      { body: { practitionerRoleId: 'practitioner-role-outpatient-doctor' }, method: 'POST', path: '/api/auth/role' },
    ])
  })

  it('restores doctor role and rethrows original error when action fails', async () => {
    const calls = stubRoleFetch((call) => {
      const roleId = (call.body as { practitionerRoleId: string }).practitionerRoleId
      return Response.json(sessionFor(roleId === 'practitioner-role-administrator' ? 'administrator' : 'outpatient-doctor'))
    })
    const onRestoreFailed = vi.fn()
    const businessError = new ApiClientError(409, 'EXPECTED_VERSION_CONFLICT', 'Version conflict')
    await expect(
      runWithAdministratorRole(
        sessionFor('outpatient-doctor'),
        async () => { throw businessError },
        onRestoreFailed,
      ),
    ).rejects.toBe(businessError)
    expect(onRestoreFailed).not.toHaveBeenCalled()
    expect(calls.map(call => call.body)).toEqual([
      { practitionerRoleId: 'practitioner-role-administrator' },
      { practitionerRoleId: 'practitioner-role-outpatient-doctor' },
    ])
  })

  it('does not invoke action when switching to administrator fails', async () => {
    const calls = stubRoleFetch(() => Response.json(
      { error: { code: 'ROLE_NOT_ALLOWED', correlationId: '00000000-0000-4000-8000-000000000001', message: 'Forbidden' } },
      { status: 403 },
    ))
    const action = vi.fn(async () => 'never')
    await expect(runWithAdministratorRole(sessionFor('outpatient-doctor'), action)).rejects.toMatchObject({
      code: 'ROLE_NOT_ALLOWED',
      status: 403,
    })
    expect(action).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
  })

  it('calls onRestoreFailed and throws restore error when action succeeds but restoring role fails', async () => {
    let switchCount = 0
    stubRoleFetch(() => {
      switchCount += 1
      if (switchCount === 1) return Response.json(sessionFor('administrator'))
      return Response.json(
        { error: { code: 'INTERNAL_ERROR', correlationId: '00000000-0000-4000-8000-000000000002', message: 'Restore failed' } },
        { status: 500 },
      )
    })
    const onRestoreFailed = vi.fn()
    await expect(
      runWithAdministratorRole(
        sessionFor('outpatient-doctor'),
        async () => 'corrected',
        onRestoreFailed,
      ),
    ).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      status: 500,
    })
    expect(onRestoreFailed).toHaveBeenCalledTimes(1)
  })

  it('calls onRestoreFailed and preserves original business error when both action and restore fail', async () => {
    let switchCount = 0
    stubRoleFetch(() => {
      switchCount += 1
      if (switchCount === 1) return Response.json(sessionFor('administrator'))
      return Response.json(
        { error: { code: 'INTERNAL_ERROR', correlationId: '00000000-0000-4000-8000-000000000003', message: 'Restore failed' } },
        { status: 500 },
      )
    })
    const onRestoreFailed = vi.fn()
    const businessError = new ApiClientError(409, 'REPORT_CONFLICT', 'Revision conflict')
    await expect(
      runWithAdministratorRole(
        sessionFor('outpatient-doctor'),
        async () => { throw businessError },
        onRestoreFailed,
      ),
    ).rejects.toBe(businessError)
    expect(onRestoreFailed).toHaveBeenCalledTimes(1)
  })

  it('serializes concurrent administrator role switches so one restore never revokes another in-flight action', async () => {
    let activeRole: 'administrator' | 'outpatient-doctor' = 'outpatient-doctor'
    const events: string[] = []
    stubRoleFetch((call) => {
      const roleId = (call.body as { practitionerRoleId: string }).practitionerRoleId
      activeRole = roleId === 'practitioner-role-administrator' ? 'administrator' : 'outpatient-doctor'
      events.push(`role:${activeRole}`)
      return Response.json(sessionFor(activeRole))
    })

    let releaseFirstAction: (() => void) | undefined
    const firstActionGate = new Promise<void>((resolve) => {
      releaseFirstAction = resolve
    })

    const first = runWithAdministratorRole(sessionFor('outpatient-doctor'), async () => {
      events.push(`action1:start:${activeRole}`)
      await firstActionGate
      events.push(`action1:end:${activeRole}`)
      return 'first'
    })
    const second = runWithAdministratorRole(sessionFor('outpatient-doctor'), async () => {
      events.push(`action2:${activeRole}`)
      return 'second'
    })

    // Flush microtasks so first enters action1 while second waits in the queue.
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    releaseFirstAction?.()

    await expect(Promise.all([first, second])).resolves.toEqual(['first', 'second'])
    expect(events).toEqual([
      'role:administrator',
      'action1:start:administrator',
      'action1:end:administrator',
      'role:outpatient-doctor',
      'role:administrator',
      'action2:administrator',
      'role:outpatient-doctor',
    ])
  })

  it('continues running queued calls after a previous call fails', async () => {
    let activeRole: 'administrator' | 'outpatient-doctor' = 'outpatient-doctor'
    stubRoleFetch((call) => {
      const roleId = (call.body as { practitionerRoleId: string }).practitionerRoleId
      activeRole = roleId === 'practitioner-role-administrator' ? 'administrator' : 'outpatient-doctor'
      return Response.json(sessionFor(activeRole))
    })

    const first = runWithAdministratorRole(sessionFor('outpatient-doctor'), async () => {
      throw new ApiClientError(409, 'REPORT_CONFLICT', 'First failed')
    })
    const second = runWithAdministratorRole(sessionFor('outpatient-doctor'), async () => {
      expect(activeRole).toBe('administrator')
      return 'second-ok'
    })

    await expect(first).rejects.toMatchObject({ code: 'REPORT_CONFLICT', status: 409 })
    await expect(second).resolves.toBe('second-ok')
    expect(activeRole).toBe('outpatient-doctor')
  })
})
