import type { JsonValue } from '@earendil-works/chord/json'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { toAgentHisToolName } from '@clinmesh/contracts/agent-capabilities'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { WAKE_SOURCE_KIND } from '@open-artifact/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { routeSyntheticOpenAiEndpoint } from './fixtures/synthetic-openai-endpoint.ts'
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type AssistantMessage,
} from '@earendil-works/pi-ai'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  AssistantEntry,
  UserEntry,
  type ConversationId,
} from '@earendil-works/pi-durable'
import {
  agentSessionDetailSchema,
  agentSessionSseEventSchema,
  clinicalEntitiesResponseSchema,
  exportAgentSessionResponseSchema,
  listAgentSessionsResponseSchema,
  listClinicianMemoryResponseSchema,
  LLM_RUNTIME_HEADERS,
  llmProviderCatalogResponseSchema,
  modelCallDetailResponseSchema,
  searchAgentSessionsResponseSchema,
  sessionContextResponseSchema,
  sideChatResponseSchema,
  testLlmProviderResponseSchema,
} from '@clinmesh/contracts/agent-sessions'
import { doctorCaseDetailSchema, sendConsultationMessageResponseSchema } from '@clinmesh/contracts/his'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import { ClinMeshDevReflectionsDoc } from '../src/modules/agent-runtime/application/agent-dev-reflection.ts'
import {
  AgentDoc,
  AgentSessionService,
  ArtifactRepository,
  ArtifactService,
  ClinMeshPendingApprovalsDoc,
  ClinMeshUiBridgeDoc,
  SESSION_HISTORY_WINDOW_LIMIT,
} from '../src/modules/agent-runtime/index.ts'
import { BetterSqliteAdapter } from '../src/infrastructure/agents/better-sqlite-adapter.ts'
import {
  classifyLlmError,
  ClinMeshProviderRegistry,
  INTERNAL_PROVIDER_IDS,
  type CustomMockResponder,
} from '../src/infrastructure/agents/byok-provider-resolver.ts'
import { openClinMeshDatabase } from '../src/infrastructure/sqlite/database.ts'
import {
  persona,
  signIn,
  startConsultationCase,
  StubSyntheaProvider,
} from './fixtures/consultation.ts'
import type { JsonChatCompletionInput, JsonChatCompletionsProvider } from '../src/infrastructure/ai/openai-chat-completions.ts'

const origin = 'http://localhost'
const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
const providerRegistries: ClinMeshProviderRegistry[] = []
const directories: string[] = []

function createTrackedProviderRegistry(
  options?: ConstructorParameters<typeof ClinMeshProviderRegistry>[0],
): ClinMeshProviderRegistry {
  const registry = new ClinMeshProviderRegistry(options)
  providerRegistries.push(registry)
  return registry
}

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(runtime => runtime.close()))
  await Promise.all(providerRegistries.splice(0).map(registry => registry.close()))
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

class PersonaOnlyProvider implements JsonChatCompletionsProvider {
  async completeJson(_input: JsonChatCompletionInput) {
    return { content: JSON.stringify(persona), model: 'fake-persona-model' }
  }
}

async function createTestRuntime(options: {
  performanceObserver?: Parameters<typeof createClinMeshRuntime>[0]['performanceObserver']
  databasePath?: string
  mockResponder?: CustomMockResponder
  mockTokensPerSecond?: number
  withPersonaProvider?: boolean
  localProviders?: { enabled: boolean; homeDir?: string; env?: NodeJS.ProcessEnv }
  llmAllowPrivateHosts?: readonly string[]
  ai?: Parameters<typeof createClinMeshRuntime>[0]['ai']
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-pi-durable-'))
  directories.push(dir)
  const dbPath = options.databasePath ?? join(dir, 'clinmesh.sqlite')
  const runtime = await createClinMeshRuntime({
    authBaseUrl: origin,
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    databasePath: dbPath,
    ...(options.performanceObserver && { performanceObserver: options.performanceObserver }),
    demoPassword: 'Synthetic-Demo-Password-2026!',
    migrationMode: 'apply',
    outboxRetryDelayMs: 0,
    syntheaProvider: new StubSyntheaProvider(),
    trustedOrigins: [origin],
    ...(options.withPersonaProvider ? {
      chatCompletionsProvider: new PersonaOnlyProvider(),
      patientPersonaModel: 'fake-persona-model',
    } : {}),
    ...(options.mockResponder === undefined ? {} : { mockResponder: options.mockResponder }),
    ...(options.mockTokensPerSecond === undefined ? {} : { mockTokensPerSecond: options.mockTokensPerSecond }),
    ...(options.localProviders === undefined ? {} : { localProviders: options.localProviders }),
    ...(options.ai === undefined ? {} : { ai: options.ai }),
    ...(options.llmAllowPrivateHosts === undefined ? {} : { llmAllowPrivateHosts: options.llmAllowPrivateHosts }),
  })
  runtimes.push(runtime)
  return { runtime, dbPath }
}

async function waitForSessionIdle(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  cookie: string,
  sessionId: string,
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
      headers: { cookie },
    })
    const detail = agentSessionDetailSchema.parse(await res.json())
    if (detail.session.status !== 'running') return detail
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error(`Timed out waiting for session ${sessionId} to become idle`)
}

function assertZeroSecretInDatabase(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  secret: string,
) {
  const tables = (runtime.database.driver.prepare(
    `SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
  ).all() as Array<{ name: string }>).map(row => row.name)

  for (const table of tables) {
    const rows = runtime.database.driver.prepare(`SELECT * FROM "${table.replaceAll('"', '""')}"`).all()
    const serialized = JSON.stringify(rows)
    expect(serialized, `Secret leaked into table ${table}`).not.toContain(secret)
  }
}

describe('pi-durable agent runtime, BYOK security, Mock Mode, and Patient Agent isolation', () => {
  it.each([false, true])('W3-12 非临床偏好审批跨进程恢复后仍需人工决定（批准=%s）', async approved => {
    let step = 0
    const responder: CustomMockResponder = () => ++step === 1
      ? fauxAssistantMessage([fauxToolCall('propose_clinician_preference', { preference: '使用 SOAP 格式整理' })], { stopReason: 'toolUse' })
      : fauxAssistantMessage([fauxText('已处理偏好。')])
    const first = await createTestRuntime({ mockResponder: responder, mockTokensPerSecond: 10000 })
    const cookie = await signIn(first.runtime, 'doctor@demo.clinmesh.local')
    const created = agentSessionDetailSchema.parse(await (await first.runtime.app.request('/api/agents/sessions', {
      method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: '{}',
    })).json())
    const sessionId = created.session.sessionId
    await first.runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST', headers: { cookie, origin, 'content-type': 'application/json', [LLM_RUNTIME_HEADERS.mode]: 'mock' }, body: JSON.stringify({ content: '记住工作偏好' }),
    })
    let approvalId: string | undefined
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && approvalId === undefined) {
      const detail = agentSessionDetailSchema.parse(await (await first.runtime.app.request(`/api/agents/sessions/${sessionId}`, { headers: { cookie } })).json())
      approvalId = detail.pendingApprovals?.[0]?.approvalId
      if (approvalId === undefined) await new Promise(resolve => setTimeout(resolve, 25))
    }
    expect(approvalId).toBeDefined()
    runtimes.splice(runtimes.indexOf(first.runtime), 1)
    await first.runtime.close()
    const second = await createTestRuntime({ databasePath: first.dbPath, mockResponder: responder, mockTokensPerSecond: 10000 })
    const restored = agentSessionDetailSchema.parse(await (await second.runtime.app.request(`/api/agents/sessions/${sessionId}`, { headers: { cookie } })).json())
    expect(restored.pendingApprovals?.map(item => item.approvalId)).toEqual([approvalId])
    const decision = await second.runtime.app.request(`/api/agents/sessions/${sessionId}/approvals/${approvalId}`, {
      method: 'POST', headers: { cookie, origin, 'content-type': 'application/json', [LLM_RUNTIME_HEADERS.mode]: 'mock' }, body: JSON.stringify({ approved }),
    })
    expect(decision.status).toBe(200)
    const settled = await waitForSessionIdle(second.runtime, cookie, sessionId)
    expect(settled.pendingApprovals).toEqual([])
    const memories = listClinicianMemoryResponseSchema.parse(await (await second.runtime.app.request('/api/agents/memory', { headers: { cookie } })).json())
    expect(memories.items.map(item => item.status)).toEqual(approved ? ['approved'] : [])
  })

  it('mounts pi_* tables cleanly inside the workspace SQLite database and enforces explicit unconfigured errors', async () => {
    const { runtime } = await createTestRuntime({ withPersonaProvider: true })
    const tables = (runtime.database.driver.prepare(
      `SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'pi_%' ORDER BY name`,
    ).all() as Array<{ name: string }>).map(row => row.name)
    expect(tables).toContain('pi_conversations')
    expect(tables).toContain('pi_entries')
    expect(tables).toContain('pi_tasks')
    expect(tables).toContain('pi_documents')
    expect(runtime.database.diagnostics().integrity).toBe('ok')

    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')

    // 1. Provider test without API key & Mock Mode OFF -> explicit LLM_PROVIDER_UNCONFIGURED
    const testRes = await runtime.app.request('/api/agents/providers/test', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'live',
        provider: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        modelId: 'gpt-4.1-mini',
      }),
    })
    expect(testRes.status).toBe(200)
    const testPayload = testLlmProviderResponseSchema.parse(await testRes.json())
    expect(testPayload.ok).toBe(false)
    expect(testPayload.errorCode).toBe('LLM_PROVIDER_UNCONFIGURED')

    // 2. Clinician Assistant send without key & Mock Mode OFF -> explicit 503 LLM_PROVIDER_UNCONFIGURED
    const createRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '未配置测试' }),
    })
    expect(createRes.status).toBe(201)
    const created = agentSessionDetailSchema.parse(await createRes.json())

    const sendRes = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ content: '帮我分析下症状' }),
    })
    expect(sendRes.status).toBe(503)
    const sendError = await sendRes.json() as { error: { code: string } }
    expect(sendError.error.code).toBe('LLM_PROVIDER_UNCONFIGURED')

    // 3. Patient Agent ask without consultationModel / BYOK / Mock Mode -> explicit 503 LLM_PROVIDER_UNCONFIGURED
    const caseData = await startConsultationCase(runtime)
    const detailRes = await runtime.app.request(`/api/his/v1/doctor/cases/${caseData.outpatientCaseId}`, {
      headers: { cookie: doctorCookie },
    })
    const caseDetail = doctorCaseDetailSchema.parse(await detailRes.json())
    const askRes = await runtime.app.request(
      `/api/his/v1/encounters/${caseData.encounterId}/actions/ask-consultation-question`,
      {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          'idempotency-key': `unconfigured-${randomUUID()}`,
        },
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${caseDetail.encounter.id}`]: caseDetail.encounter.versionId,
            [`Task/${caseData.doctorTaskId}`]: '1',
          },
          input: { expectedConsultationVersion: caseDetail.consultation!.version, message: '哪里不舒服？' },
        }),
      },
    )
    expect(askRes.status).toBe(503)
    const askError = await askRes.json() as { error: { code: string } }
    expect(askError.error.code).toBe('LLM_PROVIDER_UNCONFIGURED')
  })

  it('never persists BYOK API keys into SQLite or leaks them into error responses', async () => {
    const { runtime, dbPath } = await createTestRuntime()
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const sentinelKey = 'sk-clinmesh-byok-sentinel-never-persist-987654321'

    // Start a tiny local HTTP server that echoes back a 401 mentioning the Authorization key.
    const { createServer } = await import('node:http')
    const fakeUpstream = createServer((req, res) => {
      const auth = req.headers.authorization ?? ''
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        error: { message: `Invalid authentication header: ${auth}`, type: 'invalid_request_error' },
      }))
    })
    await new Promise<void>(resolve => fakeUpstream.listen(0, '127.0.0.1', () => resolve()))
    const address = fakeUpstream.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const { baseUrl, restore } = routeSyntheticOpenAiEndpoint(port)

    try {
      // 1. Test connection against upstream echoing key in 401 error
      const probeRes = await runtime.app.request('/api/agents/providers/test', {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          [LLM_RUNTIME_HEADERS.apiKey]: sentinelKey,
        },
        body: JSON.stringify({
          mode: 'live',
          provider: 'openai-compatible',
          baseUrl,
          modelId: 'test-model',
        }),
      })
      const probeBody = testLlmProviderResponseSchema.parse(await probeRes.json())
      expect(probeBody.ok).toBe(false)
      expect(probeBody.errorCode).toBe('LLM_AUTH_FAILED')
      expect(probeBody.message).not.toContain(sentinelKey)

      // 2. Send assistant message with BYOK header
      const createRes = await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'BYOK 安全校验' }),
      })
      const created = agentSessionDetailSchema.parse(await createRes.json())

      const sendRes = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          [LLM_RUNTIME_HEADERS.mode]: 'live',
          [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
          [LLM_RUNTIME_HEADERS.baseUrl]: baseUrl,
          [LLM_RUNTIME_HEADERS.modelId]: 'test-model',
          [LLM_RUNTIME_HEADERS.apiKey]: sentinelKey,
        },
        body: JSON.stringify({ content: '测试密钥隔离' }),
      })
      expect(sendRes.status).toBe(202)
      const finalDetail = await waitForSessionIdle(runtime, doctorCookie, created.session.sessionId)
      expect(finalDetail.session.status).toBe('error')
      expect(JSON.stringify(finalDetail)).not.toContain(sentinelKey)

      // 3. Scan every SQLite table AND raw database file bytes for 0 occurrences
      assertZeroSecretInDatabase(runtime, sentinelKey)
      runtime.database.driver.pragma('wal_checkpoint(TRUNCATE)')
      const rawDbBytes = await readFile(dbPath)
      expect(rawDbBytes.includes(Buffer.from(sentinelKey, 'utf8'))).toBe(false)
    } finally {
      restore()
      await new Promise<void>(resolve => fakeUpstream.close(() => resolve()))
    }
  })

  it('supports Mock Mode streaming, thinking + tool-call blocks, SSE rejoin, stop, retry latest, rename, fork, delete, and scope isolation', async () => {
    const { runtime } = await createTestRuntime({ withPersonaProvider: true })
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const nurseCookie = await signIn(runtime, 'triage@demo.clinmesh.local')
    const caseData = await startConsultationCase(runtime)
    const caseDetailRes = await runtime.app.request(`/api/his/v1/doctor/cases/${caseData.outpatientCaseId}`, {
      headers: { cookie: doctorCookie },
    })
    const caseDetail = doctorCaseDetailSchema.parse(await caseDetailRes.json())

    // Create encounter-scoped Clinician Assistant session
    const createRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        title: '门诊助手测试',
        encounterId: caseData.encounterId,
        caseId: caseData.outpatientCaseId,
        patientId: caseDetail.patient.id,
      }),
    })
    expect(createRes.status).toBe(201)
    const created = agentSessionDetailSchema.parse(await createRes.json())
    const sessionId = created.session.sessionId

    // Send prompt triggering Mock Mode thinking + read_visible_case_summary durable tool call
    const sendRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
        [LLM_RUNTIME_HEADERS.provider]: 'mock',
        [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
        [LLM_RUNTIME_HEADERS.reasoningEffort]: 'medium',
      },
      body: JSON.stringify({ content: '请帮我整理当前病例摘要' }),
    })
    expect(sendRes.status).toBe(202)

    // Open SSE stream and collect snapshots until idle
    const sseAbort = new AbortController()
    const sseRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/events`, {
      headers: { cookie: doctorCookie },
      signal: sseAbort.signal,
    })
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let latestDetail = created
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const frames = buffer.split('\n\n')
      buffer = frames.pop() ?? ''
      for (const frame of frames) {
        const dataLine = frame.split('\n').find(line => line.startsWith('data:'))
        if (!dataLine) continue
        const parsedEvent = agentSessionSseEventSchema.parse(JSON.parse(dataLine.slice(5).trim()))
        if (parsedEvent.type === 'snapshot') {
          latestDetail = parsedEvent.detail
          if (latestDetail.session.status === 'idle' && latestDetail.messages.some(m => m.role === 'assistant' && !m.streaming && m.blocks.some(b => b.type === 'text'))) {
            sseAbort.abort()
            break
          }
        }
      }
      if (sseAbort.signal.aborted) break
    }
    reader.releaseLock()

    const allBlocks = latestDetail.messages.flatMap(m => m.blocks)
    expect(allBlocks.some(b => b.type === 'thinking')).toBe(true)
    expect(allBlocks.some(b => b.type === 'tool-call' && b.name === 'read_visible_case_summary' && b.status === 'done')).toBe(true)
    expect(allBlocks.some(b => b.type === 'text' && b.text.includes('当前病例摘要'))).toBe(true)

    // Verify Context Snapshots captured both tool round and final reply calls with categorized breakdown
    const ctxRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/context`, {
      headers: { cookie: doctorCookie },
    })
    expect(ctxRes.status).toBe(200)
    const ctxPayload = sessionContextResponseSchema.parse(await ctxRes.json())
    expect(ctxPayload.modelCalls.length).toBeGreaterThanOrEqual(2)
    expect(ctxPayload.latestCall).not.toBeNull()
    expect(ctxPayload.latestCall!.usage.source).toBe('SIMULATED')
    expect(ctxPayload.latestCall!.usage.promptTokens).toBeGreaterThan(0)
    expect(ctxPayload.latestCall!.estimate.byKind.INSTRUCTIONS).toBeGreaterThan(0)
    expect(ctxPayload.latestCall!.estimate.byKind.CLINICAL_CONTEXT).toBeGreaterThan(0)
    expect(ctxPayload.latestCall!.estimate.byKind.TOOL_DEFINITION).toBeGreaterThan(0)
    expect(ctxPayload.latestCall!.estimate.byKind.TOOL_RESULT).toBeGreaterThan(0)

    const callDetailRes = await runtime.app.request(
      `/api/agents/sessions/${sessionId}/model-calls/${ctxPayload.latestCall!.id}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(callDetailRes.status).toBe(200)
    const callDetail = modelCallDetailResponseSchema.parse(await callDetailRes.json()).modelCall
    expect(callDetail.included.some(item => item.kind === 'INSTRUCTIONS')).toBe(true)
    expect(callDetail.included.some(item => item.kind === 'CLINICAL_CONTEXT' && item.content.includes(caseData.encounterId))).toBe(true)
    expect(callDetail.included.some(item => item.kind === 'TOOL_DEFINITION' && item.label === 'read_visible_case_summary')).toBe(true)
    expect(callDetail.included.some(item => item.kind === 'TOOL_RESULT' && item.label === 'read_visible_case_summary')).toBe(true)
    expect(callDetail.response.some(item => item.kind === 'ASSISTANT_MESSAGE')).toBe(true)

    // Retry latest user message replaces assistant response without duplicating user turn and logs RETRY_OMIT
    const retryRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/retry`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
        [LLM_RUNTIME_HEADERS.provider]: 'mock',
        [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
      },
    })
    expect(retryRes.status).toBe(202)
    const afterRetry = await waitForSessionIdle(runtime, doctorCookie, sessionId)
    expect(afterRetry.messages.filter(m => m.role === 'user')).toHaveLength(1)
    expect(afterRetry.latestContextCall).not.toBeNull()

    const ctxAfterRetryRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/context`, {
      headers: { cookie: doctorCookie },
    })
    const ctxAfterRetry = sessionContextResponseSchema.parse(await ctxAfterRetryRes.json())
    expect(ctxAfterRetry.contextEvents.some(ev => ev.kind === 'RETRY_OMIT' && ev.removedCount > 0)).toBe(true)
    expect(ctxAfterRetry.latestCall!.excludedCount).toBeGreaterThan(0)

    // Rename & Fork
    const renameRes = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
      method: 'PATCH',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '重命名后的病例助手' }),
    })
    expect(renameRes.status).toBe(200)
    expect(((await renameRes.json()) as { session: { title: string } }).session.title).toBe('重命名后的病例助手')

    const forkRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/fork`, {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '分支探索会话' }),
    })
    expect(forkRes.status).toBe(201)
    const forked = agentSessionDetailSchema.parse(await forkRes.json())
    expect(forked.session.forkedFromSessionId).toBe(sessionId)
    expect(forked.messages.length).toBeGreaterThanOrEqual(2)

    // Forked session inherits context snapshot history
    const forkedCtxRes = await runtime.app.request(`/api/agents/sessions/${forked.session.sessionId}/context`, {
      headers: { cookie: doctorCookie },
    })
    expect(forkedCtxRes.status).toBe(200)
    const forkedCtx = sessionContextResponseSchema.parse(await forkedCtxRes.json())
    expect(forkedCtx.modelCalls.length).toBe(ctxAfterRetry.modelCalls.length)

    // Scope isolation: Nurse role forbidden on session AND context routes; different encounterId returns empty list
    const nurseRes = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
      headers: { cookie: nurseCookie },
    })
    expect(nurseRes.status).toBe(403)
    const nurseCtxRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/context`, {
      headers: { cookie: nurseCookie },
    })
    expect(nurseCtxRes.status).toBe(403)
    const nurseCallRes = await runtime.app.request(
      `/api/agents/sessions/${sessionId}/model-calls/${ctxPayload.latestCall!.id}`,
      { headers: { cookie: nurseCookie } },
    )
    expect(nurseCallRes.status).toBe(403)

    const otherEncounterListRes = await runtime.app.request('/api/agents/sessions?encounterId=enc-unrelated', {
      headers: { cookie: doctorCookie },
    })
    const otherList = listAgentSessionsResponseSchema.parse(await otherEncounterListRes.json())
    expect(otherList.sessions).toHaveLength(0)

    // Delete forked session
    const deleteRes = await runtime.app.request(`/api/agents/sessions/${forked.session.sessionId}`, {
      method: 'DELETE',
      headers: { cookie: doctorCookie, origin },
    })
    expect(deleteRes.status).toBe(200)
    const afterDeleteRes = await runtime.app.request(`/api/agents/sessions/${forked.session.sessionId}`, {
      headers: { cookie: doctorCookie },
    })
    expect(afterDeleteRes.status).toBe(404)
  })

  it('临床助手全部基础工具、门诊宏和岗位 HIS 工具执行 SQL 均不读取病例真相，覆盖预编译语句', async () => {
    const statements: string[] = []
    const calls = [
      fauxToolCall('read_visible_case_summary', {}),
      fauxToolCall('read_lab_results', {}),
      fauxToolCall('read_imaging_reports', {}),
      fauxToolCall('read_medication_orders', {}),
      fauxToolCall('read_vital_trends', {}),
      fauxToolCall('macro_clinical_briefing', {}),
      fauxToolCall('macro_safety_completion_audit', {}),
      fauxToolCall('macro_outpatient_write_preflight', {}),
      fauxToolCall('macro_search_clinical_catalog', { kind: 'diagnosis', queries: ['发热'] }),
      fauxToolCall('read_clinical_playbook', { name: 'outpatient-briefing' }),
      fauxToolCall('list_agent_capabilities', {}),
      fauxToolCall('propose_clinician_preference', { preference: '按时间顺序列出检查' }),
    ]
    const batches = calls.map(call => [call])
    let index = 0
    const { runtime } = await createTestRuntime({
      withPersonaProvider: true, mockTokensPerSecond: 10000,
      performanceObserver: { observeStatement: ({ sql }) => statements.push(sql), observeTransaction: () => {} },
      mockResponder: () => index < batches.length
        ? fauxAssistantMessage(batches[index++]!, { stopReason: 'toolUse' })
        : fauxAssistantMessage([fauxText('已核对。')]),
    })
    const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const { encounterId, encounterVersion, doctorTaskId, outpatientCaseId: caseId, patientId } = await startConsultationCase(runtime)
    const headers = { cookie, origin, 'content-type': 'application/json', [LLM_RUNTIME_HEADERS.mode]: 'mock' }
    const start = await runtime.app.request('/api/his/v1/encounters/' + encounterId + '/actions/start-first-visit', {
      method: 'POST', headers: { ...headers, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: {}, expectedVersions: { ['Encounter/' + encounterId]: encounterVersion, ['Task/' + doctorTaskId]: '1' } }),
    })
    expect(start.status, await start.clone().text()).toBe(200)
    const names = runtime.agentSessions.getRoleAllowedHisToolNames?.('outpatient-doctor') ?? []
    // 从本次装配实际投影取工具，按操作合同补足必填字段。未建档的对象使用合成标识。
    const fields: Record<string, JsonValue> = {
      caseId, encounterId, patientId, query: '合成', subjectKind: 'outpatient', subjectId: caseId,
      source: 'visible-source', gate: 'outpatient-completion', resourceType: 'Patient', resourceId: patientId, versionId: '1',
      operationId: 'doctor.case.get', input: { caseId }, rationale: '合成核对', expectedRev: 0,
      items: [{ domain: 'diagnosis', effectiveDate: '2026-08-24', relation: 'exact', sourceCode: 'demo',
        sourceDisplay: '合成', sourceSystem: 'urn:test', targetConceptCode: 'test' }],
      proposals: [{ groupKind: 'clinical-note', entries: [{ fieldPath: 'clinicalNote.physicalExamination', operation: 'set', value: '合成' }] }],
    }
    const unboundOnlyNames = new Set([
      'patient_search',
      'doctor_queue_list',
      'inpatient_referral_list',
      'inpatient_catalog',
    ])
    const buildHisCall = (name: string) => {
      const op = hisOperationCatalog.find(item => toAgentHisToolName(item.id) === name)!
      const empty = op.input.safeParse({})
      const args = empty.success ? {} : Object.fromEntries(empty.error.issues.map(issue => {
        const key = String(issue.path[0])
        return [key, fields[key] ?? randomUUID()]
      }))
      expect(op.input.safeParse(args).success, name).toBe(true)
      return fauxToolCall(name, args)
    }
    const boundNames = names.filter(name => !unboundOnlyNames.has(name))
    const unboundNames = names.filter(name => unboundOnlyNames.has(name))
    const boundHisCalls = boundNames.map(buildHisCall)
    const unboundHisCalls = unboundNames.map(buildHisCall)
    expect(names).toContain('outpatient_previsit_read')

    const messageQueues: Array<Array<Array<ReturnType<typeof fauxToolCall>>>> = []
    // 第 1 条消息：全部 12 个基础工具与门诊宏（单消息 < maxTurns=16 且 < maxTotalToolCalls=24）。
    messageQueues.push(calls.map(call => [call]))
    // 绑定会话的其余 HIS 工具按每消息 8 个（8 次 tool_search + 8 次调用 = 16 次调用 < maxTotalToolCalls=24）切分。
    for (let i = 0; i < boundHisCalls.length; i += 8) {
      const batch = boundHisCalls.slice(i, i + 8)
      messageQueues.push([
        batch.map(call => fauxToolCall('tool_search', { query: call.name })),
        batch,
      ])
    }
    // 未绑定会话单独验证跨患者列表/目录工具（C2 在单患者绑定会话中隐藏这些工具）。
    const unboundQueue = [
      unboundHisCalls.map(call => fauxToolCall('tool_search', { query: call.name })),
      unboundHisCalls,
    ]
    let currentQueue: Array<Array<ReturnType<typeof fauxToolCall>>> = messageQueues[0]!
    batches.length = 0
    const probe = runtime.database.driver.prepare('SELECT 1 AS precompiled_probe')
    statements.length = 0
    probe.get()
    expect(statements).toEqual(['SELECT 1 AS precompiled_probe'])
    const created = await runtime.app.request('/api/agents/sessions', {
      method: 'POST', headers, body: JSON.stringify({ encounterId, caseId, patientId }),
    })
    const { session: { sessionId } } = agentSessionDetailSchema.parse(await created.json())
    const path = '/api/agents/sessions/' + sessionId

    const runMessage = async (targetPath: string, queue: Array<Array<ReturnType<typeof fauxToolCall>>>, content: string, approveFirst = false) => {
      currentQueue = queue
      index = 0
      batches.splice(0, batches.length, ...queue)
      const sent = await runtime.app.request(targetPath + '/messages', {
        method: 'POST', headers, body: JSON.stringify({ content }),
      })
      expect(sent.ok).toBe(true)
      if (approveFirst) {
        let approvalId: string | undefined
        await vi.waitFor(async () => {
          const detail = agentSessionDetailSchema.parse(await (await runtime.app.request(targetPath, { headers })).json())
          approvalId = detail.pendingApprovals?.[0]?.approvalId
          expect(approvalId, '已调用 ' + index + ' 个工具').toBeDefined()
        }, { timeout: 30000 })
        const decision = await runtime.app.request(targetPath + '/approvals/' + approvalId, {
          method: 'POST', headers, body: JSON.stringify({ approved: true }),
        })
        expect(decision.status).toBe(200)
      }
      return waitForSessionIdle(runtime, cookie, targetPath.split('/').at(-1)!)
    }

    let boundDetail = await runMessage(path, messageQueues[0]!, '核对当前接诊可见信息，并提议显示偏好。', true)
    for (let q = 1; q < messageQueues.length; q += 1) {
      boundDetail = await runMessage(path, messageQueues[q]!, `核对绑定会话授权 HIS 工具批次 ${q}`)
    }
    expect(currentQueue.length).toBeGreaterThan(0)

    const unboundCreated = await runtime.app.request('/api/agents/sessions', {
      method: 'POST', headers, body: JSON.stringify({}),
    })
    const { session: { sessionId: unboundSessionId } } = agentSessionDetailSchema.parse(await unboundCreated.json())
    const unboundDetail = await runMessage('/api/agents/sessions/' + unboundSessionId, unboundQueue, '核对未绑定会话跨患者查询工具')

    const allBlocks = [...boundDetail.messages, ...unboundDetail.messages].flatMap(message => message.blocks)
    const completed = allBlocks.flatMap(block =>
      block.type === 'tool-call' && block.status === 'done' ? [block.name] : [])
    const his = allBlocks.flatMap(block =>
      block.type === 'tool-call' && names.includes(block.name) ? [block] : [])
    expect(his.map(block => block.name).sort()).toEqual([...names].sort())
    // 单患者会话禁止跨人查询，缺少专病、随访对象等也会被业务端拒绝。
    // 不把未加载、参数错误、工具崩溃或未知错误算作执行证据。
    for (const block of his) {
      if (block.status === 'done') continue
      expect(block.status).toBe('error')
      expect(block.output, block.name).toMatch(/^(?:AGENT_SCOPE_CONFLICT:|\{"status":(?:40[01349]|422),"error":\{"code":"(?:AUTHENTICATION_REQUIRED|CONCEPT_VOCABULARY_INVALID|ROLE_NOT_ALLOWED|PHYSICAL_EXAM_SOURCE_NOT_ALLOWED|WORKFLOW_CONFLICT|DISEASE_PACK_NOT_FOUND|OPERATION_NOT_PROPOSABLE)")/)
    }
    expect(completed).toEqual(expect.arrayContaining([
      'doctor_case_get',
      'doctor_case_encounter_review_read',
      'outpatient_previsit_read',
      'doctor_case_pathology_services_list',
      'doctor_case_clinical_fact_ledger_read',
      'fhir_resource_read',
      'fhir_resource_history',
      ...unboundNames,
    ]))
    expect(completed.filter(name => name === 'tool_search')).toHaveLength(names.length)
    expect(completed.filter(name => !names.includes(name) && name !== 'tool_search')).toEqual(calls.map(call => call.name))
    expect(statements.some(sql => /FROM outpatient_case/i.test(sql))).toBe(true)
    expect(statements.some(sql => /FROM fhir_resource/i.test(sql))).toBe(true)
    expect(statements.filter(sql => /synthetic_case_truth|hidden_resources?_.*json|answer_points|hidden_diagnosis/i.test(sql))).toEqual([])
  }, 30_000)

  it('isolates Patient Agent context from Case Truth and enforces hidden-diagnosis leak guard through pi-durable', async () => {
    const capturedPrompts: string[] = []
    let mockTurn = 0
    const { runtime } = await createTestRuntime({
      withPersonaProvider: true,
      mockResponder: (context) => {
        capturedPrompts.push(JSON.stringify(context.messages))
        mockTurn += 1
        // First response deliberately leaks hidden diagnosis "Influenza" / "急性上呼吸道感染"; second also leaks -> fallback
        if (mockTurn <= 2) {
          return fauxAssistantMessage([
            fauxText(JSON.stringify({ reply: '我就是得了社区获得性肺炎和急性支气管炎。' })),
          ])
        }
        return fauxAssistantMessage([
          fauxText(JSON.stringify({ reply: '我这两天就是有点发烧、浑身没劲。' })),
        ])
      },
    })
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const caseData = await startConsultationCase(runtime)

    // Also create a Clinician Assistant session with distinctive text to prove Patient Agent never sees it
    const assistantRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '医生私密推理', encounterId: caseData.encounterId }),
    })
    const assistantSession = agentSessionDetailSchema.parse(await assistantRes.json())
    await runtime.app.request(`/api/agents/sessions/${assistantSession.session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
        [LLM_RUNTIME_HEADERS.provider]: 'mock',
      },
      body: JSON.stringify({ content: 'ASSISTANT_PRIVATE_DIFFERENTIAL_MARKER_7711' }),
    })
    await waitForSessionIdle(runtime, doctorCookie, assistantSession.session.sessionId)

    // Reset counter so patient call hits our two-leak -> safeFallbackReply path
    mockTurn = 0
    const patientCaseDetailRes = await runtime.app.request(`/api/his/v1/doctor/cases/${caseData.outpatientCaseId}`, {
      headers: { cookie: doctorCookie },
    })
    const patientCaseDetail = doctorCaseDetailSchema.parse(await patientCaseDetailRes.json())
    const askRes = await runtime.app.request(
      `/api/his/v1/encounters/${caseData.encounterId}/actions/ask-consultation-question`,
      {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          'idempotency-key': `patient-pi-durable-${randomUUID()}`,
          [LLM_RUNTIME_HEADERS.mode]: 'mock',
          [LLM_RUNTIME_HEADERS.provider]: 'mock',
          [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
        },
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${patientCaseDetail.encounter.id}`]: patientCaseDetail.encounter.versionId,
            [`Task/${caseData.doctorTaskId}`]: '1',
          },
          input: { expectedConsultationVersion: patientCaseDetail.consultation!.version, message: '您觉得自己得了什么病？' },
        }),
      },
    )
    expect(askRes.status).toBe(200)
    const askBody = sendConsultationMessageResponseSchema.parse(await askRes.json())
    expect(askBody.data.patientTurn.source).toBe('patient-agent')

    // Patient Agent prompt MUST NOT include Clinician Assistant reasoning or hidden Case Truth resources
    const patientPrompts = capturedPrompts.filter(p => p.includes('扮演患者本人'))
    expect(patientPrompts.length).toBeGreaterThanOrEqual(1)
    for (const prompt of patientPrompts) {
      expect(prompt).not.toContain('ASSISTANT_PRIVATE_DIFFERENTIAL_MARKER_7711')
      expect(prompt).not.toContain('hiddenResources')
    }

    // Clinician Assistant API must refuse access to the Patient Agent's pi-durable session ID & context
    const forbiddenRes = await runtime.app.request(
      `/api/agents/sessions/patient-agent-${caseData.encounterId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(forbiddenRes.status).toBe(403)
    const forbiddenCtxRes = await runtime.app.request(
      `/api/agents/sessions/patient-agent-${caseData.encounterId}/context`,
      { headers: { cookie: doctorCookie } },
    )
    expect(forbiddenCtxRes.status).toBe(403)
  })

  it('recovers an interrupted mid-stream turn cleanly from SQLite pi-durable checkpoints after process restart without duplicating turns', async () => {
    let releaseFirstStream: (() => void) | undefined
    let firstStreamStarted!: () => void
    const firstStreamStartedPromise = new Promise<void>((resolve) => {
      firstStreamStarted = resolve
    })

    const slowResponder: CustomMockResponder = async (_context, options) => {
      firstStreamStarted()
      await new Promise<void>((resolve) => {
        releaseFirstStream = resolve
        options?.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      return fauxAssistantMessage([
        fauxThinking('中断前的思考过程'),
        fauxText('这是中断前的响应'),
      ])
    }

    const { runtime: runtime1, dbPath } = await createTestRuntime({
      mockResponder: slowResponder,
      mockTokensPerSecond: 100,
    })
    const doctorCookie1 = await signIn(runtime1, 'doctor@demo.clinmesh.local')
    const createRes = await runtime1.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie1, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '崩溃恢复测试' }),
    })
    const created = agentSessionDetailSchema.parse(await createRes.json())
    const sessionId = created.session.sessionId

    const sendRes = await runtime1.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie1,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
        [LLM_RUNTIME_HEADERS.provider]: 'mock',
        [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
      },
      body: JSON.stringify({ content: '请持续输出一段临床建议' }),
    })
    expect(sendRes.status).toBe(202)
    await firstStreamStartedPromise

    // Close runtime1 mid-flight to simulate process shutdown / restart
    const idx = runtimes.indexOf(runtime1)
    if (idx !== -1) runtimes.splice(idx, 1)
    await runtime1.close()
    releaseFirstStream?.()

    // Reopen runtime2 on the SAME SQLite database file
    const recoveredResponder: CustomMockResponder = (): AssistantMessage => fauxAssistantMessage([
      fauxThinking('重启后从 SQLite 检查点恢复生成'),
      fauxText('重启恢复完成：已基于原问题继续生成完整临床建议。'),
    ])
    const { runtime: runtime2 } = await createTestRuntime({
      databasePath: dbPath,
      mockResponder: recoveredResponder,
    })
    const doctorCookie2 = await signIn(runtime2, 'doctor@demo.clinmesh.local')

    // Wait for pi-durable to automatically finish the recovered task from checkpoint
    const recoveredDetail = await waitForSessionIdle(runtime2, doctorCookie2, sessionId, 8_000)
    expect(recoveredDetail.messages.filter(m => m.role === 'user')).toHaveLength(1)
    expect(recoveredDetail.messages.some(
      m => m.role === 'assistant' && m.blocks.some(b => b.type === 'text' && b.text.includes('重启恢复完成')),
    )).toBe(true)
  })

  it('discovers local pi / claude / codex providers read-only without exposing secrets and executes adaptive vs budget thinking modes', async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), 'clinmesh-local-cli-home-'))
    directories.push(fakeHome)

    const piSecret = 'sk-pi-local-sentinel-secret-11111'
    const claudeSecret = 'tok-claude-local-sentinel-secret-22222'
    const codexSecret = 'tok-codex-local-sentinel-secret-33333'

    // Start a tiny local fake gateway that handles both Anthropic Messages SSE and OpenAI Chat Completions SSE
    const capturedRequests: Array<{
      path: string
      authHeader: string | undefined
      xApiKey: string | undefined
      body: Record<string, unknown>
    }> = []
    const { createServer } = await import('node:http')
    const fakeGateway = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(Buffer.from(chunk)))
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8')
        const body = rawBody.length > 0 ? JSON.parse(rawBody) as Record<string, unknown> : {}
        capturedRequests.push({
          path: req.url ?? '',
          authHeader: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
          xApiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
          body,
        })

        if ((req.url ?? '').includes('/messages')) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          const events = [
            { event: 'message_start', data: { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: String(body.model ?? 'claude-sonnet-4-6'), content: [], stop_reason: null, usage: { input_tokens: 42, output_tokens: 1 } } } },
            { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
            { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '本地 Claude 临床回复就绪。' } } },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
            { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } } },
            { event: 'message_stop', data: { type: 'message_stop' } },
          ]
          for (const item of events) {
            res.write(`event: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`)
          }
          res.end()
          return
        }

        if ((req.url ?? '').includes('/chat/completions')) {
          const serializedBody = JSON.stringify(body)
          const replyText = serializedBody.includes('扮演患者本人')
            ? JSON.stringify({ reply: '昨天晚上开始觉得胃里有点发胀隐痛，今天早上还稍微反酸。' })
            : 'OK'
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(`data: ${JSON.stringify({ id: 'chatcmpl_1', object: 'chat.completion.chunk', created: 1, model: String(body.model ?? 'deepseek-r1'), choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ id: 'chatcmpl_1', object: 'chat.completion.chunk', created: 1, model: String(body.model ?? 'deepseek-r1'), choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } })}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }

        res.writeHead(404)
        res.end('Not Found')
      })
    })
    await new Promise<void>(resolve => fakeGateway.listen(0, '127.0.0.1', resolve))
    const addr = fakeGateway.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0
    const gatewayOrigin = `http://127.0.0.1:${port}`

    try {
      // Seed synthetic ~/.pi/agent/models.json + settings.json
      await mkdir(join(fakeHome, '.pi', 'agent'), { recursive: true })
      await writeFile(join(fakeHome, '.pi', 'agent', 'settings.json'), JSON.stringify({
        defaultProvider: 'local-gateway',
        defaultModel: 'deepseek-r1',
        defaultThinkingLevel: 'high',
      }))
      await writeFile(join(fakeHome, '.pi', 'agent', 'models.json'), JSON.stringify({
        providers: {
          'local-gateway': {
            name: 'Local Pi Gateway',
            api: 'openai-completions',
            baseUrl: `${gatewayOrigin}/v1`,
            apiKey: piSecret,
            models: [
              { id: 'deepseek-r1', name: 'DeepSeek R1', reasoning: true, contextWindow: 131_072, maxTokens: 8_192 },
            ],
          },
        },
      }))

      // Seed synthetic ~/.claude/settings.json
      await mkdir(join(fakeHome, '.claude'), { recursive: true })
      await writeFile(join(fakeHome, '.claude', 'settings.json'), JSON.stringify({
        model: 'sonnet[1m]',
        env: {
          ANTHROPIC_BASE_URL: gatewayOrigin,
          ANTHROPIC_AUTH_TOKEN: claudeSecret,
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-6',
          ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-6',
          CLAUDE_CODE_MAX_CONTEXT_TOKENS: '200000',
          CLAUDE_CODE_MAX_OUTPUT_TOKENS: '16384',
        },
      }))

      // Seed synthetic ~/.codex/config.toml + custom-models.json
      await mkdir(join(fakeHome, '.codex'), { recursive: true })
      await writeFile(join(fakeHome, '.codex', 'custom-models.json'), JSON.stringify({
        models: [
          {
            slug: 'gpt-5.4',
            display_name: 'GPT-5.4 Codex',
            context_window: 400_000,
            default_reasoning_level: 'xhigh',
            supported_reasoning_levels: [
              { effort: 'low', description: '' },
              { effort: 'high', description: '' },
              { effort: 'xhigh', description: '' },
            ],
            supports_reasoning_summaries: true,
          },
        ],
      }))
      await writeFile(join(fakeHome, '.codex', 'config.toml'), [
        'model_provider = "codex-gw"',
        'model = "gpt-5.4"',
        'model_reasoning_effort = "xhigh"',
        'model_catalog_json = "custom-models.json"',
        '',
        '[model_providers.codex-gw]',
        'name = "Codex Gateway"',
        `base_url = "${gatewayOrigin}/v1"`,
        'wire_api = "responses"',
        `experimental_bearer_token = "${codexSecret}"`,
        'requires_openai_auth = false',
      ].join('\n'))

      // 0. When CLINMESH_LOCAL_CLI_PROVIDERS is disabled (default), ALL roles (doctor & admin) fail closed
      const { runtime: disabledRuntime } = await createTestRuntime({
        localProviders: { enabled: false, homeDir: fakeHome, env: {} },
      })
      for (const email of ['doctor@demo.clinmesh.local', 'admin@demo.clinmesh.local']) {
        const cookie = await signIn(disabledRuntime, email)
        const catRes = await disabledRuntime.app.request('/api/agents/providers/catalog', {
          headers: { cookie },
        })
        expect(catRes.status).toBe(200)
        const cat = llmProviderCatalogResponseSchema.parse(await catRes.json())
        expect(cat.discoveryEnabled).toBe(false)
        expect(cat.localProviders).toEqual([])

        const probeRes = await disabledRuntime.app.request('/api/agents/providers/test', {
          method: 'POST',
          headers: { cookie, origin, 'content-type': 'application/json' },
          body: JSON.stringify({
            mode: 'local',
            localProviderId: 'pi:local-gateway',
            modelId: 'deepseek-r1',
          }),
        })
        expect(probeRes.status).toBe(403)

        const sess = agentSessionDetailSchema.parse(await (await disabledRuntime.app.request('/api/agents/sessions', {
          method: 'POST',
          headers: { cookie, origin, 'content-type': 'application/json' },
          body: JSON.stringify({ title: '默认关闭本地 CLI 校验' }),
        })).json())
        const sendRes = await disabledRuntime.app.request(`/api/agents/sessions/${sess.session.sessionId}/messages`, {
          method: 'POST',
          headers: {
            cookie,
            origin,
            'content-type': 'application/json',
            [LLM_RUNTIME_HEADERS.mode]: 'local',
            [LLM_RUNTIME_HEADERS.localProvider]: 'claude:local',
            [LLM_RUNTIME_HEADERS.modelId]: 'claude-sonnet-4-6',
          },
          body: JSON.stringify({ content: '默认关闭时不可调用宿主机凭证' }),
        })
        expect(sendRes.status).toBe(503)
      }
      expect(capturedRequests).toHaveLength(0)

      // 1. When CLINMESH_LOCAL_CLI_PROVIDERS is enabled, authenticated clinician (doctor) discovers pi/claude/codex and NEVER leaks secrets
      const { runtime } = await createTestRuntime({
        withPersonaProvider: true,
        localProviders: { enabled: true, homeDir: fakeHome, env: {} },
      })
      const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')

      const catalogRes = await runtime.app.request('/api/agents/providers/catalog', {
        headers: { cookie: doctorCookie },
      })
      expect(catalogRes.status).toBe(200)
      const catalogText = await catalogRes.text()
      expect(catalogText).not.toContain(piSecret)
      expect(catalogText).not.toContain(claudeSecret)
      expect(catalogText).not.toContain(codexSecret)

      const catalog = llmProviderCatalogResponseSchema.parse(JSON.parse(catalogText))
      expect(catalog.discoveryEnabled).toBe(true)
      expect(catalog.localProviders.map(p => p.source)).toEqual(['pi', 'claude', 'codex'])

      const claudeProvider = catalog.localProviders.find(p => p.id === 'claude:local')!
      expect(claudeProvider.authReady).toBe(true)
      expect(claudeProvider.authKind).toBe('bearer-token')
      const sonnetModel = claudeProvider.models.find(m => m.id === 'claude-sonnet-4-6')!
      expect(sonnetModel.contextWindow).toBe(1_000_000)
      expect(sonnetModel.supportsAdaptiveThinking).toBe(true)

      const codexProvider = catalog.localProviders.find(p => p.id === 'codex:codex-gw')!
      expect(codexProvider.api).toBe('openai-responses')
      expect(codexProvider.models[0]?.id).toBe('gpt-5.4')
      expect(codexProvider.models[0]?.supportedThinkingLevels).toEqual(['off', 'low', 'high', 'xhigh'])

      // 2. Doctor tests local pi provider live connection via POST /api/agents/providers/test
      const piProbeRes = await runtime.app.request('/api/agents/providers/test', {
        method: 'POST',
        headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'local',
          localProviderId: 'pi:local-gateway',
          modelId: 'deepseek-r1',
        }),
      })
      expect(piProbeRes.status).toBe(200)
      const piProbe = testLlmProviderResponseSchema.parse(await piProbeRes.json())
      expect(piProbe.ok).toBe(true)
      expect(capturedRequests[0]?.authHeader).toBe(`Bearer ${piSecret}`)

      // 3. Execute live Clinician Assistant turns as doctor against local Claude provider: adaptive vs budget thinking modes
      const createRes = await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ title: '本地 Claude 思考模式测试' }),
      })
      const created = agentSessionDetailSchema.parse(await createRes.json())
      const sessionId = created.session.sessionId

      const sendAdaptive = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          [LLM_RUNTIME_HEADERS.mode]: 'local',
          [LLM_RUNTIME_HEADERS.localProvider]: 'claude:local',
          [LLM_RUNTIME_HEADERS.modelId]: 'claude-sonnet-4-6',
          [LLM_RUNTIME_HEADERS.reasoningEffort]: 'high',
          [LLM_RUNTIME_HEADERS.thinkingMode]: 'adaptive',
        },
        body: JSON.stringify({ content: '测试自适应思考模式' }),
      })
      expect(sendAdaptive.status).toBe(202)
      await waitForSessionIdle(runtime, doctorCookie, sessionId, 5_000)

      const adaptiveReq = capturedRequests.find(r => r.path.includes('/messages'))!
      expect(adaptiveReq.authHeader).toBe(`Bearer ${claudeSecret}`)
      expect(adaptiveReq.xApiKey).toBeUndefined()
      expect((adaptiveReq.body.thinking as { type?: string })?.type).toBe('adaptive')
      expect((adaptiveReq.body.output_config as { effort?: string })?.effort).toBe('high')

      const sendBudget = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          [LLM_RUNTIME_HEADERS.mode]: 'local',
          [LLM_RUNTIME_HEADERS.localProvider]: 'claude:local',
          [LLM_RUNTIME_HEADERS.modelId]: 'claude-sonnet-4-6',
          [LLM_RUNTIME_HEADERS.reasoningEffort]: 'low',
          [LLM_RUNTIME_HEADERS.thinkingMode]: 'budget',
        },
        body: JSON.stringify({ content: '切换为固定预算思考模式' }),
      })
      expect(sendBudget.status).toBe(202)
      await waitForSessionIdle(runtime, doctorCookie, sessionId, 5_000)

      const anthropicRequests = capturedRequests.filter(r => r.path.includes('/messages'))
      expect(anthropicRequests).toHaveLength(2)
      const budgetThinking = anthropicRequests[1]!.body.thinking as { type?: string; budget_tokens?: number }
      expect(budgetThinking.type).toBe('enabled')
      expect(typeof budgetThinking.budget_tokens).toBe('number')

      // Context snapshot should reflect the discovered 1M context window for claude-sonnet-4-6!
      const ctxRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/context`, {
        headers: { cookie: doctorCookie },
      })
      const ctx = sessionContextResponseSchema.parse(await ctxRes.json())
      expect(ctx.latestCall?.contextWindow).toBe(1_000_000)

      // 4. Outpatient Patient Agent consultation as doctor uses explicit local CLI provider without deadlocking or falling back
      const caseData = await startConsultationCase(runtime)
      const caseDetail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
        `/api/his/v1/doctor/cases/${caseData.outpatientCaseId}`,
        { headers: { cookie: doctorCookie } },
      )).json())
      const askRes = await runtime.app.request(
        `/api/his/v1/encounters/${caseData.encounterId}/actions/ask-consultation-question`,
        {
          method: 'POST',
          headers: {
            cookie: doctorCookie,
            origin,
            'content-type': 'application/json',
            'idempotency-key': `patient-local-cli-${randomUUID()}`,
            [LLM_RUNTIME_HEADERS.mode]: 'local',
            [LLM_RUNTIME_HEADERS.localProvider]: 'pi:local-gateway',
            [LLM_RUNTIME_HEADERS.modelId]: 'deepseek-r1',
          },
          body: JSON.stringify({
            expectedVersions: {
              [`Encounter/${caseDetail.encounter.id}`]: caseDetail.encounter.versionId,
              [`Task/${caseData.doctorTaskId}`]: '1',
            },
            input: {
              expectedConsultationVersion: caseDetail.consultation!.version,
              message: '您具体从什么时候开始不舒服的？',
            },
          }),
        },
      )
      expect(askRes.status).toBe(200)
      const askBody = sendConsultationMessageResponseSchema.parse(await askRes.json())
      expect(askBody.data.patientTurn.source).toBe('patient-agent')
      expect(askBody.data.patientTurn.messageText).toContain('胃里有点发胀隐痛')
      const patientLocalReq = capturedRequests.filter(r => r.path.includes('/chat/completions')).at(-1)
      expect(patientLocalReq?.authHeader).toBe(`Bearer ${piSecret}`)

      // Zero local CLI secrets ever persisted in SQLite
      assertZeroSecretInDatabase(runtime, piSecret)
      assertZeroSecretInDatabase(runtime, claudeSecret)
      assertZeroSecretInDatabase(runtime, codexSecret)
    } finally {
      await new Promise<void>(resolve => fakeGateway.close(() => resolve()))
    }
  })

  it('supports P0/P1/P2 capabilities: default auto-compact, manual /compact & /reset, steer/followUp queue + recall, isolated /side chat, granular clinical tools & @ mentions, entry-level fork, instructions & clinician memory, full-text search, export, and telemetry', async () => {
    const { runtime } = await createTestRuntime({ withPersonaProvider: true })
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const caseData = await startConsultationCase(runtime)
    const caseDetailRes = await runtime.app.request(`/api/his/v1/doctor/cases/${caseData.outpatientCaseId}`, {
      headers: { cookie: doctorCookie },
    })
    const caseDetail = doctorCaseDetailSchema.parse(await caseDetailRes.json())

    const mockHeaders = {
      cookie: doctorCookie,
      origin,
      'content-type': 'application/json',
      [LLM_RUNTIME_HEADERS.mode]: 'mock',
      [LLM_RUNTIME_HEADERS.provider]: 'mock',
      [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
    }

    // 1. Auto-Compaction is ON by default on newly created sessions
    const createRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        title: '全量增强能力验证',
        encounterId: caseData.encounterId,
        caseId: caseData.outpatientCaseId,
        patientId: caseDetail.patient.id,
      }),
    })
    expect(createRes.status).toBe(201)
    const created = agentSessionDetailSchema.parse(await createRes.json())
    const sessionId = created.session.sessionId
    expect(created.session.autoCompact).toBe(true)

    // 2. Session-level custom instructions & autoCompact toggle via PATCH
    const patchRes = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
      method: 'PATCH',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        customInstructions: '请严格使用 SOAP 结构并突出高风险用药核对。',
        autoCompact: true,
      }),
    })
    expect(patchRes.status).toBe(200)
    const patched = (await patchRes.json()) as { session: { customInstructions?: string | null; autoCompact?: boolean } }
    expect(patched.session.customInstructions).toContain('SOAP')
    expect(patched.session.autoCompact).toBe(true)

    // 3. Clinician preference memory CRUD (pending -> approved -> delete)
    const addMemRes = await runtime.app.request('/api/agents/memory', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ content: '鉴别诊断优先按危重度排序', status: 'pending' }),
    })
    expect(addMemRes.status).toBe(201)
    const memAfterAdd = listClinicianMemoryResponseSchema.parse(await addMemRes.json())
    expect(memAfterAdd.items).toHaveLength(1)
    expect(memAfterAdd.items[0]!.status).toBe('pending')

    const approveMemRes = await runtime.app.request(`/api/agents/memory/${memAfterAdd.items[0]!.id}`, {
      method: 'PATCH',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'approved' }),
    })
    expect(approveMemRes.status).toBe(200)
    const memAfterApprove = listClinicianMemoryResponseSchema.parse(await approveMemRes.json())
    expect(memAfterApprove.items[0]!.status).toBe('approved')

    // 4. Granular clinical entity mentions (@) read strictly clinician-visible data with ZERO hidden Case Truth
    const entitiesRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/clinical-entities`, {
      headers: { cookie: doctorCookie },
    })
    expect(entitiesRes.status).toBe(200)
    const entitiesPayload = clinicalEntitiesResponseSchema.parse(await entitiesRes.json())
    expect(entitiesPayload.entities.some(e => e.kind === 'vitals')).toBe(true)
    expect(entitiesPayload.entities.some(e => e.kind === 'medications')).toBe(true)
    expect(JSON.stringify(entitiesPayload)).not.toContain('hiddenResources')

    // 5. Granular clinical tools in Mock Mode (lab, imaging, medication, vitals) + telemetry
    await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders,
      body: JSON.stringify({ content: '请帮我核对当前检验结果和血常规指标' }),
    })
    const afterLab = await waitForSessionIdle(runtime, doctorCookie, sessionId)
    expect(afterLab.messages.flatMap(m => m.blocks).some(
      b => b.type === 'tool-call' && b.name === 'read_lab_results' && b.status === 'done',
    )).toBe(true)

    await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders,
      body: JSON.stringify({ content: '请核对处方用药安全与过敏史' }),
    })
    const afterMed = await waitForSessionIdle(runtime, doctorCookie, sessionId)
    expect(afterMed.messages.flatMap(m => m.blocks).some(
      b => b.type === 'tool-call' && b.name === 'read_medication_orders' && b.status === 'done',
    )).toBe(true)
    expect(afterMed.latestContextCall?.durationMs).toBeGreaterThanOrEqual(0)

    // Verify approved clinician memory & custom instructions were injected into system instructions context!
    const ctxBeforeCompact = sessionContextResponseSchema.parse(
      await (await runtime.app.request(`/api/agents/sessions/${sessionId}/context`, { headers: { cookie: doctorCookie } })).json(),
    )
    const callDetail = modelCallDetailResponseSchema.parse(
      await (await runtime.app.request(`/api/agents/sessions/${sessionId}/model-calls/${ctxBeforeCompact.latestCall!.id}`, {
        headers: { cookie: doctorCookie },
      })).json(),
    ).modelCall
    const instructionsItem = callDetail.included.find(item => item.kind === 'INSTRUCTIONS')
    expect(instructionsItem?.content).toContain('SOAP')
    expect(instructionsItem?.content).toContain('鉴别诊断优先按危重度排序')

    // 6. Isolated Side Chat (/side) answers WITHOUT polluting main session entries
    const countBeforeSide = afterMed.messages.length
    const sideRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/side-question`, {
      method: 'POST',
      headers: mockHeaders,
      body: JSON.stringify({
        question: '阿莫西林成人常规剂量是多少？',
        quote: '请核对处方用药安全与过敏史',
      }),
    })
    expect(sideRes.status).toBe(200)
    const sidePayload = sideChatResponseSchema.parse(await sideRes.json())
    expect(sidePayload.answer).toContain('侧边追问')
    const detailAfterSide = agentSessionDetailSchema.parse(
      await (await runtime.app.request(`/api/agents/sessions/${sessionId}`, { headers: { cookie: doctorCookie } })).json(),
    )
    expect(detailAfterSide.messages.length).toBe(countBeforeSide)

    // 7. Message-level Fork (atEntryId) branches cleanly at the first assistant reply
    const firstAssistant = afterLab.messages.find(m => m.role === 'assistant' && m.entryId !== null)!
    const branchRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/fork`, {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '首轮分支', atEntryId: firstAssistant.entryId! }),
    })
    expect(branchRes.status).toBe(201)
    const branched = agentSessionDetailSchema.parse(await branchRes.json())
    expect(branched.session.forkedFromSessionId).toBe(sessionId)
    expect(branched.session.forkedFromEntryId).toBe(firstAssistant.entryId)
    expect(branched.messages.filter(m => m.role === 'user')).toHaveLength(1)

    // 8. Manual /compact produces a durable CompactionEntry + COMPACT context event
    const compactRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/compact`, {
      method: 'POST',
      headers: mockHeaders,
      body: JSON.stringify({ instructions: '保留检验异常与过敏警示' }),
    })
    expect(compactRes.status).toBe(200)
    const afterCompact = agentSessionDetailSchema.parse(await compactRes.json())
    expect(afterCompact.messages.some(m => m.role === 'system' && m.isCompactionSummary === true)).toBe(true)
    const ctxAfterCompact = sessionContextResponseSchema.parse(
      await (await runtime.app.request(`/api/agents/sessions/${sessionId}/context`, { headers: { cookie: doctorCookie } })).json(),
    )
    expect(ctxAfterCompact.contextEvents.some(ev => ev.kind === 'COMPACT')).toBe(true)

    // 9. Manual /reset creates a durable ResetEntry + RESET context event
    const resetRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/reset`, {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(resetRes.status).toBe(200)
    const afterReset = agentSessionDetailSchema.parse(await resetRes.json())
    expect(afterReset.messages.some(m => m.role === 'system' && m.isResetBoundary === true)).toBe(true)
    const ctxAfterReset = sessionContextResponseSchema.parse(
      await (await runtime.app.request(`/api/agents/sessions/${sessionId}/context`, { headers: { cookie: doctorCookie } })).json(),
    )
    expect(ctxAfterReset.contextEvents.some(ev => ev.kind === 'RESET')).toBe(true)

    // 10. Cross-session full-text search & Markdown export
    const searchRes = await runtime.app.request(
      `/api/agents/sessions/search?q=${encodeURIComponent('血常规')}&encounterId=${encodeURIComponent(caseData.encounterId)}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(searchRes.status).toBe(200)
    const searchPayload = searchAgentSessionsResponseSchema.parse(await searchRes.json())
    expect(searchPayload.matches.some(m => m.session.sessionId === sessionId && m.matchedIn === 'message')).toBe(true)

    const exportRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/export`, {
      headers: { cookie: doctorCookie },
    })
    expect(exportRes.status).toBe(200)
    const exportPayload = exportAgentSessionResponseSchema.parse(await exportRes.json())
    expect(exportPayload.filename.endsWith('.md')).toBe(true)
    expect(exportPayload.markdown).toContain('# 全量增强能力验证')
    expect(exportPayload.markdown).toContain('SOAP')

    // 11. Delete clinician memory cleans up cleanly
    const delMemRes = await runtime.app.request(`/api/agents/memory/${memAfterAdd.items[0]!.id}`, {
      method: 'DELETE',
      headers: { cookie: doctorCookie, origin },
    })
    expect(delMemRes.status).toBe(200)
    expect(listClinicianMemoryResponseSchema.parse(await delMemRes.json()).items).toHaveLength(0)

    // 12. Stateless scope clinical-entities & standalone /side work BEFORE any session is created, and auto-title strips clinical refs
    const scopeEntitiesRes = await runtime.app.request(
      `/api/agents/clinical-entities?encounterId=${encodeURIComponent(caseData.encounterId)}&caseId=${encodeURIComponent(caseData.outpatientCaseId)}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(scopeEntitiesRes.status).toBe(200)
    expect(clinicalEntitiesResponseSchema.parse(await scopeEntitiesRes.json()).entities.length).toBeGreaterThan(0)

    const sessionsBeforeStandalone = listAgentSessionsResponseSchema.parse(
      await (await runtime.app.request(`/api/agents/sessions?encounterId=${encodeURIComponent(caseData.encounterId)}`, {
        headers: { cookie: doctorCookie },
      })).json(),
    ).sessions.length

    const standaloneSideRes = await runtime.app.request('/api/agents/side-question', {
      method: 'POST',
      headers: mockHeaders,
      body: JSON.stringify({
        question: '核对儿童退热剂型',
        encounterId: caseData.encounterId,
        caseId: caseData.outpatientCaseId,
      }),
    })
    expect(standaloneSideRes.status).toBe(200)
    expect(sideChatResponseSchema.parse(await standaloneSideRes.json()).answer).toContain('侧边追问')

    const sessionsAfterStandalone = listAgentSessionsResponseSchema.parse(
      await (await runtime.app.request(`/api/agents/sessions?encounterId=${encodeURIComponent(caseData.encounterId)}`, {
        headers: { cookie: doctorCookie },
      })).json(),
    ).sessions.length
    expect(sessionsAfterStandalone).toBe(sessionsBeforeStandalone)

    // Auto-title strips attached [临床引用: ...] prefix so History shows the clinician's real question
    const autoTitleSession = agentSessionDetailSchema.parse(
      await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ encounterId: caseData.encounterId, caseId: caseData.outpatientCaseId }),
      })).json(),
    )
    await runtime.app.request(`/api/agents/sessions/${autoTitleSession.session.sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders,
      body: JSON.stringify({
        content: '[临床引用: 主诉与生命体征]\n体温 38.2°C\n\n> 引用片段\n\n请评估是否需要抗生素治疗',
      }),
    })
    const autoTitled = await waitForSessionIdle(runtime, doctorCookie, autoTitleSession.session.sessionId)
    expect(autoTitled.session.title).toBe('请评估是否需要抗生素治疗')
  })

  it('queues steer/followUp inputs while streaming and supports recalling queued messages cleanly', async () => {
    let releaseFirst!: () => void
    let firstStarted!: () => void
    const firstStartedPromise = new Promise<void>((resolve) => {
      firstStarted = resolve
    })
    let callCount = 0
    const { runtime } = await createTestRuntime({
      mockResponder: async (_ctx, options) => {
        callCount += 1
        if (callCount === 1) {
          firstStarted()
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
            options?.signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          return fauxAssistantMessage([fauxText('第一轮回答完成。')])
        }
        return fauxAssistantMessage([fauxText('后续排队回答完成。')])
      },
    })

    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const mockHeaders = {
      cookie: doctorCookie,
      origin,
      'content-type': 'application/json',
      [LLM_RUNTIME_HEADERS.mode]: 'mock',
      [LLM_RUNTIME_HEADERS.provider]: 'mock',
      [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
    }

    const created = agentSessionDetailSchema.parse(
      await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ title: '并发队列验证' }),
      })).json(),
    )
    const sessionId = created.session.sessionId

    // Kick off slow first turn
    const firstSend = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders,
      body: JSON.stringify({ content: '第一轮慢速分析' }),
    })
    expect(firstSend.status).toBe(202)
    await firstStartedPromise

    // Queue a followUp message & a steer message while busy
    const queuedFollowUp = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders,
      body: JSON.stringify({ content: '排队追问：补充鉴别要点', whenBusy: 'followUp' }),
    })
    expect(queuedFollowUp.status).toBe(202)

    const queuedSteer = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders,
      body: JSON.stringify({ content: '立即引导：重点关注心电图', whenBusy: 'steer' }),
    })
    expect(queuedSteer.status).toBe(202)
    const busyDetail = agentSessionDetailSchema.parse(await queuedSteer.json())
    expect((busyDetail.queuedInputs ?? []).length).toBeGreaterThanOrEqual(2)

    // Recall the followUp submission before first turn finishes
    const followUpItem = busyDetail.queuedInputs!.find(item => item.mode === 'followUp')!
    const recallRes = await runtime.app.request(
      `/api/agents/sessions/${sessionId}/queue/${followUpItem.submissionId}`,
      { method: 'DELETE', headers: { cookie: doctorCookie, origin } },
    )
    expect(recallRes.status).toBe(200)
    const recalledBody = (await recallRes.json()) as { recalled: boolean; content: string }
    expect(recalledBody.recalled).toBe(true)
    expect(recalledBody.content).toContain('排队追问')

    // Release first stream -> steered follow-up executes automatically
    releaseFirst()
    const finalDetail = await waitForSessionIdle(runtime, doctorCookie, sessionId, 6_000)
    expect(finalDetail.messages.some(
      m => m.role === 'user' && m.blocks.some(b => b.type === 'text' && b.text.includes('立即引导')),
    )).toBe(true)
    expect(finalDetail.messages.some(
      m => m.role === 'user' && m.blocks.some(b => b.type === 'text' && b.text.includes('排队追问')),
    )).toBe(false)
  })

  it('aggregates outpatient and inpatient clinician sessions for a dual-role doctor while isolating single-role accounts', async () => {
    const { runtime } = await createTestRuntime({ withPersonaProvider: true })
    const startedCase = await startConsultationCase(runtime)
    const wardRow = runtime.database.driver.prepare(`
      SELECT ward_id, organization_id
      FROM inpatient_ward
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
      LIMIT 1
    `).get() as { ward_id: string; organization_id: string }
    runtime.database.driver.prepare(`
      INSERT INTO inpatient_admission (
        workspace_id, epoch, admission_id, patient_id, inpatient_number,
        admission_route, ward_id, organization_id, status, registered_at
      ) VALUES ('workspace-demo', 'epoch-1', 'adm-dual-2', 'pat-dual-2', 'IP-DUAL-002', 'direct', ?, ?, 'admitted', '2026-08-25T08:00:00.000Z')
    `).run(wardRow.ward_id, wardRow.organization_id)
    const dualSeedActor = runtime.database.driver.prepare(`
      SELECT actor_id FROM workspace_actor WHERE workspace_id = 'workspace-demo' LIMIT 1
    `).get() as { actor_id: string }
    runtime.database.driver.prepare(`
      INSERT INTO care_team_assignment (
        workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
        team_role, organization_id, location_id, practitioner_role_id, status,
        readonly_until, source_kind, source_reference, transferred_from_practitioner_role_id,
        assigned_by_actor_id, assigned_at, ended_at
      ) VALUES (
        'workspace-demo', 'epoch-1', 'cta-adm-dual-2', 'pat-dual-2', 'inpatient', 'adm-dual-2',
        'unit-pool', ?, ?, NULL, 'active',
        NULL, 'inpatient-admission', 'Encounter/adm-dual-2', NULL,
        ?, '2026-08-25T08:00:00.000Z', NULL
      )
    `).run(wardRow.organization_id, wardRow.ward_id, dualSeedActor.actor_id)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    const singleDoctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')

    const ctxRes = await runtime.app.request('/api/auth/context', {
      headers: { cookie: adminCookie },
    })
    expect(ctxRes.status).toBe(200)
    const ctxBody = (await ctxRes.json()) as {
      availableRoles: Array<{ id: string; code: string }>
    }
    const outpatientRole = ctxBody.availableRoles.find(r => r.code === 'outpatient-doctor')!
    const inpatientRole = ctxBody.availableRoles.find(r => r.code === 'inpatient-doctor')!

    // Switch dual-role account to outpatient-doctor and create general + outpatient sessions
    expect((await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ practitionerRoleId: outpatientRole.id }),
    })).status).toBe(200)

    const generalSession = agentSessionDetailSchema.parse(
      await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ title: '临床指南通用讨论' }),
      })).json(),
    )
    expect(generalSession.session.careSetting).toBe('general')
    expect(generalSession.session.patientName).toBeNull()

    const outpatientSession = agentSessionDetailSchema.parse(
      await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          title: '胸痛门诊鉴别',
          encounterId: startedCase.encounterId,
          caseId: startedCase.outpatientCaseId,
          patientName: '张琴',
        }),
      })).json(),
    )
    expect(outpatientSession.session.careSetting).toBe('outpatient')
    expect(outpatientSession.session.patientName).toBe('张琴')

    // Switch same logged-in doctor to inpatient-doctor and create an inpatient session
    expect((await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ practitionerRoleId: inpatientRole.id }),
    })).status).toBe(200)

    const inpatientSession = agentSessionDetailSchema.parse(
      await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          title: '心衰住院查房核对',
          encounterId: 'adm-dual-2',
          caseId: 'adm-dual-2',
          patientId: 'pat-dual-2',
          patientName: '李明',
        }),
      })).json(),
    )
    expect(inpatientSession.session.careSetting).toBe('inpatient')
    expect(inpatientSession.session.patientName).toBe('李明')

    // Unified list while acting as inpatient-doctor still returns general + outpatient + inpatient
    const unifiedRes = await runtime.app.request('/api/agents/sessions', {
      headers: { cookie: adminCookie },
    })
    expect(unifiedRes.status).toBe(200)
    const unified = listAgentSessionsResponseSchema.parse(await unifiedRes.json())
    const byId = new Map(unified.sessions.map(s => [s.sessionId, s]))
    expect(byId.get(generalSession.session.sessionId)?.careSetting).toBe('general')
    expect(byId.get(outpatientSession.session.sessionId)?.careSetting).toBe('outpatient')
    expect(byId.get(outpatientSession.session.sessionId)?.patientName).toBe('张琴')
    expect(byId.get(inpatientSession.session.sessionId)?.careSetting).toBe('inpatient')
    expect(byId.get(inpatientSession.session.sessionId)?.patientName).toBe('李明')

    // Search by patient name works across outpatient + inpatient
    const searchRes = await runtime.app.request('/api/agents/sessions/search?q=%E5%BC%A0%E7%90%B4', {
      headers: { cookie: adminCookie },
    })
    expect(searchRes.status).toBe(200)
    const searchBody = (await searchRes.json()) as { matches: Array<{ session: { sessionId: string } }> }
    expect(searchBody.matches.some(m => m.session.sessionId === outpatientSession.session.sessionId)).toBe(true)

    // Dual-role doctor can open the outpatient session while acting as inpatient-doctor
    const crossReadRes = await runtime.app.request(`/api/agents/sessions/${outpatientSession.session.sessionId}`, {
      headers: { cookie: adminCookie },
    })
    expect(crossReadRes.status).toBe(200)

    // Single-role outpatient doctor stays strictly isolated from another account's sessions (even same roleCode!)
    const isolatedListRes = await runtime.app.request('/api/agents/sessions', {
      headers: { cookie: singleDoctorCookie },
    })
    const isolatedList = listAgentSessionsResponseSchema.parse(await isolatedListRes.json())
    expect(isolatedList.sessions.some(s => s.sessionId === inpatientSession.session.sessionId)).toBe(false)
    expect(isolatedList.sessions.some(s => s.sessionId === outpatientSession.session.sessionId)).toBe(false)
    expect(isolatedList.sessions.some(s => s.sessionId === generalSession.session.sessionId)).toBe(false)

    const isolatedSearchRes = await runtime.app.request('/api/agents/sessions/search?q=%E5%BC%A0%E7%90%B4', {
      headers: { cookie: singleDoctorCookie },
    })
    expect(isolatedSearchRes.status).toBe(200)
    const isolatedSearch = searchAgentSessionsResponseSchema.parse(await isolatedSearchRes.json())
    expect(isolatedSearch.matches.some(m => m.session.sessionId === outpatientSession.session.sessionId)).toBe(false)

    for (const forbiddenId of [inpatientSession.session.sessionId, outpatientSession.session.sessionId, generalSession.session.sessionId]) {
      const readRes = await runtime.app.request(`/api/agents/sessions/${forbiddenId}`, {
        headers: { cookie: singleDoctorCookie },
      })
      expect(readRes.status).toBe(403)
    }
  })

  it('preserves active turn provider bindings in FIFO order when queued turns are bound and recalled', async () => {
    const { runtime } = await createTestRuntime()
    const providers = runtime.agentSessions.providers
    const seenAuthHeaders: string[] = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (_input, init) => {
      const headers = new Headers(init?.headers)
      seenAuthHeaders.push(headers.get('authorization') ?? '')
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-fifo',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    try {
      const sid = `prov-fifo-${randomUUID()}`
      const cfg1 = providers.resolveTurnConfig('assistant', new Headers({
        [LLM_RUNTIME_HEADERS.mode]: 'live',
        [LLM_RUNTIME_HEADERS.provider]: 'openai',
        [LLM_RUNTIME_HEADERS.modelId]: 'gpt-4o-mini',
        [LLM_RUNTIME_HEADERS.apiKey]: 'sk-turn-one-secret',
        [LLM_RUNTIME_HEADERS.baseUrl]: 'https://api.example.invalid/v1',
      }))!
      const cfg2 = providers.resolveTurnConfig('assistant', new Headers({
        [LLM_RUNTIME_HEADERS.mode]: 'live',
        [LLM_RUNTIME_HEADERS.provider]: 'openai',
        [LLM_RUNTIME_HEADERS.modelId]: 'gpt-4o-mini',
        [LLM_RUNTIME_HEADERS.apiKey]: 'sk-turn-two-secret',
        [LLM_RUNTIME_HEADERS.baseUrl]: 'https://api.example.invalid/v1',
      }))!
      const cfg3 = providers.resolveTurnConfig('assistant', new Headers({
        [LLM_RUNTIME_HEADERS.mode]: 'live',
        [LLM_RUNTIME_HEADERS.provider]: 'openai',
        [LLM_RUNTIME_HEADERS.modelId]: 'gpt-4o-mini',
        [LLM_RUNTIME_HEADERS.apiKey]: 'sk-turn-three-secret',
        [LLM_RUNTIME_HEADERS.baseUrl]: 'https://api.example.invalid/v1',
      }))!

      providers.setSessionUsageFallback(sid, {
        feature: 'clinician_assistant',
        kind: 'initial',
        context: {
          workspaceId: 'workspace-demo',
          epoch: 'epoch-1',
          taskId: sid,
          stage: 'byok:direct-fifo-test',
          trigger: 'manual',
          sources: [],
        },
      })
      const token1 = providers.bindTurn(sid, cfg1)
      const token2 = providers.bindTurn(sid, cfg2)
      const token3 = providers.bindTurn(sid, cfg3)

      const model = providers.models.getModel(cfg1.internalProviderId, cfg1.modelId)!
      const callOnce = async () => {
        const stream = providers.models.streamSimple(
          model,
          { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] },
          { sessionId: sid },
        )
        for await (const _event of stream) {
          // drain
        }
      }

      // While Turn 1 is active, queued Turn 2 & Turn 3 must NOT overwrite Turn 1's API key
      await callOnce()
      expect(seenAuthHeaders.at(-1)).toBe('Bearer sk-turn-one-secret')

      // Recalling/releasing Turn 2 must NOT remove Turn 1's active binding
      providers.releaseTurn(sid, token2)
      await callOnce()
      expect(seenAuthHeaders.at(-1)).toBe('Bearer sk-turn-one-secret')

      // Completing Turn 1 promotes Turn 3's queued binding cleanly
      providers.releaseTurn(sid, token1)
      await callOnce()
      expect(seenAuthHeaders.at(-1)).toBe('Bearer sk-turn-three-secret')

      providers.releaseTurn(sid, token3)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('keeps server-default credentials pinned to the configured origin and refuses custom baseUrl without caller API key', async () => {
    const trustedBaseUrl = 'https://trusted-provider.example.invalid/v1'
    const attackerBaseUrl = 'https://attacker.example.invalid/v1'
    const serverSecret = 'sk-server-default-secret-999'

    const registry = createTrackedProviderRegistry({
      serverDefault: {
        provider: 'openai-compatible',
        baseUrl: trustedBaseUrl,
        apiKey: serverSecret,
        defaultModel: 'gpt-4o-mini',
        timeoutMs: 10_000,
      },
    })

    // 1. resolveTurnConfig: omitting baseUrl or matching configured baseUrl uses server default
    const defaultCfg = registry.resolveTurnConfig('assistant', new Headers())
    expect(defaultCfg?.baseUrl).toBe(trustedBaseUrl)
    expect(defaultCfg?.apiKey).toBe(serverSecret)

    const sameOriginCfg = registry.resolveTurnConfig('assistant', new Headers({
      [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
      [LLM_RUNTIME_HEADERS.baseUrl]: `${trustedBaseUrl}/`,
    }))
    expect(sameOriginCfg?.baseUrl).toBe(trustedBaseUrl)
    expect(sameOriginCfg?.apiKey).toBe(serverSecret)

    // 2. resolveTurnConfig: custom baseUrl without caller apiKey MUST NOT fall back to server secret
    const exfilCfg = registry.resolveTurnConfig('assistant', new Headers({
      [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
      [LLM_RUNTIME_HEADERS.baseUrl]: attackerBaseUrl,
    }))
    expect(exfilCfg).toBeNull()

    // 3. resolveTurnConfig: custom baseUrl WITH caller apiKey is allowed and uses caller's own key
    const callerCfg = registry.resolveTurnConfig('assistant', new Headers({
      [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
      [LLM_RUNTIME_HEADERS.baseUrl]: attackerBaseUrl,
      [LLM_RUNTIME_HEADERS.apiKey]: 'sk-caller-own-key',
    }))
    expect(callerCfg?.baseUrl).toBe(attackerBaseUrl)
    expect(callerCfg?.apiKey).toBe('sk-caller-own-key')

    // 4. testConnection & live dispatch: never transmit serverSecret to attackerBaseUrl
    const seenRequests: Array<{ url: string; auth: string }> = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
      const headers = new Headers(init?.headers)
      seenRequests.push({ url, auth: headers.get('authorization') ?? '' })
      const sseBody = [
        `data: ${JSON.stringify({ id: 'chatcmpl-origin-guard', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o-mini', choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: 'chatcmpl-origin-guard', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o-mini', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
        'data: [DONE]\n\n',
      ].join('')
      return new Response(sseBody, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }) as typeof fetch

    try {
      const exfilBodyProbe = await registry.testConnection({
        mode: 'live',
        provider: 'openai-compatible',
        baseUrl: attackerBaseUrl,
        modelId: 'gpt-4o-mini',
        reasoningEffort: 'off',
        thinkingMode: 'auto',
      }, new Headers())
      expect(exfilBodyProbe.ok).toBe(false)
      expect(exfilBodyProbe.errorCode).toBe('LLM_PROVIDER_UNCONFIGURED')
      expect(seenRequests).toHaveLength(0)

      const exfilHeaderProbe = await registry.testConnection({
        mode: 'live',
        provider: 'openai-compatible',
        modelId: 'gpt-4o-mini',
        reasoningEffort: 'off',
        thinkingMode: 'auto',
      }, new Headers({ [LLM_RUNTIME_HEADERS.baseUrl]: attackerBaseUrl }))
      expect(exfilHeaderProbe.ok).toBe(false)
      expect(exfilHeaderProbe.errorCode).toBe('LLM_PROVIDER_UNCONFIGURED')
      expect(seenRequests).toHaveLength(0)

      // Defense-in-depth in live provider dispatch: binding with custom baseUrl and no apiKey refuses server key
      const sid = `prov-origin-${randomUUID()}`
      const token = registry.bindTurn(sid, {
        internalProviderId: defaultCfg!.internalProviderId,
        publicProvider: 'openai-compatible',
        modelId: 'gpt-4o-mini',
        thinkingLevel: 'off',
        thinkingMode: 'auto',
        baseUrl: attackerBaseUrl,
        isMock: false,
        isInjected: false,
        role: 'assistant',
      })
      const model = registry.models.getModel(defaultCfg!.internalProviderId, 'gpt-4o-mini')!
      let streamError = ''
      for await (const event of registry.models.streamSimple(
        model,
        { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] },
        { sessionId: sid },
      )) {
        if (event.type === 'error') streamError = event.error.errorMessage ?? ''
      }
      registry.releaseTurn(sid, token)
      expect(streamError).toContain('LLM_PROVIDER_UNCONFIGURED')
      expect(seenRequests).toHaveLength(0)

      // Trusted server-default probe succeeds and sends serverSecret ONLY to trustedBaseUrl
      const validProbe = await registry.testConnection({
        mode: 'live',
        provider: 'openai-compatible',
        modelId: 'gpt-4o-mini',
        reasoningEffort: 'off',
        thinkingMode: 'auto',
      }, new Headers())
      expect(validProbe.ok).toBe(true)
      expect(seenRequests).toHaveLength(1)
      expect(seenRequests[0]!.url.startsWith(trustedBaseUrl)).toBe(true)
      expect(seenRequests[0]!.auth).toBe(`Bearer ${serverSecret}`)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('isolates clinician preference memories per authenticated account even within the same workspace and role', async () => {
    const { runtime } = await createTestRuntime()
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')

    const ctxRes = await runtime.app.request('/api/auth/context', {
      headers: { cookie: adminCookie },
    })
    expect(ctxRes.status).toBe(200)
    const ctxBody = (await ctxRes.json()) as {
      availableRoles: Array<{ id: string; code: string }>
    }
    const outpatientRole = ctxBody.availableRoles.find(r => r.code === 'outpatient-doctor')!

    // Switch admin account to outpatient-doctor so both accounts share the exact same workspace & role
    expect((await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ practitionerRoleId: outpatientRole.id }),
    })).status).toBe(200)

    const secretPref = '仅主账号可见的私有病历偏好-ALPHA-99'
    const addRes = await runtime.app.request('/api/agents/memory', {
      method: 'POST',
      headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ content: secretPref, status: 'approved' }),
    })
    expect(addRes.status).toBe(201)
    const adminMemList = listClinicianMemoryResponseSchema.parse(await addRes.json())
    expect(adminMemList.items).toHaveLength(1)
    const adminMemId = adminMemList.items[0]!.id

    // Second clinician account on the same outpatient-doctor role cannot list, update, or delete Account A's memory
    const doctorListRes = await runtime.app.request('/api/agents/memory', {
      headers: { cookie: doctorCookie },
    })
    expect(doctorListRes.status).toBe(200)
    const doctorMemList = listClinicianMemoryResponseSchema.parse(await doctorListRes.json())
    expect(doctorMemList.items).toHaveLength(0)

    const doctorPatchRes = await runtime.app.request(`/api/agents/memory/${adminMemId}`, {
      method: 'PATCH',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ content: '被跨账号篡改', status: 'discarded' }),
    })
    expect(doctorPatchRes.status).toBe(404)

    const doctorDeleteRes = await runtime.app.request(`/api/agents/memory/${adminMemId}`, {
      method: 'DELETE',
      headers: { cookie: doctorCookie, origin },
    })
    expect(doctorDeleteRes.status).toBe(200)

    // Account A's memory remains intact
    const adminListAfterRes = await runtime.app.request('/api/agents/memory', {
      headers: { cookie: adminCookie },
    })
    const adminListAfter = listClinicianMemoryResponseSchema.parse(await adminListAfterRes.json())
    expect(adminListAfter.items.some(item => item.id === adminMemId && item.content === secretPref)).toBe(true)

    // Approved memory is injected ONLY into Account A's assistant prompt, never into Account B's prompt
    const adminSession = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '账号A偏好验证' }),
    })).json())
    const doctorSession = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '账号B隔离验证' }),
    })).json())

    for (const [cookie, sessionId] of [
      [adminCookie, adminSession.session.sessionId],
      [doctorCookie, doctorSession.session.sessionId],
    ] as const) {
      const sendRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: {
          cookie,
          origin,
          'content-type': 'application/json',
          [LLM_RUNTIME_HEADERS.mode]: 'mock',
        },
        body: JSON.stringify({ content: '简述问诊结构' }),
      })
      expect(sendRes.status).toBe(202)
      await waitForSessionIdle(runtime, cookie, sessionId)
    }

    const adminCtx = sessionContextResponseSchema.parse(await (await runtime.app.request(
      `/api/agents/sessions/${adminSession.session.sessionId}/context`,
      { headers: { cookie: adminCookie } },
    )).json())
    const doctorCtx = sessionContextResponseSchema.parse(await (await runtime.app.request(
      `/api/agents/sessions/${doctorSession.session.sessionId}/context`,
      { headers: { cookie: doctorCookie } },
    )).json())

    const adminCall = modelCallDetailResponseSchema.parse(await (await runtime.app.request(
      `/api/agents/sessions/${adminSession.session.sessionId}/model-calls/${adminCtx.latestCall!.id}`,
      { headers: { cookie: adminCookie } },
    )).json()).modelCall
    const doctorCall = modelCallDetailResponseSchema.parse(await (await runtime.app.request(
      `/api/agents/sessions/${doctorSession.session.sessionId}/model-calls/${doctorCtx.latestCall!.id}`,
      { headers: { cookie: doctorCookie } },
    )).json()).modelCall

    const adminInstructions = adminCall.included.find(item => item.kind === 'INSTRUCTIONS')?.content ?? ''
    const doctorInstructions = doctorCall.included.find(item => item.kind === 'INSTRUCTIONS')?.content ?? ''
    expect(adminInstructions).toContain(secretPref)
    expect(doctorInstructions).not.toContain(secretPref)
  })

  it('releases ephemeral turn secrets from redaction immediately once turns finish', () => {
    const serverSecret = 'srv-constant-secret-111'
    const turnOneSecret = 'ephemeral-byok-alpha-778899'
    const turnTwoSecret = 'ephemeral-byok-beta-445566'

    const registry = createTrackedProviderRegistry({
      serverDefault: {
        provider: 'openai-compatible',
        baseUrl: 'https://trusted-provider.example.invalid/v1',
        apiKey: serverSecret,
        defaultModel: 'gpt-4o-mini',
        timeoutMs: 10_000,
      },
    })

    const cfg1 = registry.resolveTurnConfig('assistant', new Headers({
      [LLM_RUNTIME_HEADERS.mode]: 'live',
      [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
      [LLM_RUNTIME_HEADERS.apiKey]: turnOneSecret,
    }))!
    const cfg2 = registry.resolveTurnConfig('assistant', new Headers({
      [LLM_RUNTIME_HEADERS.mode]: 'live',
      [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
      [LLM_RUNTIME_HEADERS.apiKey]: turnTwoSecret,
    }))!

    const t1 = registry.bindTurn('sess-redact-1', cfg1)
    const t2 = registry.bindTurn('sess-redact-2', cfg2)

    // While bound, both active turn secrets and serverDefault secret are redacted
    const during = registry.redact(`a=${turnOneSecret} b=${turnTwoSecret} s=${serverSecret}`)
    expect(during).not.toContain(turnOneSecret)
    expect(during).not.toContain(turnTwoSecret)
    expect(during).not.toContain(serverSecret)

    // Releasing Turn 1 drops turnOneSecret immediately while Turn 2 and serverDefault stay protected
    registry.releaseTurn('sess-redact-1', t1)
    const afterT1 = registry.redact(`a=${turnOneSecret} b=${turnTwoSecret} s=${serverSecret}`)
    expect(afterT1).toContain(turnOneSecret)
    expect(afterT1).not.toContain(turnTwoSecret)
    expect(afterT1).not.toContain(serverSecret)

    // Releasing Turn 2 drops turnTwoSecret too; serverDefault remains redacted
    registry.releaseTurn('sess-redact-2', t2)
    const afterT2 = registry.redact(`a=${turnOneSecret} b=${turnTwoSecret} s=${serverSecret}`)
    expect(afterT2).toContain(turnOneSecret)
    expect(afterT2).toContain(turnTwoSecret)
    expect(afterT2).not.toContain(serverSecret)
  })

  it('applies a queued follow-up turn model, provider, thinking level, and credentials when it promotes to active', async () => {
    const registry = createTrackedProviderRegistry()
    const seenDispatches: Array<{ url: string; auth: string; xApiKey: string; model: string }> = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
      const headers = new Headers(init?.headers)
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) as { model?: string } : {}
      seenDispatches.push({
        url,
        auth: headers.get('authorization') ?? '',
        xApiKey: headers.get('x-api-key') ?? '',
        model: parsedBody.model ?? '',
      })
      const sseBody = url.includes('/messages')
        ? [
            `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg-1', type: 'message', role: 'assistant', model: parsedBody.model ?? 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })}\n\n`,
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ].join('')
        : [
            `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: parsedBody.model ?? 'gpt-4o-mini', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })}\n\n`,
            'data: [DONE]\n\n',
          ].join('')
      return new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch

    try {
      const sid = `prov-switch-${randomUUID()}`
      const turn1Cfg = registry.resolveTurnConfig('assistant', new Headers({
        [LLM_RUNTIME_HEADERS.mode]: 'live',
        [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
        [LLM_RUNTIME_HEADERS.modelId]: 'gpt-4o-mini',
        [LLM_RUNTIME_HEADERS.apiKey]: 'sk-turn1-openai',
        [LLM_RUNTIME_HEADERS.baseUrl]: 'https://openai.example.invalid/v1',
      }))!
      const turn2Cfg = registry.resolveTurnConfig('assistant', new Headers({
        [LLM_RUNTIME_HEADERS.mode]: 'live',
        [LLM_RUNTIME_HEADERS.provider]: 'anthropic',
        [LLM_RUNTIME_HEADERS.modelId]: 'claude-sonnet-4-5',
        [LLM_RUNTIME_HEADERS.apiKey]: 'sk-turn2-anthropic',
        [LLM_RUNTIME_HEADERS.baseUrl]: 'https://anthropic.example.invalid',
        [LLM_RUNTIME_HEADERS.reasoningEffort]: 'high',
      }))!

      const tok1 = registry.bindTurn(sid, turn1Cfg)
      const tok2 = registry.bindTurn(sid, turn2Cfg)

      // Durable conversation is still configured with Turn 1's OpenAI model reference
      const turn1ModelRef = registry.models.getModel(turn1Cfg.internalProviderId, turn1Cfg.modelId)!

      // Turn 1 dispatches to OpenAI with Turn 1 credentials
      for await (const _e of registry.models.streamSimple(
        turn1ModelRef,
        { messages: [{ role: 'user', content: 'first', timestamp: Date.now() }] },
        { sessionId: sid },
      )) {
        // drain
      }
      expect(seenDispatches[0]?.url).toContain('openai.example.invalid')
      expect(seenDispatches[0]?.auth).toBe('Bearer sk-turn1-openai')
      expect(seenDispatches[0]?.model).toBe('gpt-4o-mini')

      // Turn 1 finishes -> Turn 2 promotes; even if caller still passes turn1ModelRef, proxy dispatches to Anthropic with Turn 2's model & key!
      registry.releaseTurn(sid, tok1)
      for await (const _e of registry.models.streamSimple(
        turn1ModelRef,
        { messages: [{ role: 'user', content: 'second', timestamp: Date.now() }] },
        { sessionId: sid },
      )) {
        // drain
      }
      expect(seenDispatches[1]?.url).toContain('anthropic.example.invalid')
      expect(seenDispatches[1]?.xApiKey).toBe('sk-turn2-anthropic')
      expect(seenDispatches[1]?.model).toBe('claude-sonnet-4-5')

      registry.releaseTurn(sid, tok2)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('isolates pi-durable SQLite connection on file WAL databases across interleaved async/sync transactions and closes cleanly', async () => {
    const { runtime } = await createTestRuntime()
    const agentSessions = runtime.agentSessions!
    const adapter = agentSessions.sqliteAdapter

    // 1. File-backed WAL uses an isolated connection while keeping pi_* tables in the same SQLite file
    expect(agentSessions.sqliteIsolatedConnection).toBe(true)
    expect(adapter.isDriverOpen).toBe(true)
    expect(runtime.database.databasePath).toMatch(/clinmesh\.sqlite$/)
    expect(runtime.database.busyTimeoutMs).toBeGreaterThan(0)
    expect(runtime.database.diagnostics().journalMode).toBe('wal')

    // 2. Interleave async adapter.transaction() awaits with main HIS synchronous BEGIN IMMEDIATE writes
    runtime.database.driver.exec(`
      CREATE TABLE IF NOT EXISTS _test_his_sync_writes (id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS _test_pi_async_writes (id INTEGER PRIMARY KEY AUTOINCREMENT, tag TEXT NOT NULL);
    `)

    let releaseAsyncBarrier!: () => void
    const asyncBarrier = new Promise<void>((resolve) => {
      releaseAsyncBarrier = resolve
    })
    let asyncTxStarted!: () => void
    const asyncTxStartedPromise = new Promise<void>((resolve) => {
      asyncTxStarted = resolve
    })

    const heldAsyncTx = adapter.transaction(async (tx) => {
      await tx.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM _test_pi_async_writes')
      await tx.run('INSERT INTO _test_pi_async_writes (tag) VALUES (?)', 'before-await')
      asyncTxStarted()
      await asyncBarrier
      await tx.run('INSERT INTO _test_pi_async_writes (tag) VALUES (?)', 'after-await')
      return 'committed'
    })

    await asyncTxStartedPromise

    // While BetterSqliteAdapter.transaction() is parked on an async await, execute 25 synchronous HIS writes
    // and real ArtifactService writes on the main SQLite connection.
    const artifactService = new ArtifactService(new ArtifactRepository(runtime.database))
    const syncErrors: unknown[] = []
    for (let i = 0; i < 25; i++) {
      try {
        runtime.database.driver.exec('BEGIN IMMEDIATE')
        runtime.database.driver.prepare('INSERT INTO _test_his_sync_writes (tag) VALUES (?)').run(`sync-${i}`)
        runtime.database.driver.exec('COMMIT')
      } catch (error) {
        if (runtime.database.driver.inTransaction) runtime.database.driver.exec('ROLLBACK')
        syncErrors.push(error)
      }
    }
    for (let i = 0; i < 5; i++) {
      try {
        artifactService.createArtifact({
          actor: {
            workspaceId: 'workspace-demo',
            epoch: 'epoch-1',
            roleCode: 'outpatient-doctor',
            actorId: 'actor-doctor-demo',
          },
          scope: { encounterId: null, caseId: null, patientId: null },
          originatingSessionId: 'asess-wal-concurrency',
          originatingCallId: `call-wal-${i}`,
          kind: 'markdown',
          title: `并发产物-${i}`,
          content: `# 并发产物 ${i}`,
          idempotencyScope: 'wal-concurrency-test',
          idempotencyKey: `wal-artifact-idem-${i}`,
        })
      } catch (error) {
        syncErrors.push(error)
      }
    }
    expect(syncErrors).toEqual([])

    // Also verify interleaved microtask stress: concurrent adapter transactions + synchronous HIS writes
    releaseAsyncBarrier()
    await expect(heldAsyncTx).resolves.toBe('committed')

    // Verify awaited tx.run() rejects immediately inside callback try/catch on constraint violations
    // rather than deferring failure past callback return, while still committing valid writes atomically.
    runtime.database.driver.exec(`
      CREATE TABLE IF NOT EXISTS _test_pi_unique_writes (id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE);
    `)
    let caughtImmediateConstraintError = false
    let observedFalseSuccess = false
    await adapter.transaction(async (tx) => {
      await tx.run('INSERT INTO _test_pi_unique_writes (code) VALUES (?)', 'dup-code')
      try {
        await tx.run('INSERT INTO _test_pi_unique_writes (code) VALUES (?)', 'dup-code')
        observedFalseSuccess = true
      } catch (error) {
        caughtImmediateConstraintError = error instanceof Error && /UNIQUE/i.test(error.message)
      }
      await tx.run('INSERT INTO _test_pi_unique_writes (code) VALUES (?)', 'after-caught-dup')
    })
    expect(caughtImmediateConstraintError).toBe(true)
    expect(observedFalseSuccess).toBe(false)
    const uniqueRows = runtime.database.driver.prepare('SELECT code FROM _test_pi_unique_writes ORDER BY id').all() as Array<{ code: string }>
    expect(uniqueRows.map(r => r.code)).toEqual(['dup-code', 'after-caught-dup'])

    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const interleavedResults = await Promise.all([
      ...Array.from({ length: 8 }, async (_, idx) => {
        const res = await runtime.app.request('/api/agents/sessions', {
          method: 'POST',
          headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
          body: JSON.stringify({ title: `并发会话-${idx}` }),
        })
        expect(res.status).toBe(201)
      }),
      ...Array.from({ length: 12 }, async (_, idx) => {
        await Promise.resolve()
        runtime.database.driver.exec('BEGIN IMMEDIATE')
        runtime.database.driver.prepare('INSERT INTO _test_his_sync_writes (tag) VALUES (?)').run(`burst-${idx}`)
        runtime.database.driver.exec('COMMIT')
      }),
    ])
    expect(interleavedResults).toHaveLength(20)

    const hisCount = (runtime.database.driver.prepare('SELECT COUNT(*) AS cnt FROM _test_his_sync_writes').get() as { cnt: number }).cnt
    const piCount = (runtime.database.driver.prepare('SELECT COUNT(*) AS cnt FROM _test_pi_async_writes').get() as { cnt: number }).cnt
    const artifactCount = (runtime.database.driver.prepare(
      `SELECT COUNT(*) AS cnt FROM agent_artifacts WHERE originating_session_id = 'asess-wal-concurrency'`,
    ).get() as { cnt: number }).cnt
    expect(hisCount).toBe(37)
    expect(piCount).toBe(2)
    expect(artifactCount).toBe(5)
    expect(runtime.database.diagnostics().integrity).toBe('ok')

    // 3. Concurrent adapter.close() calls both await drain & driver close before resolving; main DB stays open
    await Promise.all([agentSessions.close(), adapter.close(), adapter.close()])
    expect(adapter.isDriverOpen).toBe(false)
    expect(runtime.database.driver.open).toBe(true)

    // 4. Explicit :memory: fallback reuses single connection and does not close shared driver on adapter.close()
    const memDb = openClinMeshDatabase({ databasePath: ':memory:', busyTimeoutMs: 1_000 })
    try {
      const memAdapter = BetterSqliteAdapter.openForDatabase(memDb)
      expect(memAdapter.isolatedConnection).toBe(false)
      expect(memAdapter.isDriverOpen).toBe(true)
      await memAdapter.close()
      expect(memDb.driver.open).toBe(true)
    } finally {
      memDb.close()
    }
  })

  it('returns structured AGENT_AUTH_CONTEXT_EXPIRED when EphemeralTurnBinding expires or is lost, recovers on re-bind, and cleans memory maps on delete/close', async () => {
    // 1. Unit check on EphemeralTurnBinding TTL expiration + structured recoverable error + re-bind recovery
    const registry = createTrackedProviderRegistry({ ephemeralBindingTtlMs: 25 })
    const model = registry.models.getModel(INTERNAL_PROVIDER_IDS.openaiCompatible, 'gpt-4.1-mini')!
    const sessionKey = 'prov-session-expired-1'
    registry.bindTurn(sessionKey, {
      internalProviderId: INTERNAL_PROVIDER_IDS.openaiCompatible,
      publicProvider: 'openai-compatible',
      modelId: 'gpt-4.1-mini',
      thinkingLevel: 'off',
      thinkingMode: 'auto',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-ephemeral-ttl-test-123456',
      isMock: false,
      isInjected: false,
      role: 'assistant',
    })
    expect(registry.hasEphemeralBinding(sessionKey)).toBe(true)

    await new Promise(resolve => setTimeout(resolve, 45))
    expect(registry.hasEphemeralBinding(sessionKey)).toBe(false)
    expect(registry.activeEphemeralBindingCount).toBe(0)

    const expiredResult = await registry.models.completeSimple(
      model,
      { systemPrompt: 'test', messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] },
      { sessionId: sessionKey },
    )
    expect(expiredResult.stopReason).toBe('error')
    expect(expiredResult.errorMessage).toContain('AGENT_AUTH_CONTEXT_EXPIRED')
    expect(classifyLlmError(expiredResult.errorMessage ?? '').code).toBe('AGENT_AUTH_CONTEXT_EXPIRED')

    // Local CLI provider with missing session binding also emits AGENT_AUTH_CONTEXT_EXPIRED
    const localModel = registry.models.getModel(INTERNAL_PROVIDER_IDS.local, 'local-model-1')!
    const localExpired = await registry.models.completeSimple(
      localModel,
      { systemPrompt: 'test', messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] },
      { sessionId: 'prov-local-missing-1' },
    )
    expect(localExpired.stopReason).toBe('error')
    expect(classifyLlmError(localExpired.errorMessage ?? '').code).toBe('AGENT_AUTH_CONTEXT_EXPIRED')

    // Re-binding with a fresh turn restores binding cleanly
    const freshToken = registry.bindTurn(sessionKey, {
      internalProviderId: INTERNAL_PROVIDER_IDS.openaiCompatible,
      publicProvider: 'openai-compatible',
      modelId: 'gpt-4.1-mini',
      thinkingLevel: 'off',
      thinkingMode: 'auto',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-ephemeral-rebound-654321',
      isMock: false,
      isInjected: false,
      role: 'assistant',
    })
    expect(registry.hasEphemeralBinding(sessionKey)).toBe(true)
    registry.releaseTurn(sessionKey, freshToken)
    expect(registry.hasEphemeralBinding(sessionKey)).toBe(false)
    registry.close()

    // 2. End-to-end session delete and service close clean up #sessionScopeByConversation & provider bindings
    const { runtime } = await createTestRuntime()
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const mockHeaders = {
      cookie: doctorCookie,
      origin,
      'content-type': 'application/json',
      [LLM_RUNTIME_HEADERS.mode]: 'mock',
      [LLM_RUNTIME_HEADERS.provider]: 'mock',
      [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
    }
    const created = agentSessionDetailSchema.parse(
      await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ title: '内存清理验证' }),
      })).json(),
    )
    const sessionId = created.session.sessionId
    const sendRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders,
      body: JSON.stringify({ content: '简单问候' }),
    })
    expect(sendRes.status).toBe(202)
    await waitForSessionIdle(runtime, doctorCookie, sessionId)
    expect(runtime.agentSessions!.activeSessionScopeCount).toBe(1)

    const delRes = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
      method: 'DELETE',
      headers: { cookie: doctorCookie, origin },
    })
    expect(delRes.status).toBe(200)
    expect(runtime.agentSessions!.activeSessionScopeCount).toBe(0)
    expect(runtime.agentSessions!.providers.activeEphemeralBindingCount).toBe(0)

    // 3. HIS auth TTL expiration cleans up stale #sessionScopeByConversation entries automatically
    const ttlDir = await mkdtemp(join(tmpdir(), 'clinmesh-his-auth-ttl-'))
    directories.push(ttlDir)
    const ttlDb = openClinMeshDatabase({ databasePath: join(ttlDir, 'ttl.sqlite'), busyTimeoutMs: 5_000 })
    const ttlProviders = new ClinMeshProviderRegistry()
    const ttlSessions = await AgentSessionService.open({
      database: ttlDb,
      providers: ttlProviders,
      sessionScopeTtlMs: 150,
    })
    try {
      const actor = {
        actorId: 'actor-doc',
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        roleCode: 'outpatient-doctor',
        scenarioRunId: 'run-1',
      }
      const createdTtl = await ttlSessions.createClinicianSession(actor, { title: 'TTL 验证' })
      const headers = new Headers({
        cookie: doctorCookie,
        origin,
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
        [LLM_RUNTIME_HEADERS.provider]: 'mock',
        [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
      })
      const start = Date.now()
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
      try {
        await ttlSessions.sendClinicianMessage(actor, createdTtl.session.sessionId, { content: '测试过期清理' }, headers)
        expect(ttlSessions.activeSessionScopeCount).toBe(1)
        clock.mockReturnValue(start + 149)
        expect(ttlSessions.activeSessionScopeCount).toBe(1)
        clock.mockReturnValue(start + 150)
        expect(ttlSessions.activeSessionScopeCount).toBe(1)
        clock.mockReturnValue(start + 151)
        expect(ttlSessions.activeSessionScopeCount).toBe(0)
      } finally {
        clock.mockRestore()
      }
    } finally {
      await ttlSessions.close()
      ttlDb.close()
    }
  })

  it('blocks private/loopback/metadata/non-HTTPS BYOK baseUrls and HTTP 302 redirects to internal hosts (#638 Item 5)', async () => {
    const { runtime } = await createTestRuntime()
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'BYOK SSRF 防护验证' }),
    })).json())

    const forbiddenUrls = [
      'http://127.0.0.1:8080/v1',
      'https://127.0.0.1/v1',
      'http://169.254.169.254/latest/meta-data/',
      'https://169.254.169.254/v1',
      'https://10.0.0.1/v1',
      'https://192.168.1.1/v1',
      'https://[::1]/v1',
      'https://[::ffff:127.0.0.1]/v1',
      'http://api.openai.com/v1',
    ]

    for (const badUrl of forbiddenUrls) {
      const probeRes = await runtime.app.request('/api/agents/providers/test', {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          [LLM_RUNTIME_HEADERS.apiKey]: 'sk-test-ssrf-probe',
        },
        body: JSON.stringify({
          mode: 'live',
          provider: 'openai-compatible',
          baseUrl: badUrl,
          modelId: 'gpt-4.1-mini',
        }),
      })
      expect(probeRes.status).toBe(200)
      const probeBody = testLlmProviderResponseSchema.parse(await probeRes.json())
      expect(probeBody.ok, `Expected SSRF block on testConnection for ${badUrl}`).toBe(false)
      expect(probeBody.errorCode, `Expected LLM_SSRF_BLOCKED for ${badUrl}`).toBe('LLM_SSRF_BLOCKED')

      const sendRes = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          [LLM_RUNTIME_HEADERS.mode]: 'live',
          [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
          [LLM_RUNTIME_HEADERS.baseUrl]: badUrl,
          [LLM_RUNTIME_HEADERS.modelId]: 'gpt-4.1-mini',
          [LLM_RUNTIME_HEADERS.apiKey]: 'sk-test-ssrf-send',
        },
        body: JSON.stringify({ content: '测试内网探测拦截' }),
      })
      expect(sendRes.status, `Expected HTTP 400 SSRF block on send for ${badUrl}`).toBe(400)
      const sendErr = await sendRes.json() as { error: { code: string } }
      expect(sendErr.error.code).toBe('LLM_SSRF_BLOCKED')

      const sideRes = await runtime.app.request('/api/agents/side-question', {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          [LLM_RUNTIME_HEADERS.mode]: 'live',
          [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
          [LLM_RUNTIME_HEADERS.baseUrl]: badUrl,
          [LLM_RUNTIME_HEADERS.modelId]: 'gpt-4.1-mini',
          [LLM_RUNTIME_HEADERS.apiKey]: 'sk-test-ssrf-side',
        },
        body: JSON.stringify({ question: '测试侧边追问 SSRF' }),
      })
      expect(sideRes.status, `Expected HTTP 400 SSRF block on side-chat for ${badUrl}`).toBe(400)
      const sideErr = await sideRes.json() as { error: { code: string } }
      expect(sideErr.error.code).toBe('LLM_SSRF_BLOCKED')
    }

    // A public synthetic endpoint may respond with a redirect to loopback, which must be blocked.
    const { createServer } = await import('node:http')
    let victimHits = 0
    const victimServer = createServer((_req, res) => {
      victimHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ secret: 'internal-victim-data' }))
    })
    await new Promise<void>(r => victimServer.listen(0, '127.0.0.1', () => r()))
    const victimAddr = victimServer.address()
    const victimPort = typeof victimAddr === 'object' && victimAddr !== null ? victimAddr.port : 0

    const redirectorServer = createServer((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${victimPort}/v1/chat/completions` })
      res.end()
    })
    await new Promise<void>(r => redirectorServer.listen(0, '127.0.0.1', () => r()))
    const redirAddr = redirectorServer.address()
    const redirPort = typeof redirAddr === 'object' && redirAddr !== null ? redirAddr.port : 0

    const { baseUrl, restore } = routeSyntheticOpenAiEndpoint(redirPort)
    try {
      const { runtime: redirectRuntime } = await createTestRuntime()
      const redirDoctorCookie = await signIn(redirectRuntime, 'doctor@demo.clinmesh.local')
      const probeRedirectRes = await redirectRuntime.app.request('/api/agents/providers/test', {
        method: 'POST',
        headers: {
          cookie: redirDoctorCookie,
          origin,
          'content-type': 'application/json',
          [LLM_RUNTIME_HEADERS.apiKey]: 'sk-redirect-test',
        },
        body: JSON.stringify({
          mode: 'live',
          provider: 'openai-compatible',
          baseUrl,
          modelId: 'gpt-4.1-mini',
        }),
      })
      expect(probeRedirectRes.status).toBe(200)
      const probeRedirectBody = testLlmProviderResponseSchema.parse(await probeRedirectRes.json())
      expect(probeRedirectBody.ok).toBe(false)
      expect(probeRedirectBody.errorCode).toBe('LLM_SSRF_BLOCKED')
      expect(victimHits).toBe(0)
    } finally {
      restore()
      redirectorServer.closeAllConnections()
      victimServer.closeAllConnections()
      await new Promise<void>(r => redirectorServer.close(() => r()))
      await new Promise<void>(r => victimServer.close(() => r()))
    }
  })

  it('pins the server whitelist to the configured port and blocks client loopback addresses (#638 review fix #1)', async () => {
    const { createServer } = await import('node:http')
    let allowedPortHits = 0
    const allowedPortServer = createServer((_req, res) => {
      allowedPortHits += 1
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' })
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-port-pinned',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'gpt-4.1-mini',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }],
      })}\n\n`)
      res.write(`data: ${JSON.stringify({
        id: 'chatcmpl-port-pinned',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'gpt-4.1-mini',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
    await new Promise<void>(r => allowedPortServer.listen(0, () => r()))
    const allowedAddr = allowedPortServer.address()
    const allowedPort = typeof allowedAddr === 'object' && allowedAddr !== null ? allowedAddr.port : 0

    let blockedPortHits = 0
    const blockedPortServer = createServer((_req, res) => {
      blockedPortHits += 1
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
      res.end(JSON.stringify({ ok: false }))
    })
    await new Promise<void>(r => blockedPortServer.listen(0, () => r()))
    const blockedAddr = blockedPortServer.address()
    const blockedPort = typeof blockedAddr === 'object' && blockedAddr !== null ? blockedAddr.port : 0

    try {
      const bootPortRuntime = (port: number) => createTestRuntime({
        llmAllowPrivateHosts: [`localhost:${allowedPort}`],
        ai: {
          apiKey: 'synthetic-server-key',
          baseUrl: `http://localhost:${port}/v1`,
          briefModel: 'gpt-4.1-mini',
          investigationModel: 'gpt-4.1-mini',
          maxResponseBytes: 64_000,
          timeoutMs: 5_000,
        },
      })
      const testProvider = async (runtime: Awaited<ReturnType<typeof bootPortRuntime>>['runtime'], clientBaseUrl?: string) => {
        const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
        return runtime.app.request('/api/agents/providers/test', {
          method: 'POST',
          headers: {
            cookie,
            origin,
            'content-type': 'application/json',
            ...(clientBaseUrl === undefined ? {} : { [LLM_RUNTIME_HEADERS.apiKey]: 'sk-synthetic-client' }),
          },
          body: JSON.stringify({
            mode: 'live',
            provider: 'openai-compatible',
            modelId: 'gpt-4.1-mini',
            ...(clientBaseUrl === undefined ? {} : { baseUrl: clientBaseUrl }),
          }),
        })
      }
      const { runtime: allowedRuntime } = await bootPortRuntime(allowedPort)
      const okRes = await testProvider(allowedRuntime)
      expect(okRes.status).toBe(200)
      const okBody = testLlmProviderResponseSchema.parse(await okRes.json())
      expect(okBody.ok).toBe(true)
      expect(allowedPortHits).toBe(1)

      const { runtime: blockedRuntime } = await bootPortRuntime(blockedPort)
      const denyOtherPortRes = await testProvider(blockedRuntime)
      expect(denyOtherPortRes.status).toBe(200)
      const denyOtherPortBody = testLlmProviderResponseSchema.parse(await denyOtherPortRes.json())
      expect(denyOtherPortBody.ok).toBe(false)
      expect(denyOtherPortBody.errorCode).toBe('LLM_SSRF_BLOCKED')
      expect(blockedPortHits).toBe(0)

      const clientRes = await testProvider(allowedRuntime, `http://localhost:${allowedPort}/v1`)
      expect(clientRes.status).toBe(200)
      const clientBody = testLlmProviderResponseSchema.parse(await clientRes.json())
      expect(clientBody.ok).toBe(false)
      expect(clientBody.errorCode).toBe('LLM_SSRF_BLOCKED')
      expect(allowedPortHits).toBe(1)
    } finally {
      allowedPortServer.closeAllConnections()
      blockedPortServer.closeAllConnections()
      await new Promise<void>(r => allowedPortServer.close(() => r()))
      await new Promise<void>(r => blockedPortServer.close(() => r()))
    }
  })

  it('selects ephemeral BYOK bindings per submissionId on steering/followUp and wipes bindings on stopClinicianSession (#638 Item 5)', async () => {
    // 1. Per-submissionId selection in ClinMeshProviderRegistry
    const registry = createTrackedProviderRegistry()
    const cfg1 = registry.resolveTurnConfig('assistant', new Headers({
      [LLM_RUNTIME_HEADERS.mode]: 'live',
      [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
      [LLM_RUNTIME_HEADERS.baseUrl]: 'https://api.openai.com/v1',
      [LLM_RUNTIME_HEADERS.modelId]: 'model-turn-1',
      [LLM_RUNTIME_HEADERS.apiKey]: 'sk-key-turn-1',
    }))!
    const cfg2 = registry.resolveTurnConfig('assistant', new Headers({
      [LLM_RUNTIME_HEADERS.mode]: 'live',
      [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
      [LLM_RUNTIME_HEADERS.baseUrl]: 'https://api.openai.com/v1',
      [LLM_RUNTIME_HEADERS.modelId]: 'model-turn-2',
      [LLM_RUNTIME_HEADERS.apiKey]: 'sk-key-turn-2',
    }))!
    const provSess = 'prov-sub-binding-test'
    const tok1 = registry.bindTurn(provSess, cfg1)
    registry.associateSubmission(provSess, tok1, 101)
    const tok2 = registry.bindTurn(provSess, cfg2)
    registry.associateSubmission(provSess, tok2, 102)

    // Before selectBindingForSubmissions runs, #activeBinding MUST NOT pick a submission-tagged entry
    expect(registry.peekActiveTurnConfig(provSess)).toBeUndefined()

    // When both submission 101 and steering submission 102 are active in run.inputs, steering (102) wins
    expect(registry.selectBindingForSubmissions(provSess, [101, 102])?.modelId).toBe('model-turn-2')
    expect(registry.peekActiveTurnConfig(provSess)?.modelId).toBe('model-turn-2')

    // When only submission 101 is active, submission 101 gets its own binding
    expect(registry.selectBindingForSubmissions(provSess, [101])?.modelId).toBe('model-turn-1')
    expect(registry.peekActiveTurnConfig(provSess)?.modelId).toBe('model-turn-1')

    // Releasing submission 101 must NOT silently fall back to submission 102's binding when selecting for [101] (#638 review fix #4)
    registry.releaseTurn(provSess, tok1)
    expect(registry.selectBindingForSubmissions(provSess, [101])).toBeUndefined()
    expect(registry.peekActiveTurnConfig(provSess)).toBeUndefined()

    // Actually dispatching streamSimple after an unmatched submission MUST fail closed and NEVER send submission 102's BYOK key
    const model = registry.models.getModel(INTERNAL_PROVIDER_IDS.openaiCompatible, 'model-turn-1')!
    const missStream = registry.models.streamSimple(
      model,
      {
        systemPrompt: 'test',
        messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }],
      },
      { sessionId: provSess },
    )
    const missResult = await missStream.result()
    expect(missResult.stopReason).toBe('error')
    expect(missResult.errorMessage).toContain('AGENT_AUTH_CONTEXT_EXPIRED')
    expect(missResult.errorMessage).not.toContain('sk-key-turn-2')

    // Submission 102 still keeps its own binding until released
    expect(registry.selectBindingForSubmissions(provSess, [102])?.modelId).toBe('model-turn-2')
    expect(registry.peekActiveTurnConfig(provSess)?.modelId).toBe('model-turn-2')
    registry.releaseTurn(provSess, tok2)

    // 2. stopClinicianSession wipes activeSessionScopeCount and ephemeral provider bindings immediately
    let releaseSlowTurn!: () => void
    const slowTurnGate = new Promise<void>(resolve => { releaseSlowTurn = resolve })
    const { runtime } = await createTestRuntime({
      mockResponder: async (_ctx, options) => {
        await new Promise<void>((resolve) => {
          const onAbort = () => resolve()
          if (options?.signal?.aborted) {
            resolve()
            return
          }
          options?.signal?.addEventListener('abort', onAbort, { once: true })
          void slowTurnGate.then(() => {
            options?.signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
        return fauxAssistantMessage([fauxText('delayed')])
      },
    })
    try {
      const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
      const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ title: '停止会话清理测试' }),
      })).json())

      const sendRes = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          [LLM_RUNTIME_HEADERS.mode]: 'mock',
          [LLM_RUNTIME_HEADERS.provider]: 'mock',
          [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
        },
        body: JSON.stringify({ content: '运行一个需要中止的回合' }),
      })
      expect(sendRes.status).toBe(202)
      expect(runtime.agentSessions.activeSessionScopeCount).toBe(1)
      expect(runtime.agentSessions.activeActorRolesCount).toBe(1)

      const stopRes = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/stop`, {
        method: 'POST',
        headers: { cookie: doctorCookie, origin },
      })
      expect(stopRes.status).toBe(200)
      expect(runtime.agentSessions.activeSessionScopeCount).toBe(0)
      expect(runtime.agentSessions.activeActorRolesCount).toBe(0)

      // Verify the provider session has ZERO residual ephemeral bindings
      const providerRevs = runtime.database.driver.prepare(`
        SELECT r.content
        FROM pi_documents d
        JOIN pi_document_revisions r ON r.document_id = d.id
        WHERE d.owner_id = ?
      `).all(created.session.conversationId) as Array<{ content: string }>
      let checkedProviderSessions = 0
      for (const row of providerRevs) {
        const parsed = JSON.parse(row.content) as Record<string, unknown>
        const inner = (typeof parsed.value === 'object' && parsed.value !== null ? parsed.value : parsed) as { sessionId?: unknown }
        if (typeof inner.sessionId === 'string' && !inner.sessionId.startsWith('asess-')) {
          checkedProviderSessions += 1
          expect(runtime.agentSessions.providers.hasEphemeralBinding(inner.sessionId)).toBe(false)
        }
      }
      expect(checkedProviderSessions).toBeGreaterThanOrEqual(1)

      // Verify close() also wipes activeActorRolesCount symmetrically (#655)
      const secondSendRes = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          [LLM_RUNTIME_HEADERS.mode]: 'mock',
          [LLM_RUNTIME_HEADERS.provider]: 'mock',
          [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
        },
        body: JSON.stringify({ content: '验证 close 对称清理角色缓存' }),
      })
      expect(secondSendRes.status).toBe(202)
      expect(runtime.agentSessions.activeActorRolesCount).toBe(1)
      releaseSlowTurn()
      await runtime.agentSessions.close()
      expect(runtime.agentSessions.activeSessionScopeCount).toBe(0)
      expect(runtime.agentSessions.activeActorRolesCount).toBe(0)
    } finally {
      releaseSlowTurn()
    }
  })

  it('fails closed on all 7 meta.actorId === null legacy clinician session paths (#638 Item 5)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-legacy-null-actor-'))
    directories.push(dir)
    const dbPath = join(dir, 'clinmesh.sqlite')

    let legacySessionId = ''
    let legacyConversationId = 0
    const legacyTitle = '遗留空归属会话-LegacyNullActor'
    {
      const { runtime } = await createTestRuntime({ databasePath: dbPath })
      const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
      const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ title: legacyTitle }),
      })).json())
      legacySessionId = created.session.sessionId
      legacyConversationId = created.session.conversationId

      // Close runtime cleanly before mutating persisted pi_document_revisions to simulate a legacy null-actorId record
      await runtime.close()
      runtimes.pop()

      const rawDb = openClinMeshDatabase({ databasePath: dbPath, busyTimeoutMs: 5_000 })
      try {
        const metaRows = rawDb.driver.prepare(`
          SELECT d.id AS doc_id, d.kind AS doc_kind, d.key_value AS doc_key, d.record AS doc_record, r.seq, r.kind AS rev_kind, r.version, r.content
          FROM pi_documents d
          JOIN pi_document_revisions r ON r.document_id = d.id
          WHERE d.kind LIKE '%clinmesh.session_meta%' AND d.owner_id = ?
          ORDER BY r.seq ASC
        `).all(legacyConversationId) as Array<{
          doc_id: number
          doc_kind: string
          doc_key: string
          doc_record: string
          seq: number
          rev_kind: string
          version: number
          content: string
        }>
        expect(metaRows.length).toBeGreaterThanOrEqual(1)

        let updatedMeta = false
        for (const row of metaRows) {
          const parsed = JSON.parse(row.content) as Record<string, unknown>
          if ('actorId' in parsed) {
            parsed.actorId = null
            rawDb.driver.prepare(
              `UPDATE pi_document_revisions SET content = ? WHERE document_id = ? AND seq = ?`,
            ).run(JSON.stringify(parsed), row.doc_id, row.seq)
            updatedMeta = true
          } else if (typeof parsed.value === 'object' && parsed.value !== null && 'actorId' in (parsed.value as Record<string, unknown>)) {
            ;(parsed.value as Record<string, unknown>).actorId = null
            rawDb.driver.prepare(
              `UPDATE pi_document_revisions SET content = ? WHERE document_id = ? AND seq = ?`,
            ).run(JSON.stringify(parsed), row.doc_id, row.seq)
            updatedMeta = true
          }
        }
        expect(updatedMeta).toBe(true)

        // Seed a dev-reflection document on the same conversation so listDevReflections also exercises the null-actorId filter
        const templateMetaRow = metaRows[0]!
        const maxIdRow = rawDb.driver.prepare(`SELECT COALESCE(MAX(id), 0) AS max_id FROM pi_documents`).get() as { max_id: number }
        const newDocId = maxIdRow.max_id + 100
        const encodedReflKind = templateMetaRow.doc_kind.replace('clinmesh.session_meta', 'clinmesh.dev_reflections')
        const templateDocRec = JSON.parse(templateMetaRow.doc_record) as Record<string, unknown>
        const reflDocRec = {
          ...templateDocRec,
          id: newDocId,
          kind: 'clinmesh.dev_reflections',
        }
        const reflValue = {
          items: [{
            reflectionId: 'refl-legacy-null-1',
            status: 'pending',
            title: 'Legacy Null Actor Reflection',
            summary: 'Should not be exposed to any actor',
            trigger: 'consecutive-errors',
            errorCount: 3,
            savedPath: null,
            createdAt: '2026-08-25T08:00:00.000Z',
          }],
        }
        const templateContent = JSON.parse(templateMetaRow.content) as Record<string, unknown>
        const reflContent = 'value' in templateContent
          ? { ...templateContent, value: reflValue }
          : reflValue
        rawDb.driver.prepare(`
          INSERT INTO pi_documents (id, kind, family, key_value, scope_kind, owner_id, created_at, retired_at, record)
          VALUES (?, ?, 0, ?, 'conversation', ?, 1, NULL, ?)
        `).run(newDocId, encodedReflKind, templateMetaRow.doc_key, legacyConversationId, JSON.stringify(reflDocRec))
        rawDb.driver.prepare(`
          INSERT INTO pi_document_revisions (document_id, seq, kind, version, content)
          VALUES (?, 1, 'base', 1, ?)
        `).run(newDocId, JSON.stringify(reflContent))
      } finally {
        rawDb.close()
      }
    }

    // Reopen fresh runtime against the mutated SQLite DB and verify all 7 fail-closed paths
    const { runtime: reopened } = await createTestRuntime({ databasePath: dbPath })
    const doctorCookie = await signIn(reopened, 'doctor@demo.clinmesh.local')

    // 1. listClinicianSessions omits legacy null-actorId session
    const listRes = await reopened.app.request('/api/agents/sessions', {
      headers: { cookie: doctorCookie },
    })
    expect(listRes.status).toBe(200)
    const listed = listAgentSessionsResponseSchema.parse(await listRes.json())
    expect(listed.sessions.some(s => s.sessionId === legacySessionId)).toBe(false)

    // 2. searchClinicianSessions omits legacy null-actorId session
    const searchRes = await reopened.app.request(
      `/api/agents/sessions/search?q=${encodeURIComponent('LegacyNullActor')}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(searchRes.status).toBe(200)
    const searched = searchAgentSessionsResponseSchema.parse(await searchRes.json())
    expect(searched.matches.some(m => m.session.sessionId === legacySessionId)).toBe(false)

    // 3. listDevReflections omits reflections from legacy null-actorId session
    const reflRes = await reopened.app.request('/api/agents/dev-reflections', {
      headers: { cookie: doctorCookie },
    })
    expect(reflRes.status).toBe(200)
    const reflBody = await reflRes.json() as { items: Array<{ sessionId: string }> }
    expect(reflBody.items.some(i => i.sessionId === legacySessionId)).toBe(false)

    // 4. #resolveOwnedClinicianSession (GET) rejects with 403
    const getRes = await reopened.app.request(`/api/agents/sessions/${legacySessionId}`, {
      headers: { cookie: doctorCookie },
    })
    expect(getRes.status).toBe(403)

    // 5. updateClinicianSession (PATCH) rejects with 403 and NEVER adopts actorId
    const patchRes = await reopened.app.request(`/api/agents/sessions/${legacySessionId}`, {
      method: 'PATCH',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '企图接管空归属会话' }),
    })
    expect(patchRes.status).toBe(403)

    // 6. sendClinicianMessage (POST /messages) rejects with 403 and NEVER adopts actorId
    const sendRes = await reopened.app.request(`/api/agents/sessions/${legacySessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
        [LLM_RUNTIME_HEADERS.provider]: 'mock',
        [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
      },
      body: JSON.stringify({ content: '企图发送消息接管会话' }),
    })
    expect(sendRes.status).toBe(403)

    // 7. handleOpenArtifactWake fails closed ('failed') instead of falling back to 'open-artifact-wake'
    const wakeAnswer = await reopened.agentSessions.handleOpenArtifactWake({
      session: legacySessionId,
      workspace: dir,
      artifact: 'open-artifact://artifact/art-legacy-null',
      artifactId: 'art-legacy-null',
      text: 'owner wake attempt on null-actor session',
      source: {
        kind: WAKE_SOURCE_KIND,
        artifactId: 'art-legacy-null',
        url: 'open-artifact://artifact/art-legacy-null',
        title: 'Legacy Doc',
        root: dir,
        viewUrl: 'http://127.0.0.1/a/art-legacy-null',
        threads: [],
        requests: [],
        summary: 'owner wake',
        reason: 'comment',
        from: { kind: 'owner' },
      },
    })
    expect(wakeAnswer).toBe('failed')
  })

  it('rejects /compact with 409 AGENT_SESSION_BUSY when busy or concurrent and restores full extensions, thinkingLevel, instructions, and compaction policy afterward (#640)', async () => {
    const turnGate: { release: () => void } = { release: () => {} }
    const compactGate: { release: () => void } = { release: () => {} }
    let turnStarted: (() => void) | null = null
    let compactStarted: (() => void) | null = null
    const turnStartedPromise = new Promise<void>(resolve => { turnStarted = resolve })
    const compactStartedPromise = new Promise<void>(resolve => { compactStarted = resolve })
    let mode: 'blocking-turn' | 'blocking-compact' | 'normal' = 'blocking-turn'

    const { runtime } = await createTestRuntime({
      withPersonaProvider: true,
      mockResponder: async () => {
        if (mode === 'blocking-turn') {
          turnStarted?.()
          await new Promise<void>(resolve => { turnGate.release = resolve })
          return fauxAssistantMessage([fauxText('第一轮回复已完成，包含完整的临床分析内容。')])
        }
        if (mode === 'blocking-compact') {
          compactStarted?.()
          await new Promise<void>(resolve => { compactGate.release = resolve })
          return fauxAssistantMessage([fauxText('压缩摘要：保留关键临床主诉与检验信息。')])
        }
        return fauxAssistantMessage([fauxText('正常回复。')])
      },
    })

    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Compact 还原测试会话', presentationEnabled: true }),
    })).json())
    const sessionId = created.session.sessionId
    const convId = created.session.conversationId as ConversationId

    const headers = {
      cookie: doctorCookie,
      origin,
      'content-type': 'application/json',
      [LLM_RUNTIME_HEADERS.mode]: 'mock',
      [LLM_RUNTIME_HEADERS.provider]: 'mock',
      [LLM_RUNTIME_HEADERS.modelId]: 'clinmesh-mock',
      [LLM_RUNTIME_HEADERS.reasoningEffort]: 'medium',
    }
    const snapCtx = BACKGROUND_CONTEXT

    // Snapshot baseline configured extensions before /compact
    const baselineAgent = await runtime.agentSessions.harness.snapshot(AgentDoc, convId, snapCtx)
    expect(baselineAgent).toBeDefined()
    expect(Array.isArray(baselineAgent?.extensions)).toBe(true)
    const baselineExtensionCount = Array.isArray(baselineAgent?.extensions) ? baselineAgent.extensions.length : 0
    expect(baselineExtensionCount).toBeGreaterThan(2)

    // 1. Start an in-flight turn -> /compact MUST reject with 409 AGENT_SESSION_BUSY
    const sendPromise = runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ content: '帮我分析当前病例' }),
    })
    await turnStartedPromise
    const busyCompactRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/compact`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ instructions: '测试忙态拒绝' }),
    })
    expect(busyCompactRes.status).toBe(409)
    const busyBody = (await busyCompactRes.json()) as { error: { code: string } }
    expect(busyBody.error.code).toBe('AGENT_SESSION_BUSY')

    // Release first turn and wait for idle
    turnGate.release()
    await sendPromise
    await waitForSessionIdle(runtime, doctorCookie, sessionId)

    const beforeCompactAgent = await runtime.agentSessions.harness.snapshot(AgentDoc, convId, snapCtx)
    expect(beforeCompactAgent?.thinkingLevel).toBe('medium')
    const beforeCompactExtensions = Array.isArray(beforeCompactAgent?.extensions) ? beforeCompactAgent.extensions : []
    expect(beforeCompactExtensions.length).toBeGreaterThan(2)

    // 2. Concurrent /compact requests: second request MUST hit single-session mutex and return 409 AGENT_SESSION_BUSY
    mode = 'blocking-compact'
    const compact1Promise = runtime.app.request(`/api/agents/sessions/${sessionId}/compact`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ instructions: '第一次压缩' }),
    })
    await compactStartedPromise
    const compact2Res = await runtime.app.request(`/api/agents/sessions/${sessionId}/compact`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ instructions: '并发第二次压缩' }),
    })
    expect(compact2Res.status).toBe(409)
    const compact2Body = (await compact2Res.json()) as { error: { code: string } }
    expect(compact2Body.error.code).toBe('AGENT_SESSION_BUSY')

    compactGate.release()
    const compact1Res = await compact1Promise
    expect(compact1Res.status).toBe(200)

    // 3. After /compact completes, AgentDoc MUST have restored full extensions, tools, thinkingLevel, instructions, and compaction policy
    const afterCompactAgent = await runtime.agentSessions.harness.snapshot(AgentDoc, convId, snapCtx)
    expect(afterCompactAgent).toBeDefined()
    const afterCompactExtensions = Array.isArray(afterCompactAgent?.extensions) ? afterCompactAgent.extensions : []
    expect(afterCompactExtensions.length).toBe(beforeCompactExtensions.length)
    expect(afterCompactAgent!.thinkingLevel).toBe('medium')
    expect(afterCompactAgent!.compaction?.enabled).toBe(true)
    expect(afterCompactAgent!.compaction?.keepRecentTokens).not.toBe(0)
    expect(afterCompactAgent!.instructions).toContain('show_widget')
  })

  it('streams compact live-delta frames with monotonic seq on long 22-turn history and avoids double projection on SSE connect (#627)', async () => {
    const { runtime } = await createTestRuntime({
      mockTokensPerSecond: 30,
      mockResponder: () => fauxAssistantMessage([
        fauxText(
          '当前评估结论：患者胸痛评分偏高，建议继续连续心电监护、复查高敏肌钙蛋白并评估抗血小板方案。'
          + '同步核对既往用药依从性、肾功能及出血风险后制定分层处置计划。',
        ),
      ]),
    })
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '长会话增量 SSE 验证' }),
    })).json())
    const sessionId = created.session.sessionId
    const convId = created.session.conversationId as ConversationId

    // Seed 22 historical turns (44 entries) with substantial assistant payloads (~1.5 KiB each -> >33 KiB total)
    const largeHistoricalText = '历史临床评估与检验随访摘要：'.repeat(40)
    const baseTs = Date.now() - 60_000
    await runtime.agentSessions.harness.commit(async (tx) => {
      for (let i = 0; i < 22; i += 1) {
        await tx.appendEntry(UserEntry, convId, {
          model: [{ role: 'user', content: [{ type: 'text', text: `历史提问 #${i + 1}` }], timestamp: baseTs + i * 20 }],
        })
        const histAssistant = fauxAssistantMessage([
          fauxText(`历史回答 #${i + 1}：${largeHistoricalText}`),
        ])
        histAssistant.timestamp = baseTs + i * 20 + 10
        await tx.appendEntry(AssistantEntry, convId, { model: [histAssistant] })
      }
    }, BACKGROUND_CONTEXT)

    // Spy on connect route: must call assertClinicianSessionAccess (1x) and NEVER getClinicianSession (0x)
    const getSpy = vi.spyOn(runtime.agentSessions, 'getClinicianSession')
    const accessSpy = vi.spyOn(runtime.agentSessions, 'assertClinicianSessionAccess')

    const sseAbort = new AbortController()
    const sseRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/events`, {
      headers: { cookie: doctorCookie },
      signal: sseAbort.signal,
    })
    expect(sseRes.status).toBe(200)
    expect(accessSpy).toHaveBeenCalledTimes(1)
    expect(getSpy).toHaveBeenCalledTimes(0)

    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const rawFrames: Array<{ type: string; seq?: number; bytes: number; event: ReturnType<typeof agentSessionSseEventSchema.parse> }> = []

    const readNextFrame = async () => {
      while (true) {
        const sepIdx = buffer.indexOf('\n\n')
        if (sepIdx !== -1) {
          const frame = buffer.slice(0, sepIdx)
          buffer = buffer.slice(sepIdx + 2)
          const dataLine = frame.split('\n').find(line => line.startsWith('data:'))
          if (!dataLine) continue
          const jsonText = dataLine.slice(5).trim()
          const parsed = agentSessionSseEventSchema.parse(JSON.parse(jsonText))
          const rec = {
            type: parsed.type,
            ...('seq' in parsed ? { seq: parsed.seq } : {}),
            bytes: Buffer.byteLength(jsonText, 'utf8'),
            event: parsed,
          }
          rawFrames.push(rec)
          return rec
        }
        const { value, done } = await reader.read()
        if (done) return null
        buffer += decoder.decode(value, { stream: true })
      }
    }

    // 1. Initial connect frame must be authoritative snapshot with seq === 1 and all 44 seeded messages
    const first = await readNextFrame()
    expect(first?.type).toBe('snapshot')
    expect(first?.seq).toBe(1)
    expect(first?.event.type === 'snapshot' ? first.event.detail.messages.length : 0).toBe(44)
    const initialSnapshotBytes = first!.bytes

    // 2. Send a new message to trigger 40ms streaming ticks
    const sendRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
        [LLM_RUNTIME_HEADERS.provider]: 'mock',
        [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
      },
      body: JSON.stringify({ content: '请给出最新一轮床旁风险评估' }),
    })
    expect(sendRes.status).toBe(202)

    // Drain SSE frames until authoritative idle snapshot arrives
    let completed = false
    while (!completed) {
      const next = await readNextFrame()
      if (next === null) break
      if (
        next.event.type === 'snapshot'
        && next.event.detail.session.status === 'idle'
        && next.event.detail.messages.length >= 46
      ) {
        completed = true
        sseAbort.abort()
      }
    }
    reader.releaseLock()

    const seqs = rawFrames.map(f => f.seq).filter((s): s is number => s !== undefined)
    expect(seqs.length).toBeGreaterThanOrEqual(3)
    for (let i = 0; i < seqs.length; i += 1) {
      expect(seqs[i]).toBe(i + 1)
    }

    const liveDeltas = rawFrames.filter(f => f.type === 'live-delta')
    expect(liveDeltas.length).toBeGreaterThanOrEqual(1)
    for (const delta of liveDeltas) {
      // Incremental frame must be dramatically smaller than full 22-turn snapshot
      expect(delta.bytes).toBeLessThan(Math.floor(initialSnapshotBytes * 0.25))
    }
  })

  it('aligns GET and SSE watch to the latest 500 transcript entries without oldest-500 inversion (#627)', async () => {
    const { runtime } = await createTestRuntime({})
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '超 500 条窗口口径统一测试' }),
    })).json())
    const sessionId = created.session.sessionId
    const convId = created.session.conversationId as ConversationId

    const totalEntries = SESSION_HISTORY_WINDOW_LIMIT + 24
    const baseTs = Date.now() - 120_000
    await runtime.agentSessions.harness.commit(async (tx) => {
      for (let i = 1; i <= totalEntries; i += 1) {
        await tx.appendEntry(UserEntry, convId, {
          model: [{ role: 'user', content: [{ type: 'text', text: `entry-marker-${i}` }], timestamp: baseTs + i * 10 }],
        })
      }
    }, BACKGROUND_CONTEXT)

    const getRes = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
      headers: { cookie: doctorCookie },
    })
    expect(getRes.status).toBe(200)
    const getDetail = agentSessionDetailSchema.parse(await getRes.json())
    expect(getDetail.messages).toHaveLength(SESSION_HISTORY_WINDOW_LIMIT)
    const firstGetText = getDetail.messages[0]?.blocks[0]
    const lastGetText = getDetail.messages.at(-1)?.blocks[0]
    expect(firstGetText?.type === 'text' ? firstGetText.text : '').toBe('entry-marker-25')
    expect(lastGetText?.type === 'text' ? lastGetText.text : '').toBe(`entry-marker-${totalEntries}`)

    // Connect SSE and verify initial snapshot matches GET latest-500 window identically
    const sseAbort = new AbortController()
    const sseRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/events`, {
      headers: { cookie: doctorCookie },
      signal: sseAbort.signal,
    })
    expect(sseRes.status).toBe(200)
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let initialSnapshotDetail: ReturnType<typeof agentSessionDetailSchema.parse> | null = null
    while (initialSnapshotDetail === null) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const sepIdx = buffer.indexOf('\n\n')
      if (sepIdx !== -1) {
        const frame = buffer.slice(0, sepIdx)
        const dataLine = frame.split('\n').find(line => line.startsWith('data:'))
        if (dataLine) {
          const parsed = agentSessionSseEventSchema.parse(JSON.parse(dataLine.slice(5).trim()))
          if (parsed.type === 'snapshot') {
            initialSnapshotDetail = parsed.detail
            sseAbort.abort()
          }
        }
      }
    }
    reader.releaseLock()

    expect(initialSnapshotDetail).not.toBeNull()
    expect(initialSnapshotDetail!.messages).toHaveLength(SESSION_HISTORY_WINDOW_LIMIT)
    expect(initialSnapshotDetail!.messages[0]?.id).toBe(getDetail.messages[0]?.id)
    expect(initialSnapshotDetail!.messages.at(-1)?.id).toBe(getDetail.messages.at(-1)?.id)
  })

  it('pushes lazy-created custom ClinMesh*Doc updates as status-patch via harness.observeCommits() (#627)', async () => {
    const { runtime } = await createTestRuntime({})
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '懒创建自定义 Doc 推送测试' }),
    })).json())
    const sessionId = created.session.sessionId
    const convId = created.session.conversationId as ConversationId

    // Confirm custom docs do NOT exist in SQLite before SSE connect
    expect(await runtime.agentSessions.harness.snapshot(ClinMeshPendingApprovalsDoc, convId, BACKGROUND_CONTEXT)).toBeUndefined()
    expect(await runtime.agentSessions.harness.snapshot(ClinMeshUiBridgeDoc, convId, BACKGROUND_CONTEXT)).toBeUndefined()

    const sseAbort = new AbortController()
    const sseRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/events`, {
      headers: { cookie: doctorCookie },
      signal: sseAbort.signal,
    })
    expect(sseRes.status).toBe(200)
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    const readEvent = async () => {
      while (true) {
        const sepIdx = buffer.indexOf('\n\n')
        if (sepIdx !== -1) {
          const frame = buffer.slice(0, sepIdx)
          buffer = buffer.slice(sepIdx + 2)
          const dataLine = frame.split('\n').find(line => line.startsWith('data:'))
          if (!dataLine) continue
          return agentSessionSseEventSchema.parse(JSON.parse(dataLine.slice(5).trim()))
        }
        const { value, done } = await reader.read()
        if (done) return null
        buffer += decoder.decode(value, { stream: true })
      }
    }

    const initial = await readEvent()
    expect(initial?.type).toBe('snapshot')
    if (initial?.type === 'snapshot') {
      expect(initial.seq).toBe(1)
      expect(initial.detail.pendingApprovals).toEqual([])
      expect(initial.detail.pendingUiRequests).toEqual([])
    }

    // Lazily create BOTH ClinMeshPendingApprovalsDoc and ClinMeshUiBridgeDoc in one commit while SSE is open
    const nowIso = new Date().toISOString()
    const expiresIso = new Date(Date.now() + 60_000).toISOString()
    await runtime.agentSessions.harness.commit(async (tx) => {
      const approvals = await tx.doc(ClinMeshPendingApprovalsDoc, convId)
      approvals.mutationVersion = 4
      approvals.items = [{
        approvalId: 'appr-lazy-1',
        taskId: 77,
        callId: 'call-lazy-1',
        operationId: 'assistant.preference.confirm',
        toolName: 'propose_clinician_preference',
        title: '确认工作偏好',
        summary: '病历采用 SOAP 格式',
        risk: 'write',
        details: [],
        argumentsPreview: '{}',
        createdAt: nowIso,
        expiresAt: expiresIso,
      }]
      approvals.items.push({ ...approvals.items[0]!, approvalId: 'legacy-clinical-779', operationId: 'encounter.clinical-document.sign', toolName: 'encounter_clinical_document_sign' })
      const bridge = await tx.doc(ClinMeshUiBridgeDoc, convId)
      bridge.requests = [{
        requestId: 'uibridge-lazy-1',
        taskId: 78,
        callId: 'call-bridge-1',
        action: 'navigate',
        payloadJson: '{"tab":"orders"}',
        createdAt: nowIso,
        expiresAt: expiresIso,
      }]
    }, BACKGROUND_CONTEXT)

    const patchEvent = await readEvent()
    sseAbort.abort()
    reader.releaseLock()

    expect(patchEvent?.type).toBe('status-patch')
    if (patchEvent?.type === 'status-patch') {
      expect(patchEvent.seq).toBe(2)
      expect(patchEvent.mutationVersion).toBe(4)
      expect(patchEvent.pendingApprovals).toHaveLength(1)
      expect(patchEvent.pendingApprovals?.[0]?.approvalId).toBe('appr-lazy-1')
      expect(patchEvent.pendingUiRequests).toHaveLength(1)
      expect(patchEvent.pendingUiRequests?.[0]?.requestId).toBe('uibridge-lazy-1')
    }
    const legacyDecision = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/approvals/legacy-clinical-779`, {
      method: 'POST', headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' }, body: JSON.stringify({ approved: true }),
    })
    expect(legacyDecision.status).toBe(404)
    expect(await legacyDecision.json()).toMatchObject({ error: { code: 'AGENT_APPROVAL_NOT_FOUND' } })
  })

  it('unmounts dev-reflection routes and tools completely in NODE_ENV=production while keeping session lifecycle healthy (#743)', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    const prevFlag = process.env.CLINMESH_DEV_REFLECTION
    process.env.NODE_ENV = 'production'
    delete process.env.CLINMESH_DEV_REFLECTION

    try {
      const { runtime } = await createTestRuntime({})
      expect(runtime.agentSessions.isDevReflectionMounted()).toBe(false)
      const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
      const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
      const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ title: '生产反思边界验证' }),
      })).json())
      const sessionId = created.session.sessionId
      expect(created.devReflections).toBeUndefined()

      // 1. All 4 dev-reflection HTTP endpoints are unmounted (404) in production mode
      const listRes = await runtime.app.request('/api/agents/dev-reflections', {
        headers: { cookie: doctorCookie },
      })
      expect(listRes.status).toBe(404)

      const patchRes = await runtime.app.request('/api/agents/dev-reflections/settings', {
        method: 'PATCH',
        headers: { cookie: adminCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      })
      expect(patchRes.status).toBe(404)

      const resetRes = await runtime.app.request('/api/agents/dev-reflections/settings/reset', {
        method: 'POST',
        headers: { cookie: adminCookie, origin },
      })
      expect(resetRes.status).toBe(404)

      const saveRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/dev-reflections/refl-prod-1`, {
        method: 'POST',
        headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'save' }),
      })
      expect(saveRes.status).toBe(404)

      // 2. DELETE session cleans up without error
      const delRes = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
        method: 'DELETE',
        headers: { cookie: doctorCookie, origin },
      })
      expect(delRes.status).toBe(200)
    } finally {
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV
      } else {
        process.env.NODE_ENV = prevNodeEnv
      }
      if (prevFlag === undefined) {
        delete process.env.CLINMESH_DEV_REFLECTION
      } else {
        process.env.CLINMESH_DEV_REFLECTION = prevFlag
      }
    }
  })

  it('enforces non-disk-write save semantics, logical outputDir label, and deleteClinicianSession cleanup via HTTP in test mode (#627)', async () => {
    const prevFlag = process.env.CLINMESH_DEV_REFLECTION
    const nonDiskDir = await mkdtemp(join(tmpdir(), 'clinmesh-test-refl-'))
    directories.push(nonDiskDir)
    delete process.env.CLINMESH_DEV_REFLECTION

    try {
      const { runtime } = await createTestRuntime({})
      expect(runtime.agentSessions.isDevReflectionMounted()).toBe(true)
      const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
      const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ title: '测试模式非落盘反思边界验证' }),
      })).json())
      const sessionId = created.session.sessionId
      const convId = created.session.conversationId as ConversationId

      await runtime.agentSessions.harness.commit(async (tx) => {
        const doc = await tx.doc(ClinMeshDevReflectionsDoc, convId)
        doc.items = [{
          reflectionId: 'refl-test-1',
          source: 'watchdog',
          category: 'tool-error',
          title: '工具超时摩擦',
          symptom: '连续调用返回错误',
          rootCause: '参数缺失',
          suggestedFix: '补充默认值',
          affectedTools: ['doctor_read_labs'],
          telemetry: {
            turnToolCalls: 4,
            turnErrors: 4,
            turnApprovals: 0,
            turnDurationMs: 2_500,
            topErrorCode: 'TOOL_ERROR',
          },
          status: 'pending',
          savedPath: null,
          createdAt: '2026-12-01T10:00:00.000Z',
        }]
      }, BACKGROUND_CONTEXT)

      const listRes = await runtime.app.request('/api/agents/dev-reflections', {
        headers: { cookie: doctorCookie },
      })
      expect(listRes.status).toBe(200)
      const listBody = (await listRes.json()) as { outputDir: string; items: Array<{ reflectionId: string }> }
      expect(listBody.outputDir).toBe('disabled')
      expect(listBody.outputDir).not.toContain(nonDiskDir)
      expect(listBody.items.some(item => item.reflectionId === 'refl-test-1')).toBe(true)

      const saveRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/dev-reflections/refl-test-1`, {
        method: 'POST',
        headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'save' }),
      })
      expect(saveRes.status).toBe(200)
      const saveBody = (await saveRes.json()) as {
        savedPath: string | null
        reflection: { status: string; savedPath: string | null }
      }
      expect(saveBody.savedPath).toBeNull()
      expect(saveBody.reflection.status).toBe('saved')
      expect(saveBody.reflection.savedPath).toBeNull()

      const delRes = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
        method: 'DELETE',
        headers: { cookie: doctorCookie, origin },
      })
      expect(delRes.status).toBe(200)
    } finally {
      if (prevFlag === undefined) {
        delete process.env.CLINMESH_DEV_REFLECTION
      } else {
        process.env.CLINMESH_DEV_REFLECTION = prevFlag
      }
    }
  })
})
