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
import { sendConsultationMessageResponseSchema } from '@clinmesh/contracts/his'
import {
  modelUsageControlSchema,
  modelUsageListSchema,
  modelUsageOverviewSchema,
} from '@clinmesh/contracts/model-usage'
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai'
import { afterEach, describe, expect, it } from 'vitest'
import type { CustomMockResponder } from '../src/infrastructure/agents/byok-provider-resolver.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import { persona, signIn, startConsultationCase, StubSyntheaProvider } from './fixtures/consultation.ts'

const origin = 'http://localhost'
const demoPassword = 'Synthetic-Demo-Password-2026!'
const dispose: Array<() => Promise<void>> = []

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
        model,
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
      })}\n\n`)
      res.write(`data: ${JSON.stringify({
        id: `chatcmpl_${hits.length}`,
        object: 'chat.completion.chunk',
        created: 1_700_000_000,
        model,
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
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    hits,
  }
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
      llmAllowPrivateHosts: ['127.0.0.1'],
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
      llmAllowPrivateHosts: ['127.0.0.1'],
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
})
