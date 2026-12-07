import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import { LocalFsBlobStore } from '@clinmesh/data-foundation/storage'
import { createClinMeshMirageWorkspace } from '@clinmesh/agent-mirage/vfs'
import {
  applyMigrations,
  openClinMeshDatabase,
  type ClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import type { ActorContext } from '../src/kernel/index.ts'
import { AutomationService } from '../src/modules/automation/index.ts'
import type { DataGovernancePort } from '../src/modules/data-governance/ports.ts'
import { IdentityError, type IdentityPort } from '../src/modules/identity/ports.ts'
import {
  createResearchRouter,
  ResearchIntelligenceService,
  ResearchRadarService,
} from '../src/modules/research/index.ts'
import { RetrievalService } from '../src/modules/retrieval/index.ts'

const WORKSPACE_ID = 'ws-radar'
const TRUSTED_ORIGIN = 'http://localhost:5173'
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

function createStubIdentity(): IdentityPort {
  const resolve = async (headers: Headers): Promise<ActorContext> => {
    const actorId = headers.get('x-test-actor')
    if (!actorId) throw new IdentityError('AUTHENTICATION_REQUIRED', 'Auth required')
    return {
      actorId,
      workspaceId: WORKSPACE_ID,
      epoch: 'epoch-1',
      scenarioRunId: 'run-1',
      roleCode: 'outpatient-doctor',
    }
  }
  return {
    assertTrustedMutation(headers: Headers) {
      if (headers.get('origin') !== TRUSTED_ORIGIN) {
        throw new IdentityError('CSRF_REJECTED', 'Untrusted origin')
      }
    },
    resolveRequestActor: resolve,
    resolveActorContext: resolve,
  } as unknown as IdentityPort
}

function auth(actorId: string, mutation = false): Record<string, string> {
  return {
    'x-test-actor': actorId,
    ...(mutation ? { origin: TRUSTED_ORIGIN, 'content-type': 'application/json' } : {}),
  }
}

describe('Research Radar 5-concept loop + Automation handlers + Mirage /retrieval mount', () => {
  it('shares one RetrievalSource across two doctors, isolates per-actor feeds & keywords, sends retraction alerts, generates digests, and mounts read-only Mirage /retrieval', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-radar-'))
    const db: ClinMeshDatabase = openClinMeshDatabase({ databasePath: join(dir, 'his.sqlite'), busyTimeoutMs: 5_000 })
    applyMigrations(db)
    cleanups.push(async () => {
      db.close()
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })

    const blobStore = new LocalFsBlobStore(join(dir, 'blobs'))
    const dataGovernance = {
      runtimeDataDir: dir,
      blobStore,
      getWorkspacePolicy: () => ({ workspaceId: WORKSPACE_ID, enforcementMode: 'advisory' as const }),
    } as unknown as DataGovernancePort

    const now = () => new Date('2026-12-07T08:00:00Z')
    const retrieval = new RetrievalService({
      database: db,
      dataGovernance,
      now,
      fetchImpl: async (input) => {
        const url = String(input)
        if (url.includes('api.crossref.org/journals/0028-4793/works')) {
          return new Response(JSON.stringify({
            message: {
              items: [
                {
                  DOI: '10.1056/NEJMoa2600001',
                  title: ['Endovascular Thrombectomy for Acute Large-Core Stroke'],
                  'container-title': ['New England Journal of Medicine'],
                  ISSN: ['0028-4793'],
                  author: [{ given: 'Wei', family: 'Li' }],
                  issued: { 'date-parts': [[2026, 12, 5]] },
                  abstract: 'Stroke thrombectomy trial demonstrating mRS 0-2 benefit.',
                },
                {
                  DOI: '10.1056/NEJMoa2600002',
                  title: ['Retraction: Experimental Oncology Biomarker Study'],
                  'container-title': ['New England Journal of Medicine'],
                  ISSN: ['0028-4793'],
                  author: [{ given: 'Jane', family: 'Doe' }],
                  issued: { 'date-parts': [[2026, 12, 6]] },
                  abstract: 'Oncology study formally retracted due to data integrity issue.',
                },
              ],
            },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        return new Response('{}', { status: 404 })
      },
    })
    cleanups.push(async () => retrieval.close())

    const automation = new AutomationService({ database: db, dataGovernance, now })
    const research = new ResearchIntelligenceService({ database: db, dataGovernance })
    const radar = new ResearchRadarService({ database: db, retrieval, automation, now })
    radar.registerAutomationHandlers()

    const app = new Hono()
    app.route('/', createResearchRouter({ identity: createStubIdentity(), research, radar }))

    // Doctor A subscribes to NEJM filtered by "stroke"; Doctor B subscribes to NEJM unfiltered (instant push)
    const subA = await app.request('/api/research/v1/radar/subscriptions', {
      method: 'POST',
      headers: auth('dr-lin', true),
      body: JSON.stringify({
        kind: 'journal',
        name: 'NEJM',
        issn: '0028-4793',
        filterKeywords: ['stroke'],
        pushMode: 'daily-digest',
      }),
    })
    expect(subA.status).toBe(201)

    const subB = await app.request('/api/research/v1/radar/subscriptions', {
      method: 'POST',
      headers: auth('dr-chen', true),
      body: JSON.stringify({
        kind: 'journal',
        name: 'NEJM',
        issn: '0028-4793',
        filterKeywords: [],
        pushMode: 'instant',
      }),
    })
    expect(subB.status).toBe(201)

    // Both doctors share ONE deduplicated RetrievalSource!
    expect(retrieval.listSources(WORKSPACE_ID)).toHaveLength(1)

    // Sync via Radar endpoint
    const syncRes = await app.request('/api/research/v1/radar/sync', {
      method: 'POST',
      headers: auth('dr-lin', true),
      body: JSON.stringify({}),
    })
    expect(syncRes.status).toBe(200)
    const syncBody = await syncRes.json() as { syncedSources: number; newFeedItems: number; retractionAlerts: number }
    expect(syncBody.syncedSources).toBe(1)
    expect(syncBody.newFeedItems).toBe(3) // 1 for dr-lin (stroke), 2 for dr-chen (all)
    expect(syncBody.retractionAlerts).toBe(1) // Retraction alert sent to dr-chen

    // Per-actor feed isolation verified
    const feedA = await (await app.request('/api/research/v1/radar/feed', { headers: auth('dr-lin') })).json() as { items: { item?: { title: string } }[] }
    const feedB = await (await app.request('/api/research/v1/radar/feed', { headers: auth('dr-chen') })).json() as { items: { item?: { title: string } }[] }
    expect(feedA.items).toHaveLength(1)
    expect(feedA.items[0]?.item?.title).toContain('Stroke')
    expect(feedB.items).toHaveLength(2)

    // Generate daily digest for dr-lin -> lands in dr-lin's Actor Inbox
    const digestRes = await app.request('/api/research/v1/radar/digests/generate', {
      method: 'POST',
      headers: auth('dr-lin', true),
      body: JSON.stringify({ period: 'daily' }),
    })
    expect(digestRes.status).toBe(201)
    const inboxA = automation.listInbox(WORKSPACE_ID, 'dr-lin')
    expect(inboxA.some(i => i.kind === 'digest')).toBe(true)

    // Doctor B received the high-priority retraction alert in Actor Inbox
    const inboxB = automation.listInbox(WORKSPACE_ID, 'dr-chen')
    expect(inboxB.some(i => i.kind === 'alert' && i.title.includes('撤稿'))).toBe(true)

    // Retain stroke item and project via optional Mirage read-only `/retrieval` mount
    const strokeItemId = retrieval.listItems(WORKSPACE_ID).find(i => i.title.includes('Stroke'))!.id
    await retrieval.retainItem(
      { actorId: 'dr-lin', workspaceId: WORKSPACE_ID, epoch: 'epoch-1', roleCode: 'outpatient-doctor' },
      { itemId: strokeItemId },
    )

    const ws = createClinMeshMirageWorkspace({
      retrieval: {
        listRetainedItems: () => retrieval.listItems(WORKSPACE_ID, { retention: 'retained' }),
      },
    })
    try {
      const indexBytes = await ws.vfs.read('/retrieval/index.json')
      const indexJson = JSON.parse(new TextDecoder().decode(indexBytes)) as { id: string; title: string }[]
      expect(indexJson.some(i => i.id === strokeItemId)).toBe(true)
      const contentBytes = await ws.vfs.read(`/retrieval/${strokeItemId}/content.md`)
      expect(new TextDecoder().decode(contentBytes)).toContain('Thrombectomy')
    } finally {
      await ws.close()
    }
  })
})
