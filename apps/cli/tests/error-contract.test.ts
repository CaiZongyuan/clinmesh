import type { AgentCapabilityGrantPurpose } from '@clinmesh/contracts/agent'
import type { WorldMode } from '@clinmesh/contracts/his'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.ts'
import { createHttpExecutor } from '../src/http-executor.ts'
import { createProfileStore } from '../src/profile-store.ts'

function captureStream() {
  let value = ''
  return {
    stream: { write: (chunk: string) => { value += chunk } },
    value: () => value,
  }
}

function makeHumanContext(worldMode: WorldMode = 'sandbox') {
  return {
    actor: {
      actorId: 'actor-administrator',
      actorKind: 'human' as const,
      epoch: 'epoch-1',
      locationId: 'location-administrator',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-administrator',
      practitionerRoleId: 'practitioner-role-administrator',
      roleCode: 'administrator' as const,
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    },
    availableRoles: [],
    user: {
      email: 'admin@demo.clinmesh.local',
      id: 'user-administrator',
      name: '合成管理员',
    },
    worldMode,
  }
}

function makeAgentContext(input: {
  readonly operationIds: readonly string[]
  readonly purpose: AgentCapabilityGrantPurpose
  readonly worldMode: WorldMode
}) {
  return {
    actor: {
      actorId: 'agent-actor-1',
      epoch: 'epoch-1',
      locationId: 'location-outpatient-doctor',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-outpatient-doctor',
      practitionerRoleId: 'practitioner-role-outpatient-doctor',
      roleCode: 'outpatient-doctor' as const,
      scenarioRunId: 'scenario-run-1',
      workspaceId: 'workspace-demo',
    },
    agent: {
      agentClientId: '11111111-1111-4111-8111-111111111111',
      name: 'Synthetic CLI test agent',
    },
    grant: {
      expiresAt: '2026-12-08T01:00:00.000Z',
      grantId: '22222222-2222-4222-8222-222222222222',
      operationIds: [...input.operationIds],
      policyVersion: 1,
      purpose: input.purpose,
    },
    purpose: input.purpose,
    worldMode: input.worldMode,
  }
}

describe('clinmesh error contract', () => {
  it('returns one structured error for an unknown command without Commander prose', async () => {
    const stdout = captureStream()
    const stderr = captureStream()

    const exitCode = await runCli(
      ['unknown-command'],
      { stderr: stderr.stream, stdout: stdout.stream },
    )

    expect(exitCode).toBe(2)
    expect(stdout.value()).toBe('')
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code: 'invalid_command',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'validation',
      },
      ok: false,
    })
  })

  it('rejects table output in Agent context before executing an operation', async () => {
    const stdout = captureStream()
    const stderr = captureStream()
    const execute = vi.fn()

    const exitCode = await runCli([
      'reference', 'diagnoses', 'search',
      '--query', '糖尿病',
      '--output', 'table',
    ], { stderr: stderr.stream, stdout: stdout.stream }, {
      authMode: 'agent',
      execute,
    })

    expect(exitCode).toBe(2)
    expect(stdout.value()).toBe('')
    expect(execute).not.toHaveBeenCalled()
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code: 'invalid_output_mode',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'validation',
      },
      ok: false,
    })
  })

  it('rejects a human profile in Agent context before executing an operation', async () => {
    const stdout = captureStream()
    const stderr = captureStream()
    const execute = vi.fn()

    const exitCode = await runCli([
      'reference', 'diagnoses', 'search',
      '--query', '糖尿病',
      '--profile', 'doctor',
    ], { stderr: stderr.stream, stdout: stdout.stream }, {
      authMode: 'agent',
      execute,
    })

    expect(exitCode).toBe(3)
    expect(stdout.value()).toBe('')
    expect(execute).not.toHaveBeenCalled()
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code: 'human_profile_forbidden',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'authentication',
      },
      ok: false,
    })
  })

  it('classifies a workspace-escaping input path before executing an operation', async () => {
    const stdout = captureStream()
    const stderr = captureStream()
    const execute = vi.fn()

    const exitCode = await runCli([
      'encounter', 'diagnosis', 'draft', 'set',
      '--input', '@../outside.json',
      '--idempotency-key', 'diagnosis-draft-path-error',
    ], { stderr: stderr.stream, stdout: stdout.stream }, {
      cwd: '/synthetic/workspace',
      execute,
    })

    expect(exitCode).toBe(2)
    expect(stdout.value()).toBe('')
    expect(execute).not.toHaveBeenCalled()
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code: 'invalid_input_source',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'validation',
      },
      ok: false,
    })
  })

  it('rejects a workspace symlink that resolves to an external input file', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'clinmesh-input-workspace-'))
    const outside = await mkdtemp(join(tmpdir(), 'clinmesh-input-outside-'))
    try {
      const outsidePath = join(outside, 'patient.json')
      await writeFile(outsidePath, JSON.stringify({
        birthDate: '1992-05-06',
        gender: 'female',
        identifier: 'SYN-SYMLINK-1',
        name: '合成患者',
      }))
      await symlink(outsidePath, join(workspace, 'patient.json'))
      const unconfirmedStdout = captureStream()
      const unconfirmedStderr = captureStream()
      const execute = vi.fn()

      const unconfirmedExitCode = await runCli([
        'patient', 'create',
        '--input', '@patient.json',
        '--idempotency-key', 'patient-symlink-input-1',
      ], { stderr: unconfirmedStderr.stream, stdout: unconfirmedStdout.stream }, { cwd: workspace, execute })

      expect(unconfirmedExitCode).toBe(10)
      expect(unconfirmedStdout.value()).toBe('')
      expect(execute).not.toHaveBeenCalled()
      expect(JSON.parse(unconfirmedStderr.value())).toMatchObject({
        error: {
          code: 'confirmation_required',
          outcome: 'definitely_not_sent',
          retryable: false,
          type: 'confirmation',
        },
        ok: false,
      })

      const stdout = captureStream()
      const stderr = captureStream()

      const exitCode = await runCli([
        'patient', 'create',
        '--yes',
        '--input', '@patient.json',
        '--idempotency-key', 'patient-symlink-input-1',
      ], { stderr: stderr.stream, stdout: stdout.stream }, { cwd: workspace, execute })

      expect(exitCode).toBe(2)
      expect(stdout.value()).toBe('')
      expect(execute).not.toHaveBeenCalled()
      expect(JSON.parse(stderr.value())).toMatchObject({
        error: { code: 'invalid_input_source', type: 'validation' },
        ok: false,
      })
    } finally {
      await Promise.all([
        rm(workspace, { force: true, recursive: true }),
        rm(outside, { force: true, recursive: true }),
      ])
    }
  })

  it('classifies conflicting structured and typed input as validation before execution', async () => {
    const stdout = captureStream()
    const stderr = captureStream()
    const execute = vi.fn()

    const exitCode = await runCli([
      'reference', 'diagnoses', 'search',
      '--query', '糖尿病',
      '--input', '-',
    ], { stderr: stderr.stream, stdout: stdout.stream }, {
      execute,
      readStdin: async () => '{}',
    })

    expect(exitCode).toBe(2)
    expect(stdout.value()).toBe('')
    expect(execute).not.toHaveBeenCalled()
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code: 'input_source_conflict',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'validation',
      },
      ok: false,
    })
  })

  it('classifies a missing human profile as configuration without issuing a request', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-missing-profile-'))
    try {
      const stdout = captureStream()
      const stderr = captureStream()
      const fetch = vi.fn()
      const profiles = createProfileStore({ directory })

      const exitCode = await runCli(
        ['agent', 'client', 'list', '--profile', 'missing'],
        { stderr: stderr.stream, stdout: stdout.stream },
        { fetch, profiles },
      )

      expect(exitCode).toBe(3)
      expect(stdout.value()).toBe('')
      expect(fetch).not.toHaveBeenCalled()
      expect(JSON.parse(stderr.value())).toMatchObject({
        error: {
          code: 'profile_not_found',
          outcome: 'definitely_not_sent',
          retryable: false,
          type: 'config',
        },
        ok: false,
      })
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  })

  it('returns a structured definitely-not-sent validation error', async () => {
    const stdout = captureStream()
    const stderr = captureStream()
    const execute = vi.fn()

    const exitCode = await runCli([
      'reference', 'diagnoses', 'search', '--query', '短',
    ], { stderr: stderr.stream, stdout: stdout.stream }, { execute })

    expect(exitCode).toBe(2)
    expect(stdout.value()).toBe('')
    expect(execute).not.toHaveBeenCalled()
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code: 'invalid_input',
        outcome: 'definitely_not_sent',
        param: 'query',
        retryable: false,
        type: 'validation',
      },
      ok: false,
      schemaVersion: 1,
    })
  })

  it('requires explicit confirmation for a high-risk human command', async () => {
    const stdout = captureStream()
    const stderr = captureStream()
    const execute = vi.fn()

    const exitCode = await runCli([
      'encounter', 'complete',
      '--encounter-id', 'encounter-1',
      '--encounter-version', '3',
      '--idempotency-key', 'encounter-complete-call-1',
    ], { stderr: stderr.stream, stdout: stdout.stream }, {
      authMode: 'human',
      execute,
    })

    expect(exitCode).toBe(10)
    expect(stdout.value()).toBe('')
    expect(execute).not.toHaveBeenCalled()
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code: 'confirmation_required',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'confirmation',
      },
      ok: false,
    })
  })

  it('reports a write transport failure as ambiguous without retrying or leaking the token', async () => {
    const stdout = captureStream()
    const stderr = captureStream()
    const fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed'))
    const execute = createHttpExecutor({
      baseUrl: 'http://127.0.0.1:51868',
      credential: { kind: 'agent', token: 'cma_secret_task_token_00000000000000000000' },
      fetch,
    })

    const exitCode = await runCli([
      'encounter', 'diagnosis', 'draft', 'set',
      '--input', '-',
      '--idempotency-key', 'diagnosis-draft-call-ambiguous',
    ], { stderr: stderr.stream, stdout: stdout.stream }, {
      authMode: 'agent',
      execute,
      readContext: async () => makeAgentContext({
        operationIds: ['encounter.diagnosis.draft.set'],
        purpose: 'evaluation',
        worldMode: 'sandbox',
      }),
      readStdin: async () => JSON.stringify({
        encounterId: 'encounter-1',
        encounterVersion: '3',
        entries: [{ catalogItemId: 'diagnosis-1', role: 'primary' }],
        expectedDraftVersion: 0,
      }),
    })

    expect(exitCode).toBe(7)
    expect(fetch).toHaveBeenCalledOnce()
    expect(stdout.value()).toBe('')
    const output = stderr.value()
    expect(output).not.toContain('cma_secret')
    expect(JSON.parse(output)).toMatchObject({
      error: {
        code: 'ambiguous_outcome',
        idempotencyKey: 'diagnosis-draft-call-ambiguous',
        operationId: 'encounter.diagnosis.draft.set',
        outcome: 'ambiguous',
        retryable: false,
        type: 'network',
      },
      ok: false,
    })
  })

  it('preserves a server version conflict as a structured non-retryable error', async () => {
    const correlationId = '01991234-7abc-7def-8abc-0123456789ab'
    const stdout = captureStream()
    const stderr = captureStream()
    const fetch = vi.fn().mockResolvedValue(Response.json({
      error: {
        code: 'EXPECTED_VERSION_CONFLICT',
        conflict: {
          currentVersion: '4',
          expectedVersion: '3',
          owner: 'prescription-draft',
          resource: 'Encounter/encounter-1',
        },
        message: 'The draft version changed',
      },
    }, {
      headers: { 'X-Correlation-Id': correlationId },
      status: 409,
    }))
    const execute = createHttpExecutor({
      baseUrl: 'http://127.0.0.1:51868',
      credential: { kind: 'agent', token: 'cma_secret_task_token_00000000000000000000' },
      fetch,
    })

    const exitCode = await runCli([
      'encounter', 'diagnosis', 'draft', 'set',
      '--input', '-',
      '--idempotency-key', 'diagnosis-draft-call-conflict',
    ], { stderr: stderr.stream, stdout: stdout.stream }, {
      authMode: 'agent',
      execute,
      readContext: async () => makeAgentContext({
        operationIds: ['encounter.diagnosis.draft.set'],
        purpose: 'evaluation',
        worldMode: 'sandbox',
      }),
      readStdin: async () => JSON.stringify({
        encounterId: 'encounter-1',
        encounterVersion: '3',
        entries: [{ catalogItemId: 'diagnosis-1', role: 'primary' }],
        expectedDraftVersion: 0,
      }),
    })

    expect(exitCode).toBe(5)
    expect(stdout.value()).toBe('')
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code: 'EXPECTED_VERSION_CONFLICT',
        correlationId,
        conflict: {
          currentVersion: '4',
          expectedVersion: '3',
          owner: 'prescription-draft',
        },
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'conflict',
      },
      ok: false,
    })
  })

  it.each([
    { code: 'OPERATION_IDENTITY_NOT_ALLOWED', message: 'Operation encounter.diagnosis.draft.set is not allowed for assist Agent Grants' },
    { code: 'OPERATION_WORLD_NOT_ALLOWED', message: 'Operation admin.authored-case-pack.read is not available in the live world' },
  ] as const)('classifies gateway 403 $code as non-retryable authorization failure', async ({ code, message }) => {
    const stdout = captureStream()
    const stderr = captureStream()
    const fetch = vi.fn().mockResolvedValue(Response.json({
      error: { code, message },
    }, { status: 403 }))
    const execute = createHttpExecutor({
      baseUrl: 'http://127.0.0.1:51868',
      credential: { kind: 'agent', token: 'cma_secret_task_token_00000000000000000000' },
      fetch,
    })

    const exitCode = await runCli([
      'encounter', 'diagnosis', 'draft', 'set',
      '--input', '-',
      '--idempotency-key', 'diagnosis-draft-gateway-403',
    ], { stderr: stderr.stream, stdout: stdout.stream }, {
      authMode: 'agent',
      execute,
      readContext: async () => makeAgentContext({
        operationIds: ['encounter.diagnosis.draft.set'],
        purpose: 'evaluation',
        worldMode: 'sandbox',
      }),
      readStdin: async () => JSON.stringify({
        encounterId: 'encounter-1',
        encounterVersion: '3',
        entries: [{ catalogItemId: 'diagnosis-1', role: 'primary' }],
        expectedDraftVersion: 0,
      }),
    })

    expect(exitCode).toBe(3)
    expect(stdout.value()).toBe('')
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code,
        message,
        operationId: 'encounter.diagnosis.draft.set',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'authorization',
      },
      ok: false,
    })
  })

  it('locally intercepts sandbox-only operations in an injected live world without sending business HTTP requests', async () => {
    for (const authMode of ['human', 'agent'] as const) {
      const stdout = captureStream()
      const stderr = captureStream()
      const execute = vi.fn()
      const exitCode = await runCli([
        'admin', 'authored-case-pack', 'get',
      ], { stderr: stderr.stream, stdout: stdout.stream }, {
        authMode,
        execute,
        readContext: async () => authMode === 'human'
          ? makeHumanContext('live')
          : makeAgentContext({
              operationIds: ['admin.authored-case-pack.read'],
              purpose: 'assist',
              worldMode: 'live',
            }),
      })

      expect(exitCode, authMode).toBe(3)
      expect(stdout.value(), authMode).toBe('')
      expect(execute, authMode).not.toHaveBeenCalled()
      expect(JSON.parse(stderr.value()), authMode).toMatchObject({
        error: {
          code: 'OPERATION_WORLD_NOT_ALLOWED',
          message: 'Operation admin.authored-case-pack.read is not available in the live world',
          operationId: 'admin.authored-case-pack.read',
          outcome: 'definitely_not_sent',
          retryable: false,
          type: 'authorization',
        },
        ok: false,
        schemaVersion: 1,
      })
    }
  })

  it('locally intercepts disallowed Agent allowlist and identity checks in fixed order without sending business HTTP requests', async () => {
    const cases = [
      {
        expectedCode: 'OPERATION_IDENTITY_NOT_ALLOWED',
        expectedMessage: 'Operation encounter.diagnosis.draft.set is not allowed for assist Agent Grants',
        label: 'allowlisted assist write in sandbox',
        operationIds: ['encounter.diagnosis.draft.set'],
        purpose: 'assist' as const,
        worldMode: 'sandbox' as const,
      },
      {
        expectedCode: 'OPERATION_NOT_ALLOWED',
        expectedMessage: 'Operation encounter.diagnosis.draft.set is not allowed by this Agent Grant',
        label: 'ungranted evaluation write in sandbox',
        operationIds: ['patient.search'],
        purpose: 'evaluation' as const,
        worldMode: 'sandbox' as const,
      },
      {
        expectedCode: 'OPERATION_IDENTITY_NOT_ALLOWED',
        expectedMessage: 'Operation encounter.diagnosis.draft.set is not allowed for evaluation Agent Grants',
        label: 'allowlisted evaluation write in injected live',
        operationIds: ['encounter.diagnosis.draft.set'],
        purpose: 'evaluation' as const,
        worldMode: 'live' as const,
      },
    ]
    for (const testCase of cases) {
      const stdout = captureStream()
      const stderr = captureStream()
      const execute = vi.fn()
      const exitCode = await runCli([
        'encounter', 'diagnosis', 'draft', 'set',
        '--input', '-',
        '--idempotency-key', 'local-identity-deny-1',
      ], { stderr: stderr.stream, stdout: stdout.stream }, {
        authMode: 'agent',
        execute,
        readContext: async () => makeAgentContext({
          operationIds: testCase.operationIds,
          purpose: testCase.purpose,
          worldMode: testCase.worldMode,
        }),
        readStdin: async () => JSON.stringify({
          encounterId: 'encounter-1',
          encounterVersion: '3',
          entries: [{ catalogItemId: 'diagnosis-1', role: 'primary' }],
          expectedDraftVersion: 0,
        }),
      })

      expect(exitCode, testCase.label).toBe(3)
      expect(stdout.value(), testCase.label).toBe('')
      expect(execute, testCase.label).not.toHaveBeenCalled()
      expect(JSON.parse(stderr.value()), testCase.label).toMatchObject({
        error: {
          code: testCase.expectedCode,
          idempotencyKey: 'local-identity-deny-1',
          message: testCase.expectedMessage,
          operationId: 'encounter.diagnosis.draft.set',
          outcome: 'definitely_not_sent',
          retryable: false,
          type: 'authorization',
        },
        ok: false,
        schemaVersion: 1,
      })
    }

    // Ungranted read operation is also rejected locally at Step 2 with OPERATION_NOT_ALLOWED
    const readStdout = captureStream()
    const readStderr = captureStream()
    const readExecute = vi.fn()
    const readExitCode = await runCli([
      'patient', 'search', '--query', '合成患者',
    ], { stderr: readStderr.stream, stdout: readStdout.stream }, {
      authMode: 'agent',
      execute: readExecute,
      readContext: async () => makeAgentContext({
        operationIds: ['fhir.metadata.read'],
        purpose: 'assist',
        worldMode: 'sandbox',
      }),
    })
    expect(readExitCode).toBe(3)
    expect(readStdout.value()).toBe('')
    expect(readExecute).not.toHaveBeenCalled()
    expect(JSON.parse(readStderr.value())).toMatchObject({
      error: {
        code: 'OPERATION_NOT_ALLOWED',
        operationId: 'patient.search',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'authorization',
      },
      ok: false,
      schemaVersion: 1,
    })
  })

  it('fails closed with protocol error (exit code 8) when context show receives an invalid Agent context payload', async () => {
    const stdout = captureStream()
    const stderr = captureStream()
    const invalidContext = {
      ...makeAgentContext({
        operationIds: ['patient.search'],
        purpose: 'assist',
        worldMode: 'sandbox',
      }),
      purpose: 'evaluation',
    }

    const exitCode = await runCli(
      ['context', 'show'],
      { stderr: stderr.stream, stdout: stdout.stream },
      { authMode: 'agent', readContext: async () => invalidContext },
    )

    expect(exitCode).toBe(8)
    expect(stdout.value()).toBe('')
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code: 'invalid_response',
        operationId: 'agent.context.read',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'protocol',
      },
      ok: false,
    })
  })

  it('fails closed with protocol error when server context omits worldMode', async () => {
    const stdout = captureStream()
    const stderr = captureStream()
    const execute = vi.fn()
    const { worldMode: _omitted, ...legacyContext } = makeHumanContext('sandbox')

    const exitCode = await runCli([
      'patient', 'search', '--query', '合成患者',
    ], { stderr: stderr.stream, stdout: stdout.stream }, {
      authMode: 'human',
      execute,
      readContext: async () => legacyContext,
    })

    expect(exitCode).toBe(8)
    expect(stdout.value()).toBe('')
    expect(execute).not.toHaveBeenCalled()
    expect(JSON.parse(stderr.value())).toMatchObject({
      error: {
        code: 'invalid_response',
        operationId: 'patient.search',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'protocol',
      },
      ok: false,
    })
  })
})
