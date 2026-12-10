import { describe, expect, it, vi } from 'vitest'
import { listActiveHisOperations, listHisOperations } from '@clinmesh/contracts/his-operations'
import { runCli } from '../src/cli.ts'

function captureStream() {
  let value = ''
  return {
    stream: {
      write(chunk: string) {
        value += chunk
      },
    },
    value: () => value,
  }
}

describe('clinmesh operations', () => {
  it('lists the local HIS operation catalog as one JSON envelope', async () => {
    const stdout = captureStream()
    const stderr = captureStream()

    const exitCode = await runCli(['operations', 'list'], {
      stderr: stderr.stream,
      stdout: stdout.stream,
    })

    expect(exitCode).toBe(0)
    expect(stderr.value()).toBe('')
    const envelope = JSON.parse(stdout.value())
    expect(envelope).toMatchObject({
      data: { operations: expect.any(Array) },
      ok: true,
      schemaVersion: 1,
    })
    expect(envelope.data.operations).toHaveLength(listHisOperations().length)
    expect(envelope.data.operations.find((operation: { id: string }) => operation.id === 'admin.laboratory-services.candidates.search')).toEqual({
      cliPath: ['admin', 'laboratory-services', 'candidates', 'search'],
      handlerOwner: 'LaboratoryServicePublisher',
      id: 'admin.laboratory-services.candidates.search',
      identities: ['agent', 'human'],
      mode: 'query',
      previewToken: 'none',
      risk: 'read',
      roles: ['administrator'],
      skill: 'clinmesh-administrator',
      summary: '查询默认启用的 laboratory-cn 单项与组合；其他来源须显式指定',
      version: 3,
      worlds: ['sandbox', 'live'],
    })
    expect(envelope.data.operations.find((operation: { id: string }) => operation.id === 'admin.authored-case-pack.read')).toMatchObject({
      id: 'admin.authored-case-pack.read',
      identities: ['agent', 'human'],
      worlds: ['sandbox'],
    })
    expect(envelope.data.operations.find((operation: { id: string }) => operation.id === 'patient.create')).toMatchObject({
      id: 'patient.create',
      identities: ['human'],
      mode: 'command',
      worlds: ['sandbox', 'live'],
    })
    expect(envelope.data.operations.find((operation: { id: string }) => operation.id === 'encounter.diagnosis.draft.set')).toMatchObject({
      id: 'encounter.diagnosis.draft.set',
      identities: ['human'],
      mode: 'draft',
      worlds: ['sandbox', 'live'],
    })
    expect(envelope.data.operations.find((operation: { id: string }) => operation.id === 'encounter.clinical-document.sign.cancel')).toMatchObject({
      id: 'encounter.clinical-document.sign.cancel',
      identities: ['agent', 'human'],
      mode: 'command',
      worlds: ['sandbox', 'live'],
    })
    expect(envelope.data.operations.find((operation: { id: string }) => operation.id === 'payment.preview')).toMatchObject({
      id: 'payment.preview',
      identities: ['agent', 'human'],
      mode: 'preview',
      worlds: ['sandbox', 'live'],
    })
  })

  it('renders machine-readable input and output schemas without exposing the raw route', async () => {
    const stdout = captureStream()
    const stderr = captureStream()

    const exitCode = await runCli(
      ['operations', 'schema', 'reference.diagnoses.search'],
      { stderr: stderr.stream, stdout: stdout.stream },
    )

    expect(exitCode).toBe(0)
    expect(stderr.value()).toBe('')
    const envelope = JSON.parse(stdout.value())
    expect(envelope).toMatchObject({
      data: {
        operation: {
          cliPath: ['reference', 'diagnoses', 'search'],
          id: 'reference.diagnoses.search',
          inputSchema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            additionalProperties: false,
            properties: {
              conceptId: { minLength: 1, type: 'string' },
              page: { default: 1, type: 'integer' },
              pageSize: { default: 20, maximum: 50, type: 'integer' },
              query: { maxLength: 100, minLength: 3, type: 'string' },
            },
            type: 'object',
          },
          outputSchema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
          },
          requirements: {
            expectedVersions: false,
            idempotency: 'none',
          },
          version: 3,
        },
      },
      ok: true,
      schemaVersion: 1,
    })
    expect(stdout.value()).not.toContain('/api/his/v1')

    const writeStdout = captureStream()
    const writeStderr = captureStream()
    const writeExitCode = await runCli(
      ['operations', 'schema', 'patient.create'],
      { stderr: writeStderr.stream, stdout: writeStdout.stream },
    )
    expect(writeExitCode).toBe(0)
    expect(writeStderr.value()).toBe('')
    expect(JSON.parse(writeStdout.value())).toMatchObject({
      data: {
        operation: {
          id: 'patient.create',
          identities: ['human'],
          mode: 'command',
          worlds: ['sandbox', 'live'],
        },
      },
      ok: true,
    })
  })

  it('renders successful human discovery as an ASCII table on request', async () => {
    const stdout = captureStream()
    const stderr = captureStream()

    const exitCode = await runCli(
      ['operations', 'list', '--output', 'table'],
      { stderr: stderr.stream, stdout: stdout.stream },
      { authMode: 'human' },
    )

    expect(exitCode).toBe(0)
    expect(stderr.value()).toBe('')
    expect(stdout.value()).toContain('cliPath')
    expect(stdout.value()).toContain('reference.diagnoses.search')
    expect(() => JSON.parse(stdout.value())).toThrow()
  })

  it('filters operations list via --profile, CLINMESH_PROFILE defaultProfile, and agent live discovery, and forbids --profile in agent mode', async () => {
    const sliceBooted = ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'outpatient'] as const
    const activeOps = listActiveHisOperations({ enabledModules: sliceBooted, worldMode: 'sandbox' })
    const livePayload = {
      bootedModules: [...sliceBooted],
      operations: activeOps.map(op => ({
        cliPath: [...op.cliPath],
        id: op.id,
        identities: [...op.identities],
        mode: op.mode,
        ownerModule: op.ownerModule,
        risk: op.risk,
        roles: [...op.roles],
        summary: op.summary,
        version: op.version,
        worlds: [...op.worlds],
      })),
      worldMode: 'sandbox' as const,
    }

    // 1. Human mode with explicit --profile
    const readHuman = vi.fn().mockResolvedValue(livePayload)
    const stdoutHuman = captureStream()
    const stderrHuman = captureStream()
    const exitHuman = await runCli(
      ['operations', 'list', '--profile', 'doctor'],
      { stderr: stderrHuman.stream, stdout: stdoutHuman.stream },
      { authMode: 'human', readActiveOperations: readHuman },
    )
    expect(exitHuman).toBe(0)
    expect(readHuman).toHaveBeenCalledWith({ profile: 'doctor' })
    const parsedHuman = JSON.parse(stdoutHuman.value()) as {
      data: { bootedModules: string[]; operations: Array<{ id: string }>; worldMode: string }
    }
    expect(parsedHuman.data.bootedModules).toEqual([...sliceBooted])
    expect(parsedHuman.data.worldMode).toBe('sandbox')
    const activeIds = new Set(activeOps.map(op => op.id))
    expect(parsedHuman.data.operations.every(op => activeIds.has(op.id))).toBe(true)
    expect(parsedHuman.data.operations.some(op => op.id === 'patient.create')).toBe(true)
    expect(parsedHuman.data.operations.some(op => op.id === 'inpatient.admissions.list')).toBe(false)
    expect(parsedHuman.data.operations.some(op => op.id === 'inpatient.financial.read')).toBe(false)
    expect(parsedHuman.data.operations.some(op => op.id.startsWith('pharmacy.'))).toBe(false)

    // 2. Human mode honoring defaultProfile (CLINMESH_PROFILE)
    const readEnv = vi.fn().mockResolvedValue(livePayload)
    const stdoutEnv = captureStream()
    const stderrEnv = captureStream()
    const exitEnv = await runCli(
      ['operations', 'list'],
      { stderr: stderrEnv.stream, stdout: stdoutEnv.stream },
      { authMode: 'human', defaultProfile: 'env-doctor', readActiveOperations: readEnv },
    )
    expect(exitEnv).toBe(0)
    expect(readEnv).toHaveBeenCalledWith({ profile: 'env-doctor' })

    // 3. Agent mode live discovery without --profile
    const readAgent = vi.fn().mockResolvedValue(livePayload)
    const stdoutAgent = captureStream()
    const stderrAgent = captureStream()
    const exitAgent = await runCli(
      ['operations', 'list'],
      { stderr: stderrAgent.stream, stdout: stdoutAgent.stream },
      { authMode: 'agent', readActiveOperations: readAgent },
    )
    expect(exitAgent).toBe(0)
    expect(readAgent).toHaveBeenCalledWith()

    // 4. Agent mode rejects --profile with human_profile_forbidden
    const stdoutForbidden = captureStream()
    const stderrForbidden = captureStream()
    const exitForbidden = await runCli(
      ['operations', 'list', '--profile', 'doctor'],
      { stderr: stderrForbidden.stream, stdout: stdoutForbidden.stream },
      { authMode: 'agent', readActiveOperations: readAgent },
    )
    expect(exitForbidden).toBe(3)
    expect(JSON.parse(stderrForbidden.value())).toMatchObject({
      error: {
        code: 'human_profile_forbidden',
        outcome: 'definitely_not_sent',
        retryable: false,
        type: 'authentication',
      },
      ok: false,
    })
  })

  it('distinguishes MODULE_DISABLED, OPERATION_WORLD_NOT_ALLOWED, and OPERATION_NOT_ALLOWED in operations schema', async () => {
    const sliceBooted = ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'outpatient', 'case-simulation'] as const
    const livePayload = {
      bootedModules: [...sliceBooted],
      operations: [
        {
          cliPath: ['reference', 'diagnoses', 'search'],
          id: 'reference.diagnoses.search',
          identities: ['agent', 'human'] as Array<'agent' | 'human'>,
          mode: 'query' as const,
          ownerModule: 'hospital-catalog' as const,
          risk: 'read' as const,
          roles: ['administrator', 'outpatient-doctor', 'inpatient-doctor'],
          summary: 'Search diagnoses',
          version: 3,
          worlds: ['sandbox', 'live'] as Array<'sandbox' | 'live'>,
        },
      ],
      worldMode: 'live' as const,
    }
    const readActive = vi.fn().mockResolvedValue(livePayload)

    // 1. Disabled module -> MODULE_DISABLED (inpatient is not in bootedModules)
    const s1 = captureStream()
    const e1 = captureStream()
    expect(await runCli(
      ['operations', 'schema', 'inpatient.admission.list', '--profile', 'doctor'],
      { stderr: e1.stream, stdout: s1.stream },
      { authMode: 'human', readActiveOperations: readActive },
    )).toBe(3)
    expect(JSON.parse(e1.value())).toMatchObject({
      error: { code: 'MODULE_DISABLED', operationId: 'inpatient.admission.list', outcome: 'definitely_not_sent', retryable: false },
    })

    // 2. Enabled module but sandbox-only operation in live world -> OPERATION_WORLD_NOT_ALLOWED
    const s2 = captureStream()
    const e2 = captureStream()
    expect(await runCli(
      ['operations', 'schema', 'admin.authored-case-pack.read', '--profile', 'admin'],
      { stderr: e2.stream, stdout: s2.stream },
      { authMode: 'human', readActiveOperations: readActive },
    )).toBe(3)
    expect(JSON.parse(e2.value())).toMatchObject({
      error: { code: 'OPERATION_WORLD_NOT_ALLOWED', operationId: 'admin.authored-case-pack.read', outcome: 'definitely_not_sent', retryable: false },
    })

    // 3. Enabled module + live world supported, but absent from caller's allowed list -> OPERATION_NOT_ALLOWED
    const s3 = captureStream()
    const e3 = captureStream()
    expect(await runCli(
      ['operations', 'schema', 'patient.create', '--profile', 'doctor'],
      { stderr: e3.stream, stdout: s3.stream },
      { authMode: 'human', readActiveOperations: readActive },
    )).toBe(3)
    expect(JSON.parse(e3.value())).toMatchObject({
      error: { code: 'OPERATION_NOT_ALLOWED', operationId: 'patient.create', outcome: 'definitely_not_sent', retryable: false },
    })
  })
})
