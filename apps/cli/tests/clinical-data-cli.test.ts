import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.ts'
import { createProfileStore } from '../src/profile-store.ts'

function captureStream() {
  let value = ''
  return {
    stream: { write: (chunk: string) => { value += chunk } },
    value: () => value,
  }
}

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)

const sampleUsagePolicy = {
  read: 'allow',
  analysis: 'allow',
  llmEgress: 'allow',
  remoteCompute: 'allow',
  modelTraining: 'allow',
  export: 'allow',
  redistribution: 'allow',
} as const

const sampleRecordDetail = {
  exportId: 'rec-exp-1',
  assetId: 'patient-record-workspace-demo-pat-1',
  assetVersion: '1.0.0-aaaaaaaaaaaa',
  blobKey: 'clinical-data/patient-records/workspace-demo/patient-record-workspace-demo-pat-1/1.0.0-aaaaaaaaaaaa-aaaaaaaaaaaa/manifest.json',
  manifest: {
    schemaVersion: 'clinmesh.patient-record.v1',
    recordId: 'patient-record-workspace-demo-pat-1',
    version: '1.0.0-aaaaaaaaaaaa',
    workspaceId: 'workspace-demo',
    sourceEpoch: 'epoch-1',
    patientId: 'pat-1',
    encounterId: 'enc-1',
    nature: 'simulated',
    classification: 'synthetic',
    usagePolicy: sampleUsagePolicy,
    coverage: {
      stages: ['encounter'],
      resourceTypes: ['Patient', 'Encounter'],
      hasConsultations: false,
      hasMediaRefs: false,
    },
    counts: {
      timelineEvents: 1,
      fhirResources: 2,
      consultations: 0,
      mediaRefs: 0,
      fieldDerivations: 2,
      byResourceType: { Encounter: 1, Patient: 1 },
      byStage: { encounter: 1 },
    },
    files: [
      {
        path: 'timeline.parquet',
        sha256: HASH_A,
        byteLength: 512,
        mediaType: 'application/vnd.apache.parquet',
        format: 'parquet',
      },
    ],
    mediaRefs: [],
    redactionReport: {
      strippedCaseTruth: true,
      strippedPrivateMediaBindings: true,
      strippedCredentials: true,
      strippedKeyCount: 0,
      redactedSecretCount: 0,
    },
    contentHash: HASH_A,
    createdAt: '2026-12-06T08:00:00.000Z',
  },
  patient: {
    patientId: 'pat-1',
    displayName: '张测试',
    identifiers: [],
    nature: 'simulated',
    classification: 'synthetic',
  },
  timeline: [],
  conversations: [],
  mediaRefs: [],
  fieldDerivations: [],
}

const sampleTrajectoryDetail = {
  exportId: 'traj-exp-1',
  assetId: 'trajectory-workspace-demo-run-1',
  assetVersion: '1.0.0-bbbbbbbbbbbb',
  blobKey: 'clinical-data/trajectories/workspace-demo/trajectory-workspace-demo-run-1/1.0.0-bbbbbbbbbbbb-bbbbbbbbbbbb/manifest.json',
  manifest: {
    schemaVersion: 'clinmesh.trajectory.v1',
    trajectoryId: 'trajectory-workspace-demo-run-1',
    version: '1.0.0-bbbbbbbbbbbb',
    workspaceId: 'workspace-demo',
    sourceEpoch: 'epoch-1',
    runId: 'run-1',
    patientId: 'pat-1',
    encounterId: 'enc-1',
    patientRecordRef: {
      id: 'patient-record-workspace-demo-pat-1',
      version: '1.0.0-aaaaaaaaaaaa',
    },
    nature: 'simulated',
    classification: 'synthetic',
    usagePolicy: sampleUsagePolicy,
    counts: {
      totalEvents: 1,
      byKind: { command: 1 },
      draftEditDiffs: 0,
      causalLinks: 0,
      averageEditDiffRatio: null,
    },
    files: [
      {
        path: 'events.parquet',
        sha256: HASH_B,
        byteLength: 512,
        mediaType: 'application/vnd.apache.parquet',
        format: 'parquet',
      },
    ],
    redactionReport: {
      strippedCoT: true,
      strippedCaseTruth: true,
      strippedCredentials: true,
      strippedCoTFieldCount: 0,
      strippedCaseTruthCount: 0,
      redactedSecretCount: 0,
    },
    contentHash: HASH_B,
    createdAt: '2026-12-06T08:05:00.000Z',
  },
  events: [],
}

describe('clinmesh clinical records & traces CLI command family', () => {
  it('executes clinical records list, export (with optional deidentification), and inspect', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-clinical-records-cli-'))
    try {
      const profiles = createProfileStore({ directory })
      await profiles.save('admin', {
        cookie: 'better-auth.session_token=admin-token',
        serverUrl: 'http://127.0.0.1:51868',
      })

      const calls: Array<{ method: string; path: string; body?: unknown }> = []
      const fetch = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
        const parsed = url instanceof URL ? url : new URL(String(url))
        const method = init?.method ?? 'GET'
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined
        calls.push({ method, path: `${parsed.pathname}${parsed.search}`, body })

        if (parsed.pathname === '/api/clinical-data/v1/records' && method === 'GET') {
          return Response.json({
            items: [{
              exportId: 'rec-exp-1',
              workspaceId: 'workspace-demo',
              assetId: 'patient-record-workspace-demo-pat-1',
              assetVersion: '1.0.0-aaaaaaaaaaaa',
              sourceEpoch: 'epoch-1',
              patientId: 'pat-1',
              encounterId: 'enc-1',
              nature: 'simulated',
              classification: 'synthetic',
              blobKey: sampleRecordDetail.blobKey,
              contentHash: HASH_A,
              counts: sampleRecordDetail.manifest.counts,
              createdBy: 'actor-admin',
              createdAt: '2026-12-06T08:00:00.000Z',
            }],
            total: 1,
          })
        }
        if (parsed.pathname === '/api/clinical-data/v1/records/export' && method === 'POST') {
          return Response.json(sampleRecordDetail, { status: 201 })
        }
        if (parsed.pathname === '/api/clinical-data/v1/records/rec-exp-1' && method === 'GET') {
          return Response.json(sampleRecordDetail)
        }
        return Response.json({ error: { code: 'NOT_FOUND', message: 'not found' } }, { status: 404 })
      })

      const run = async (argv: string[]) => {
        const stdout = captureStream()
        const stderr = captureStream()
        const code = await runCli(argv, { stdout: stdout.stream, stderr: stderr.stream }, { fetch, profiles })
        expect(stderr.value()).toBe('')
        expect(code).toBe(0)
        return JSON.parse(stdout.value()) as { ok: boolean; data: unknown }
      }

      const listed = await run([
        'clinical', 'records', 'list',
        '--profile', 'admin',
        '--patient-id', 'pat-1',
        '--encounter-id', 'enc-1',
        '--source-epoch', 'epoch-1',
      ])
      expect(listed.ok).toBe(true)
      expect(listed.data).toMatchObject({ total: 1 })

      const exported = await run([
        'clinical', 'records', 'export',
        '--profile', 'admin',
        '--patient-id', 'pat-1',
        '--encounter-id', 'enc-1',
        '--classification', 'controlled-deidentified',
        '--deid-method', 'safe-harbor-v1',
        '--deid-attested-by', 'privacy-officer-1',
        '--deid-no-direct-ids',
      ])
      expect(exported.ok).toBe(true)
      expect(exported.data).toMatchObject({ exportId: 'rec-exp-1' })

      const inspected = await run([
        'clinical', 'records', 'inspect', 'rec-exp-1',
        '--profile', 'admin',
      ])
      expect(inspected.ok).toBe(true)
      expect(inspected.data).toMatchObject({ exportId: 'rec-exp-1', assetId: 'patient-record-workspace-demo-pat-1' })

      expect(calls.map(c => `${c.method} ${c.path}`)).toEqual([
        'GET /api/clinical-data/v1/records?patientId=pat-1&encounterId=enc-1&sourceEpoch=epoch-1',
        'POST /api/clinical-data/v1/records/export',
        'GET /api/clinical-data/v1/records/rec-exp-1',
      ])
      expect(calls[1]?.body).toEqual({
        patientId: 'pat-1',
        encounterId: 'enc-1',
        classification: 'controlled-deidentified',
        deidentification: {
          method: 'safe-harbor-v1',
          attestedBy: 'privacy-officer-1',
          noDirectIdentifiers: true,
        },
      })
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  })

  it('executes clinical traces list, export, and inspect with query and link flags', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-clinical-traces-cli-'))
    try {
      const profiles = createProfileStore({ directory })
      await profiles.save('doctor', {
        cookie: 'better-auth.session_token=doctor-token',
        serverUrl: 'http://127.0.0.1:51868',
      })

      const calls: Array<{ method: string; path: string; body?: unknown }> = []
      const fetch = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
        const parsed = url instanceof URL ? url : new URL(String(url))
        const method = init?.method ?? 'GET'
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined
        calls.push({ method, path: `${parsed.pathname}${parsed.search}`, body })

        if (parsed.pathname === '/api/clinical-data/v1/trajectories' && method === 'GET') {
          return Response.json({
            items: [{
              exportId: 'traj-exp-1',
              workspaceId: 'workspace-demo',
              assetId: 'trajectory-workspace-demo-run-1',
              assetVersion: '1.0.0-bbbbbbbbbbbb',
              sourceEpoch: 'epoch-1',
              runId: 'run-1',
              patientId: 'pat-1',
              encounterId: 'enc-1',
              linkedRecordAssetId: 'patient-record-workspace-demo-pat-1',
              linkedRecordVersion: '1.0.0-aaaaaaaaaaaa',
              blobKey: sampleTrajectoryDetail.blobKey,
              contentHash: HASH_B,
              counts: sampleTrajectoryDetail.manifest.counts,
              redactionReport: sampleTrajectoryDetail.manifest.redactionReport,
              createdBy: 'actor-doctor',
              createdAt: '2026-12-06T08:05:00.000Z',
            }],
            total: 1,
          })
        }
        if (parsed.pathname === '/api/clinical-data/v1/trajectories/export' && method === 'POST') {
          return Response.json(sampleTrajectoryDetail, { status: 201 })
        }
        if (parsed.pathname === '/api/clinical-data/v1/trajectories/traj-exp-1' && method === 'GET') {
          return Response.json(sampleTrajectoryDetail)
        }
        return Response.json({ error: { code: 'NOT_FOUND', message: 'not found' } }, { status: 404 })
      })

      const run = async (argv: string[]) => {
        const stdout = captureStream()
        const stderr = captureStream()
        const code = await runCli(argv, { stdout: stdout.stream, stderr: stderr.stream }, { fetch, profiles })
        expect(stderr.value()).toBe('')
        expect(code).toBe(0)
        return JSON.parse(stdout.value()) as { ok: boolean; data: unknown }
      }

      const listed = await run([
        'clinical', 'traces', 'list',
        '--profile', 'doctor',
        '--run-id', 'run-1',
        '--patient-id', 'pat-1',
        '--encounter-id', 'enc-1',
        '--source-epoch', 'epoch-1',
      ])
      expect(listed.data).toMatchObject({ total: 1 })

      const exported = await run([
        'clinical', 'traces', 'export',
        '--profile', 'doctor',
        '--run-id', 'run-1',
        '--encounter-id', 'enc-1',
        '--patient-id', 'pat-1',
        '--session-id', 'sess-1',
        '--link-record', 'rec-exp-1',
      ])
      expect(exported.data).toMatchObject({ exportId: 'traj-exp-1' })

      const inspected = await run([
        'clinical', 'traces', 'inspect', 'traj-exp-1',
        '--profile', 'doctor',
      ])
      expect(inspected.data).toMatchObject({ exportId: 'traj-exp-1', assetId: 'trajectory-workspace-demo-run-1' })

      expect(calls.map(c => `${c.method} ${c.path}`)).toEqual([
        'GET /api/clinical-data/v1/trajectories?runId=run-1&patientId=pat-1&encounterId=enc-1&sourceEpoch=epoch-1',
        'POST /api/clinical-data/v1/trajectories/export',
        'GET /api/clinical-data/v1/trajectories/traj-exp-1',
      ])
      expect(calls[1]?.body).toEqual({
        runId: 'run-1',
        encounterId: 'enc-1',
        patientId: 'pat-1',
        sessionId: 'sess-1',
        patientRecordExportId: 'rec-exp-1',
      })
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  })

  it('rejects invalid input, path-traversal exportId, agent authMode, and surfaces 403 errors as JSON', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-clinical-cli-errors-'))
    try {
      const profiles = createProfileStore({ directory })
      await profiles.save('cashier', {
        cookie: 'better-auth.session_token=cashier-token',
        serverUrl: 'http://127.0.0.1:51868',
      })

      const fetch = vi.fn().mockResolvedValue(Response.json({
        error: {
          code: 'CLINICAL_DATA_FORBIDDEN',
          message: '当前角色（cashier）无权执行患者档案快照查询。',
        },
      }, { status: 403 }))

      // 1. 403 RBAC rejection from server
      const out1 = captureStream()
      const err1 = captureStream()
      const code1 = await runCli(
        ['clinical', 'records', 'list', '--profile', 'cashier'],
        { stdout: out1.stream, stderr: err1.stream },
        { fetch, profiles },
      )
      expect(code1).toBe(3)
      expect(out1.value()).toBe('')
      expect(JSON.parse(err1.value())).toMatchObject({
        ok: false,
        error: {
          code: 'CLINICAL_DATA_FORBIDDEN',
          type: 'authorization',
        },
      })

      // 2. Missing scope filter on traces export fails Zod before HTTP
      const fetchZero = vi.fn()
      const out2 = captureStream()
      const err2 = captureStream()
      const code2 = await runCli(
        ['clinical', 'traces', 'export', '--profile', 'cashier'],
        { stdout: out2.stream, stderr: err2.stream },
        { fetch: fetchZero, profiles },
      )
      expect(code2).toBe(2)
      expect(fetchZero).not.toHaveBeenCalled()
      expect(JSON.parse(err2.value())).toMatchObject({
        ok: false,
        error: {
          code: 'invalid_input',
          type: 'validation',
        },
      })

      // 3. Path traversal in inspect <exportId> fails safeSingleSegmentIdSchema before HTTP
      const out3 = captureStream()
      const err3 = captureStream()
      const code3 = await runCli(
        ['clinical', 'records', 'inspect', '../escape', '--profile', 'cashier'],
        { stdout: out3.stream, stderr: err3.stream },
        { fetch: fetchZero, profiles },
      )
      expect(code3).toBe(2)
      expect(fetchZero).not.toHaveBeenCalled()

      // 4. Agent authMode cannot use human profile commands
      const out4 = captureStream()
      const err4 = captureStream()
      const code4 = await runCli(
        ['clinical', 'records', 'list', '--profile', 'cashier'],
        { stdout: out4.stream, stderr: err4.stream },
        { authMode: 'agent', fetch: fetchZero, profiles },
      )
      expect(code4).toBe(3)
      expect(JSON.parse(err4.value())).toMatchObject({
        ok: false,
        error: {
          code: 'human_profile_forbidden',
        },
      })
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  })
})
