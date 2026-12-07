import { describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.ts'
import type { ProfileStore } from '../src/profile-store.ts'

function captureStream() {
  let value = ''
  return {
    stream: { write: (chunk: string) => { value += chunk } },
    value: () => value,
  }
}

function fakeProfiles(): ProfileStore {
  return {
    async load(name: string) {
      if (name !== 'default') return undefined
      return {
        cookie: 'clinmesh_session=test-cookie',
        name: 'default',
        serverUrl: 'http://localhost:4100',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }
    },
    async remove() { return undefined },
    async save() { return undefined },
  }
}

describe('Platform CLI: apps / analytics / automation', () => {
  it('routes apps save-draft with PUT, apps validate with POST, and apps models with GET', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = []
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) })
      if (url.endsWith('/api/apps/v1/models')) {
        return new Response(JSON.stringify({ models: [{ id: 'specialty_diabetes_cohort' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/api/apps/v1/apps/app-1/validate')) {
        return new Response(
          JSON.stringify({
            ok: true,
            errorCount: 0,
            warningCount: 0,
            checkedAt: '2026-01-01T00:00:00.000Z',
            issues: [],
            impact: [],
            diffFromPublished: [],
            effectiveAllowedOperations: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/apps/v1/apps/app-1/draft')) {
        return new Response(
          JSON.stringify({
            app: {
              appId: 'app-1',
              slug: 'demo-app',
              workspaceId: 'ws-1',
              title: 'Demo App',
              description: '',
              specialty: 'general',
              tags: [],
              runtimeMode: 'host-native',
              shareScope: 'personal',
              ownerActorId: 'actor-1',
              allowedRoles: ['outpatient-doctor'],
              forkedFromAppId: null,
              publishedVersionNumber: 0,
              latestVersionNumber: 2,
              hasUnpublishedDraft: true,
              pageCount: 1,
              queryCount: 0,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
            activeVersion: {
              versionId: 'v-2',
              appId: 'app-1',
              versionNumber: 2,
              status: 'draft',
              changeSummary: 'update',
              contentHash: '0123456789abcdef0123456789abcdef',
              authoredByActorId: 'actor-1',
              authoredByKind: 'human',
              hasCompiledBundle: false,
              createdAt: '2026-01-01T00:00:00.000Z',
              publishedAt: null,
            },
            manifest: {
              schemaVersion: 'clinmesh.app.v1',
              slug: 'demo-app',
              title: 'Demo App',
              specialty: 'general',
              runtimeMode: 'host-native',
              queries: [],
              pages: [{ id: 'p1', title: 'Overview', blocks: [{ id: 'b1', type: 'markdown', content: 'Hi' }] }],
            },
            sourceFiles: {},
            compiledBundleHtml: null,
            validation: {
              ok: true,
              errorCount: 0,
              warningCount: 0,
              checkedAt: '2026-01-01T00:00:00.000Z',
              issues: [],
              impact: [],
              diffFromPublished: [],
              effectiveAllowedOperations: [],
            },
            versions: [],
            telemetry: {
              appId: 'app-1',
              totalViews: 0,
              totalQueries: 0,
              queryErrorCount: 0,
              queryErrorRate: 0,
              avgQueryDurationMs: 0,
              renderErrorCount: 0,
              agentEditCount: 0,
              rollbackCount: 0,
              lastViewedAt: null,
            },
            matchedDiseasePacks: [],
            canEdit: true,
            canPublishPersonal: true,
            canPublishWorkspace: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    })

    const out1 = captureStream()
    const err1 = captureStream()
    expect(await runCli(['apps', 'models'], { stdout: out1.stream, stderr: err1.stream }, {
      fetch: fetchMock,
      profiles: fakeProfiles(),
    })).toBe(0)

    const out2 = captureStream()
    const err2 = captureStream()
    expect(await runCli(
      ['apps', 'save-draft', 'app-1', '--input', '-'],
      { stdout: out2.stream, stderr: err2.stream },
      {
        fetch: fetchMock,
        profiles: fakeProfiles(),
        readStdin: async () => JSON.stringify({ manifest: { title: 'Demo App' } }),
      },
    )).toBe(0)

    const out3 = captureStream()
    const err3 = captureStream()
    expect(await runCli(['apps', 'validate', 'app-1'], { stdout: out3.stream, stderr: err3.stream }, {
      fetch: fetchMock,
      profiles: fakeProfiles(),
    })).toBe(0)

    expect(calls.map(c => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'GET /api/apps/v1/models',
      'PUT /api/apps/v1/apps/app-1/draft',
      'POST /api/apps/v1/apps/app-1/validate',
    ])
  })

  it('routes analytics datasets / inspect / mosaic commands cleanly', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = []
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) })
      if (url.endsWith('/api/analytics/v1/datasets')) {
        return new Response(JSON.stringify({ datasets: [], models: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/api/analytics/v1/perspective/virtual')) {
        return new Response(
          JSON.stringify({
            datasetKey: 'custom-catalog-asset',
            nature: 'observed',
            classification: 'public-deidentified',
            schema: [{ name: 'patient_id', type: 'string' }],
            columns: { patient_id: ['p1'] },
            rowCount: 1,
            totalRowsEstimate: 1,
            truncated: false,
            transport: 'columnar-json',
            durationMs: 3,
            cacheHit: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/analytics/v1/mosaic/query')) {
        return new Response(
          JSON.stringify({
            datasetKey: 'specialty_diabetes_cohort',
            nature: 'simulated',
            classification: 'synthetic',
            schema: [{ name: 'n', type: 'number' }],
            rows: [{ n: 10 }],
            rowCount: 1,
            truncated: false,
            transport: 'json',
            durationMs: 4,
            sandboxEnforced: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ datasetKey: 'specialty_diabetes_cohort', columns: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const out = captureStream()
    const err = captureStream()
    expect(await runCli(['analytics', 'datasets'], { stdout: out.stream, stderr: err.stream }, {
      fetch: fetchMock,
      profiles: fakeProfiles(),
    })).toBe(0)

    expect(await runCli(['analytics', 'inspect', 'specialty_diabetes_cohort'], { stdout: out.stream, stderr: err.stream }, {
      fetch: fetchMock,
      profiles: fakeProfiles(),
    })).toBe(0)

    expect(await runCli(
      ['analytics', 'mosaic', '--dataset', 'specialty_diabetes_cohort', '--sql', 'SELECT COUNT(*) AS n FROM dataset', '--limit', '42'],
      { stdout: out.stream, stderr: err.stream },
      { fetch: fetchMock, profiles: fakeProfiles() },
    )).toBe(0)

    expect(await runCli(
      ['analytics', 'perspective', '--dataset', 'custom-catalog-asset', '--limit', '25'],
      { stdout: out.stream, stderr: err.stream },
      { fetch: fetchMock, profiles: fakeProfiles() },
    )).toBe(0)

    expect(calls.map(c => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'GET /api/analytics/v1/datasets',
      'GET /api/analytics/v1/datasets/specialty_diabetes_cohort/inspect',
      'POST /api/analytics/v1/mosaic/query',
      'POST /api/analytics/v1/perspective/virtual',
    ])

    const mosaicBody = JSON.parse(calls[2]!.body!) as Record<string, unknown>
    expect(mosaicBody).toMatchObject({
      target: { modelId: 'specialty_diabetes_cohort' },
      maxRows: 42,
      format: 'json',
    })
    expect('limit' in mosaicBody).toBe(false)

    const perspBody = JSON.parse(calls[3]!.body!) as Record<string, unknown>
    expect(perspBody).toMatchObject({
      target: { assetId: 'custom-catalog-asset' },
      format: 'columnar-json',
      viewConfig: { limit: 25, offset: 0 },
    })
    expect('view' in perspBody).toBe(false)
  })

  it('uses ?version= query param for apps get and apps export', async () => {
    const urls: string[] = []
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input)
      urls.push(url)
      if (url.includes('/export-package')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(
        JSON.stringify({
          app: {
            appId: 'app-1',
            slug: 'demo-app',
            workspaceId: 'ws-1',
            title: 'Demo App',
            description: '',
            specialty: 'general',
            tags: [],
            runtimeMode: 'host-native',
            shareScope: 'personal',
            ownerActorId: 'actor-1',
            allowedRoles: ['outpatient-doctor'],
            forkedFromAppId: null,
            publishedVersionNumber: 2,
            latestVersionNumber: 2,
            hasUnpublishedDraft: false,
            pageCount: 1,
            queryCount: 0,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          activeVersion: {
            versionId: 'v-2',
            appId: 'app-1',
            versionNumber: 2,
            status: 'published',
            changeSummary: 'v2',
            contentHash: '0123456789abcdef0123456789abcdef',
            authoredByActorId: 'actor-1',
            authoredByKind: 'human',
            hasCompiledBundle: false,
            createdAt: '2026-01-01T00:00:00.000Z',
            publishedAt: '2026-01-01T00:00:00.000Z',
          },
          manifest: {
            schemaVersion: 'clinmesh.app.v1',
            slug: 'demo-app',
            title: 'Demo App',
            specialty: 'general',
            runtimeMode: 'host-native',
            queries: [],
            pages: [{ id: 'p1', title: 'Overview', blocks: [{ id: 'b1', type: 'markdown', content: 'Hi' }] }],
          },
          sourceFiles: {},
          compiledBundleHtml: null,
          validation: {
            ok: true,
            errorCount: 0,
            warningCount: 0,
            checkedAt: '2026-01-01T00:00:00.000Z',
            issues: [],
            impact: [],
            diffFromPublished: [],
            effectiveAllowedOperations: [],
          },
          versions: [],
          telemetry: {
            appId: 'app-1',
            totalViews: 0,
            totalQueries: 0,
            queryErrorCount: 0,
            queryErrorRate: 0,
            avgQueryDurationMs: 0,
            renderErrorCount: 0,
            agentEditCount: 0,
            rollbackCount: 0,
            lastViewedAt: null,
          },
          matchedDiseasePacks: [],
          canEdit: true,
          canPublishPersonal: true,
          canPublishWorkspace: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    const out = captureStream()
    const err = captureStream()
    expect(await runCli(['apps', 'get', 'app-1', '--version-number', '2'], { stdout: out.stream, stderr: err.stream }, {
      fetch: fetchMock,
      profiles: fakeProfiles(),
    })).toBe(0)
    expect(await runCli(['apps', 'export', 'app-1', '--version-number', '2'], { stdout: out.stream, stderr: err.stream }, {
      fetch: fetchMock,
      profiles: fakeProfiles(),
    })).toBe(0)
    expect(urls.map(u => `${new URL(u).pathname}${new URL(u).search}`)).toEqual([
      '/api/apps/v1/apps/app-1?version=2',
      '/api/apps/v1/apps/app-1/export-package?version=2',
    ])
  })

  it('routes automation schedules list/pause/delete and inbox read (PATCH) / snooze (POST)', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = []
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) })
      if (method === 'PATCH') {
        return new Response(
          JSON.stringify({
            item: {
              id: 'inbox-1',
              workspaceId: 'ws-1',
              actorId: 'actor-1',
              kind: 'reminder',
              title: '复查凝血',
              body: '明日复查',
              reason: 'schedule',
              state: 'archived',
              snoozedUntil: null,
              targetSpace: 'clinical',
              targetEntityId: null,
              dedupKey: null,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ok: true, items: [], schedules: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const out = captureStream()
    const err = captureStream()
    const deps = { fetch: fetchMock, profiles: fakeProfiles() }
    expect(await runCli(['automation', 'schedules', 'list'], { stdout: out.stream, stderr: err.stream }, deps)).toBe(0)
    expect(await runCli(['automation', 'schedules', 'pause', 'sched-1'], { stdout: out.stream, stderr: err.stream }, deps)).toBe(0)
    expect(await runCli(['automation', 'schedules', 'delete', 'sched-1'], { stdout: out.stream, stderr: err.stream }, deps)).toBe(0)
    expect(await runCli(['automation', 'inbox', 'read', 'inbox-1', '--state', 'archived'], { stdout: out.stream, stderr: err.stream }, deps)).toBe(0)
    expect(await runCli(['automation', 'inbox', 'snooze', 'inbox-1', '--minutes', '30'], { stdout: out.stream, stderr: err.stream }, deps)).toBe(0)

    expect(calls.map(c => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'GET /api/automation/v1/schedules',
      'POST /api/automation/v1/schedules/sched-1/pause',
      'DELETE /api/automation/v1/schedules/sched-1',
      'PATCH /api/automation/v1/inbox/inbox-1',
      'POST /api/automation/v1/inbox/inbox-1/snooze',
    ])
  })
})
