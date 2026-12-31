import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import jpeg from 'jpeg-js'
import { describe, expect, it, type TestContext } from 'vitest'
import WebSocket from 'ws'
import {
  documentReceiptSchema,
  documentRecognitionResponseSchema,
  previsitTrialIssueResponseSchema,
} from '@clinmesh/contracts/patient-channel'
import { scenarioStateSchema } from '@clinmesh/contracts/his'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import {
  previsitMonitorSessionDetailSchema,
  previsitServiceModelsResponseSchema,
} from '@clinmesh/contracts/previsit-monitor'
import { previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import { voiceSttServerMessageSchema, type VoiceSttServerMessage } from '@clinmesh/contracts/voice'
import { readServerConfig } from '../src/config.ts'
import { KERNEL_MODEL_EXECUTION_PORT } from '../src/kernel/index.ts'
import { bindCustomPrevisitPatient, createPrevisitMultiStepRuntimeProvider } from '../src/infrastructure/ai/previsit-multistep-model.ts'
import {
  createPrevisitVisionRecognizer,
  parseAndMapVisionReply,
} from '../src/infrastructure/ai/previsit-vision-recognizer.ts'
import { startServer } from '../src/server.ts'
import { commandHeaders, createRegisteredCase, createTriagedCase, signIn } from './fixtures/outpatient-workflow-http-helpers.ts'
import { syntheticGuidelinePdf } from './fixtures/synthetic-guideline-pdf.ts'
import { FAST_TEST_PASSWORD_HASHER, createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const ORIGIN = 'http://localhost'
const PASSWORD = 'Synthetic-Wiring-Password-2026!'

function makeSyntheticJpeg(seed = 1): Buffer {
  const data = Buffer.alloc(64)
  for (let i = 0; i < 64; i += 4) {
    data[i] = (seed * 41 + i * 7) & 255
    data[i + 1] = (seed * 59 + i * 11) & 255
    data[i + 2] = (seed * 97 + i * 17) & 255
    data[i + 3] = 255
  }
  return Buffer.from(jpeg.encode({ data, width: 4, height: 4 }, 90).data)
}

function createBaseOptions(context: TestContext, prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  context.onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return {
    databasePath: join(root, 'wiring.sqlite'),
    migrationMode: 'apply' as const,
    demoPassword: PASSWORD,
    passwordHasher: FAST_TEST_PASSWORD_HASHER,
    authBaseUrl: ORIGIN,
    trustedOrigins: [ORIGIN],
    authSecret: 'synthetic-wiring-auth-secret-at-least-32-chars',
    cursorSecret: 'synthetic-wiring-cursor-secret-at-least-32-chars',
    dataGovernance: { runtimeDataDir: root, syncOnBoot: false },
    skipStartupExamVerification: true,
    trialEntryEnabled: true,
  }
}

function sseResponse(events: readonly unknown[]): Response {
  const payload = [
    ...events.map(event => `data: ${JSON.stringify(event)}\n\n`),
    'data: [DONE]\n\n',
  ].join('')
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

describe('预问诊四项核心运行态接线', () => {
  it('CLINMESH_PREVISIT_TRIAL_ENTRY 在 sandbox 默认开启、在 live 默认关闭并允许显式覆盖', () => {
    const baseEnv = {
      CLINMESH_DATABASE_PATH: '/tmp/synthetic-previsit-config.sqlite',
      CLINMESH_AUTH_SECRET: 'synthetic-config-auth-secret-at-least-32-chars',
      CLINMESH_CURSOR_SECRET: 'synthetic-config-cursor-secret-at-least-32-chars',
    }
    const sandboxDefault = readServerConfig({ ...baseEnv, CLINMESH_DEMO_PASSWORD: PASSWORD }, '/isolated-config-dir', { worldMode: 'sandbox' })
    expect(sandboxDefault.previsitTrialEntry).toBe(true)

    const sandboxOff = readServerConfig(
      { ...baseEnv, CLINMESH_DEMO_PASSWORD: PASSWORD, CLINMESH_PREVISIT_TRIAL_ENTRY: 'false' },
      '/isolated-config-dir',
      { worldMode: 'sandbox' },
    )
    expect(sandboxOff.previsitTrialEntry).toBe(false)

    const liveDefault = readServerConfig(baseEnv, '/isolated-config-dir', { worldMode: 'live' })
    expect(liveDefault.previsitTrialEntry).toBe(false)

    const liveOn = readServerConfig(
      { ...baseEnv, CLINMESH_PREVISIT_TRIAL_ENTRY: 'true' },
      '/isolated-config-dir',
      { worldMode: 'live' },
    )
    expect(liveOn.previsitTrialEntry).toBe(true)
  })

  it('患者补答继承问诊模型，切换预问诊独立配置后下一轮使用新模型', async context => {
    const runtime = await createTestClinMeshRuntime({
      ...createBaseOptions(context, 'cm-wiring-patient-'),
      ai: {
        apiKey: 'synthetic-only', baseUrl: 'https://example.invalid/v1', consultationModel: 'glm-5.3-flash',
        briefModel: 'other-brief', investigationModel: 'other-investigation', maxResponseBytes: 1048576, timeoutMs: 5000,
      },
    })
    context.onTestFinished(() => runtime.close())
    const admin = await signIn(runtime, 'admin@demo.clinmesh.local', PASSWORD)
    const scenario = await runtime.app.request('/api/sim/v1/scenario-runs/current', { headers: { cookie: admin } })
    const { workspaceId } = scenarioStateSchema.parse(await scenario.json())
    const port = runtime.moduleHost.ports.resolve(KERNEL_MODEL_EXECUTION_PORT)
    const first = port.bindPrevisitPatient?.(workspaceId)
    expect(first?.model).toBe('glm-5.3-flash')
    const response = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT', headers: commandHeaders(admin),
      body: JSON.stringify({ services: { intake: { mode: 'custom', provider: 'mock', modelId: 'mock-intake-v1' } } }),
    })
    expect(response.status).toBe(200)
    expect(port.bindPrevisitPatient?.(workspaceId)?.model).toBe('mock-intake-v1')
    expect(first?.model).toBe('glm-5.3-flash')
  })

  it('独立配置的补答和核验使用同一端点和模型，计入患者额度', async () => {
    const statuses: string[] = []
    const attempts: unknown[] = []
    const requests: unknown[] = []
    const patient = bindCustomPrevisitPatient({
      mode: 'live', provider: 'openai-compatible', modelId: 'glm-5.3-flash',
      baseUrl: 'https://example.invalid/v1', apiKey: 'synthetic-only',
      timeoutMs: 5000, maxResponseBytes: 1048576, isServerDefault: false,
    }, {
      usage: {
        run: async (_, signal, fn) => fn(signal!),
        begin: input => String(attempts.push(input)),
        settle: (_, outcome) => { statuses.push(outcome.status) },
      },
      fetchImpl: async (url, init) => {
        requests.push({ url: String(url), model: JSON.parse(String(init?.body)).model })
        const content = requests.length === 1 ? '{"reply":"不清楚","done":true}' : '{"verdict":"supported"}'
        return sseResponse([{
          id: 'synthetic', model: 'glm-5.3-flash',
          choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }],
        }])
      },
    })
    const execute = (phase: 'answer' | 'review') => patient.execute({
      phase, systemPrompt: 'synthetic', userPayload: {}, jsonSchema: { type: 'object' },
      signal: AbortSignal.timeout(5000), validate: value => !!value && typeof value === 'object' && (phase === 'answer' ? 'reply' : 'verdict') in value,
      usageContext: {
        workspaceId: 'workspace-demo', epoch: 'epoch-1', actorId: 'system:patient-channel',
        taskId: 'synthetic', stage: 'previsit', trigger: 'automatic', sources: [],
      },
    })
    for (const phase of ['answer', 'review'] as const) {
      const content = await execute(phase)
      expect(JSON.parse(content)).toEqual(phase === 'answer' ? { reply: '不清楚', done: true } : { verdict: 'supported' })
    }
    expect(requests).toEqual(Array(2).fill({ url: 'https://example.invalid/v1/chat/completions', model: 'glm-5.3-flash' }))
    expect(attempts).toMatchObject(Array(2).fill({ feature: 'previsit_patient', model: 'glm-5.3-flash' }))
    // 第三次仍返回核验结果，不能把它当作有效补答。
    await expect(execute('answer')).rejects.toThrow('预问诊患者模型未返回有效结果')
    expect(statuses).toEqual(['succeeded', 'succeeded', 'failed'])
  })

  it('未注入测试桩时默认装配多步适配器，切换 intake=mock 即可真实走 multi-step 并写入监控 Trace', async context => {
    const runtime = await createTestClinMeshRuntime(createBaseOptions(context, 'cm-wiring-intake-'))
    context.onTestFinished(() => runtime.close())

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', PASSWORD)

    const initialModelsRes = await runtime.app.request('/api/his/v1/previsit/service-models', {
      headers: commandHeaders(adminCookie),
    })
    expect(initialModelsRes.status).toBe(200)
    const initialModels = previsitServiceModelsResponseSchema.parse(await initialModelsRes.json())
    // 默认真实运行时适配器不应在无服务端默认配置时误报 inherited-mock
    expect(initialModels.effective.intake.effectiveSource).toBe('unconfigured')

    const updateRes = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: commandHeaders(adminCookie),
      body: JSON.stringify({
        services: {
          intake: { mode: 'custom', provider: 'mock', modelId: 'mock-intake-v1' },
        },
      }),
    })
    expect(updateRes.status, await updateRes.clone().text()).toBe(200)

    const trialRes = await runtime.app.request('/api/patient-channel/previsit/trial', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'cardiology' }),
    })
    expect(trialRes.status).toBe(200)
    const { sessionId } = previsitTrialIssueResponseSchema.parse(await trialRes.json())
    const cookie = trialRes.headers.get('set-cookie')!.split(';')[0]!
    const pageId = trialRes.headers.get('x-patient-page') ?? sessionId

    const openRes = await runtime.app.request('/api/patient-channel/previsit/task', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie,
        'content-type': 'application/json',
        'x-patient-page': pageId,
        'idempotency-key': `open-${randomUUID()}`,
      },
      body: JSON.stringify({ action: 'open', revision: 0 }),
    })
    expect(openRes.status, await openRes.clone().text()).toBe(200)
    const taskAfterOpen = previsitTaskViewSchema.parse(await openRes.json())
    expect(taskAfterOpen.opened).toBe(true)
    expect(taskAfterOpen.opening?.reply).toContain('我是预问诊助手')
    expect(taskAfterOpen.opening?.mode).toBe('model')

    const msgRes = await runtime.app.request('/api/patient-channel/previsit/task', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie,
        'content-type': 'application/json',
        'x-patient-page': pageId,
        'idempotency-key': `msg-${randomUUID()}`,
      },
      body: JSON.stringify({ action: 'message', revision: taskAfterOpen.revision, text: '我这两天有点胸闷' }),
    })
    expect(msgRes.status, await msgRes.clone().text()).toBe(200)
    const taskView = previsitTaskViewSchema.parse(await msgRes.json())
    expect(taskView.turns.at(-1)?.mode).toBe('model')
    expect(taskView.turns.at(-1)?.widget?.kind).toBe('single_choice')
    expect(taskView.turns.at(-1)?.reply).toContain('持续多长时间')

    const detailRes = await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${encodeURIComponent(sessionId)}`, {
      headers: commandHeaders(adminCookie),
    })
    expect(detailRes.status).toBe(200)
    const detail = previsitMonitorSessionDetailSchema.parse(await detailRes.json())
    expect(detail.session.hasTrace).toBe(true)
    expect(detail.turns.at(-1)?.provider).toBe('mock')
    expect(detail.turns.at(-1)?.model).toBe('mock-intake-v1')
  })

  it('runtime 默认挂载视觉识别适配器：vision=mock 可识别 JPEG、PDF 保持未识别且撤回后不回写', async context => {
    const runtime = await createTestClinMeshRuntime(createBaseOptions(context, 'cm-wiring-vision-'))
    context.onTestFinished(() => runtime.close())

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', PASSWORD)
    const { registration, registrarCookie } = await createRegisteredCase(runtime, PASSWORD)

    const issue = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST',
      headers: commandHeaders(registrarCookie),
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: registration.registrationId } }),
    })
    expect(issue.status).toBe(200)
    const { entryToken } = issueEntryResponseSchema.parse(await issue.json())
    const exchange = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ entryToken }),
    })
    const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!
    const pageId = exchange.headers.get('x-patient-page')!

    const updateVision = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: commandHeaders(adminCookie),
      body: JSON.stringify({
        services: {
          vision: { mode: 'custom', provider: 'mock', modelId: 'mock-vision-v1' },
        },
      }),
    })
    expect(updateVision.status).toBe(200)

    const uploadJpeg = async (seed: number) => {
      const bytes = makeSyntheticJpeg(seed)
      const res = await runtime.app.request('/api/patient-channel/documents', {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          cookie,
          'content-type': 'image/jpeg',
          'x-patient-page': pageId,
          'idempotency-key': randomUUID(),
          'x-document-institution': encodeURIComponent('模拟外院'),
          'x-document-date': '2026-12-20',
        },
        body: new Uint8Array(bytes),
      })
      expect(res.status, await res.clone().text()).toBe(200)
      return documentReceiptSchema.parse(await res.json())
    }

    const receipt = await uploadJpeg(7)
    const recRes = await runtime.app.request(`/api/patient-channel/documents/${receipt.documentId}/recognize`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json', 'x-patient-page': pageId },
      body: JSON.stringify({}),
    })
    expect(recRes.status, await recRes.clone().text()).toBe(200)
    const rec = documentRecognitionResponseSchema.parse(await recRes.json())
    expect(rec.status).toBe('recognized')
    if (rec.status === 'recognized') {
      expect(rec.recognition.category).toBe('report')
      expect(rec.recognition.reportItems?.[0]?.name).toBe('白细胞计数')
    }

    // 撤回后再识别返回 409 withdrawn，不回写识别摘要
    const withdrawRes = await runtime.app.request(`/api/patient-channel/documents/${receipt.documentId}/withdraw`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'x-patient-page': pageId },
    })
    expect(withdrawRes.status, await withdrawRes.clone().text()).toBe(200)
    const afterWithdrawRec = await runtime.app.request(`/api/patient-channel/documents/${receipt.documentId}/recognize`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json', 'x-patient-page': pageId },
      body: JSON.stringify({ force: true }),
    })
    expect(afterWithdrawRec.status).toBe(409)
    expect(documentRecognitionResponseSchema.parse(await afterWithdrawRec.json()).status).toBe('withdrawn')

    // PDF 保持 unrecognized 且不抛错
    const pdfUpload = await runtime.app.request('/api/patient-channel/documents', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie,
        'content-type': 'application/pdf',
        'x-patient-page': pageId,
        'idempotency-key': randomUUID(),
        'x-document-institution': encodeURIComponent('模拟外院'),
        'x-document-date': '2026-12-20',
      },
      body: new Uint8Array(syntheticGuidelinePdf([['Synthetic note']])),
    })
    expect(pdfUpload.status).toBe(200)
    const pdfReceipt = documentReceiptSchema.parse(await pdfUpload.json())
    const pdfRecRes = await runtime.app.request(`/api/patient-channel/documents/${pdfReceipt.documentId}/recognize`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json', 'x-patient-page': pageId },
      body: JSON.stringify({}),
    })
    expect(pdfRecRes.status).toBe(200)
    expect(documentRecognitionResponseSchema.parse(await pdfRecRes.json()).status).toBe('unrecognized')
  })

  it('患者端语音路由实时消费工作区 stt / tts 自定义 mock 配置', async context => {
    const runtime = await createTestClinMeshRuntime(createBaseOptions(context, 'cm-wiring-voice-'))
    const server = startServer({ app: runtime.app, hostname: '127.0.0.1', port: 0, identity: runtime.identity, voice: runtime.voice })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const { port } = server.address() as AddressInfo
    context.onTestFinished(async () => {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await runtime.close()
    })

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', PASSWORD)
    const trialRes = await runtime.app.request('/api/patient-channel/previsit/trial', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'ent' }),
    })
    expect(trialRes.status).toBe(200)
    const { sessionId } = previsitTrialIssueResponseSchema.parse(await trialRes.json())
    const cookie = trialRes.headers.get('set-cookie')!.split(';')[0]!
    const pageId = trialRes.headers.get('x-patient-page') ?? sessionId

    const beforeRes = await runtime.app.request('/api/patient-channel/previsit/voice', {
      headers: { cookie, 'x-patient-page': pageId },
    })
    expect(beforeRes.status).toBe(200)
    expect(await beforeRes.json()).toMatchObject({ sttAvailable: false, ttsAvailable: false })

    const updateVoice = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: commandHeaders(adminCookie),
      body: JSON.stringify({
        services: {
          stt: { mode: 'custom', provider: 'mock', modelId: 'mock-stt-v1' },
          tts: { mode: 'custom', provider: 'mock', modelId: 'mock-tts-v1' },
        },
      }),
    })
    expect(updateVoice.status).toBe(200)

    const afterRes = await runtime.app.request('/api/patient-channel/previsit/voice', {
      headers: { cookie, 'x-patient-page': pageId },
    })
    expect(afterRes.status).toBe(200)
    expect(await afterRes.json()).toMatchObject({ available: true, sttAvailable: true, ttsAvailable: true })

    const ttsRes = await runtime.app.request('/api/patient-channel/previsit/voice/tts', {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json', 'x-patient-page': pageId },
      body: JSON.stringify({ text: '请问今天哪里不舒服？' }),
    })
    expect(ttsRes.status).toBe(200)
    expect(ttsRes.headers.get('content-type')).toBe('audio/wav')
    expect(ttsRes.headers.get('x-clinmesh-voice')).toBe('mock')
    const wav = Buffer.from(await ttsRes.arrayBuffer())
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE')

    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/patient-channel/previsit/voice/stt`, ['cm-previsit-v1', pageId], {
      headers: { origin: ORIGIN, cookie },
    })
    const received: VoiceSttServerMessage[] = []
    await new Promise<void>((resolve, reject) => {
      ws.once('error', reject)
      ws.on('message', data => {
        const msg = voiceSttServerMessageSchema.parse(JSON.parse(String(data)))
        received.push(msg)
        if (msg.type === 'ready') ws.send(JSON.stringify({ type: 'stop' }))
        if (msg.type === 'final') {
          ws.close()
          resolve()
        }
      })
      ws.once('open', () => {
        ws.send(JSON.stringify({ type: 'start', mode: 'hold' }))
      })
    })
    expect(received.map(item => item.type)).toEqual(['ready', 'final'])
  })

  it('live 适配器通过 pi-ai 正确处理 OpenAI 兼容工具调用流、文本预览与视觉 JSON 摘录并计账', async () => {
    const attempts: Array<{ begun: unknown; settled: unknown }> = []
    const usageRecorder = {
      run: async <T>(_ws: string, signal: AbortSignal | undefined, fn: (s: AbortSignal) => Promise<T>) =>
        fn(signal ?? AbortSignal.timeout(5_000)),
      begin: (input: unknown) => {
        attempts.push({ begun: input, settled: undefined })
        return `attempt-${attempts.length}`
      },
      settle: (_id: string, outcome: unknown) => {
        attempts[attempts.length - 1]!.settled = outcome
      },
    }

    const requestBodies: Array<Record<string, unknown>> = []
    let callIdx = 0
    const provider = createPrevisitMultiStepRuntimeProvider({
      resolveTarget: () => ({
        mode: 'live',
        provider: 'openai-compatible',
        modelId: 'glm-5.3-flash',
        baseUrl: 'https://example.invalid/v1',
        apiKey: 'sk-synthetic-not-real',
        timeoutMs: 10_000,
        maxResponseBytes: 1_048_576,
        isServerDefault: true,
      }),
      usage: usageRecorder,
      fetchImpl: async (_url, init) => {
        requestBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        callIdx += 1
        if (callIdx === 1) {
          return sseResponse([
            {
              id: 'chatcmpl-1',
              model: 'glm-5.3-flash',
              choices: [{
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [{
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'ask_timeline', arguments: '{"topic":"onset"}' },
                  }],
                },
                finish_reason: 'tool_calls',
              }],
              usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
            },
          ])
        }
        return sseResponse([
          {
            id: 'chatcmpl-2',
            model: 'glm-5.3-flash',
            choices: [{ index: 0, delta: { role: 'assistant', content: '请问胸闷' }, finish_reason: null }],
          },
          {
            id: 'chatcmpl-2',
            model: 'glm-5.3-flash',
            choices: [{ index: 0, delta: { content: '多久了？' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 80, completion_tokens: 10, total_tokens: 90 },
          },
        ])
      },
    })

    const step1 = await provider.runStep({
      stepIndex: 1,
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      sessionId: 'sess-1',
      requestId: 'req-1',
      instructions: 'system',
      messages: [{ role: 'user', content: '我胸闷' }],
      tools: [{ name: 'ask_timeline', description: '询问起病时间', parameters: { type: 'object', properties: { topic: { type: 'string' } }, required: ['topic'] }, terminal: true }],
      signal: AbortSignal.timeout(5_000),
    })
    expect(step1.stopReason).toBe('toolUse')
    expect(step1.model).toBe('glm-5.3-flash')
    expect(step1.toolCalls).toMatchObject([{ id: 'call_1', name: 'ask_timeline', arguments: { topic: 'onset' } }])
    expect(requestBodies[0]?.model).toBe('glm-5.3-flash')
    expect(requestBodies[0]?.thinking).toEqual({ type: 'disabled' })

    const deltas: string[] = []
    const step2 = await provider.runStep({
      stepIndex: 2,
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      sessionId: 'sess-1',
      requestId: 'req-1',
      instructions: 'system',
      messages: [
        { role: 'user', content: '我胸闷' },
        { role: 'assistant', text: '', toolCalls: step1.toolCalls },
        { role: 'toolResult', toolCallId: 'call_1', toolName: 'ask_timeline', isError: false, content: '{"ok":true}' },
      ],
      tools: [],
      signal: AbortSignal.timeout(5_000),
      onTextDelta: delta => deltas.push(delta),
    })
    expect(step2.stopReason).toBe('stop')
    expect(step2.text).toBe('请问胸闷多久了？')
    expect(deltas.join('')).toBe('请问胸闷多久了？')

    const vision = createPrevisitVisionRecognizer({
      resolveTarget: () => ({
        mode: 'live',
        provider: 'openai-compatible',
        modelId: 'glm-5.3-flash',
        baseUrl: 'https://example.invalid/v1',
        apiKey: 'sk-synthetic-not-real',
        timeoutMs: 10_000,
        maxResponseBytes: 1_048_576,
        isServerDefault: true,
      }),
      usage: usageRecorder,
      fetchImpl: async () => sseResponse([
        {
          id: 'chatcmpl-v1',
          model: 'glm-5.3-flash',
          choices: [{
            index: 0,
            delta: {
              role: 'assistant',
              content: '```json\n{"kind":"lab","name":"血常规","source":"市一院","date":"2026-12-20","items":[{"name":"血红蛋白","value":"109","unit":"g/L","reference":"115-150","flag":"L"}]}\n```',
            },
            finish_reason: 'stop',
          }],
        },
      ]),
    })
    const recognized = await vision({
      documentId: randomUUID(),
      digest: 'a'.repeat(64),
      mediaType: 'image/jpeg',
      size: 128,
      uploadedAt: '2026-12-20T08:00:00.000Z',
      force: false,
      workspaceId: 'workspace-demo',
      bytes: makeSyntheticJpeg(3),
    })
    expect(recognized?.category).toBe('report')
    expect(recognized?.reportKind).toBe('lab')
    expect(recognized?.reportItems?.[0]).toMatchObject({ name: '血红蛋白', value: '109', status: 'low' })
    expect(attempts).toHaveLength(3)
  })

  it('识图容错清洗：兼容 null/空串、数字值、非标准日期、常见异常标记、超 32 项截断与仅摘要检查单', () => {
    // 1) 生化大单：null/空串、数字值、中文日期、非常规 flag、40 项超上限、超 64 字值
    const manyItems = Array.from({ length: 40 }, (_, i) => ({
      name: `项目${i + 1}`,
      value: i === 0 ? 6.8 : i === 1 ? '这是一段非常长的检查指标描述文字用来验证超过六十四字符时不会整张作废而是温和截断并保留有效内容信息' : `${i + 10}`,
      unit: i === 0 ? null : i === 1 ? '' : 'mmol/L',
      reference: i === 0 ? '' : null,
      flag: i === 0 ? '↑H' : i === 1 ? '阳性' : i === 2 ? '阴性' : i === 3 ? 'LL' : i === 4 ? '未知自定义标记' : null,
    }))
    const lab = parseAndMapVisionReply(
      `<think>推理</think>\`\`\`json\n${JSON.stringify({
        kind: 'LAB',
        name: '生化全套',
        source: null,
        date: '2026年12月5日 14:30',
        summary: '',
        items: manyItems,
      })}\n\`\`\``,
      '2026-12-24',
    )
    expect(lab).toBeDefined()
    expect(lab?.date).toBe('2026-12-05')
    expect(lab?.source).toBe('外院报告')
    expect(lab?.reportItems).toHaveLength(32)
    expect(lab?.reportItems?.[0]).toMatchObject({ name: '项目1', value: '6.8', flag: '偏高', status: 'high' })
    expect(lab?.reportItems?.[0]?.unit).toBeUndefined()
    expect(lab?.reportItems?.[1]?.value.length).toBeLessThanOrEqual(64)
    expect(lab?.reportItems?.[1]).toMatchObject({ flag: '异常', status: 'marked' })
    expect(lab?.reportItems?.[2]).toMatchObject({ flag: '正常', status: 'within' })
    expect(lab?.reportItems?.[3]).toMatchObject({ flag: '偏低', status: 'low' })
    expect(lab?.reportItems?.[4]?.flag).toBeUndefined()
    expect(lab?.summary).toContain('展示前 32 项')

    // 2) 文字型检查单：items 为空但有 summary，且日期格式无效时兜底到上传日期
    const exam = parseAndMapVisionReply(
      JSON.stringify({
        kind: 'exam',
        name: '心电图报告',
        source: '外院',
        date: '不详',
        summary: '窦性心律，ST-T 轻度改变，建议结合临床。',
        items: [],
      }),
      '2026-12-24',
    )
    expect(exam).toBeDefined()
    expect(exam?.date).toBe('2026-12-24')
    expect(exam?.reportKind).toBe('exam')
    expect(exam?.reportItems).toHaveLength(1)
    expect(exam?.reportItems?.[0]?.name).toBe('检查摘录')

    // 3) 药盒别名 + null 字段
    const med = parseAndMapVisionReply(
      JSON.stringify({
        kind: 'medication_box',
        name: null,
        source: '',
        date: '2026/12/1',
        medications: [{ name: '苯磺酸氨氯地平片', specification: '5mg*14片', manufacturer: null }],
      }),
      '2026-12-24',
    )
    expect(med?.category).toBe('medication-box')
    expect(med?.date).toBe('2026-12-01')
    expect(med?.medications?.[0]).toMatchObject({ name: '苯磺酸氨氯地平片', specification: '5mg*14片' })

    // 4) 无关/模糊或空内容仍拒绝
    expect(parseAndMapVisionReply('{"kind":"unknown","items":[]}', '2026-12-24')).toBeUndefined()
    expect(parseAndMapVisionReply('{"kind":"lab","items":[]}', '2026-12-24')).toBeUndefined()
  })

  it('继承系统默认时自动复用 ClinMesh「语音交互」已保存的百炼密钥，且独立配置密钥不串用', async context => {
    const dir = mkdtempSync(join(tmpdir(), 'clinmesh-previsit-voice-inherit-'))
    context.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const runtime = await createTestClinMeshRuntime({
      databasePath: join(dir, 'clinmesh.sqlite'),
      migrationMode: 'apply',
      demoPassword: PASSWORD,
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      authBaseUrl: ORIGIN,
      trustedOrigins: [ORIGIN],
      authSecret: 'synthetic-wiring-auth-secret-at-least-32-chars',
      cursorSecret: 'synthetic-wiring-cursor-secret-at-least-32-chars',
      credentialMasterKey: 'synthetic-master-key-for-voice-inherit-32chars',
      credentialsPath: join(dir, 'credentials.enc.json'),
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      skipStartupExamVerification: true,
      trialEntryEnabled: true,
    })
    context.onTestFinished(() => runtime.close())

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', PASSWORD)
    const trialRes = await runtime.app.request('/api/patient-channel/previsit/trial', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'ent' }),
    })
    expect(trialRes.status).toBe(200)
    const patientCookie = trialRes.headers.get('set-cookie')!.split(';')[0]!.trim()
    const pageId = trialRes.headers.get('x-patient-page')!

    // 1) 未配置任何语音密钥时，继承状态为 unconfigured 且患者端 stt/tts 均为 false
    const beforeModels = await runtime.app.request('/api/his/v1/previsit/service-models', {
      headers: { cookie: adminCookie },
    })
    expect(beforeModels.status).toBe(200)
    const beforeModelsJson = await beforeModels.json() as { effective: { stt: { available: boolean }; tts: { available: boolean } } }
    expect(beforeModelsJson.effective.stt.available).toBe(false)
    expect(beforeModelsJson.effective.tts.available).toBe(false)

    const beforePatient = await runtime.app.request('/api/patient-channel/previsit/voice', {
      headers: { cookie: patientCookie, 'x-patient-page': pageId },
    })
    expect(await beforePatient.json()).toMatchObject({ available: false, sttAvailable: false, ttsAvailable: false })

    // 2) 通过 ClinMesh 自身「语音交互」凭据接口保存百炼 Key（模拟管理员在下方卡片点击保存）
    const saveCred = await runtime.app.request('/api/settings/v1/credentials/voice', {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'sk-synthetic-shared-bailian-voice-key' }),
    })
    expect(saveCred.status, await saveCred.clone().text()).toBe(200)

    // 3) 预问诊四类服务模型与患者端语音能力自动复用该百炼 Key
    const afterModels = await runtime.app.request('/api/his/v1/previsit/service-models', {
      headers: { cookie: adminCookie },
    })
    expect(afterModels.status).toBe(200)
    const afterModelsJson = await afterModels.json() as {
      effective: {
        stt: { available: boolean; effectiveSource: string; effectiveProvider: string | null }
        tts: { available: boolean; effectiveSource: string; effectiveProvider: string | null }
      }
    }
    expect(afterModelsJson.effective.stt).toMatchObject({
      available: true,
      effectiveSource: 'inherited-voice-default',
      effectiveProvider: 'server',
    })
    expect(afterModelsJson.effective.tts).toMatchObject({
      available: true,
      effectiveSource: 'inherited-voice-default',
      effectiveProvider: 'server',
    })

    const afterPatient = await runtime.app.request('/api/patient-channel/previsit/voice', {
      headers: { cookie: patientCookie, 'x-patient-page': pageId },
    })
    expect(await afterPatient.json()).toMatchObject({ available: true, sttAvailable: true, ttsAvailable: true })

    // 4) 清除共享百炼 Key 后，即使单独给 stt 配了自定义 Key，tts 继承仍保持不可用（绝不串用）
    const delCred = await runtime.app.request('/api/settings/v1/credentials/voice', {
      method: 'DELETE',
      headers: { origin: ORIGIN, cookie: adminCookie },
    })
    expect(delCred.status).toBe(200)

    const customStt = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        services: {
          stt: { mode: 'custom', provider: 'bailian', modelId: 'paraformer-realtime-v2', apiKey: 'sk-custom-stt-only' },
        },
      }),
    })
    expect(customStt.status).toBe(200)

    const isolatedPatient = await runtime.app.request('/api/patient-channel/previsit/voice', {
      headers: { cookie: patientCookie, 'x-patient-page': pageId },
    })
    expect(await isolatedPatient.json()).toMatchObject({ available: true, sttAvailable: true, ttsAvailable: false })
  })

  it('体验模式（独立试诊）支持上传照片后调用 /recognize 识别、PDF 保持未识别、重复提示与撤回 409', async context => {
    const dir = mkdtempSync(join(tmpdir(), 'clinmesh-previsit-trial-vision-'))
    context.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const runtime = await createTestClinMeshRuntime({
      databasePath: join(dir, 'clinmesh.sqlite'),
      migrationMode: 'apply',
      demoPassword: PASSWORD,
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      authBaseUrl: ORIGIN,
      trustedOrigins: [ORIGIN],
      authSecret: 'synthetic-wiring-auth-secret-at-least-32-chars',
      cursorSecret: 'synthetic-wiring-cursor-secret-at-least-32-chars',
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      skipStartupExamVerification: true,
      trialEntryEnabled: true,
    })
    context.onTestFinished(() => runtime.close())

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', PASSWORD)
    const updateVision = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: commandHeaders(adminCookie),
      body: JSON.stringify({
        services: { vision: { mode: 'custom', provider: 'mock', modelId: 'mock-vision-v1' } },
      }),
    })
    expect(updateVision.status).toBe(200)

    const trialRes = await runtime.app.request('/api/patient-channel/previsit/trial', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'ent' }),
    })
    expect(trialRes.status).toBe(200)
    const cookie = trialRes.headers.get('set-cookie')!.split(';')[0]!.trim()
    const pageId = trialRes.headers.get('x-patient-page')!

    const jpegBytes = makeSyntheticJpeg(7)
    const uploadRes = await runtime.app.request('/api/patient-channel/documents', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie,
        'x-patient-page': pageId,
        'content-type': 'image/jpeg',
        'idempotency-key': randomUUID(),
      },
      body: new Uint8Array(jpegBytes),
    })
    expect(uploadRes.status).toBe(200)
    const doc1 = (await uploadRes.json()) as { documentId: string }

    const recRes = await runtime.app.request(`/api/patient-channel/documents/${doc1.documentId}/recognize`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'x-patient-page': pageId, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(recRes.status, await recRes.clone().text()).toBe(200)
    const recJson = await recRes.json() as { status: string; recognition?: { category?: string; name?: string } }
    expect(recJson.status).toBe('recognized')
    expect(recJson.recognition?.category).toBe('report')
    expect(recJson.recognition?.name).toBe('模拟化验单摘录')

    // 体验模式重新识别时若视觉服务不可用，必须保留此前成功的识别结果而不将其抹除
    const disableTrialVision = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: commandHeaders(adminCookie),
      body: JSON.stringify({ services: { vision: { mode: 'inherit' } } }),
    })
    expect(disableTrialVision.status).toBe(200)
    const trialRetryRes = await runtime.app.request(`/api/patient-channel/documents/${doc1.documentId}/recognize`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'x-patient-page': pageId, 'content-type': 'application/json' },
      body: JSON.stringify({ force: true }),
    })
    expect(trialRetryRes.status).toBe(200)
    expect(await trialRetryRes.json()).toMatchObject({
      status: 'recognized',
      recognition: { name: '模拟化验单摘录' },
    })
    const trialListAfterRetry = await runtime.app.request('/api/patient-channel/documents', {
      headers: { cookie, 'x-patient-page': pageId },
    })
    expect(trialListAfterRetry.status).toBe(200)
    expect(await trialListAfterRetry.json()).toMatchObject({
      documents: expect.arrayContaining([
        expect.objectContaining({ documentId: doc1.documentId, recognition: expect.objectContaining({ name: '模拟化验单摘录' }) }),
      ]),
    })
    const restoreTrialVision = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: commandHeaders(adminCookie),
      body: JSON.stringify({ services: { vision: { mode: 'custom', provider: 'mock', modelId: 'mock-vision-v1' } } }),
    })
    expect(restoreTrialVision.status).toBe(200)

    // 重复上传同一张图片带 duplicateOf 提示
    const dupUploadRes = await runtime.app.request('/api/patient-channel/documents', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie,
        'x-patient-page': pageId,
        'content-type': 'image/jpeg',
        'idempotency-key': randomUUID(),
      },
      body: new Uint8Array(jpegBytes),
    })
    expect(dupUploadRes.status).toBe(200)
    expect(await dupUploadRes.json()).toMatchObject({ duplicateOf: doc1.documentId })

    // PDF 保持 unrecognized
    const pdfUploadRes = await runtime.app.request('/api/patient-channel/documents', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie,
        'x-patient-page': pageId,
        'content-type': 'application/pdf',
        'idempotency-key': randomUUID(),
      },
      body: Buffer.from('%PDF-1.4\n%%EOF\n', 'utf8'),
    })
    expect(pdfUploadRes.status).toBe(200)
    const pdfDoc = (await pdfUploadRes.json()) as { documentId: string }
    const pdfRecRes = await runtime.app.request(`/api/patient-channel/documents/${pdfDoc.documentId}/recognize`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'x-patient-page': pageId, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(pdfRecRes.status).toBe(200)
    expect(await pdfRecRes.json()).toMatchObject({ status: 'unrecognized' })

    // 撤回后再识别返回 409 withdrawn
    const withdrawRes = await runtime.app.request(`/api/patient-channel/documents/${doc1.documentId}/withdraw`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'x-patient-page': pageId },
    })
    expect(withdrawRes.status).toBe(200)
    const afterWithdrawRec = await runtime.app.request(`/api/patient-channel/documents/${doc1.documentId}/recognize`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'x-patient-page': pageId, 'content-type': 'application/json' },
      body: JSON.stringify({ force: true }),
    })
    expect(afterWithdrawRec.status).toBe(409)
    expect(await afterWithdrawRec.json()).toMatchObject({ status: 'withdrawn' })

    // 体验模式 task 视图开放 voiceAllowed，支持患者在试诊页体验语音听写与朗读
    const trialTaskRes = await runtime.app.request('/api/patient-channel/previsit/task', {
      headers: { cookie, 'x-patient-page': pageId },
    })
    expect(trialTaskRes.status).toBe(200)
    const trialTask = await trialTaskRes.json() as { waiting?: { phase: string; voiceAllowed: boolean } }
    expect(trialTask.waiting).toEqual({ phase: 'waiting', voiceAllowed: true })

    // 设置页为 stt 选择暂未接入网关的 openai-compatible 时，校验显式失败且患者端语音不可用（不误转发给百炼）
    const validateUnsupported = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'POST',
      headers: { origin: ORIGIN, cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        capability: 'stt',
        override: {
          mode: 'custom',
          provider: 'openai-compatible',
          modelId: 'whisper-1',
          baseUrl: 'https://voice.example.com/v1',
          apiKey: 'sk-unsupported-voice-1234',
        },
      }),
    })
    expect(validateUnsupported.status).toBe(200)
    expect(await validateUnsupported.json()).toMatchObject({
      ok: false,
      errorCode: 'PREVISIT_SERVICE_MODEL_UNAVAILABLE',
    })

    const saveUnsupported = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        services: {
          stt: {
            mode: 'custom',
            provider: 'openai-compatible',
            modelId: 'whisper-1',
            baseUrl: 'https://voice.example.com/v1',
            apiKey: 'sk-unsupported-voice-1234',
          },
        },
      }),
    })
    expect(saveUnsupported.status).toBe(200)
    const savedUnsupported = await saveUnsupported.json() as { effective: { stt: { available: boolean } } }
    expect(savedUnsupported.effective.stt.available).toBe(false)

    const voiceStatusRes = await runtime.app.request('/api/patient-channel/previsit/voice', {
      headers: { cookie, 'x-patient-page': pageId },
    })
    expect(voiceStatusRes.status).toBe(200)
    expect(await voiceStatusRes.json()).toMatchObject({ sttAvailable: false })

    // 患者通道 GET 携带非受信 Origin 时必须拒绝
    const badTaskOrigin = await runtime.app.request('/api/patient-channel/previsit/task', {
      headers: { origin: 'https://evil.example', cookie, 'x-patient-page': pageId },
    })
    expect(badTaskOrigin.status).toBe(403)
    const badVoiceOrigin = await runtime.app.request('/api/patient-channel/previsit/voice', {
      headers: { origin: 'https://evil.example', cookie, 'x-patient-page': pageId },
    })
    expect(badVoiceOrigin.status).toBe(403)
  })

  it('视觉识图支持处方/其他/无关完整分类，且首诊未核验正式患者刷新可通过 replaceable 回填本人已传资料卡', async context => {
    const rxParsed = parseAndMapVisionReply(JSON.stringify({
      kind: 'prescription',
      name: '外院门诊处方',
      medications: [{ name: '阿莫西林胶囊', specification: '0.5g', packageDirections: '每日三次，每次1粒' }],
    }), '2026-12-25')
    expect(rxParsed).toMatchObject({
      category: 'prescription',
      relevant: true,
      medications: [{ name: '阿莫西林胶囊', specification: '0.5g' }],
    })

    const otherParsed = parseAndMapVisionReply(JSON.stringify({
      kind: 'other',
      name: '出院小结摘录',
      summary: '2025年曾行冠脉支架植入术',
    }), '2026-12-25')
    expect(otherParsed).toMatchObject({
      category: 'other',
      relevant: true,
      summary: '2025年曾行冠脉支架植入术',
    })

    const irrelevantParsed = parseAndMapVisionReply(JSON.stringify({
      kind: 'irrelevant',
      name: '风景照',
      summary: '与本次就诊病史无关',
    }), '2026-12-25')
    expect(irrelevantParsed).toMatchObject({
      category: 'irrelevant',
      relevant: false,
    })

    expect(parseAndMapVisionReply(JSON.stringify({ kind: 'unknown', items: [] }), '2026-12-25')).toBeUndefined()

    const dir = mkdtempSync(join(tmpdir(), 'clinmesh-previsit-unverified-doc-reload-'))
    context.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const runtime = await createTestClinMeshRuntime({
      databasePath: join(dir, 'clinmesh.sqlite'),
      migrationMode: 'apply',
      demoPassword: PASSWORD,
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      authBaseUrl: ORIGIN,
      trustedOrigins: [ORIGIN],
      authSecret: 'synthetic-wiring-auth-secret-at-least-32-chars',
      cursorSecret: 'synthetic-wiring-cursor-secret-at-least-32-chars',
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      skipStartupExamVerification: true,
    })
    context.onTestFinished(() => runtime.close())

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', PASSWORD)
    const putVision = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        services: {
          vision: { mode: 'custom', provider: 'mock', modelId: 'mock-vision-v1' },
        },
      }),
    })
    expect(putVision.status).toBe(200)

    const visit = await createTriagedCase(runtime, PASSWORD)
    const issueRes = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST',
      headers: commandHeaders(visit.registrarCookie),
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: visit.registration.registrationId } }),
    })
    expect(issueRes.status).toBe(200)
    const { entryToken, data: { sessionId: pageId } } = issueEntryResponseSchema.parse(await issueRes.json())
    const exchangeRes = await runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ entryToken }),
    })
    expect(exchangeRes.status).toBe(200)
    const cookie = exchangeRes.headers.get('set-cookie')!.split(';')[0]!.trim()

    const jpegBytes = jpeg.encode({ data: Buffer.alloc(16, 128), width: 2, height: 2 }, 85).data
    const uploadRes = await runtime.app.request('/api/patient-channel/documents', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie,
        'x-patient-page': pageId,
        'content-type': 'image/jpeg',
        'idempotency-key': randomUUID(),
      },
      body: new Uint8Array(jpegBytes),
    })
    expect(uploadRes.status).toBe(200)
    const uploaded = (await uploadRes.json()) as { documentId: string }

    const recRes = await runtime.app.request(`/api/patient-channel/documents/${uploaded.documentId}/recognize`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'x-patient-page': pageId, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(recRes.status).toBe(200)

    const listRes = await runtime.app.request('/api/patient-channel/documents', {
      headers: { cookie, 'x-patient-page': pageId },
    })
    expect(listRes.status).toBe(200)
    const listBody = await listRes.json() as {
      verified: boolean
      documents: unknown[]
      ownDocuments?: Array<{ documentId: string; recognition?: { name: string } }>
    }
    expect(listBody.verified).toBe(false)
    expect(listBody.documents).toEqual([])
    expect(listBody.ownDocuments?.[0]).toMatchObject({
      documentId: uploaded.documentId,
      recognition: { name: '模拟化验单摘录' },
    })

    // 正式路径重新识别时若视觉服务不可用，保留既有识别摘录且刷新后仍完整存在
    const disableFormalVision = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ services: { vision: { mode: 'inherit' } } }),
    })
    expect(disableFormalVision.status).toBe(200)
    const formalRetryRes = await runtime.app.request(`/api/patient-channel/documents/${uploaded.documentId}/recognize`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'x-patient-page': pageId, 'content-type': 'application/json' },
      body: JSON.stringify({ force: true }),
    })
    expect(formalRetryRes.status).toBe(200)
    expect(await formalRetryRes.json()).toMatchObject({
      status: 'recognized',
      recognition: { name: '模拟化验单摘录' },
    })
    const listAfterRetry = await runtime.app.request('/api/patient-channel/documents', {
      headers: { cookie, 'x-patient-page': pageId },
    })
    expect(listAfterRetry.status).toBe(200)
    expect(await listAfterRetry.json()).toMatchObject({
      ownDocuments: [expect.objectContaining({ documentId: uploaded.documentId, recognition: expect.objectContaining({ name: '模拟化验单摘录' }) })],
    })
  })
})
