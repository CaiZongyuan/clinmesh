import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  COMPUTE_JOB_SCHEMA_VERSION,
  type ComputeJobRecord,
} from '@clinmesh/contracts/compute-job'
import { Command } from 'commander'
import { describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.ts'
import { registerComputeCommands } from '../src/compute-cli.ts'
import { createProfileStore } from '../src/profile-store.ts'

function captureStream() {
  let value = ''
  return {
    stream: { write: (chunk: string) => { value += chunk } },
    value: () => value,
  }
}

const sampleJobSpec = {
  schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
  idempotencyKey: 'cli-test-job-001',
  kind: 'transformation',
  providerKind: 'trusted-sql',
  title: 'CLI NHANES SQL Transform',
  inputs: [],
  program: {
    entrypoint: 'sql',
    inlineScript: 'SELECT 1 AS ok',
  },
  parameters: {},
  envAllowlist: [],
  timeoutMs: 60_000,
  expectedOutputs: [],
  allowPublishOnVerify: false,
} as const

const sampleJobRecord: ComputeJobRecord = {
  id: 'job-cli-001',
  workspaceId: 'ws-clinmesh',
  idempotencyKey: 'cli-test-job-001',
  kind: 'transformation',
  providerKind: 'trusted-sql',
  title: 'CLI NHANES SQL Transform',
  spec: {
    schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
    idempotencyKey: 'cli-test-job-001',
    kind: 'transformation',
    providerKind: 'trusted-sql',
    title: 'CLI NHANES SQL Transform',
    inputs: [],
    program: {
      entrypoint: 'sql',
      inlineScript: 'SELECT 1 AS ok',
    },
    parameters: {},
    envAllowlist: [],
    timeoutMs: 60_000,
    expectedOutputs: [],
    allowPublishOnVerify: false,
  },
  status: 'completed',
  publishStatus: 'verified',
  publishedAssetRefs: [],
  createdBy: 'actor-admin',
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:05.000Z',
  completedAt: '2026-12-06T00:00:05.000Z',
}

describe('clinmesh compute CLI command family', () => {
  it('lists compute providers via GET /api/compute/v1/providers', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-compute-cli-providers-'))
    try {
      const profiles = createProfileStore({ directory })
      await profiles.save('admin', {
        cookie: 'better-auth.session_token=admin-token',
        serverUrl: 'http://127.0.0.1:51868',
      })

      const fetch = vi.fn().mockResolvedValue(Response.json({
        trustProfile: 'local-trusted',
        config: {
          workspaceId: 'ws-clinmesh',
          trustProfile: 'local-trusted',
          updatedAt: '2026-12-06T00:00:00.000Z',
        },
        providers: [
          {
            kind: 'trusted-sql',
            available: true,
            version: 'duckdb 1.4.0',
            isolationLevel: 'in-process-sandbox',
            supportsCancel: true,
            supportsStreamingLogs: true,
            allowedUnderProfiles: ['local-trusted', 'container-isolated'],
          },
        ],
      }))
      const stdout = captureStream()
      const stderr = captureStream()

      const exitCode = await runCli(
        ['compute', 'providers', '--profile', 'admin'],
        { stdout: stdout.stream, stderr: stderr.stream },
        { fetch, profiles },
      )

      expect(exitCode).toBe(0)
      expect(stderr.value()).toBe('')
      expect(fetch).toHaveBeenCalledTimes(1)
      const [requestedUrl, init] = fetch.mock.calls[0] as [URL, RequestInit]
      expect(requestedUrl.pathname).toBe('/api/compute/v1/providers')
      expect(init.method).toBe('GET')

      const parsed = JSON.parse(stdout.value()) as {
        ok: boolean
        data: { trustProfile: string; providers: Array<{ kind: string }> }
      }
      expect(parsed.ok).toBe(true)
      expect(parsed.data.trustProfile).toBe('local-trusted')
      expect(parsed.data.providers[0]?.kind).toBe('trusted-sql')
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  })

  it('submits a job from @<file> with --wait and rejects workspace-escaping --input paths', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'clinmesh-compute-cli-submit-'))
    try {
      const specPath = join(workDir, 'job-spec.json')
      await writeFile(specPath, JSON.stringify(sampleJobSpec, null, 2), 'utf8')

      const humanMutation = vi.fn().mockResolvedValue({
        job: sampleJobRecord,
        deduplicated: false,
      })
      const writeSuccess = vi.fn()

      const program = new Command()
      registerComputeCommands(program, {
        humanQuery: vi.fn(),
        humanMutation,
        writeSuccess,
        cwd: workDir,
      })

      await program.parseAsync([
        'node',
        'clinmesh',
        'compute',
        'submit',
        '--profile',
        'admin',
        '--input',
        '@job-spec.json',
        '--wait',
      ])

      expect(humanMutation).toHaveBeenCalledTimes(1)
      expect(humanMutation).toHaveBeenCalledWith(
        'admin',
        'compute.job.submit',
        '/api/compute/v1/jobs?wait=true',
        expect.objectContaining({
          idempotencyKey: 'cli-test-job-001',
          providerKind: 'trusted-sql',
        }),
        expect.anything(),
      )
      expect(writeSuccess).toHaveBeenCalledWith({
        job: sampleJobRecord,
        deduplicated: false,
      })

      // Reject path escape outside workspace cwd
      const programEscape = new Command()
      registerComputeCommands(programEscape, {
        humanQuery: vi.fn(),
        humanMutation,
        writeSuccess,
        cwd: workDir,
      })
      await expect(
        programEscape.parseAsync([
          'node',
          'clinmesh',
          'compute',
          'submit',
          '--input',
          '@../outside-spec.json',
        ]),
      ).rejects.toThrow('inside the current workspace')
    } finally {
      await rm(workDir, { force: true, recursive: true })
    }
  })

  it('submits a job from stdin (-) via readStdin bridge', async () => {
    const humanMutation = vi.fn().mockResolvedValue({
      job: sampleJobRecord,
      deduplicated: true,
    })
    const writeSuccess = vi.fn()
    const program = new Command()
    registerComputeCommands(program, {
      humanQuery: vi.fn(),
      humanMutation,
      readStdin: async () => JSON.stringify(sampleJobSpec),
      writeSuccess,
    })

    await program.parseAsync(['node', 'clinmesh', 'compute', 'submit', '--input', '-'])

    expect(humanMutation).toHaveBeenCalledWith(
      'default',
      'compute.job.submit',
      '/api/compute/v1/jobs',
      expect.objectContaining({ idempotencyKey: 'cli-test-job-001' }),
      expect.anything(),
    )
    expect(writeSuccess).toHaveBeenCalledWith({
      job: sampleJobRecord,
      deduplicated: true,
    })
  })

  it('lists, inspects status, reads logs, cancels, and publishes compute jobs over HTTP', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-compute-cli-ops-'))
    try {
      const profiles = createProfileStore({ directory })
      await profiles.save('admin', {
        cookie: 'better-auth.session_token=admin-token',
        serverUrl: 'http://127.0.0.1:51868',
      })

      const fetch = vi.fn()
        // 1. list
        .mockResolvedValueOnce(Response.json({ items: [sampleJobRecord], total: 1 }))
        // 2. status
        .mockResolvedValueOnce(Response.json({ job: sampleJobRecord, attempts: [] }))
        // 3. logs
        .mockResolvedValueOnce(Response.json({
          jobId: 'job-cli-001',
          attemptNumber: 1,
          stream: 'stderr',
          cursor: 5,
          nextCursor: 6,
          hasMore: false,
          lines: [{ offset: 5, stream: 'stderr', text: 'diagnostic' }],
        }))
        // 4. cancel
        .mockResolvedValueOnce(Response.json({
          job: { ...sampleJobRecord, status: 'cancelled' },
          cancelled: true,
        }))
        // 5. publish (default)
        .mockResolvedValueOnce(Response.json({
          job: { ...sampleJobRecord, publishStatus: 'published' },
          publishedAssets: [{ id: 'out-1', version: '1.0.0' }],
          recordedLineageCount: 1,
        }))
        // 6. publish (--overwrite)
        .mockResolvedValueOnce(Response.json({
          job: { ...sampleJobRecord, publishStatus: 'published' },
          publishedAssets: [{ id: 'out-1', version: '1.0.0' }],
          recordedLineageCount: 1,
        }))

      // list
      const listOut = captureStream()
      const listErr = captureStream()
      expect(await runCli([
        'compute', 'list',
        '--profile', 'admin',
        '--status', 'completed',
        '--kind', 'transformation',
        '--provider-kind', 'trusted-sql',
        '--limit', '25',
      ], { stdout: listOut.stream, stderr: listErr.stream }, { fetch, profiles })).toBe(0)
      const [listUrl, listInit] = fetch.mock.calls[0] as [URL, RequestInit]
      expect(listUrl.pathname).toBe('/api/compute/v1/jobs')
      expect(listUrl.searchParams.get('status')).toBe('completed')
      expect(listUrl.searchParams.get('kind')).toBe('transformation')
      expect(listUrl.searchParams.get('providerKind')).toBe('trusted-sql')
      expect(listUrl.searchParams.get('limit')).toBe('25')
      expect(listInit.method).toBe('GET')

      // status
      const statusOut = captureStream()
      expect(await runCli([
        'compute', 'status', 'job-cli-001', '--profile', 'admin',
      ], { stdout: statusOut.stream, stderr: captureStream().stream }, { fetch, profiles })).toBe(0)
      expect((fetch.mock.calls[1] as [URL])[0].pathname).toBe('/api/compute/v1/jobs/job-cli-001')

      // logs
      const logsOut = captureStream()
      expect(await runCli([
        'compute', 'logs', 'job-cli-001',
        '--profile', 'admin',
        '--cursor', '5',
        '--limit', '50',
        '--stream', 'stderr',
      ], { stdout: logsOut.stream, stderr: captureStream().stream }, { fetch, profiles })).toBe(0)
      const [logsUrl] = fetch.mock.calls[2] as [URL]
      expect(logsUrl.pathname).toBe('/api/compute/v1/jobs/job-cli-001/logs')
      expect(logsUrl.searchParams.get('cursor')).toBe('5')
      expect(logsUrl.searchParams.get('limit')).toBe('50')
      expect(logsUrl.searchParams.get('stream')).toBe('stderr')

      // cancel
      const cancelOut = captureStream()
      expect(await runCli([
        'compute', 'cancel', 'job-cli-001', '--profile', 'admin',
      ], { stdout: cancelOut.stream, stderr: captureStream().stream }, { fetch, profiles })).toBe(0)
      const [cancelUrl, cancelInit] = fetch.mock.calls[3] as [URL, RequestInit]
      expect(cancelUrl.pathname).toBe('/api/compute/v1/jobs/job-cli-001/cancel')
      expect(cancelInit.method).toBe('POST')

      // publish (default)
      const pubOut = captureStream()
      expect(await runCli([
        'compute', 'publish', 'job-cli-001', '--profile', 'admin',
      ], { stdout: pubOut.stream, stderr: captureStream().stream }, { fetch, profiles })).toBe(0)
      const [pubUrl, pubInit] = fetch.mock.calls[4] as [URL, RequestInit]
      expect(pubUrl.pathname).toBe('/api/compute/v1/jobs/job-cli-001/publish')
      expect(pubInit.method).toBe('POST')
      expect(JSON.parse(String(pubInit.body))).toEqual({})

      // publish (--overwrite)
      const pubOverwriteOut = captureStream()
      expect(await runCli([
        'compute', 'publish', 'job-cli-001', '--profile', 'admin', '--overwrite',
      ], { stdout: pubOverwriteOut.stream, stderr: captureStream().stream }, { fetch, profiles })).toBe(0)
      const [pubOvUrl, pubOvInit] = fetch.mock.calls[5] as [URL, RequestInit]
      expect(pubOvUrl.pathname).toBe('/api/compute/v1/jobs/job-cli-001/publish')
      expect(JSON.parse(String(pubOvInit.body))).toEqual({ overwriteExisting: true })
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  })
})
