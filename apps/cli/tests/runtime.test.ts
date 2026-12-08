import { describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.ts'
import { createRuntimeDependencies } from '../src/runtime.ts'

function captureStream() {
  let value = ''
  return {
    stream: { write: (chunk: string) => { value += chunk } },
    value: () => value,
  }
}

describe('CLI runtime credential resolution', () => {
  it.each([
    {
      code: 'agent_token_required',
      env: {
        CLINMESH_AGENT_TASK_ID: 'task-1',
        CLINMESH_SERVER_URL: 'http://127.0.0.1:51868',
      },
    },
    {
      code: 'agent_token_invalid',
      env: {
        CLINMESH_AGENT_TASK_ID: 'task-1',
        CLINMESH_SERVER_URL: 'http://127.0.0.1:51868',
        CLINMESH_TOKEN: 'cma_too_short',
      },
    },
  ])('returns structured authentication error $code before an Agent request', async ({
    code,
    env,
  }) => {
    const fetch = vi.fn()
    const dependencies = createRuntimeDependencies({ env, fetch })
    const stdout = captureStream()
    const stderr = captureStream()

    const exitCode = await runCli(
      ['patient', 'search', '--query', 'Synthetic Patient'],
      { stderr: stderr.stream, stdout: stdout.stream },
      dependencies,
    )

    expect(exitCode).toBe(3)
    expect(fetch).not.toHaveBeenCalled()
    expect(stdout.value()).toBe('')
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code,
        operationId: 'patient.search',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'authentication',
      },
      ok: false,
    })
  })

  it('returns a structured configuration error when Agent server URL is absent', async () => {
    const fetch = vi.fn()
    const dependencies = createRuntimeDependencies({
      env: {
        CLINMESH_AGENT_TASK_ID: 'task-1',
        CLINMESH_TOKEN: `cma_${'a'.repeat(40)}`,
      },
      fetch,
    })
    const stdout = captureStream()
    const stderr = captureStream()

    const exitCode = await runCli(
      ['context', 'show'],
      { stderr: stderr.stream, stdout: stdout.stream },
      dependencies,
    )

    expect(exitCode).toBe(3)
    expect(fetch).not.toHaveBeenCalled()
    expect(stdout.value()).toBe('')
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code: 'server_url_required',
        operationId: 'agent.context.read',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'config',
      },
      ok: false,
    })
  })

  it('returns a structured configuration error when a human operation profile is absent', async () => {
    const fetch = vi.fn()
    const dependencies = createRuntimeDependencies({
      env: { CLINMESH_PROFILE: 'missing' },
      fetch,
      profiles: {
        load: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn(),
        save: vi.fn(),
      },
    })
    const stdout = captureStream()
    const stderr = captureStream()

    const exitCode = await runCli(
      ['patient', 'search', '--query', 'Synthetic Patient'],
      { stderr: stderr.stream, stdout: stdout.stream },
      dependencies,
    )

    expect(exitCode).toBe(3)
    expect(fetch).not.toHaveBeenCalled()
    expect(stdout.value()).toBe('')
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code: 'profile_not_found',
        operationId: 'patient.search',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'config',
      },
      ok: false,
    })
  })

  it('classifies an expired Agent context token as authentication failure', async () => {
    const dependencies = createRuntimeDependencies({
      env: {
        CLINMESH_AGENT_TASK_ID: 'task-1',
        CLINMESH_SERVER_URL: 'http://127.0.0.1:51868',
        CLINMESH_TOKEN: `cma_${'a'.repeat(40)}`,
      },
      fetch: vi.fn().mockResolvedValue(Response.json({
        error: {
          code: 'AGENT_TOKEN_INVALID',
          message: 'The Agent Capability Grant is invalid',
        },
      }, { status: 401 })),
    })
    const stdout = captureStream()
    const stderr = captureStream()

    const exitCode = await runCli(
      ['context', 'show'],
      { stderr: stderr.stream, stdout: stdout.stream },
      dependencies,
    )

    expect(exitCode).toBe(3)
    expect(stdout.value()).toBe('')
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code: 'AGENT_TOKEN_INVALID',
        operationId: 'agent.context.read',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'authentication',
      },
      ok: false,
    })
  })

  it('fails closed in Agent context instead of reading a human profile', async () => {
    const profiles = {
      load: vi.fn().mockResolvedValue({
        cookie: 'better-auth.session_token=human',
        serverUrl: 'http://127.0.0.1:51868',
      }),
      remove: vi.fn(),
      save: vi.fn(),
    }
    const fetch = vi.fn()
    const dependencies = createRuntimeDependencies({
      env: {
        CLINMESH_AGENT_ID: 'agent-1',
        CLINMESH_AGENT_TASK_ID: 'task-1',
        CLINMESH_SERVER_URL: 'http://127.0.0.1:51868',
      },
      fetch,
      profiles,
    })

    await expect(dependencies.execute?.('reference.diagnoses.search', {
      page: 1,
      pageSize: 20,
      query: '糖尿病',
    })).rejects.toThrowError(
      'Agent execution context requires a task-scoped CLINMESH_TOKEN',
    )
    expect(profiles.load).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rejects a malformed injected Agent token before issuing a request', async () => {
    const profiles = {
      load: vi.fn(),
      remove: vi.fn(),
      save: vi.fn(),
    }
    const fetch = vi.fn()
    const dependencies = createRuntimeDependencies({
      env: {
        CLINMESH_AGENT_TASK_ID: 'task-1',
        CLINMESH_SERVER_URL: 'http://127.0.0.1:51868',
        CLINMESH_TOKEN: 'cma_too_short',
      },
      fetch,
      profiles,
    })

    await expect(dependencies.execute?.('reference.diagnoses.search', {
      page: 1,
      pageSize: 20,
      query: '糖尿病',
    })).rejects.toThrowError(
      'Agent execution context requires a task-scoped CLINMESH_TOKEN',
    )
    expect(profiles.load).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('fetches /api/auth/context before human operations and blocks sandbox-only operations in live world without issuing business HTTP requests', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({
      actor: {
        actorId: 'actor-administrator',
        actorKind: 'human',
        epoch: 'epoch-1',
        locationId: 'location-administrator',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-administrator',
        practitionerRoleId: 'practitioner-role-administrator',
        roleCode: 'administrator',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      availableRoles: [],
      user: {
        email: 'admin@demo.clinmesh.local',
        id: 'user-administrator',
        name: '合成管理员',
      },
      worldMode: 'live',
    }))
    const dependencies = createRuntimeDependencies({
      env: { CLINMESH_PROFILE: 'admin' },
      fetch,
      profiles: {
        load: vi.fn().mockResolvedValue({
          cookie: 'better-auth.session_token=admin',
          serverUrl: 'http://127.0.0.1:51868',
        }),
        remove: vi.fn(),
        save: vi.fn(),
      },
    })
    const stdout = captureStream()
    const stderr = captureStream()

    const exitCode = await runCli(
      ['admin', 'authored-case-pack', 'get'],
      { stderr: stderr.stream, stdout: stdout.stream },
      dependencies,
    )

    expect(exitCode).toBe(3)
    expect(stdout.value()).toBe('')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(String(fetch.mock.calls[0]![0])).toBe('http://127.0.0.1:51868/api/auth/context')
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code: 'OPERATION_WORLD_NOT_ALLOWED',
        operationId: 'admin.authored-case-pack.read',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'authorization',
      },
      ok: false,
    })
  })

  it.each([
    {
      expectedCode: 'OPERATION_IDENTITY_NOT_ALLOWED',
      label: 'allowlisted assist Grant write',
      operationIds: ['patient.create'],
    },
    {
      expectedCode: 'OPERATION_NOT_ALLOWED',
      label: 'ungranted assist Grant write',
      operationIds: ['patient.search'],
    },
  ])('fetches /api/agent/v1/context before Agent operations and blocks $label locally without issuing business HTTP requests', async ({
    expectedCode,
    operationIds,
  }) => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({
      actor: {
        actorId: 'agent-actor-1',
        epoch: 'epoch-1',
        locationId: 'location-registrar',
        organizationId: 'organization-clinmesh',
        practitionerId: 'practitioner-registrar',
        practitionerRoleId: 'practitioner-role-registrar',
        roleCode: 'registrar',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      agent: {
        agentClientId: '11111111-1111-4111-8111-111111111111',
        name: 'Synthetic assist agent',
      },
      grant: {
        expiresAt: '2026-12-08T01:00:00.000Z',
        grantId: '22222222-2222-4222-8222-222222222222',
        operationIds,
        policyVersion: 1,
        purpose: 'assist',
      },
      purpose: 'assist',
      worldMode: 'sandbox',
    }))
    const dependencies = createRuntimeDependencies({
      env: {
        CLINMESH_AGENT_TASK_ID: 'task-1',
        CLINMESH_SERVER_URL: 'http://127.0.0.1:51868',
        CLINMESH_TOKEN: `cma_${'a'.repeat(40)}`,
      },
      fetch,
    })
    const stdout = captureStream()
    const stderr = captureStream()

    const exitCode = await runCli(
      ['patient', 'create', '--input', '-', '--idempotency-key', 'runtime-assist-block-1'],
      { stderr: stderr.stream, stdout: stdout.stream },
      {
        ...dependencies,
        readStdin: async () => JSON.stringify({
          birthDate: '1992-05-06',
          gender: 'female',
          identifier: 'SYN-RUNTIME-001',
          name: '合成运行时拦截患者',
        }),
      },
    )

    expect(exitCode).toBe(3)
    expect(stdout.value()).toBe('')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(String(fetch.mock.calls[0]![0])).toBe('http://127.0.0.1:51868/api/agent/v1/context')
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code: expectedCode,
        idempotencyKey: 'runtime-assist-block-1',
        operationId: 'patient.create',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'authorization',
      },
      ok: false,
    })
  })

  it('classifies a 401 context pre-check on a write command as authentication failure without issuing the business write', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({
      error: {
        code: 'AGENT_TOKEN_INVALID',
        message: 'The Agent Capability Grant is invalid',
      },
    }, { status: 401 }))
    const dependencies = createRuntimeDependencies({
      env: {
        CLINMESH_AGENT_TASK_ID: 'task-1',
        CLINMESH_SERVER_URL: 'http://127.0.0.1:51868',
        CLINMESH_TOKEN: `cma_${'b'.repeat(40)}`,
      },
      fetch,
    })
    const stdout = captureStream()
    const stderr = captureStream()

    const exitCode = await runCli(
      ['patient', 'create', '--input', '-', '--idempotency-key', 'runtime-precheck-401-1'],
      { stderr: stderr.stream, stdout: stdout.stream },
      {
        ...dependencies,
        readStdin: async () => JSON.stringify({
          birthDate: '1992-05-06',
          gender: 'female',
          identifier: 'SYN-RUNTIME-401',
          name: '合成预检认证失败患者',
        }),
      },
    )

    expect(exitCode).toBe(3)
    expect(stdout.value()).toBe('')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(String(fetch.mock.calls[0]![0])).toBe('http://127.0.0.1:51868/api/agent/v1/context')
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code: 'AGENT_TOKEN_INVALID',
        operationId: 'patient.create',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'authentication',
      },
      ok: false,
    })
  })

  it('classifies a transport failure during context pre-check on a write command as retryable definitely_not_sent (exit code 4, not ambiguous exit code 7)', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new TypeError('connect ECONNREFUSED'))
    const dependencies = createRuntimeDependencies({
      env: {
        CLINMESH_AGENT_TASK_ID: 'task-1',
        CLINMESH_SERVER_URL: 'http://127.0.0.1:51868',
        CLINMESH_TOKEN: `cma_${'c'.repeat(40)}`,
      },
      fetch,
    })
    const stdout = captureStream()
    const stderr = captureStream()

    const exitCode = await runCli(
      ['patient', 'create', '--input', '-', '--idempotency-key', 'runtime-precheck-net-1'],
      { stderr: stderr.stream, stdout: stdout.stream },
      {
        ...dependencies,
        readStdin: async () => JSON.stringify({
          birthDate: '1992-05-06',
          gender: 'female',
          identifier: 'SYN-RUNTIME-NET',
          name: '合成预检网络失败患者',
        }),
      },
    )

    expect(exitCode).toBe(4)
    expect(stdout.value()).toBe('')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(String(fetch.mock.calls[0]![0])).toBe('http://127.0.0.1:51868/api/agent/v1/context')
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code: 'transport_error',
        operationId: 'patient.create',
        outcome: 'definitely_not_sent',
        retryable: true,
        type: 'network',
      },
      ok: false,
    })
  })
})
