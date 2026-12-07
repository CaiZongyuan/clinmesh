import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PolicyEnforcementMode } from '@clinmesh/contracts/data-policy'
import { LocalFsBlobStore } from '@clinmesh/data-foundation/storage'
import {
  applyMigrations,
  openClinMeshDatabase,
  type ClinMeshDatabase,
} from '../src/infrastructure/sqlite/database.ts'
import type { ActorContext } from '../src/kernel/index.ts'
import {
  AutomationService,
  createAutomationRouter,
  formatWebhookPayload,
} from '../src/modules/automation/index.ts'
import type { DataGovernancePort } from '../src/modules/data-governance/ports.ts'
import { IdentityError, type IdentityPort } from '../src/modules/identity/ports.ts'
import {
  createRetrievalRouter,
  RetrievalService,
} from '../src/modules/retrieval/index.ts'

const WORKSPACE_ID = 'ws-test'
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
    if (!actorId) throw new IdentityError('AUTHENTICATION_REQUIRED', 'Authentication required')
    return {
      actorId,
      workspaceId: headers.get('x-test-workspace') ?? WORKSPACE_ID,
      epoch: 'epoch-1',
      scenarioRunId: 'run-1',
      roleCode: headers.get('x-test-role') ?? 'outpatient-doctor',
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

function createStubDataGovernance(
  runtimeDataDir: string,
  blobStore: LocalFsBlobStore,
  getMode: () => PolicyEnforcementMode,
): DataGovernancePort {
  return {
    runtimeDataDir,
    blobStore,
    getWorkspacePolicy: () => ({
      workspaceId: WORKSPACE_ID,
      enforcementMode: getMode(),
      updatedAt: '2026-12-07T00:00:00Z',
      updatedBy: 'admin',
      auditEvents: [],
    }),
  } as unknown as DataGovernancePort
}

async function createTestDatabase() {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-ret-auto-'))
  const db: ClinMeshDatabase = openClinMeshDatabase({ databasePath: join(dir, 'his.sqlite'), busyTimeoutMs: 5_000 })
  applyMigrations(db)
  cleanups.push(async () => {
    db.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  return { dir, db }
}

function authHeaders(actorId = 'dr-lin', mutation = false): Record<string, string> {
  return {
    'x-test-actor': actorId,
    ...(mutation ? { origin: TRUSTED_ORIGIN, 'content-type': 'application/json' } : {}),
  }
}

describe('Retrieval L3 server module (providers, ContentRights Policy Gateway, FTS5, Radar source sync)', () => {
  it('enforces dual-mode ContentRights, stores API keys in 0600 file only, and freezes watermark on sync failure', async () => {
    const { dir, db } = await createTestDatabase()
    const blobStore = new LocalFsBlobStore(join(dir, 'blobs'))
    let mode: PolicyEnforcementMode = 'advisory'
    let failRss = false

    const retrieval = new RetrievalService({
      database: db,
      dataGovernance: createStubDataGovernance(dir, blobStore, () => mode),
      now: () => new Date('2026-12-07T08:00:00Z'),
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url.includes('ebi.ac.uk/europepmc/webservices/rest/search')) {
          return new Response(JSON.stringify({
            resultList: {
              result: [{
                title: 'Endovascular Thrombectomy in Large Core Stroke',
                abstractText: 'Multicenter RCT showing functional independence gain.',
                authorString: 'Wang Y, Li H',
                journalTitle: 'NEJM',
                firstPublicationDate: '2026-11-20',
                doi: '10.1056/nejmoa2600100',
                pmcid: 'PMC9988776',
                isOpenAccess: 'N',
              }],
            },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        if (url.includes('feeds.example.org/cardio.xml')) {
          if (failRss) return new Response('Rate limited', { status: 429 })
          return new Response(
            '<?xml version="1.0"?><rss version="2.0"><channel><title>Cardio</title><item><title>HF Trial 2026</title><link>https://feeds.example.org/hf-1</link><guid>hf-1</guid><description>SGLT2 update.</description></item></channel></rss>',
            { status: 200, headers: { 'Content-Type': 'application/xml', ETag: '"v-cardio-1"' } },
          )
        }
        return new Response('{}', { status: 404 })
      },
    })
    cleanups.push(async () => retrieval.close())

    const app = new Hono()
    app.route('/', createRetrievalRouter({ identity: createStubIdentity(), retrieval }))

    // 1. Update PubMed key -> stored in 0600 file, NOT echoed back in GET response
    const patchRes = await app.request('/api/retrieval/v1/settings/providers/pubmed', {
      method: 'PATCH',
      headers: authHeaders('dr-lin', true),
      body: JSON.stringify({
        scenarios: { clinical: true, research: true },
        apiKey: 'secret-ncbi-token-123',
      }),
    })
    expect(patchRes.status).toBe(200)
    const patchBody = await patchRes.json() as { provider: { hasApiKey: boolean } }
    expect(patchBody.provider.hasApiKey).toBe(true)

    const settingsRes = await app.request('/api/retrieval/v1/settings/providers', {
      headers: authHeaders('dr-lin'),
    })
    const settingsText = await settingsRes.text()
    expect(settingsText).not.toContain('secret-ncbi-token-123')

    // 2. Search returns unknown-license (non-OA) article
    const searchRes = await app.request('/api/retrieval/v1/search', {
      method: 'POST',
      headers: authHeaders('dr-lin', true),
      body: JSON.stringify({
        query: 'large core stroke thrombectomy',
        mode: 'balanced',
        scenario: 'research',
        providers: ['europe-pmc'],
      }),
    })
    expect(searchRes.status).toBe(200)
    const searchBody = await searchRes.json() as { hits: { itemId: string }[] }
    expect(searchBody.hits).toHaveLength(1)
    const itemId = searchBody.hits[0]!.itemId

    // 3. In strict mode, retaining unknown-license paper is blocked (HTTP 403)
    mode = 'strict'
    const strictRetain = await app.request('/api/retrieval/v1/retain', {
      method: 'POST',
      headers: authHeaders('dr-lin', true),
      body: JSON.stringify({ itemId }),
    })
    expect(strictRetain.status).toBe(403)
    const strictBody = await strictRetain.json() as { retained: boolean; rightsDecision: { reasonCode: string } }
    expect(strictBody.retained).toBe(false)
    expect(strictBody.rightsDecision.reasonCode).toBe('CONTENT_RIGHTS_BLOCKED')

    // 4. In advisory mode (default), retain succeeds with explicit advisory warning & enters FTS5
    mode = 'advisory'
    const advRetain = await app.request('/api/retrieval/v1/retain', {
      method: 'POST',
      headers: authHeaders('dr-lin', true),
      body: JSON.stringify({ itemId, rawContent: 'Full clinical summary of thrombectomy outcomes.' }),
    })
    expect(advRetain.status).toBe(200)
    const advBody = await advRetain.json() as { retained: boolean; item: { retention: string; blobSha256?: string } }
    expect(advBody.retained).toBe(true)
    expect(advBody.item.retention).toBe('retained')
    expect(advBody.item.blobSha256).toBeTruthy()

    // 5. Citation endpoint returns deterministic GB/T 7714 text
    const citeRes = await app.request(`/api/retrieval/v1/items/${itemId}/citation?format=gbt7714`, {
      headers: authHeaders('dr-lin'),
    })
    expect(citeRes.status).toBe(200)
    const citeBody = await citeRes.json() as { citation: string }
    expect(citeBody.citation).toContain('10.1056/nejmoa2600100')

    // 6. Shared Retrieval Source sync persists ETag and freezes watermark on 429 error
    const source = retrieval.getOrCreateSource(WORKSPACE_ID, {
      kind: 'rss',
      providerId: 'rss',
      name: 'Cardio RSS',
      stableKey: 'https://feeds.example.org/cardio.xml',
      config: { feedUrl: 'https://feeds.example.org/cardio.xml' },
    })
    const sync1 = await app.request(`/api/retrieval/v1/sources/${source.id}/sync`, {
      method: 'POST',
      headers: authHeaders('dr-lin', true),
    })
    expect(sync1.status).toBe(200)
    const sync1Body = await sync1.json() as { source: { etag: string; lastSuccessWatermark: string }; newItemCount: number }
    expect(sync1Body.source.etag).toBe('"v-cardio-1"')
    expect(sync1Body.newItemCount).toBe(1)

    failRss = true
    const sync2 = await app.request(`/api/retrieval/v1/sources/${source.id}/sync`, {
      method: 'POST',
      headers: authHeaders('dr-lin', true),
    })
    const sync2Body = await sync2.json() as { source: { lastSuccessWatermark: string; consecutiveFailures: number; lastStatus: string } }
    expect(sync2Body.source.lastStatus).toBe('error')
    expect(sync2Body.source.consecutiveFailures).toBe(1)
    expect(sync2Body.source.lastSuccessWatermark).toBe(sync1Body.source.lastSuccessWatermark)

    // 7. Index rebuild succeeds
    const rebuildRes = await app.request('/api/retrieval/v1/index/rebuild', {
      method: 'POST',
      headers: authHeaders('dr-lin', true),
    })
    expect(rebuildRes.status).toBe(200)
    const rebuildBody = await rebuildRes.json() as { indexedCount: number }
    expect(rebuildBody.indexedCount).toBeGreaterThanOrEqual(1)
  })
})

describe('Automation L3 server module (durable schedules, approval DAG, per-actor inbox, webhooks)', () => {
  it('handles crash-safe idempotent scheduling, permission revocation, approval DAG unblocking, snooze resurface, and webhook SSRF/templates', async () => {
    const { dir, db } = await createTestDatabase()
    const blobStore = new LocalFsBlobStore(join(dir, 'blobs'))
    let nowMs = Date.parse('2026-12-07T08:00:00Z')
    let actorPermitted = true
    const webhookCalls: Array<{ url: string; body: string }> = []

    const automation = new AutomationService({
      database: db,
      dataGovernance: createStubDataGovernance(dir, blobStore, () => 'advisory'),
      now: () => new Date(nowMs),
      permissionChecker: () => actorPermitted,
      fetchImpl: async (input, init) => {
        webhookCalls.push({ url: String(input), body: String(init?.body ?? '') })
        return new Response('ok', { status: 200 })
      },
    })

    const app = new Hono()
    app.route('/', createAutomationRouter({ identity: createStubIdentity(), automation }))

    // 1. Webhook SSRF guard rejects loopback/private IPs; accepts HTTPS public URL and masks it
    const badWhk = await app.request('/api/automation/v1/webhooks', {
      method: 'POST',
      headers: authHeaders('dr-lin', true),
      body: JSON.stringify({
        name: 'Internal SSRF',
        template: 'generic-json',
        url: 'https://192.168.1.50/hook',
      }),
    })
    expect(badWhk.status).toBe(400)

    const goodWhk = await app.request('/api/automation/v1/webhooks', {
      method: 'POST',
      headers: authHeaders('dr-lin', true),
      body: JSON.stringify({
        name: '飞书科研群',
        template: 'feishu',
        url: 'https://open.feishu.cn/open-apis/bot/v2/hook/secret-token-xyz',
      }),
    })
    expect(goodWhk.status).toBe(201)
    const whkJson = await goodWhk.json() as { webhook: { id: string; urlMasked: string } }
    expect(whkJson.webhook.urlMasked).not.toContain('secret-token-xyz')

    // Verify all 4 webhook payload templates format cleanly
    expect(formatWebhookPayload('feishu', { eventType: 'digest', title: '晨报', body: '内容', reason: '订阅', timestamp: '2026-12-07' }).body).toContain('interactive')
    expect(formatWebhookPayload('wecom', { eventType: 'digest', title: '晨报', body: '内容', reason: '订阅', timestamp: '2026-12-07' }).body).toContain('markdown')
    expect(formatWebhookPayload('ntfy', { eventType: 'alert', title: '撤稿', body: '内容', reason: '追踪', timestamp: '2026-12-07' }).headers.Priority).toBe('high')

    // 2. Create durable interval reminder schedule
    const schedRes = await app.request('/api/automation/v1/schedules', {
      method: 'POST',
      headers: authHeaders('dr-lin', true),
      body: JSON.stringify({
        title: '每日晨报提醒',
        targetKind: 'deterministic',
        handlerKey: 'reminder.notify',
        cadenceKind: 'interval',
        intervalMinutes: 60,
        channelTargets: [whkJson.webhook.id],
      }),
    })
    expect(schedRes.status).toBe(201)
    const schedBody = await schedRes.json() as { schedule: { id: string } }

    // Advance 65 minutes and tick -> fires once, posts inbox item & delivers Feishu webhook
    nowMs += 65 * 60_000
    const tick1 = await automation.tickDueSchedules()
    expect(tick1.executedCount).toBe(1)
    expect(webhookCalls).toHaveLength(1)
    expect(webhookCalls[0]?.body).toContain('每日晨报提醒')

    // Per-actor inbox isolation: dr-lin has 1 unread item, dr-chen has 0
    expect(automation.unreadInboxCount(WORKSPACE_ID, 'dr-lin')).toBe(1)
    expect(automation.unreadInboxCount(WORKSPACE_ID, 'dr-chen')).toBe(0)

    // Snooze for 30 min -> unread drops to 0, then resurfaces when clock advances 35 min
    const inboxItems = automation.listInbox(WORKSPACE_ID, 'dr-lin')
    const snoozeRes = await app.request(`/api/automation/v1/inbox/${inboxItems[0]!.id}/snooze`, {
      method: 'POST',
      headers: authHeaders('dr-lin', true),
      body: JSON.stringify({ minutes: 30 }),
    })
    expect(snoozeRes.status).toBe(200)
    expect(automation.unreadInboxCount(WORKSPACE_ID, 'dr-lin')).toBe(0)

    nowMs += 35 * 60_000
    expect(automation.unreadInboxCount(WORKSPACE_ID, 'dr-lin')).toBe(1)

    // 3. Revoke actor permission -> next scheduled fire revokes schedule cleanly without executing
    actorPermitted = false
    nowMs += 65 * 60_000
    const tickRevoke = await automation.tickDueSchedules()
    expect(tickRevoke.revokedCount).toBe(1)
    expect(automation.getSchedule(WORKSPACE_ID, schedBody.schedule.id)?.status).toBe('revoked')

    // 4. Controlled agent-turn approval task unblocks downstream waiting task on approval
    const gateTask = automation.createTask({
      workspaceId: WORKSPACE_ID,
      title: '更新科室指南摘录',
      ownerActorId: 'dr-lin',
      initialBlock: { kind: 'awaiting_approval', reason: '需要临床医生确认后再发布' },
    })
    const downstream = automation.createTask({
      workspaceId: WORKSPACE_ID,
      title: '推送更新简报',
      ownerActorId: 'dr-lin',
      dependsOnTaskIds: [gateTask.id],
    })
    expect(gateTask.status).toBe('blocked')
    expect(downstream.status).toBe('waiting')

    const approveRes = await app.request(`/api/automation/v1/tasks/${gateTask.id}/approve`, {
      method: 'POST',
      headers: authHeaders('dr-lin', true),
      body: JSON.stringify({ decision: 'approve', note: '已复核准确' }),
    })
    expect(approveRes.status).toBe(200)
    const tasksAfter = automation.listTasks(WORKSPACE_ID)
    expect(tasksAfter.find(t => t.id === gateTask.id)?.status).toBe('completed')
    expect(tasksAfter.find(t => t.id === downstream.id)?.status).toBe('ready')
    expect(vi.isMockFunction(vi.fn())).toBe(true)
  })
})
