import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PRACTITIONER_ROLE_HEADER } from '@clinmesh/contracts/his'
import { describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.ts'
import { createProfileStore } from '../src/profile-store.ts'

const ADMIN_SESSION_CONTEXT = {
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
  }],
  user: {
    email: 'admin@demo.clinmesh.local',
    id: 'user-administrator',
    name: '合成管理员',
  },
  worldMode: 'sandbox',
} as const

function captureStream() {
  let value = ''
  return {
    stream: { write: (chunk: string) => { value += chunk } },
    value: () => value,
  }
}

const sampleAssetManifest = {
  schemaVersion: 'clinmesh.asset.v1',
  id: 'cn-renhe-general',
  version: '1.0.0',
  category: 'hospital',
  packKind: 'hospital-config-pack',
  title: 'ClinMesh 临床仿真医院配置包',
  classification: 'synthetic',
  origin: 'authored-synthetic',
  source: {
    publisher: 'ClinMesh',
    sourceId: 'cn-renhe-general',
  },
  license: {
    id: 'CC0-1.0',
    redistribution: true,
  },
  storage: {
    format: 'clinmesh.hospital-pack.v1',
    uri: 'data/hospital-packs/cn-renhe-general',
  },
  createdAt: '2026-11-02T00:00:00.000Z',
} as const

describe('clinmesh data CLI command family', () => {
  it('lists and filters catalog assets with query flags and returns JSON stdout', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-data-cli-list-'))
    try {
      const profiles = createProfileStore({ directory })
      await profiles.save('admin', {
        cookie: 'better-auth.session_token=admin-token',
        serverUrl: 'http://127.0.0.1:51868',
      })

      const fetch = vi.fn().mockResolvedValue(Response.json({
        items: [{
          assetId: 'cn-renhe-general',
          version: '1.0.0',
          manifest: sampleAssetManifest,
          registeredAt: '2026-12-01T00:00:00.000Z',
        }],
        total: 1,
      }))
      const stdout = captureStream()
      const stderr = captureStream()

      const exitCode = await runCli([
        'data', 'list',
        '--profile', 'admin',
        '--category', 'hospital',
        '--classification', 'synthetic',
        '--pack-kind', 'hospital-config-pack',
        '--query', 'renhe',
      ], { stderr: stderr.stream, stdout: stdout.stream }, { fetch, profiles })

      expect(exitCode).toBe(0)
      expect(stderr.value()).toBe('')
      expect(fetch).toHaveBeenCalledTimes(1)
      const [requestedUrl, init] = fetch.mock.calls[0] as [URL, RequestInit]
      expect(requestedUrl.pathname).toBe('/api/data/v1/catalog/assets')
      expect(requestedUrl.searchParams.get('category')).toBe('hospital')
      expect(requestedUrl.searchParams.get('classification')).toBe('synthetic')
      expect(requestedUrl.searchParams.get('packKind')).toBe('hospital-config-pack')
      expect(requestedUrl.searchParams.get('query')).toBe('renhe')
      expect(init.method).toBe('GET')

      const output = JSON.parse(stdout.value()) as { ok: boolean; data: { total: number; items: Array<{ assetId: string }> } }
      expect(output.ok).toBe(true)
      expect(output.data.total).toBe(1)
      expect(output.data.items[0]?.assetId).toBe('cn-renhe-general')
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  })

  it('inspects an asset and triggers catalog sync via HTTP', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-data-cli-inspect-'))
    try {
      const profiles = createProfileStore({ directory })
      await profiles.save('admin', {
        cookie: 'better-auth.session_token=admin-token',
        serverUrl: 'http://127.0.0.1:51868',
      })

      const fetch = vi.fn()
        .mockResolvedValueOnce(Response.json({
          asset: {
            assetId: 'cn-renhe-general',
            version: '1.0.0',
            manifest: sampleAssetManifest,
            registeredAt: '2026-12-01T00:00:00.000Z',
          },
          contracts: [],
          upstreamLineage: { rootAssetId: 'cn-renhe-general', direction: 'upstream', nodes: [], edges: [] },
          downstreamLineage: { rootAssetId: 'cn-renhe-general', direction: 'downstream', nodes: [], edges: [] },
          validationRuns: [],
          activeScopes: [],
        }))
        .mockResolvedValueOnce(Response.json({
          assetId: 'cn-renhe-general',
          version: '1.0.0',
          schemaVersion: 'clinmesh.asset.v1',
          category: 'hospital',
          classification: 'synthetic',
          storageFormat: 'clinmesh.hospital-pack.v1',
          contractSchemaId: 'clinmesh.hospital-pack.v1',
          columns: [],
          contracts: [],
        }))
        .mockResolvedValueOnce(Response.json(ADMIN_SESSION_CONTEXT))
        .mockResolvedValueOnce(Response.json({
          registeredCount: 9,
          assets: [sampleAssetManifest],
          missingRuntimeFiles: [],
        }))

      const stdout1 = captureStream()
      const stderr1 = captureStream()
      const exitInspect = await runCli(
        ['data', 'inspect', 'cn-renhe-general', '--version', '1.0.0', '--profile', 'admin'],
        { stderr: stderr1.stream, stdout: stdout1.stream },
        { fetch, profiles },
      )
      expect(exitInspect).toBe(0)
      expect(stderr1.value()).toBe('')
      const [inspectUrl] = fetch.mock.calls[0] as [URL, RequestInit]
      expect(inspectUrl.pathname).toBe('/api/data/v1/catalog/assets/cn-renhe-general')
      expect(inspectUrl.searchParams.get('version')).toBe('1.0.0')
      expect(JSON.parse(stdout1.value())).toMatchObject({
        ok: true,
        data: { asset: { assetId: 'cn-renhe-general', version: '1.0.0' } },
      })

      const stdoutSchema = captureStream()
      const stderrSchema = captureStream()
      const exitSchema = await runCli(
        ['data', 'schema', 'cn-renhe-general', '--version', '1.0.0', '--profile', 'admin'],
        { stderr: stderrSchema.stream, stdout: stdoutSchema.stream },
        { fetch, profiles },
      )
      expect(exitSchema).toBe(0)
      expect(stderrSchema.value()).toBe('')
      const [schemaUrl] = fetch.mock.calls[1] as [URL, RequestInit]
      expect(schemaUrl.pathname).toBe('/api/data/v1/catalog/assets/cn-renhe-general/schema')
      expect(schemaUrl.searchParams.get('version')).toBe('1.0.0')
      expect(JSON.parse(stdoutSchema.value())).toMatchObject({
        ok: true,
        data: {
          assetId: 'cn-renhe-general',
          version: '1.0.0',
          storageFormat: 'clinmesh.hospital-pack.v1',
          contractSchemaId: 'clinmesh.hospital-pack.v1',
        },
      })

      const stdout2 = captureStream()
      const stderr2 = captureStream()
      const exitSync = await runCli(
        ['data', 'sync', '--profile', 'admin'],
        { stderr: stderr2.stream, stdout: stdout2.stream },
        { fetch, profiles },
      )
      expect(exitSync).toBe(0)
      const [syncUrl, syncInit] = fetch.mock.calls[3] as [URL, RequestInit]
      expect(syncUrl.pathname).toBe('/api/data/v1/catalog/sync')
      expect(syncInit.method).toBe('POST')
      expect((syncInit.headers as Record<string, string>)[PRACTITIONER_ROLE_HEADER]).toBe(
        'practitioner-role-administrator',
      )
      expect(JSON.parse(stdout2.value())).toMatchObject({
        ok: true,
        data: { registeredCount: 9 },
      })
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  })

  it('supports pack list, verify, activate, switch, rollback, push, pull and remote list/discover', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-data-cli-pack-'))
    try {
      const profiles = createProfileStore({ directory })
      await profiles.save('admin', {
        cookie: 'better-auth.session_token=admin-token',
        serverUrl: 'http://127.0.0.1:51868',
      })

      const calls: Array<{ method: string; path: string; body?: unknown; roleHeader?: string }> = []
      const fetch = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
        const parsedUrl = url instanceof URL ? url : new URL(String(url))
        const method = init?.method ?? 'GET'
        if (parsedUrl.pathname === '/api/auth/context' && method === 'GET') {
          return Response.json(ADMIN_SESSION_CONTEXT)
        }
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined
        const headers = init?.headers as Record<string, string> | undefined
        const roleHeader = headers?.[PRACTITIONER_ROLE_HEADER]
        calls.push({ method, path: `${parsedUrl.pathname}${parsedUrl.search}`, body, ...(roleHeader === undefined ? {} : { roleHeader }) })

        if (parsedUrl.pathname === '/api/data/v1/packs') {
          return Response.json({ installed: [], active: [], workspaceDeclarative: [] })
        }
        if (parsedUrl.pathname === '/api/data/v1/packs/verify') {
          return Response.json({
            packId: 'cn-renhe-general',
            version: '1.0.0',
            valid: true,
            verifiedPayloadFiles: 3,
            verifiedMediaBlobs: 0,
            errors: [],
          })
        }
        if (parsedUrl.pathname === '/api/data/v1/packs/activate' || parsedUrl.pathname === '/api/data/v1/packs/rollback') {
          return Response.json({
            activation: {
              scope: 'workspace:workspace-demo',
              packKind: 'hospital-config-pack',
              packId: 'cn-renhe-general',
              version: '1.0.0',
              status: 'active',
            },
            effectiveFor: 'next-epoch',
          })
        }
        if (parsedUrl.pathname === '/api/data/v1/packs/switch') {
          return Response.json({
            activated: {
              scope: 'workspace:workspace-demo',
              packKind: 'hospital-config-pack',
              packId: 'cn-renhe-general',
              version: '2.0.0',
              status: 'active',
            },
            supersededPacks: [],
            effectiveFor: 'next-epoch',
          })
        }
        if (parsedUrl.pathname === '/api/data/v1/remotes') {
          return Response.json({
            items: [{
              remote: { id: 'local-dev', label: 'Local Dev', kind: 'local', visibility: 'private', rootDir: '/tmp/remote' },
              hasCredentials: false,
            }],
            total: 1,
          })
        }
        if (parsedUrl.pathname === '/api/data/v1/remotes/local-dev/packs') {
          return Response.json({
            items: [{
              remoteId: 'local-dev',
              packId: 'cn-renhe-general',
              version: '1.0.0',
              packKind: 'hospital-config-pack',
              installed: true,
            }],
            total: 1,
          })
        }
        if (parsedUrl.pathname === '/api/data/v1/remotes/local-dev/push') {
          return Response.json({
            remoteId: 'local-dev',
            packId: 'cn-renhe-general',
            version: '1.0.0',
            packKind: 'hospital-config-pack',
            assetId: 'cn-renhe-general',
          })
        }
        if (parsedUrl.pathname === '/api/data/v1/remotes/local-dev/pull') {
          return Response.json({
            packId: 'cn-renhe-general',
            version: '1.0.0',
            packKind: 'hospital-config-pack',
            installDir: '/tmp/packs/cn-renhe-general/1.0.0',
            registered: true,
          })
        }
        if (parsedUrl.pathname === '/api/data/v1/packs/export') {
          return Response.json({
            packId: 'clinmesh-case-cardio-01',
            version: '1.0.0',
            packKind: 'case-pack',
            outputDir: '.data/exports/clinmesh-case-cardio-01',
            manifestSha256: 'a'.repeat(64),
            verifiedFileCount: 4,
          })
        }
        if (parsedUrl.pathname === '/api/data/v1/packs/import') {
          return Response.json({
            packId: 'clinmesh-case-cardio-01',
            version: '1.0.0',
            packKind: 'case-pack',
            installDir: '/tmp/packs/clinmesh-case-cardio-01/1.0.0',
            registered: true,
          }, { status: 201 })
        }
        return Response.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, { status: 404 })
      })

      const run = async (argv: string[]) => {
        const stdout = captureStream()
        const stderr = captureStream()
        const code = await runCli(argv, { stderr: stderr.stream, stdout: stdout.stream }, { fetch, profiles })
        expect(stderr.value()).toBe('')
        expect(code).toBe(0)
        return JSON.parse(stdout.value()) as { ok: boolean; data: unknown }
      }

      expect((await run(['data', 'pack', 'list', '--profile', 'admin', '--pack-kind', 'hospital-config-pack'])).ok).toBe(true)
      expect((await run(['data', 'pack', 'verify', '--profile', 'admin', '--pack-id', 'cn-renhe-general', '--version', '1.0.0'])).data)
        .toMatchObject({ valid: true, verifiedPayloadFiles: 3 })
      expect((await run(['data', 'pack', 'activate', '--profile', 'admin', '--pack-kind', 'hospital-config-pack', '--pack-id', 'cn-renhe-general', '--version', '1.0.0'])).data)
        .toMatchObject({ effectiveFor: 'next-epoch' })
      expect((await run(['data', 'pack', 'switch', '--profile', 'admin', '--pack-kind', 'hospital-config-pack', '--pack-id', 'cn-renhe-general', '--version', '2.0.0'])).data)
        .toMatchObject({ activated: { version: '2.0.0' } })
      expect((await run(['data', 'pack', 'rollback', '--profile', 'admin', '--pack-kind', 'hospital-config-pack', '--pack-id', 'cn-renhe-general'])).data)
        .toMatchObject({ activation: { version: '1.0.0' } })
      expect((await run(['data', 'pack', 'push', '--profile', 'admin', '--remote-id', 'local-dev', '--pack-id', 'cn-renhe-general', '--version', '1.0.0'])).data)
        .toMatchObject({ remoteId: 'local-dev', packId: 'cn-renhe-general' })
      expect((await run(['data', 'pack', 'pull', '--profile', 'admin', '--remote-id', 'local-dev', '--pack-id', 'cn-renhe-general', '--version', '1.0.0'])).data)
        .toMatchObject({ packId: 'cn-renhe-general', registered: true })
      expect((await run(['data', 'pack', 'export', '--profile', 'admin', '--pack-id', 'clinmesh-case-cardio-01', '--version', '1.0.0', '--output-dir', '.data/exports/clinmesh-case-cardio-01'])).data)
        .toMatchObject({ packId: 'clinmesh-case-cardio-01', packKind: 'case-pack', verifiedFileCount: 4 })
      expect((await run(['data', 'pack', 'import', '--profile', 'admin', '--bundle-dir', '.data/exports/clinmesh-case-cardio-01'])).data)
        .toMatchObject({ packId: 'clinmesh-case-cardio-01', packKind: 'case-pack', registered: true })
      expect((await run(['data', 'remote', 'list', '--profile', 'admin'])).data)
        .toMatchObject({ total: 1 })
      expect((await run(['data', 'remote', 'discover', 'local-dev', '--profile', 'admin'])).data)
        .toMatchObject({ total: 1 })

      expect(calls.map(c => `${c.method} ${c.path}`)).toEqual([
        'GET /api/data/v1/packs?packKind=hospital-config-pack',
        'POST /api/data/v1/packs/verify',
        'POST /api/data/v1/packs/activate',
        'POST /api/data/v1/packs/switch',
        'POST /api/data/v1/packs/rollback',
        'POST /api/data/v1/remotes/local-dev/push',
        'POST /api/data/v1/remotes/local-dev/pull',
        'POST /api/data/v1/packs/export',
        'POST /api/data/v1/packs/import',
        'GET /api/data/v1/remotes',
        'GET /api/data/v1/remotes/local-dev/packs',
      ])
      expect(calls.filter(c => c.method === 'POST').every(c => c.roleHeader === 'practitioner-role-administrator')).toBe(true)
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  })

  it('reports structured JSON errors on HTTP rejection and invalid flags', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-data-cli-error-'))
    try {
      const profiles = createProfileStore({ directory })
      await profiles.save('admin', {
        cookie: 'better-auth.session_token=admin-token',
        serverUrl: 'http://127.0.0.1:51868',
      })

      // 1. Server returns 403 REMOTE_VISIBILITY_VIOLATION
      const fetch = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
        const parsedUrl = url instanceof URL ? url : new URL(String(url))
        if (parsedUrl.pathname === '/api/auth/context' && (init?.method ?? 'GET') === 'GET') {
          return Response.json(ADMIN_SESSION_CONTEXT)
        }
        return Response.json({
          error: {
            code: 'REMOTE_VISIBILITY_VIOLATION',
            message: 'Refusing to push controlled-deidentified asset to public remote',
          },
        }, { status: 403 })
      })

      const stdout1 = captureStream()
      const stderr1 = captureStream()
      const code1 = await runCli([
        'data', 'pack', 'push',
        '--profile', 'admin',
        '--remote-id', 'public-remote',
        '--bundle-dir', '/tmp/bundle',
      ], { stderr: stderr1.stream, stdout: stdout1.stream }, { fetch, profiles })

      expect(code1).toBe(3)
      expect(stdout1.value()).toBe('')
      expect(JSON.parse(stderr1.value())).toMatchObject({
        ok: false,
        error: {
          code: 'REMOTE_VISIBILITY_VIOLATION',
          type: 'authorization',
        },
      })

      // 2. Invalid --category flag fails Zod validation before any HTTP request
      const stdout2 = captureStream()
      const stderr2 = captureStream()
      const code2 = await runCli([
        'data', 'list',
        '--profile', 'admin',
        '--category', 'not-a-valid-category',
      ], { stderr: stderr2.stream, stdout: stdout2.stream }, { fetch, profiles })

      expect(code2).toBe(2)
      expect(stdout2.value()).toBe('')
      expect(JSON.parse(stderr2.value())).toMatchObject({
        ok: false,
        error: {
          code: 'invalid_input',
          type: 'validation',
        },
      })

      // 3. Agent auth mode cannot run human profile commands
      const stdout3 = captureStream()
      const stderr3 = captureStream()
      const code3 = await runCli([
        'data', 'list',
        '--profile', 'admin',
      ], { stderr: stderr3.stream, stdout: stdout3.stream }, { authMode: 'agent', fetch, profiles })

      expect(code3).toBe(3)
      expect(JSON.parse(stderr3.value())).toMatchObject({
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
