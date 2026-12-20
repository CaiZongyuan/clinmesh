import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  agentSessionDetailSchema,
  LLM_RUNTIME_HEADERS,
  sideChatResponseSchema,
  testLlmProviderResponseSchema,
} from '@clinmesh/contracts/agent-sessions'
import {
  createPatientResponseSchema,
  prescriptionDraftResponseSchema,
  retryConsultationReplyResponseSchema,
  sendConsultationMessageResponseSchema,
} from '@clinmesh/contracts/his'
import { inpatientCatalogSchema, inpatientCommandResponseSchema } from '@clinmesh/contracts/inpatient'
import {
  modelUsageControlSchema,
  modelUsageListSchema,
  modelUsageOverviewSchema,
  unknownModelTokenUsage,
} from '@clinmesh/contracts/model-usage'
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type Usage,
} from '@earendil-works/pi-ai'
import { afterEach, describe, expect, it } from 'vitest'
import { routeSyntheticOpenAiEndpoint } from './fixtures/synthetic-openai-endpoint.ts'
import {
  ClinMeshProviderRegistry,
  parseSafeActualModel,
  piAiUsageToModelTokenUsage,
  type CustomMockResponder,
} from '../src/infrastructure/agents/byok-provider-resolver.ts'
import { CommandExecutor } from '../src/kernel/index.ts'
import { ModelUsageService } from '../src/modules/agent-runtime/index.ts'
import type { ModelUsageMeterPort } from '../src/modules/agent-runtime/ports.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import { persona, signIn, startConsultationCase, StubSyntheaProvider } from './fixtures/consultation.ts'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'

const origin = 'http://localhost'
const demoPassword = 'Synthetic-Demo-Password-2026!'
const dispose: Array<() => void | Promise<void>> = []

afterEach(async () => {
  while (dispose.length > 0) {
    await dispose.pop()!()
  }
})

async function setupRuntime(
  extra: Partial<Parameters<typeof createClinMeshRuntime>[0]> = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-w2-9-'))
  dispose.push(() => rm(dir, { recursive: true, force: true }))
  const runtime = await createClinMeshRuntime({
    authBaseUrl: origin,
    authSecret: 'synthetic-auth-secret-at-least-32-characters',
    cursorSecret: 'synthetic-cursor-secret-at-least-32-characters',
    databasePath: join(dir, 'clinmesh.sqlite'),
    demoPassword,
    migrationMode: 'apply',
    trustedOrigins: [origin],
    ...extra,
  })
  dispose.push(() => runtime.close())
  return runtime
}

async function waitForSessionIdle(
  runtime: Awaited<ReturnType<typeof setupRuntime>>,
  cookie: string,
  sessionId: string,
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
      headers: { cookie },
    })
    expect(res.status).toBe(200)
    const detail = agentSessionDetailSchema.parse(await res.json())
    if (detail.session.status !== 'running') {
      return detail
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for session ${sessionId} to become idle`)
}

async function updateWorkspaceControl(
  runtime: Awaited<ReturnType<typeof setupRuntime>>,
  adminCookie: string,
  patch: {
    enabled?: boolean
    requests?: number | null
    automaticRetries?: boolean
    tokens?: number | null
    cny?: number | null
  },
) {
  const getRes = await runtime.app.request('/api/model-usage/control', {
    headers: { cookie: adminCookie },
  })
  expect(getRes.status).toBe(200)
  const current = modelUsageControlSchema.parse(await getRes.json())
  const putRes = await runtime.app.request('/api/model-usage/control', {
    method: 'PUT',
    headers: {
      cookie: adminCookie,
      origin,
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
    },
    body: JSON.stringify({
      expectedVersion: current.workspace.version,
      enabled: patch.enabled ?? current.workspace.enabled,
      requests: patch.requests === undefined ? current.workspace.requests : patch.requests,
      automaticRetries: patch.automaticRetries ?? current.workspace.automaticRetries,
      ...(patch.tokens === undefined ? {} : { tokens: patch.tokens }),
      ...(patch.cny === undefined ? {} : { cny: patch.cny }),
    }),
  })
  expect(putRes.status).toBe(200)
  return modelUsageControlSchema.parse(await putRes.json())
}

async function startStubOpenAiServer(options: {
  promptTokens?: number
  completionTokens?: number
  replyText?: string
  responseModel?: string
} = {}) {
  const promptTokens = options.promptTokens ?? 120
  const completionTokens = options.completionTokens ?? 45
  const hits: Array<{ path: string; authHeader: string | undefined; model: string }> = []

  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const body = rawBody.length > 0 ? JSON.parse(rawBody) as Record<string, unknown> : {}
      const model = typeof body.model === 'string' ? body.model : 'byok-test-model'
      const emittedModel = options.responseModel ?? model
      hits.push({
        path: req.url ?? '',
        authHeader: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        model,
      })

      if (!(req.url ?? '').includes('/chat/completions')) {
        res.writeHead(404)
        res.end('Not Found')
        return
      }

      const serialized = JSON.stringify(body)
      const text = serialized.includes('扮演患者本人')
        ? JSON.stringify({ reply: '这两天早上起来有点头晕乏力，昨晚睡得也不太好。' })
        : (options.replyText ?? 'BYOK 临床助手已收到并完成核对。')

      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({
        id: `chatcmpl_${hits.length}`,
        object: 'chat.completion.chunk',
        created: 1_700_000_000,
        model: emittedModel,
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
      })}\n\n`)
      res.write(`data: ${JSON.stringify({
        id: `chatcmpl_${hits.length}`,
        object: 'chat.completion.chunk',
        created: 1_700_000_000,
        model: emittedModel,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  dispose.push(() => new Promise<void>(resolve => server.close(() => resolve())))
  const addr = server.address()
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0
  const { baseUrl, restore } = routeSyntheticOpenAiEndpoint(port)
  dispose.push(restore)
  return { baseUrl, hits }
}

describe('W2-9 (#743): dev-only tools isolation & unified ModelUsageService ledger for built-in assistant + BYOK', () => {
  it('mounts dev-reflection routes only outside NODE_ENV=production and strips dev_reflect_friction in production mode', async () => {
    const prevNodeEnv = process.env.NODE_ENV
    try {
      // 1. Development mode mounts dev-reflection routes
      process.env.NODE_ENV = 'development'
      const devRuntime = await setupRuntime()
      expect(devRuntime.agentSessions.isDevReflectionMounted()).toBe(true)
      const devDoctorCookie = await signIn(devRuntime, 'doctor@demo.clinmesh.local')
      const devListRes = await devRuntime.app.request('/api/agents/dev-reflections', {
        headers: { cookie: devDoctorCookie },
      })
      expect(devListRes.status).toBe(200)

      // 2. Production mode unmounts all dev-reflection endpoints and omits dev_reflect_friction tool
      process.env.NODE_ENV = 'production'
      const prodSeenToolNames: string[] = []
      let prodSystemPromptText = ''
      const prodRuntime = await setupRuntime({
        mockResponder: (context) => {
          for (const message of context.messages) {
            if (message.role === 'system') {
              if (message.toolsAdded) {
                for (const tool of message.toolsAdded) {
                  prodSeenToolNames.push(tool.name)
                }
              }
              if (typeof message.content === 'string') {
                prodSystemPromptText += message.content
              }
            }
          }
          return fauxAssistantMessage([fauxText('生产模式正常响应。')])
        },
      })
      expect(prodRuntime.agentSessions.isDevReflectionMounted()).toBe(false)
      const prodDoctorCookie = await signIn(prodRuntime, 'doctor@demo.clinmesh.local')
      const prodAdminCookie = await signIn(prodRuntime, 'admin@demo.clinmesh.local')

      expect((await prodRuntime.app.request('/api/agents/dev-reflections', {
        headers: { cookie: prodDoctorCookie },
      })).status).toBe(404)
      expect((await prodRuntime.app.request('/api/agents/dev-reflections/settings', {
        method: 'PATCH',
        headers: { cookie: prodAdminCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      })).status).toBe(404)
      expect((await prodRuntime.app.request('/api/agents/dev-reflections/settings/reset', {
        method: 'POST',
        headers: { cookie: prodAdminCookie, origin },
      })).status).toBe(404)

      const created = agentSessionDetailSchema.parse(await (await prodRuntime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { cookie: prodDoctorCookie, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ title: '生产模式工具核验' }),
      })).json())
      expect(created.devReflections).toBeUndefined()

      const msgRes = await prodRuntime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
        method: 'POST',
        headers: {
          cookie: prodDoctorCookie,
          origin,
          'content-type': 'application/json',
          [LLM_RUNTIME_HEADERS.mode]: 'mock',
        },
        body: JSON.stringify({ content: '核查当前工具列表' }),
      })
      expect(msgRes.status).toBe(202)
      await waitForSessionIdle(prodRuntime, prodDoctorCookie, created.session.sessionId)
      expect(prodSeenToolNames.length).toBeGreaterThan(0)
      expect(prodSeenToolNames).not.toContain('dev_reflect_friction')
      expect(prodSystemPromptText).not.toContain('dev_reflect_friction')
      expect(prodSystemPromptText).not.toContain('DEV-WATCHDOG')
    } finally {
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV
      } else {
        process.env.NODE_ENV = prevNodeEnv
      }
    }
  })

  it('records built-in clinical assistant chat, compaction, and side-chat model calls into ModelUsageService and exposes actor-scoped reads', async () => {
    const runtime = await setupRuntime({
      mockResponder: () => fauxAssistantMessage([fauxText('已完成临床整理与摘要。')]),
    })
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')

    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '内置助手用量记账测试' }),
    })).json())
    const sessionId = created.session.sessionId

    // 1. Main clinical assistant chat turn
    const sendRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '请帮我总结本例问诊重点' }),
    })
    expect(sendRes.status).toBe(202)
    await waitForSessionIdle(runtime, doctorCookie, sessionId)

    // 2. Session-bound side-chat question
    const sideRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/side-question`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ question: '阿莫西林常规剂量是多少？' }),
    })
    expect(sideRes.status).toBe(200)
    expect(sideChatResponseSchema.parse(await sideRes.json()).answer.length).toBeGreaterThan(0)

    // 3. Standalone side-chat question
    const standaloneRes = await runtime.app.request('/api/agents/side-question', {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ question: '血钾危急值范围？' }),
    })
    expect(standaloneRes.status).toBe(200)
    expect(sideChatResponseSchema.parse(await standaloneRes.json()).answer.length).toBeGreaterThan(0)

    // 4. Manual session compaction
    const compactRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/compact`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ instructions: '保留核心临床信息' }),
    })
    expect(compactRes.status).toBe(200)

    // Admin sees all 4 recorded built-in assistant model calls in ModelUsageService ledger
    const adminList = modelUsageListSchema.parse(await (await runtime.app.request('/api/model-usage/requests?limit=20', {
      headers: { cookie: adminCookie },
    })).json())
    const features = adminList.items.map(item => item.feature)
    expect(features).toContain('clinician_assistant')
    expect(features).toContain('clinician_assistant_side_chat')
    expect(features).toContain('clinician_assistant_compaction')
    expect(adminList.items.filter(item => item.feature === 'clinician_assistant_side_chat')).toHaveLength(2)
    for (const item of adminList.items) {
      expect(item.status).toBe('succeeded')
      expect(item.provider).toBe('mock')
      expect(item.context.workspaceId).toBe('workspace-demo')
    }

    // Non-admin doctor can view their own assistant usage in /api/model-usage/overview & /requests
    const doctorOverview = modelUsageOverviewSchema.parse(await (await runtime.app.request('/api/model-usage/overview', {
      headers: { cookie: doctorCookie },
    })).json())
    expect(doctorOverview.totals.requests).toBe(adminList.total)
    expect(doctorOverview.totals.inFlight).toBe(0)
    expect(doctorOverview.totals.unknownRequests).toBe(0)
    const doctorList = modelUsageListSchema.parse(await (await runtime.app.request('/api/model-usage/requests?limit=20', {
      headers: { cookie: doctorCookie },
    })).json())
    expect(doctorList.total).toBe(adminList.total)
    expect(doctorList.items.every(item => item.status === 'succeeded')).toBe(true)
  })

  it('records all BYOK model calls (assistant chat, side-chat, provider probe, and patient consultation) with tokens & pricing and zero key leakage', async () => {
    const stub = await startStubOpenAiServer({ promptTokens: 120, completionTokens: 45 })
    const byokModel = 'byok-meter-test-v1'
    const byokSecret = 'sk-byok-secret-never-leak-to-ledger-99887766'

    const runtime = await setupRuntime({
      syntheaProvider: new StubSyntheaProvider(),
      patientPersonaModel: 'synthetic-persona',
      chatCompletionsProvider: {
        completeJson: async () => ({ content: JSON.stringify(persona), model: 'synthetic-persona' }),
      },
      modelPricing: {
        prices: [{
          provider: 'openai-compatible',
          model: byokModel,
          version: 'test-price-v1',
          currency: 'CNY',
          rates: { input: 10, output: 20 },
        }],
        exchangeRates: [],
      },
    })
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')

    const byokHeaders = {
      [LLM_RUNTIME_HEADERS.mode]: 'live',
      [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
      [LLM_RUNTIME_HEADERS.baseUrl]: stub.baseUrl,
      [LLM_RUNTIME_HEADERS.modelId]: byokModel,
      [LLM_RUNTIME_HEADERS.apiKey]: byokSecret,
    }

    // 1. BYOK provider connection probe
    const probeRes = await runtime.app.request('/api/agents/providers/test', {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.apiKey]: byokSecret,
      },
      body: JSON.stringify({
        mode: 'live',
        provider: 'openai-compatible',
        baseUrl: stub.baseUrl,
        modelId: byokModel,
      }),
    })
    expect(probeRes.status).toBe(200)
    expect(testLlmProviderResponseSchema.parse(await probeRes.json()).ok).toBe(true)

    // 2. BYOK built-in clinical assistant chat turn
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'BYOK 助手记账验证' }),
    })).json())
    const sendRes = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        ...byokHeaders,
      },
      body: JSON.stringify({ content: '请核对门诊高热待查思路' }),
    })
    expect(sendRes.status).toBe(202)
    await waitForSessionIdle(runtime, doctorCookie, created.session.sessionId)

    // 3. BYOK side-chat question
    const sideRes = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/side-question`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        ...byokHeaders,
      },
      body: JSON.stringify({ question: '血培养采集时机？' }),
    })
    expect(sideRes.status).toBe(200)
    expect(sideChatResponseSchema.parse(await sideRes.json()).answer).toContain('BYOK')

    // 4. BYOK Patient Agent consultation turn
    const startedCase = await startConsultationCase(runtime, demoPassword, origin)
    const consultRes = await runtime.app.request(
      `/api/his/v1/encounters/${startedCase.encounterId}/actions/ask-consultation-question`,
      {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
          ...byokHeaders,
        },
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${startedCase.encounterId}`]: startedCase.encounterVersion,
            [`Task/${startedCase.doctorTaskId}`]: '1',
          },
          input: {
            expectedConsultationVersion: 2,
            message: '您好，最近两天感觉哪里不舒服？',
          },
        }),
      },
    )
    expect(consultRes.status).toBe(200)
    const consultBody = sendConsultationMessageResponseSchema.parse(await consultRes.json())
    expect(consultBody.data.patientTurn.messageText).toContain('头晕乏力')

    expect(stub.hits).toHaveLength(4)

    // Inspect ledger entries in ModelUsageService
    const ledgerRes = await runtime.app.request('/api/model-usage/requests?limit=20', {
      headers: { cookie: adminCookie },
    })
    const rawLedgerText = await ledgerRes.text()
    expect(rawLedgerText).not.toContain(byokSecret)

    const ledger = modelUsageListSchema.parse(JSON.parse(rawLedgerText))
    const byokItems = ledger.items.filter(item => item.provider === 'openai-compatible' && item.requestedModel === byokModel)
    expect(byokItems).toHaveLength(4)

    const byFeature = new Map(byokItems.map(item => [item.feature, item]))
    expect(byFeature.get('provider_connection_test')).toMatchObject({
      status: 'succeeded',
      provider: 'openai-compatible',
      requestedModel: byokModel,
      actualModel: byokModel,
      context: { stage: 'byok:connection-test' },
      usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 },
    })
    expect(byFeature.get('clinician_assistant')).toMatchObject({
      status: 'succeeded',
      provider: 'openai-compatible',
      requestedModel: byokModel,
      actualModel: byokModel,
      context: { stage: 'byok:chat' },
      usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 },
    })
    expect(byFeature.get('clinician_assistant_side_chat')).toMatchObject({
      status: 'succeeded',
      provider: 'openai-compatible',
      requestedModel: byokModel,
      actualModel: byokModel,
      context: { stage: 'byok:side-chat' },
      usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 },
    })
    expect(byFeature.get('patient_dialogue_reply')).toMatchObject({
      status: 'succeeded',
      provider: 'openai-compatible',
      requestedModel: byokModel,
      actualModel: byokModel,
      context: {
        stage: 'byok:reply',
        caseId: startedCase.outpatientCaseId,
        encounterId: startedCase.encounterId,
      },
      usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 },
    })

    // Pricing applied to every BYOK entry: (120 * 10 + 45 * 20) / 1_000_000 = 0.0021 CNY
    for (const item of byokItems) {
      expect(item.cost.status).toBe('priced')
      expect(item.cost.cny).toBeCloseTo(0.0021, 6)
    }

    const overview = modelUsageOverviewSchema.parse(await (await runtime.app.request(`/api/model-usage/overview?provider=openai-compatible&model=${byokModel}`, {
      headers: { cookie: adminCookie },
    })).json())
    expect(overview.totals.requests).toBe(4)
    expect(overview.totals.knownTokens).toBe(4 * 165)
    expect(overview.totals.knownInputTokens).toBe(4 * 120)
    expect(overview.totals.knownOutputTokens).toBe(4 * 45)
  })

  it('enforces ModelUsageControl request limits, workspace disable switch, and deployment ceiling across built-in assistant and BYOK calls', async () => {
    const stub = await startStubOpenAiServer({ promptTokens: 50, completionTokens: 20 })
    const byokModel = 'byok-quota-model'
    const byokHeaders = {
      [LLM_RUNTIME_HEADERS.mode]: 'live',
      [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
      [LLM_RUNTIME_HEADERS.baseUrl]: stub.baseUrl,
      [LLM_RUNTIME_HEADERS.modelId]: byokModel,
      [LLM_RUNTIME_HEADERS.apiKey]: 'sk-quota-test-key-12345',
    }

    const runtime = await setupRuntime({
      syntheaProvider: new StubSyntheaProvider(),
      patientPersonaModel: 'synthetic-persona',
      chatCompletionsProvider: {
        completeJson: async () => ({ content: JSON.stringify(persona), model: 'synthetic-persona' }),
      },
      modelUsageControl: {
        enabled: true,
        requests: 2,
        automaticRetries: true,
      },
    })
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')

    // Prepare an outpatient consultation case BEFORE tightening quota so setup doesn't depend on enabled=true later
    // (chatCompletionsProvider stub does not invoke usageRecorder, so workspace/deployment usage stays at 0).
    const startedCase = await startConsultationCase(runtime, demoPassword, origin)

    // Set workspace request limit = 1
    await updateWorkspaceControl(runtime, adminCookie, { enabled: true, requests: 1 })

    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '配额控制验证' }),
    })).json())
    const sessionId = created.session.sessionId

    // 1st BYOK assistant call succeeds
    const firstMsgRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json', ...byokHeaders },
      body: JSON.stringify({ content: '第一条受配额管控消息' }),
    })
    expect(firstMsgRes.status).toBe(202)
    await waitForSessionIdle(runtime, doctorCookie, sessionId)
    expect(stub.hits).toHaveLength(1)

    // 2nd BYOK assistant call is blocked with 409 MODEL_REQUEST_LIMIT and ZERO extra upstream calls
    const secondMsgRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json', ...byokHeaders },
      body: JSON.stringify({ content: '第二条超限消息' }),
    })
    expect(secondMsgRes.status).toBe(409)
    const secondErr = (await secondMsgRes.json()) as { error: { code: string } }
    expect(secondErr.error.code).toBe('MODEL_REQUEST_LIMIT')
    expect(stub.hits).toHaveLength(1)

    // Side-chat and provider probe are also blocked at workspace limit = 1
    const blockedSideRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/side-question`, {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json', ...byokHeaders },
      body: JSON.stringify({ question: '超限侧边追问' }),
    })
    expect(blockedSideRes.status).toBe(409)
    expect(((await blockedSideRes.json()) as { error: { code: string } }).error.code).toBe('MODEL_REQUEST_LIMIT')

    const blockedProbeRes = await runtime.app.request('/api/agents/providers/test', {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.apiKey]: 'sk-quota-test-key-12345',
      },
      body: JSON.stringify({
        mode: 'live',
        provider: 'openai-compatible',
        baseUrl: stub.baseUrl,
        modelId: byokModel,
      }),
    })
    expect(blockedProbeRes.status).toBe(409)
    expect(((await blockedProbeRes.json()) as { error: { code: string } }).error.code).toBe('MODEL_REQUEST_LIMIT')
    expect(stub.hits).toHaveLength(1)

    // Disable workspace model switch while deployment still has remaining quota (1/2)
    // -> BYOK patient consultation is blocked with 409 MODEL_CONTROL_BLOCKED and records MODEL_DISABLED
    await updateWorkspaceControl(runtime, adminCookie, { enabled: false, requests: null })
    const blockedConsultRes = await runtime.app.request(
      `/api/his/v1/encounters/${startedCase.encounterId}/actions/ask-consultation-question`,
      {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
          ...byokHeaders,
        },
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${startedCase.encounterId}`]: startedCase.encounterVersion,
            [`Task/${startedCase.doctorTaskId}`]: '1',
          },
          input: {
            expectedConsultationVersion: 2,
            message: '现在感觉胸闷吗？',
          },
        }),
      },
    )
    expect(blockedConsultRes.status).toBe(409)
    expect(((await blockedConsultRes.json()) as { error: { code: string } }).error.code).toBe('MODEL_CONTROL_BLOCKED')
    expect(stub.hits).toHaveLength(1)

    const disabledControlState = modelUsageControlSchema.parse(await (await runtime.app.request('/api/model-usage/control', {
      headers: { cookie: adminCookie },
    })).json())
    expect(disabledControlState.lastRejection?.code).toBe('MODEL_DISABLED')

    // Re-enable workspace with limit above deployment ceiling (requests: 10 vs deployment ceiling: 2)
    await updateWorkspaceControl(runtime, adminCookie, { enabled: true, requests: 10 })

    // 2nd call succeeds (uses deployment request 2/2)
    const secondAllowedSide = await runtime.app.request('/api/agents/side-question', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json', ...byokHeaders },
      body: JSON.stringify({ question: '第 2 次在部署上限内的调用' }),
    })
    expect(secondAllowedSide.status).toBe(200)
    expect(stub.hits).toHaveLength(2)

    // 3rd call hits deployment ceiling (2/2) with zero upstream hit
    const thirdBlocked = await runtime.app.request('/api/agents/side-question', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json', ...byokHeaders },
      body: JSON.stringify({ question: '第 3 次超过部署上限' }),
    })
    expect(thirdBlocked.status).toBe(409)
    expect(((await thirdBlocked.json()) as { error: { code: string } }).error.code).toBe('MODEL_REQUEST_LIMIT')
    expect(stub.hits).toHaveLength(2)

    const controlState = modelUsageControlSchema.parse(await (await runtime.app.request('/api/model-usage/control', {
      headers: { cookie: adminCookie },
    })).json())
    expect(controlState.workspace.used).toBe(2)
    expect(controlState.deployment?.used).toBe(2)
    expect(controlState.lastRejection).toMatchObject({
      code: 'MODEL_REQUEST_LIMIT',
      scope: 'deployment',
    })
  })

  it('enforces mid-turn request limits during multi-step clinical assistant tool loops without exceeding quota', async () => {
    let mockCalls = 0
    const responder: CustomMockResponder = () => {
      mockCalls += 1
      if (mockCalls === 1) {
        return fauxAssistantMessage([
          fauxToolCall('read_visible_case_summary', {}, { id: 'call_loop_1' }),
        ], { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage([fauxText('第二步不应在配额超限时被调用。')])
    }

    const runtime = await setupRuntime({ mockResponder: responder })
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    await updateWorkspaceControl(runtime, adminCookie, { enabled: true, requests: 1 })

    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '多步工具循环配额截断验证' }),
    })).json())

    const sendRes = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '读取病例并给出结论' }),
    })
    expect(sendRes.status).toBe(202)
    const settled = await waitForSessionIdle(runtime, doctorCookie, created.session.sessionId)

    // Step 1 ran and used the single allowed request; step 2 was blocked before invoking responder!
    expect(mockCalls).toBe(1)
    expect(settled.session.status).toBe('error')

    const controlState = modelUsageControlSchema.parse(await (await runtime.app.request('/api/model-usage/control', {
      headers: { cookie: adminCookie },
    })).json())
    expect(controlState.workspace.used).toBe(1)
    expect(controlState.workspace.reserved).toBe(0)
    expect(controlState.lastRejection?.code).toBe('MODEL_REQUEST_LIMIT')
  })

  it('enforces strict actorId isolation across users on shared cases/wards and lets non-doctors read own case-bound assistant records', async () => {
    const runtime = await setupRuntime({
      syntheaProvider: new StubSyntheaProvider(),
      patientPersonaModel: 'synthetic-persona',
      chatCompletionsProvider: {
        completeJson: async () => ({ content: JSON.stringify(persona), model: 'synthetic-persona' }),
      },
    })
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const pharmacistCookie = await signIn(runtime, 'pharmacist@demo.clinmesh.local')
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local')
    const inpatientDoctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local')
    const wardNurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local')
    const medicalRecordsCookie = await signIn(runtime, 'medical-records@demo.clinmesh.local')

    // 1. Shared outpatient case (doctor responsible + pharmacist accessing same case + unbound call)
    const outpatientCase = await startConsultationCase(runtime, demoPassword, origin)
    const startVisitRes = await runtime.app.request(
      `/api/his/v1/encounters/${outpatientCase.encounterId}/actions/start-first-visit`,
      {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${outpatientCase.encounterId}`]: outpatientCase.encounterVersion,
            [`Task/${outpatientCase.doctorTaskId}`]: '1',
          },
          input: {},
        }),
      },
    )
    expect(startVisitRes.status).toBe(200)

    // Issue an outpatient prescription so pharmacist has legitimate task-linked read access under AccessJudgmentPort
    const orderPrereq = await satisfyOutpatientOrderPrerequisites(runtime, doctorCookie, outpatientCase.outpatientCaseId)
    const rxDraftRes = await runtime.app.request(
      `/api/his/v1/encounters/${outpatientCase.encounterId}/prescription/draft`,
      {
        method: 'PUT',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${outpatientCase.encounterId}`]: orderPrereq.encounterVersion },
          input: {
            expectedDraftVersion: 0,
            items: [{
              catalogItemId: 'medication-oseltamivir',
              courseDays: 5,
              doseText: '75 mg',
              frequencyCode: 'BID',
              quantity: 10,
              routeCode: 'PO',
            }],
          },
        }),
      },
    )
    expect(rxDraftRes.status, await rxDraftRes.clone().text()).toBe(200)
    const rxDraft = prescriptionDraftResponseSchema.parse(await rxDraftRes.json()).data
    const rxIssueRes = await runtime.app.request(
      `/api/his/v1/encounters/${outpatientCase.encounterId}/prescription/actions/issue`,
      {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${outpatientCase.encounterId}`]: orderPrereq.encounterVersion },
          input: { expectedDraftVersion: rxDraft.draftVersion },
        }),
      },
    )
    expect(rxIssueRes.status, await rxIssueRes.clone().text()).toBe(200)

    const doctorSession = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        title: '医生门诊病例助手',
        caseId: outpatientCase.outpatientCaseId,
        encounterId: outpatientCase.encounterId,
      }),
    })).json())
    expect((await runtime.app.request(`/api/agents/sessions/${doctorSession.session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '总结门诊病例要点' }),
    })).status).toBe(202)
    await waitForSessionIdle(runtime, doctorCookie, doctorSession.session.sessionId)

    const pharmacistBoundRes = await runtime.app.request('/api/agents/side-question', {
      method: 'POST',
      headers: {
        cookie: pharmacistCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({
        caseId: outpatientCase.outpatientCaseId,
        encounterId: outpatientCase.encounterId,
        question: '核对相互作用',
      }),
    })
    expect(pharmacistBoundRes.status).toBe(200)

    const pharmacistUnboundRes = await runtime.app.request('/api/agents/side-question', {
      method: 'POST',
      headers: {
        cookie: pharmacistCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ question: '常规剂量参考' }),
    })
    expect(pharmacistUnboundRes.status).toBe(200)

    // 2. Shared inpatient admission (inpatient-doctor, ward-nurse, medical-records all on same ward/admission)
    const createPatientRes = await runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: {
        cookie: registrarCookie,
        origin,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          name: '共享病区用量隔离测试患者',
          gender: 'male',
          birthDate: '1965-05-06',
          identifier: `RBAC-${randomUUID()}`,
        },
      }),
    })
    expect(createPatientRes.status).toBe(200)
    const patient = createPatientResponseSchema.parse(await createPatientRes.json()).data.patient

    const registerAdmRes = await runtime.app.request('/api/his/v1/inpatient/admissions', {
      method: 'POST',
      headers: {
        cookie: registrarCookie,
        origin,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          expectedEpoch: 'epoch-1',
          patientId: patient.id,
          patientVersion: patient.versionId,
          admissionRoute: 'direct',
          wardId: 'ward-general',
          depositFen: 100_000,
        },
      }),
    })
    expect(registerAdmRes.status).toBe(200)
    const admission = inpatientCommandResponseSchema.parse(await registerAdmRes.json()).data.admission

    // Ward nurse receives patient into a bed so status becomes 'admitted' and medical-records gains task-linked access
    const catalogRes = await runtime.app.request('/api/his/v1/inpatient/catalog', {
      headers: { cookie: wardNurseCookie },
    })
    expect(catalogRes.status).toBe(200)
    const freeBed = inpatientCatalogSchema.parse(await catalogRes.json()).beds.find(
      bed => bed.wardId === 'ward-general' && bed.admissionId === undefined,
    )!
    const receiveRes = await runtime.app.request(`/api/his/v1/inpatient/admissions/${admission.id}/receive`, {
      method: 'POST',
      headers: {
        cookie: wardNurseCookie,
        origin,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        input: {
          bedId: freeBed.id,
          encounterVersion: admission.versionId,
        },
      }),
    })
    expect(receiveRes.status, await receiveRes.clone().text()).toBe(200)

    for (const [cookie, question] of [
      [inpatientDoctorCookie, '住院医生查看住院方案'],
      [wardNurseCookie, '病区护士核对护理要点'],
      [medicalRecordsCookie, '病案员核对首页编码'],
    ] as const) {
      const sideRes = await runtime.app.request('/api/agents/side-question', {
        method: 'POST',
        headers: {
          cookie,
          origin,
          'content-type': 'application/json',
          [LLM_RUNTIME_HEADERS.mode]: 'mock',
        },
        body: JSON.stringify({
          caseId: admission.id,
          question,
        }),
      })
      expect(sideRes.status).toBe(200)
    }

    const adminList = modelUsageListSchema.parse(await (await runtime.app.request('/api/model-usage/requests?limit=50', {
      headers: { cookie: adminCookie },
    })).json())
    const doctorList = modelUsageListSchema.parse(await (await runtime.app.request('/api/model-usage/requests?limit=50', {
      headers: { cookie: doctorCookie },
    })).json())
    const pharmacistList = modelUsageListSchema.parse(await (await runtime.app.request('/api/model-usage/requests?limit=50', {
      headers: { cookie: pharmacistCookie },
    })).json())
    const inpatientDoctorList = modelUsageListSchema.parse(await (await runtime.app.request('/api/model-usage/requests?limit=50', {
      headers: { cookie: inpatientDoctorCookie },
    })).json())
    const wardNurseList = modelUsageListSchema.parse(await (await runtime.app.request('/api/model-usage/requests?limit=50', {
      headers: { cookie: wardNurseCookie },
    })).json())
    const medicalRecordsList = modelUsageListSchema.parse(await (await runtime.app.request('/api/model-usage/requests?limit=50', {
      headers: { cookie: medicalRecordsCookie },
    })).json())

    // Pharmacist sees BOTH their own case-bound and unbound records, never doctor's
    expect(pharmacistList.items).toHaveLength(2)
    expect(pharmacistList.items.some(item => item.context.caseId === outpatientCase.outpatientCaseId)).toBe(true)
    expect(pharmacistList.items.some(item => item.context.caseId === undefined)).toBe(true)

    // Outpatient doctor sees ONLY their own assistant record(s) on outpatientCase (may be multi-step tool loop), NEVER pharmacist's on the same case or unbound
    const doctorAssistantRecords = doctorList.items.filter(item =>
      item.feature === 'clinician_assistant' || item.feature === 'clinician_assistant_side_chat',
    )
    expect(doctorAssistantRecords.length).toBeGreaterThanOrEqual(1)
    expect(doctorAssistantRecords.every(item => item.context.caseId === outpatientCase.outpatientCaseId)).toBe(true)
    expect(doctorAssistantRecords.every(item => item.feature === 'clinician_assistant')).toBe(true)
    for (const pharmItem of pharmacistList.items) {
      expect(doctorList.items.some(item => item.id === pharmItem.id)).toBe(false)
      const directForbidden = await runtime.app.request(`/api/model-usage/requests/${pharmItem.id}`, {
        headers: { cookie: doctorCookie },
      })
      expect(directForbidden.status).toBe(404)
    }

    // Shared ward: inpatient-doctor, ward-nurse, and medical-records each see ONLY their own case-bound assistant record
    expect(inpatientDoctorList.items).toHaveLength(1)
    expect(inpatientDoctorList.items[0]?.context.caseId).toBe(admission.id)
    expect(wardNurseList.items).toHaveLength(1)
    expect(wardNurseList.items[0]?.context.caseId).toBe(admission.id)
    expect(medicalRecordsList.items).toHaveLength(1)
    expect(medicalRecordsList.items[0]?.context.caseId).toBe(admission.id)

    // Cross-user detail reads on the same inpatient admission must return 404
    const inpatientDoctorId = inpatientDoctorList.items[0]!.id
    const wardNurseId = wardNurseList.items[0]!.id
    const medicalRecordsId = medicalRecordsList.items[0]!.id
    expect(new Set([inpatientDoctorId, wardNurseId, medicalRecordsId]).size).toBe(3)
    expect((await runtime.app.request(`/api/model-usage/requests/${wardNurseId}`, {
      headers: { cookie: inpatientDoctorCookie },
    })).status).toBe(404)
    expect((await runtime.app.request(`/api/model-usage/requests/${inpatientDoctorId}`, {
      headers: { cookie: wardNurseCookie },
    })).status).toBe(404)
    expect((await runtime.app.request(`/api/model-usage/requests/${inpatientDoctorId}`, {
      headers: { cookie: medicalRecordsCookie },
    })).status).toBe(404)

    // Administrator sees all assistant/side-chat records across every actor
    const adminAssistantCount = adminList.items.filter(item =>
      item.feature === 'clinician_assistant' || item.feature === 'clinician_assistant_side_chat',
    ).length
    expect(adminAssistantCount).toBe(doctorAssistantRecords.length + 5)
  })

  it('validates malformed upstream actualModel without leaking reserved quota and maps partial/total-only usage honestly', async () => {
    // Pure piAiUsageToModelTokenUsage edge cases
    expect(piAiUsageToModelTokenUsage({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 250,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    })).toEqual(unknownModelTokenUsage)

    const partialMissingInput = piAiUsageToModelTokenUsage({
      input: Number.NaN,
      output: 42,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    } as Usage)
    expect(partialMissingInput.inputTokens).toBeNull()
    expect(partialMissingInput.outputTokens).toBe(42)
    expect(partialMissingInput.totalTokens).toBeNull()

    const partialMissingOutput = piAiUsageToModelTokenUsage({
      input: 88,
      output: undefined as unknown as number,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    } as Usage)
    expect(partialMissingOutput.inputTokens).toBe(88)
    expect(partialMissingOutput.outputTokens).toBeNull()
    expect(partialMissingOutput.totalTokens).toBeNull()

    // Upstream actualModel validation rejects control characters, disallowed punctuation, and >1024-char strings
    expect(parseSafeActualModel(`bad\nmodel\t${'x'.repeat(1100)}`)).toBeUndefined()
    expect(parseSafeActualModel('bad(model)!;drop')).toBeUndefined()
    expect(parseSafeActualModel('   ')).toBeUndefined()
    expect(parseSafeActualModel('gpt-4.1-mini')).toBe('gpt-4.1-mini')
    expect(parseSafeActualModel('deepseek/deepseek-r1:free')).toBe('deepseek/deepseek-r1:free')

    // Simulate a first-attempt settle() ZodError on optional upstream metadata: settleOnce MUST fall back cleanly with zero reserved leak
    const runtime = await setupRuntime()
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    const realUsage = new ModelUsageService(runtime.database, new CommandExecutor(runtime.database, runtime.fhir))
    let settleAttempts = 0
    const flakyMeter: ModelUsageMeterPort = {
      assertAdmissible: input => realUsage.assertAdmissible(input),
      begin: input => realUsage.begin(input),
      checkpoint: (attemptId, usage, configuration) => realUsage.checkpoint(attemptId, usage, configuration),
      run: (workspaceId, signal, fn) => realUsage.run(workspaceId, signal, fn),
      settle: (attemptId, outcome) => {
        settleAttempts += 1
        if (settleAttempts === 1 && outcome.actualModel !== undefined) {
          throw new Error('Simulated upstream actualModel schema rejection')
        }
        return realUsage.settle(attemptId, outcome)
      },
    }
    const registry = new ClinMeshProviderRegistry({ modelUsage: flakyMeter })
    dispose.push(() => registry.close())

    const resolved = registry.resolveTurnConfig('assistant', new Headers({
      [LLM_RUNTIME_HEADERS.mode]: 'mock',
    }))!
    const result = await registry.runEphemeralCompletion(
      {
        ...resolved,
        usage: {
          feature: 'clinician_assistant_side_chat',
          kind: 'initial',
          context: {
            workspaceId: 'workspace-demo',
            epoch: 'epoch-1',
            taskId: 'settle-fallback-test',
            actorId: 'actor-doctor',
            stage: 'standalone-side-chat',
            trigger: 'manual',
            sources: [],
          },
        },
      },
      {
        systemPrompt: 'Test prompt',
        messages: [{ role: 'user', text: '验证 settleOnce 可选字段校验失败兜底结算' }],
      },
    )
    expect(result.answer.length).toBeGreaterThan(0)
    expect(settleAttempts).toBe(2)

    const list = modelUsageListSchema.parse(await (await runtime.app.request('/api/model-usage/requests?limit=10', {
      headers: { cookie: adminCookie },
    })).json())
    expect(list.items).toHaveLength(1)
    expect(list.items[0]?.status).toBe('succeeded')
    expect(list.items[0]?.actualModel).toBeNull()

    const control = modelUsageControlSchema.parse(await (await runtime.app.request('/api/model-usage/control', {
      headers: { cookie: adminCookie },
    })).json())
    expect(control.workspace.reserved).toBe(0)
    expect(control.workspace.tokensReserved).toBe(0)
  })

  it('clears stale session control errors after quota recovery so subsequent compaction and consultation turns succeed', async () => {
    const stub = await startStubOpenAiServer({
      replyText: '患者回复：今天胸闷已经明显缓解。',
      promptTokens: 90,
      completionTokens: 25,
    })
    const runtime = await setupRuntime({
      syntheaProvider: new StubSyntheaProvider(),
      patientPersonaModel: 'synthetic-persona',
      chatCompletionsProvider: {
        completeJson: async () => ({ content: JSON.stringify(persona), model: 'synthetic-persona' }),
      },
    })
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')

    // 1. Clinician session compaction recovery
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '恢复后压缩验证' }),
    })).json())
    expect((await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '第一轮对话内容，用于后续压缩' }),
    })).status).toBe(202)
    await waitForSessionIdle(runtime, doctorCookie, created.session.sessionId)

    await updateWorkspaceControl(runtime, adminCookie, { enabled: false })
    const blockedCompact = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/compact`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ instructions: '禁用态应被拦截' }),
    })
    expect(blockedCompact.status).toBe(409)

    await updateWorkspaceControl(runtime, adminCookie, { enabled: true })
    const recoveredCompact = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/compact`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ instructions: '恢复后应正常压缩' }),
    })
    expect(recoveredCompact.status).toBe(200)

    // 2. BYOK patient consultation turn recovery
    const startedCase = await startConsultationCase(runtime, demoPassword, origin)
    const byokHeaders = {
      [LLM_RUNTIME_HEADERS.mode]: 'live',
      [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
      [LLM_RUNTIME_HEADERS.baseUrl]: stub.baseUrl,
      [LLM_RUNTIME_HEADERS.modelId]: 'gpt-4.1-mini',
      [LLM_RUNTIME_HEADERS.apiKey]: 'sk-recovery-consult-key',
    }
    await updateWorkspaceControl(runtime, adminCookie, { enabled: false })
    const blockedConsult = await runtime.app.request(
      `/api/his/v1/encounters/${startedCase.encounterId}/actions/ask-consultation-question`,
      {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
          ...byokHeaders,
        },
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${startedCase.encounterId}`]: startedCase.encounterVersion,
            [`Task/${startedCase.doctorTaskId}`]: '1',
          },
          input: { expectedConsultationVersion: 2, message: '禁用态提问' },
        }),
      },
    )
    expect(blockedConsult.status).toBe(409)
    expect(((await blockedConsult.json()) as { error: { code: string } }).error.code).toBe('MODEL_CONTROL_BLOCKED')

    await updateWorkspaceControl(runtime, adminCookie, { enabled: true })
    const recoveredConsult = await runtime.app.request(
      `/api/his/v1/encounters/${startedCase.encounterId}/actions/retry-consultation-reply`,
      {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
          ...byokHeaders,
        },
        body: JSON.stringify({
          expectedVersions: {},
          input: { expectedConsultationVersion: 3 },
        }),
      },
    )
    expect(recoveredConsult.status).toBe(200)
    retryConsultationReplyResponseSchema.parse(await recoveredConsult.json())
  })

  it('rejects unverified or overlong client caseId/encounterId on standalone side-chat without polluting ModelUsageService', async () => {
    const runtime = await setupRuntime()
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')

    const missingCaseRes = await runtime.app.request('/api/agents/side-question', {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({
        caseId: 'case-nonexistent-999',
        question: '伪造病例 ID 不应写入账本',
      }),
    })
    expect(missingCaseRes.status).toBe(403)
    expect(((await missingCaseRes.json()) as { error: { code: string } }).error.code).toBe('ROLE_NOT_ALLOWED')

    const overlongCaseRes = await runtime.app.request('/api/agents/side-question', {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({
        caseId: 'c'.repeat(300),
        encounterId: 'e'.repeat(300),
        question: '超长 ID 必须提前拦截而非返回 409',
      }),
    })
    expect(overlongCaseRes.status).toBe(403)
    expect(((await overlongCaseRes.json()) as { error: { code: string } }).error.code).toBe('ROLE_NOT_ALLOWED')

    const list = modelUsageListSchema.parse(await (await runtime.app.request('/api/model-usage/requests?limit=10', {
      headers: { cookie: adminCookie },
    })).json())
    expect(list.items).toHaveLength(0)
  })

  it('blocks pi-durable automatic retries when automaticRetries is false and settles HTTP 500 & aborted streams with zero reserved quota', async () => {
    let serverHits = 0
    let pendingAbortReject: (() => void) | undefined
    const modeRef: { mode: 'http-500' | 'hang' } = { mode: 'http-500' }
    const flakyServer = createServer((req, res) => {
      serverHits += 1
      if (modeRef.mode === 'http-500') {
        res.statusCode = 500
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ error: { message: 'Temporary 500 server_busy upstream error' } }))
        return
      }
      // Hang until client aborts
      res.statusCode = 200
      res.setHeader('content-type', 'text/event-stream; charset=utf-8')
      res.flushHeaders()
      const onClose = () => {
        pendingAbortReject?.()
      }
      req.on('close', onClose)
    })
    await new Promise<void>(resolve => flakyServer.listen(0, '127.0.0.1', () => resolve()))
    dispose.push(() => new Promise<void>(resolve => flakyServer.close(() => resolve())))
    const addr = flakyServer.address()
    if (addr === null || typeof addr === 'string') throw new Error('Expected TCP port')
    const { baseUrl, restore } = routeSyntheticOpenAiEndpoint(addr.port)
    dispose.push(restore)

    const runtime = await setupRuntime()
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')

    await updateWorkspaceControl(runtime, adminCookie, { enabled: true, automaticRetries: false })

    const byokHeaders = {
      [LLM_RUNTIME_HEADERS.mode]: 'live',
      [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
      [LLM_RUNTIME_HEADERS.baseUrl]: baseUrl,
      [LLM_RUNTIME_HEADERS.modelId]: 'gpt-4.1-mini',
      [LLM_RUNTIME_HEADERS.apiKey]: 'sk-retry-policy-test-key',
    }

    // 1. Upstream HTTP 500 triggers pi-durable automatic retry -> attempt 2 MUST be blocked with MODEL_RETRY_DISABLED
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title: '自动重试熔断与失败结算验证' }),
    })).json())
    const sendRes = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        ...byokHeaders,
      },
      body: JSON.stringify({ content: '测试上游 500 与禁用自动重试' }),
    })
    expect(sendRes.status).toBe(202)
    const settled = await waitForSessionIdle(runtime, doctorCookie, created.session.sessionId, 15_000)
    expect(settled.session.status).toBe('error')
    expect(serverHits).toBe(1)

    const after500List = modelUsageListSchema.parse(await (await runtime.app.request('/api/model-usage/requests?limit=10', {
      headers: { cookie: adminCookie },
    })).json())
    expect(after500List.items).toHaveLength(1)
    expect(after500List.items[0]?.status).toBe('failed')
    expect(after500List.items[0]?.kind).toBe('initial')

    const after500Control = modelUsageControlSchema.parse(await (await runtime.app.request('/api/model-usage/control', {
      headers: { cookie: adminCookie },
    })).json())
    expect(after500Control.workspace.reserved).toBe(0)
    expect(after500Control.workspace.tokensReserved).toBe(0)
    expect(after500Control.lastRejection?.code).toBe('MODEL_RETRY_DISABLED')

    const after500Overview = modelUsageOverviewSchema.parse(await (await runtime.app.request('/api/model-usage/overview', {
      headers: { cookie: adminCookie },
    })).json())
    expect(after500Overview.totals.inFlight).toBe(0)

    // 2. Aborted live stream settles as `cancelled` with zero reserved quota
    modeRef.mode = 'hang'
    const abortController = new AbortController()
    const abortClosed = new Promise<void>(resolve => { pendingAbortReject = resolve })
    const abortReqPromise = Promise.resolve(runtime.app.request('/api/agents/side-question', {
      method: 'POST',
      headers: {
        cookie: doctorCookie,
        origin,
        'content-type': 'application/json',
        ...byokHeaders,
      },
      body: JSON.stringify({ question: '测试请求中途取消结算' }),
      signal: abortController.signal,
    })).catch(() => null)
    // Wait until the stub server received request #2, then abort
    const waitStart = Date.now()
    while (serverHits < 2 && Date.now() - waitStart < 5_000) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(serverHits).toBe(2)
    abortController.abort()
    await Promise.all([abortReqPromise, abortClosed])
    // Give settlement microtask a moment to flush
    await new Promise(resolve => setTimeout(resolve, 100))

    const afterAbortList = modelUsageListSchema.parse(await (await runtime.app.request('/api/model-usage/requests?limit=10', {
      headers: { cookie: adminCookie },
    })).json())
    const cancelledRecord = afterAbortList.items.find(item => item.feature === 'clinician_assistant_side_chat')
    expect(cancelledRecord?.status).toBe('cancelled')

    const afterAbortOverview = modelUsageOverviewSchema.parse(await (await runtime.app.request('/api/model-usage/overview', {
      headers: { cookie: adminCookie },
    })).json())
    expect(afterAbortOverview.totals.inFlight).toBe(0)
    expect(afterAbortOverview.totals.reservedTokens).toBe(0)
    expect(afterAbortOverview.totals.reservedCny).toBe(0)
  })

  it('blocks BYOK Patient Agent automatic retries with MODEL_RETRY_DISABLED when automaticRetries is false', async () => {
    let serverHits = 0
    const flakyPatientServer = createServer((_req, res) => {
      serverHits += 1
      res.statusCode = 500
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ error: { message: 'Temporary 500 server_busy upstream error' } }))
    })
    await new Promise<void>(resolve => flakyPatientServer.listen(0, '127.0.0.1', () => resolve()))
    dispose.push(() => new Promise<void>(resolve => flakyPatientServer.close(() => resolve())))
    const addr = flakyPatientServer.address()
    if (addr === null || typeof addr === 'string') throw new Error('Expected TCP port')
    const { baseUrl, restore } = routeSyntheticOpenAiEndpoint(addr.port)
    dispose.push(restore)

    const runtime = await setupRuntime({
      syntheaProvider: new StubSyntheaProvider(),
      patientPersonaModel: 'synthetic-persona',
      chatCompletionsProvider: {
        completeJson: async () => ({ content: JSON.stringify(persona), model: 'synthetic-persona' }),
      },
    })
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const startedCase = await startConsultationCase(runtime, demoPassword, origin)

    await updateWorkspaceControl(runtime, adminCookie, { enabled: true, automaticRetries: false })

    const consultRes = await runtime.app.request(
      `/api/his/v1/encounters/${startedCase.encounterId}/actions/ask-consultation-question`,
      {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
          [LLM_RUNTIME_HEADERS.mode]: 'live',
          [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
          [LLM_RUNTIME_HEADERS.baseUrl]: baseUrl,
          [LLM_RUNTIME_HEADERS.modelId]: 'gpt-4.1-mini',
          [LLM_RUNTIME_HEADERS.apiKey]: 'sk-patient-retry-policy-key',
        },
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${startedCase.encounterId}`]: startedCase.encounterVersion,
            [`Task/${startedCase.doctorTaskId}`]: '1',
          },
          input: {
            expectedConsultationVersion: 2,
            message: '请问症状是从什么时候开始的？',
          },
        }),
      },
    )
    expect(consultRes.status).toBe(409)
    expect(((await consultRes.json()) as { error: { code: string } }).error.code).toBe('MODEL_CONTROL_BLOCKED')
    // Attempt 1 failed with HTTP 500; attempt 2 was blocked before reaching upstream!
    expect(serverHits).toBe(1)

    const list = modelUsageListSchema.parse(await (await runtime.app.request('/api/model-usage/requests?limit=20', {
      headers: { cookie: adminCookie },
    })).json())
    const patientAttempts = list.items.filter(item => item.feature === 'patient_dialogue_reply')
    expect(patientAttempts).toHaveLength(1)
    expect(patientAttempts[0]?.status).toBe('failed')
    expect(patientAttempts[0]?.kind).toBe('initial')

    const control = modelUsageControlSchema.parse(await (await runtime.app.request('/api/model-usage/control', {
      headers: { cookie: adminCookie },
    })).json())
    expect(control.workspace.reserved).toBe(0)
    expect(control.workspace.tokensReserved).toBe(0)
    expect(control.lastRejection?.code).toBe('MODEL_RETRY_DISABLED')
  })
})
