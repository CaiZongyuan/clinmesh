import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  getSystemMessageText,
} from '@earendil-works/pi-ai'
import {
  agentSessionDetailSchema,
  listClinicianMemoryResponseSchema,
  LLM_RUNTIME_HEADERS,
} from '@clinmesh/contracts/agent-sessions'
import {
  artifactMutationResponseSchema,
  getArtifactDetailResponseSchema,
  listArtifactVersionsResponseSchema,
  listArtifactsResponseSchema,
  widgetContentResponseSchema,
} from '@clinmesh/contracts/artifacts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import type { CustomMockResponder } from '../src/infrastructure/agents/byok-provider-resolver.ts'
import type { JsonChatCompletionsProvider } from '../src/infrastructure/ai/openai-chat-completions.ts'
import {
  persona,
  signIn,
  startConsultationCase,
  StubSyntheaProvider,
} from './fixtures/consultation.ts'

const origin = 'http://localhost'
const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
const directories: string[] = []

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(r => r.close()))
  await Promise.all(directories.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

const personaProvider: JsonChatCompletionsProvider = {
  async completeJson(input) {
    if (input.model === 'synthetic-consultation') {
      return { content: JSON.stringify({ reply: '这两天有点低热和咳嗽。' }), model: 'synthetic-consultation' }
    }
    return { content: JSON.stringify(persona), model: 'synthetic-persona' }
  },
}

const mockHeaders = (cookie: string, reqOrigin = origin) => ({
  cookie,
  origin: reqOrigin,
  'content-type': 'application/json',
  [LLM_RUNTIME_HEADERS.mode]: 'mock',
  [LLM_RUNTIME_HEADERS.provider]: 'mock',
  [LLM_RUNTIME_HEADERS.modelId]: 'clinmesh-mock',
})

async function createRuntime(mockResponder?: CustomMockResponder) {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-artifacts-'))
  directories.push(dir)
  const runtime = await createClinMeshRuntime({
    authBaseUrl: origin,
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    chatCompletionsProvider: personaProvider,
    consultationModel: 'synthetic-consultation',
    patientPersonaModel: 'synthetic-persona',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    databasePath: join(dir, 'clinmesh.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!',
    migrationMode: 'apply',
    ...(mockResponder ? { mockResponder } : {}),
    mockTokensPerSecond: 100_000,
    outboxRetryDelayMs: 0,
    syntheaProvider: new StubSyntheaProvider(),
    trustedOrigins: [origin],
  })
  runtimes.push(runtime)
  return runtime
}

async function waitForIdle(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  cookie: string,
  sessionId: string,
  predicate?: (detail: ReturnType<typeof agentSessionDetailSchema.parse>) => boolean,
  timeoutMs = 8_000,
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
      headers: { cookie },
    })
    const detail = agentSessionDetailSchema.parse(await res.json())
    if (detail.session.status !== 'running' && (predicate === undefined || predicate(detail))) {
      return detail
    }
    await new Promise(resolve => setTimeout(resolve, 35))
  }
  throw new Error(`Timed out waiting for session ${sessionId} to finish`)
}

function extractSystemPromptText(context: Parameters<CustomMockResponder>[0]): string {
  const parts: string[] = []
  for (const msg of context.messages) {
    if (msg.role === 'system') {
      parts.push(getSystemMessageText(msg))
    }
  }
  return parts.join('\n')
}

function extractExposedToolNames(context: Parameters<CustomMockResponder>[0]): string[] {
  const names = new Set<string>()
  for (const msg of context.messages) {
    if (msg.role === 'system' && Array.isArray(msg.toolsAdded)) {
      for (const t of msg.toolsAdded) {
        names.add(t.name)
      }
    }
  }
  return [...names]
}

describe('Slice B: Presentation Gating, Widgets, Artifacts CRUD/CAS/Restore, Isolation & Memory', () => {
  it('enforces zero-overhead presentationEnabled gating (drawer default false, /chat default true, Patient Agent zero tools)', async () => {
    const observedCalls: Array<{
      systemPrompt: string
      toolNames: string[]
    }> = []

    const runtime = await createRuntime((context) => {
      observedCalls.push({
        systemPrompt: extractSystemPromptText(context),
        toolNames: extractExposedToolNames(context),
      })
      return fauxAssistantMessage([fauxText('已收到。')])
    })

    // Migration 0124 created agent_artifacts + agent_artifact_versions
    const tables = (runtime.database.driver.prepare(
      `SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'agent_artifact%' ORDER BY name`,
    ).all() as Array<{ name: string }>).map(row => row.name)
    expect(tables).toEqual(['agent_artifact_versions', 'agent_artifacts'])

    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const started = await startConsultationCase(runtime, 'Synthetic-Demo-Password-2026!', origin)

    // 1. Outpatient clinical drawer session (encounterId != null) defaults to presentationEnabled = false
    const drawerCreateRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({
        encounterId: started.encounterId,
        caseId: started.caseId,
        patientId: 'patient-demo-1',
      }),
    })
    expect(drawerCreateRes.status).toBe(201)
    const drawerSession = agentSessionDetailSchema.parse(await drawerCreateRes.json())
    expect(drawerSession.session.presentationEnabled).toBe(false)

    await runtime.app.request(`/api/agents/sessions/${drawerSession.session.sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ content: '简述主诉' }),
    })
    await waitForIdle(runtime, doctorCookie, drawerSession.session.sessionId)

    const offCall = observedCalls[0]!
    expect(offCall.toolNames).not.toContain('show_widget')
    expect(offCall.toolNames).not.toContain('create_artifact')
    expect(offCall.toolNames).not.toContain('load_ui_guidelines')
    expect(offCall.systemPrompt).not.toContain('可视化小组件与独立产物工作区')

    // 2. Toggle presentationEnabled = true on that same session -> immediately mounts all 5 presentation tools
    const toggleRes = await runtime.app.request(`/api/agents/sessions/${drawerSession.session.sessionId}`, {
      method: 'PATCH',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ presentationEnabled: true }),
    })
    expect(toggleRes.status).toBe(200)

    await runtime.app.request(`/api/agents/sessions/${drawerSession.session.sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ content: '再看下检验趋势' }),
    })
    await waitForIdle(runtime, doctorCookie, drawerSession.session.sessionId)

    const onCall = observedCalls[1]!
    expect(onCall.toolNames).toEqual(expect.arrayContaining([
      'load_ui_guidelines',
      'show_widget',
      'create_artifact',
      'read_artifact',
      'update_artifact',
    ]))
    expect(onCall.systemPrompt).toContain('可视化小组件与独立产物工作区')

    // 3. Full-screen /chat session (encounterId = null) defaults to presentationEnabled = true
    const chatCreateRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ encounterId: null }),
    })
    expect(chatCreateRes.status).toBe(201)
    const chatSession = agentSessionDetailSchema.parse(await chatCreateRes.json())
    expect(chatSession.session.presentationEnabled).toBe(true)

    // 4. Patient Agent conversation gets ZERO presentation tools
    const patientTurn = await runtime.agentSessions.executePatientAgentTurn({
      scope: {
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        encounterId: started.encounterId,
        caseId: started.caseId,
        patientId: 'patient-demo-1',
      },
      systemPrompt: '你是患者',
      userPayloadJson: JSON.stringify({ message: '你好' }),
      requestId: 'patient-turn-iso-1',
      turnConfig: runtime.agentSessions.providers.resolveTurnConfig('patient', new Headers({
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
        [LLM_RUNTIME_HEADERS.provider]: 'mock',
        [LLM_RUNTIME_HEADERS.modelId]: 'clinmesh-mock',
      }))!,
    })
    expect(patientTurn.stopReason).toBe('stop')
    const patientCall = observedCalls[observedCalls.length - 1]!
    expect(patientCall.toolNames).toEqual([])
  })

  it('executes load_ui_guidelines -> show_widget (reference-only SSE) -> promote -> create/read/update CAS -> restore -> isolation & Origin checks', async () => {
    let step = 0
    let createdArtifactId = ''
    let createdVersionId = ''
    let observedFocusedSystemPrompt = ''
    let observedReadResultText = ''
    const largeHtml = `<section data-test="lab-chart"><h2>血常规 WBC 趋势</h2><p>${'临床数据参考区间 3.5-9.5 ×10^9/L '.repeat(200)}</p></section>`

    const runtime = await createRuntime((context) => {
      const last = context.messages.findLast(m => m.role !== 'system')
      if (last?.role === 'user') {
        const text = typeof last.content === 'string'
          ? last.content
          : last.content.filter(p => p.type === 'text').map(p => p.text).join('')

        if (text.includes('生成检验趋势组件')) {
          step = 1
          return fauxAssistantMessage([
            fauxToolCall('load_ui_guidelines', { modules: ['chart'] }, { id: 'call-guide-1' }),
          ], { stopReason: 'toolUse' })
        }
        if (text.includes('创建可迭代产物')) {
          step = 3
          return fauxAssistantMessage([
            fauxToolCall('create_artifact', {
              kind: 'html',
              title: '病例时间轴与趋势看板',
              content: '<article><h1>病例时间轴 v1</h1><p>WBC 12.4 ×10^9/L (H)</p></article>',
              sources: [{ kind: 'lab', label: '血常规 WBC', observedAt: '2026-11-29T08:00:00Z' }],
            }, { id: 'call-art-create-1' }),
          ], { stopReason: 'toolUse' })
        }
        if (text.includes('升级为第二版')) {
          step = 4
          observedFocusedSystemPrompt = extractSystemPromptText(context)
          return fauxAssistantMessage([
            fauxToolCall('read_artifact', { artifactId: createdArtifactId }, { id: 'call-art-read-1' }),
          ], { stopReason: 'toolUse' })
        }
      }

      if (last?.role === 'toolResult') {
        if (step === 1 && last.toolCallId === 'call-guide-1') {
          step = 2
          return fauxAssistantMessage([
            fauxToolCall('show_widget', {
              title: 'WBC 趋势小组件',
              html: largeHtml,
              sources: [{ kind: 'lab', label: '血常规 WBC 12.4 ×10^9/L' }],
            }, { id: 'call-widget-1' }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 2 && last.toolCallId === 'call-widget-1') {
          return fauxAssistantMessage([fauxText('已生成检验趋势小组件，可一键保存为持久化产物。')])
        }
        if (step === 3 && last.toolCallId === 'call-art-create-1') {
          const parsed = JSON.parse(
            last.content.filter(p => p.type === 'text').map(p => p.text).join(''),
          ) as { artifactId: string; versionId: string }
          createdArtifactId = parsed.artifactId
          createdVersionId = parsed.versionId
          return fauxAssistantMessage([fauxText('已创建病例时间轴产物 v1。')])
        }
        if (step === 4 && last.toolCallId === 'call-art-read-1') {
          observedReadResultText = last.content.filter(p => p.type === 'text').map(p => p.text).join('')
          step = 5
          return fauxAssistantMessage([
            fauxToolCall('update_artifact', {
              artifactId: createdArtifactId,
              expectedVersionId: createdVersionId,
              title: '病例时间轴与趋势看板（含 CRP）',
              content: '<article><h1>病例时间轴 v2</h1><p>WBC 12.4 + CRP 42 mg/L</p></article>',
              sources: [
                { kind: 'lab', label: '血常规 WBC', observedAt: '2026-11-29T08:00:00Z' },
                { kind: 'lab', label: 'CRP 42 mg/L (H)', observedAt: '2026-11-29T08:05:00Z' },
              ],
            }, { id: 'call-art-update-1' }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 5 && last.toolCallId === 'call-art-update-1') {
          return fauxAssistantMessage([fauxText('已基于最新版本升级为 v2。')])
        }
      }

      return fauxAssistantMessage([fauxText('完成。')])
    })

    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const nurseCookie = await signIn(runtime, 'triage@demo.clinmesh.local')

    // Create /chat general session (presentationEnabled defaults to true)
    const createRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ encounterId: null }),
    })
    const created = agentSessionDetailSchema.parse(await createRes.json())
    const sessionId = created.session.sessionId

    // 1. Trigger load_ui_guidelines -> show_widget
    await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ content: '生成检验趋势组件' }),
    })
    const afterWidget = await waitForIdle(runtime, doctorCookie, sessionId)

    // Verify settled WidgetBlock is strictly reference-only (NO previewHtml, folded tool-call args)
    const serializedDetail = JSON.stringify(afterWidget)
    expect(serializedDetail).not.toContain('临床数据参考区间 3.5-9.5')
    const widgetBlock = afterWidget.messages
      .flatMap(m => m.blocks)
      .find(b => b.type === 'widget' && b.callId === 'call-widget-1')
    expect(widgetBlock).toBeDefined()
    expect(widgetBlock?.type).toBe('widget')
    if (widgetBlock?.type === 'widget') {
      expect(widgetBlock.status).toBe('ready')
      expect(widgetBlock.previewHtml).toBeUndefined()
      expect(widgetBlock.contentRef).toBe(`/api/agents/sessions/${sessionId}/widgets/call-widget-1`)
      expect(widgetBlock.contentBytes).toBeGreaterThan(3_000)
    }

    // Fetch widget content via dedicated authorized endpoint
    const widgetContentRes = await runtime.app.request(
      `/api/agents/sessions/${sessionId}/widgets/call-widget-1`,
      { headers: { cookie: doctorCookie } },
    )
    expect(widgetContentRes.status).toBe(200)
    const widgetContent = widgetContentResponseSchema.parse(await widgetContentRes.json())
    expect(widgetContent.html).toBe(largeHtml)

    // Cross-role access to widget content is forbidden (403)
    const forbiddenWidgetRes = await runtime.app.request(
      `/api/agents/sessions/${sessionId}/widgets/call-widget-1`,
      { headers: { cookie: nurseCookie } },
    )
    expect(forbiddenWidgetRes.status).toBe(403)

    // 2. Promote widget -> artifact (untrusted Origin rejected, trusted succeeds + idempotent replay)
    const badOriginPromote = await runtime.app.request('/api/artifacts/from-widget', {
      method: 'POST',
      headers: mockHeaders(doctorCookie, 'https://evil.example'),
      body: JSON.stringify({ sessionId, callId: 'call-widget-1' }),
    })
    expect(badOriginPromote.status).toBe(403)

    const promote1 = await runtime.app.request('/api/artifacts/from-widget', {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ sessionId, callId: 'call-widget-1' }),
    })
    expect(promote1.status).toBe(201)
    const promoted1 = artifactMutationResponseSchema.parse(await promote1.json())
    expect(promoted1.replayed).toBe(false)
    expect(promoted1.version.content).toBe(largeHtml)

    const promote2 = await runtime.app.request('/api/artifacts/from-widget', {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ sessionId, callId: 'call-widget-1' }),
    })
    expect(promote2.status).toBe(200)
    const promoted2 = artifactMutationResponseSchema.parse(await promote2.json())
    expect(promoted2.replayed).toBe(true)
    expect(promoted2.artifact.artifactId).toBe(promoted1.artifact.artifactId)

    // 3. Model creates artifact v1, then updates to v2 using focusedArtifact context
    const msg2Res = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ content: '创建可迭代产物' }),
    })
    expect(msg2Res.status).toBe(202)
    const afterCreate = await waitForIdle(
      runtime,
      doctorCookie,
      sessionId,
      d => d.messages.some(m => m.blocks.some(b => b.type === 'artifact' && b.callId === 'call-art-create-1')),
    )
    const artBlock1 = afterCreate.messages
      .flatMap(m => m.blocks)
      .find(b => b.type === 'artifact' && b.callId === 'call-art-create-1')
    expect(artBlock1?.type).toBe('artifact')
    expect(createdArtifactId).toMatch(/^art_/)

    const msg3Res = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({
        content: '升级为第二版',
        focusedArtifact: {
          artifactId: createdArtifactId,
          versionId: createdVersionId,
          title: '病例时间轴与趋势看板',
        },
      }),
    })
    expect(msg3Res.status).toBe(202)
    const afterUpdate = await waitForIdle(
      runtime,
      doctorCookie,
      sessionId,
      d => d.messages.length > afterCreate.messages.length + 1,
    )
    expect(observedFocusedSystemPrompt).toContain(createdArtifactId)
    expect(observedFocusedSystemPrompt).toContain(createdVersionId)
    expect(observedReadResultText).toContain('病例时间轴 v1')
    const artBlock2 = afterUpdate.messages
      .flatMap(m => m.blocks)
      .find(b => b.type === 'artifact' && b.callId === 'call-art-update-1')
    expect(artBlock2?.type).toBe('artifact')
    if (artBlock2?.type === 'artifact') {
      expect(artBlock2.revision).toBe(2)
    }

    // 4. Verify list, detail, versions, CAS conflict on stale expectedVersionId, and non-destructive v1 -> v3 restore
    const listRes = await runtime.app.request('/api/artifacts?kind=html', {
      headers: { cookie: doctorCookie },
    })
    expect(listRes.status).toBe(200)
    const listData = listArtifactsResponseSchema.parse(await listRes.json())
    expect(listData.total).toBe(2)

    // Nurse (different role) sees ZERO of doctor's artifacts and gets 403 on direct read
    const nurseListRes = await runtime.app.request('/api/artifacts', {
      headers: { cookie: nurseCookie },
    })
    expect(listArtifactsResponseSchema.parse(await nurseListRes.json()).total).toBe(0)
    const nurseReadRes = await runtime.app.request(`/api/artifacts/${createdArtifactId}`, {
      headers: { cookie: nurseCookie },
    })
    expect(nurseReadRes.status).toBe(403)

    const detailRes = await runtime.app.request(`/api/artifacts/${createdArtifactId}`, {
      headers: { cookie: doctorCookie },
    })
    const detailData = getArtifactDetailResponseSchema.parse(await detailRes.json())
    expect(detailData.artifact.currentRevision).toBe(2)
    const v2Id = detailData.latestVersion.versionId

    // Stale expectedVersionId (v1 instead of v2) -> 409 conflict
    const staleRestoreRes = await runtime.app.request(
      `/api/artifacts/${createdArtifactId}/versions/${createdVersionId}/restore`,
      {
        method: 'POST',
        headers: mockHeaders(doctorCookie),
        body: JSON.stringify({ expectedVersionId: createdVersionId }),
      },
    )
    expect(staleRestoreRes.status).toBe(409)

    // Valid expectedVersionId (v2) -> restores v1 forward as v3 with restoredFromVersionId = v1
    const restoreRes = await runtime.app.request(
      `/api/artifacts/${createdArtifactId}/versions/${createdVersionId}/restore`,
      {
        method: 'POST',
        headers: mockHeaders(doctorCookie),
        body: JSON.stringify({ expectedVersionId: v2Id }),
      },
    )
    expect(restoreRes.status).toBe(201)
    const restored = artifactMutationResponseSchema.parse(await restoreRes.json())
    expect(restored.version.revision).toBe(3)
    expect(restored.version.restoredFromVersionId).toBe(createdVersionId)
    expect(restored.version.content).toContain('病例时间轴 v1')

    const versionsRes = await runtime.app.request(`/api/artifacts/${createdArtifactId}/versions`, {
      headers: { cookie: doctorCookie },
    })
    const versionsData = listArtifactVersionsResponseSchema.parse(await versionsRes.json())
    expect(versionsData.versions.map(v => v.revision)).toEqual([3, 2, 1])

    // 5. Cross-case focusedArtifact isolation: a session bound to a case CANNOT attach an unbound general artifact
    const started = await startConsultationCase(runtime, 'Synthetic-Demo-Password-2026!', origin)
    const caseSessionRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({
        encounterId: started.encounterId,
        caseId: started.caseId,
        patientId: 'patient-demo-1',
        presentationEnabled: true,
      }),
    })
    const caseSession = agentSessionDetailSchema.parse(await caseSessionRes.json())
    const crossScopeSend = await runtime.app.request(
      `/api/agents/sessions/${caseSession.session.sessionId}/messages`,
      {
        method: 'POST',
        headers: mockHeaders(doctorCookie),
        body: JSON.stringify({
          content: '跨病例修改测试',
          focusedArtifact: {
            artifactId: createdArtifactId,
            versionId: restored.version.versionId,
          },
        }),
      },
    )
    expect(crossScopeSend.status).toBe(403)
  })

  it('persists disabled clinician memories visibly without injecting them into the model prompt', async () => {
    const prompts: string[] = []
    const runtime = await createRuntime((context) => {
      prompts.push(extractSystemPromptText(context))
      return fauxAssistantMessage([fauxText('好的。')])
    })
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')

    const createMemRes = await runtime.app.request('/api/agents/memory', {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ content: '所有肺炎患者附注 CRB-65 评分', status: 'approved' }),
    })
    expect(createMemRes.status).toBe(201)
    const memId = listClinicianMemoryResponseSchema.parse(await createMemRes.json()).items[0]!.id

    // Disable it -> must still be visible in GET /api/agents/memory with status 'disabled'
    const patchRes = await runtime.app.request(`/api/agents/memory/${memId}`, {
      method: 'PATCH',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ status: 'disabled' }),
    })
    expect(patchRes.status).toBe(200)
    const afterDisable = listClinicianMemoryResponseSchema.parse(await patchRes.json())
    expect(afterDisable.items).toHaveLength(1)
    expect(afterDisable.items[0]?.status).toBe('disabled')

    // Send a message -> disabled memory is NOT injected into system prompt
    const sessRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ encounterId: null }),
    })
    const sess = agentSessionDetailSchema.parse(await sessRes.json())
    await runtime.app.request(`/api/agents/sessions/${sess.session.sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ content: '你好' }),
    })
    await waitForIdle(runtime, doctorCookie, sess.session.sessionId)
    expect(prompts[0]).not.toContain('CRB-65')

    // Re-enable -> now injected
    await runtime.app.request(`/api/agents/memory/${memId}`, {
      method: 'PATCH',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ status: 'approved' }),
    })
    await runtime.app.request(`/api/agents/sessions/${sess.session.sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ content: '再问一次' }),
    })
    await waitForIdle(runtime, doctorCookie, sess.session.sessionId)
    expect(prompts[1]).toContain('CRB-65')
  })
})
