import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai'
import {
  agentCapabilitiesManifestSchema,
} from '@clinmesh/contracts/agent-capabilities'
import {
  agentDevReflectionSettingsSchema,
  agentSessionDetailSchema,
  listAgentDevReflectionsResponseSchema,
  listClinicianMemoryResponseSchema,
  modelCallDetailResponseSchema,
  sessionContextResponseSchema,
  LLM_RUNTIME_HEADERS,
  resolveAgentDevReflectionResponseSchema,
} from '@clinmesh/contracts/agent-sessions'
import {
  createPatientResponseSchema,
  doctorCaseDetailSchema,
} from '@clinmesh/contracts/his'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { createDevReflectionRuntime } from '../src/modules/agent-runtime/application/agent-dev-reflection.ts'
import {
  createAgentScopeResolverFromPorts,
  canonicalIdempotencyInputHash,
  stripDynamicVersionFields,
  createProductionHisToolsBundle,
  deriveDeterministicIdempotencyKey,
  hisOpToToolName,
  type AssistantSessionScope,
} from '../src/modules/agent-runtime/index.ts'
import { BILLING_SCOPE_LOOKUP_PORT } from '../src/modules/billing/index.ts'
import { DIAGNOSTICS_SCOPE_LOOKUP_PORT } from '../src/modules/diagnostics/index.ts'
import { INPATIENT_SCOPE_LOOKUP_PORT } from '../src/modules/inpatient/index.ts'
import { OUTPATIENT_SCOPE_LOOKUP_PORT } from '../src/modules/outpatient/index.ts'
import { PHARMACY_SCOPE_LOOKUP_PORT } from '../src/modules/pharmacy/index.ts'

function buildTestScopeResolver(runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>) {
  return createAgentScopeResolverFromPorts({
    fhir: runtime.fhir,
    commands: runtime.commands,
    getOutpatient: () => runtime.moduleHost.ports.tryResolve(OUTPATIENT_SCOPE_LOOKUP_PORT),
    getInpatient: () => runtime.moduleHost.ports.tryResolve(INPATIENT_SCOPE_LOOKUP_PORT),
    getDiagnostics: () => runtime.moduleHost.ports.tryResolve(DIAGNOSTICS_SCOPE_LOOKUP_PORT),
    getPharmacy: () => runtime.moduleHost.ports.tryResolve(PHARMACY_SCOPE_LOOKUP_PORT),
    getBilling: () => runtime.moduleHost.ports.tryResolve(BILLING_SCOPE_LOOKUP_PORT),
  })
}

function resolveAuthoritativeSessionScope(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  input: Parameters<ReturnType<typeof createAgentScopeResolverFromPorts>['resolveAuthoritativeSessionScope']>[0],
) {
  return buildTestScopeResolver(runtime).resolveAuthoritativeSessionScope(input)
}

function assertBoundPatientScopeForOperation(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  auth: AssistantSessionScope,
  operationId: string | undefined,
  rawArgs: unknown,
): void {
  buildTestScopeResolver(runtime).assertBoundPatientScopeForOperation(auth, operationId, rawArgs)
}
import { DEFAULT_ENABLED_MODULE_IDS } from '../src/kernel/index.ts'
import { readClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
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
      return { content: JSON.stringify({ reply: '一阵一阵的，站起来时头晕更明显。' }), model: 'synthetic-consultation' }
    }
    return { content: JSON.stringify(persona), model: 'synthetic-persona' }
  },
}

async function createRuntime(
  mockResponder: CustomMockResponder,
  extra?: { devReflectionDir?: string },
) {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-agent-his-'))
  directories.push(dir)
  const runtime = await createClinMeshRuntime({
    authBaseUrl: origin,
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    chatCompletionsProvider: personaProvider,
    consultationModel: 'synthetic-consultation',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    databasePath: join(dir, 'clinmesh.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!',
    ...(extra?.devReflectionDir ? { devReflection: { enabled: true, outputDir: extra.devReflectionDir, consecutiveErrorThreshold: 3 } } : {}),
    migrationMode: 'apply',
    enabledModules: [...DEFAULT_ENABLED_MODULE_IDS, 'clinical-proposal'],
    mockResponder,
    mockTokensPerSecond: 10_000,
    outboxRetryDelayMs: 0,
    patientPersonaModel: 'synthetic-persona',
    syntheaProvider: new StubSyntheaProvider(),
    trustedOrigins: [origin],
  })
  runtimes.push(runtime)
  return runtime
}

async function startDoctorVisit(runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>) {
  const started = await startConsultationCase(runtime, 'Synthetic-Demo-Password-2026!', origin)
  const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', 'Synthetic-Demo-Password-2026!', origin)
  const detailResp = await runtime.app.request(`/api/his/v1/doctor/cases/${started.outpatientCaseId}`, {
    headers: { cookie: doctorCookie },
  })
  const detail = doctorCaseDetailSchema.parse(await detailResp.json())
  const startResp = await runtime.app.request(
    `/api/his/v1/encounters/${detail.encounter.id}/actions/start-first-visit`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        'idempotency-key': `start-${Date.now()}`,
        origin,
      },
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${detail.encounter.id}`]: detail.encounter.versionId,
          [`Task/${detail.taskId}`]: detail.taskVersion,
        },
        input: {},
      }),
    },
  )
  expect(startResp.status).toBe(200)
  return { ...started, doctorCookie }
}

async function waitForCondition(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  cookie: string,
  sessionId: string,
  predicate: (detail: ReturnType<typeof agentSessionDetailSchema.parse>) => boolean,
  timeoutMs = 8_000,
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
      headers: { cookie },
    })
    const detail = agentSessionDetailSchema.parse(await res.json())
    if (predicate(detail)) return detail
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error(`Timed out waiting for agent session ${sessionId} condition`)
}

describe('Clinician Assistant executable HIS tools, HITL approval park gate, QuickJS codemode & UI Park Bridge', () => {
  it('W3-12 委托工具只写智能体草稿层，所有业务请求均无医生凭据，直接写工具不可调用', async () => {
    let caseId = '', step = 0
    const results: string[] = []
    const runtime = await createRuntime(context => {
      const last = context.messages.findLast(message => message.role === 'toolResult')
      if (last?.role === 'toolResult') results.push(JSON.stringify(last.content))
      step += 1
      if (step === 1) return fauxAssistantMessage([fauxToolCall('clinical_changeset_propose', {
        subjectKind: 'outpatient', subjectId: caseId, expectedRev: 0, turnId: 'turn-779',
        proposals: [{ groupKind: 'clinical-note', entries: [{ fieldPath: 'clinicalNote.chiefComplaint', value: '头晕一周' }] }],
      })], { stopReason: 'toolUse' })
      if (step === 2) return fauxAssistantMessage([fauxToolCall('encounter_clinical_document_sign', {})], { stopReason: 'toolUse' })
      return fauxAssistantMessage([fauxText('已在中栏起草。')])
    })
    const requests: Request[] = []
    runtime.agentRuntime.attachOperationClient({ dispatch: async request => { requests.push(request.clone()); return runtime.app.fetch(request) } })
    const visit = await startDoctorVisit(runtime)
    caseId = visit.outpatientCaseId
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST', headers: { cookie: visit.doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ caseId, encounterId: visit.encounterId }),
    })).json())
    await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST', headers: { cookie: visit.doctorCookie, origin, 'content-type': 'application/json', [LLM_RUNTIME_HEADERS.mode]: 'mock' },
      body: JSON.stringify({ content: '起草病历后尝试签署。' }),
    })
    const settled = await waitForCondition(runtime, visit.doctorCookie, created.session.sessionId, detail => detail.session.status !== 'running')
    expect(settled.pendingApprovals).toEqual([])
    expect(results.join('\n')).toContain('not available')
    expect(requests.some(request => new URL(request.url).pathname.endsWith('/actions/propose'))).toBe(true)
    for (const request of requests) {
      expect(request.headers.get('cookie')).toBeNull()
      expect(request.headers.get('authorization')).toBeNull()
    }
    const changeset = readClinicalChangesetResponseSchema.parse(await (await runtime.app.request(`/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${caseId}`, { headers: { cookie: visit.doctorCookie } })).json()).changeset!
    expect(changeset.groups[0]?.agentDrafts).toMatchObject([{ value: '头晕一周', proposedByActorId: 'actor-clinician-assistant' }])
    expect(changeset.groups[0]?.status).toBe('draft')
    const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseId}`, { headers: { cookie: visit.doctorCookie } })).json())
    expect(detail.clinicalDocument?.signed ?? []).toEqual([])
  })

  it.each([false, true])('W3-12 非临床工作偏好由人决定（批准=%s），不执行任何 HIS 写入', async approved => {
    let step = 0
    const runtime = await createRuntime(() => ++step === 1
      ? fauxAssistantMessage([fauxToolCall('propose_clinician_preference', { preference: '病历采用 SOAP 格式' })], { stopReason: 'toolUse' })
      : fauxAssistantMessage([fauxText('偏好审批已处理。')]))
    const { doctorCookie } = await startDoctorVisit(runtime)
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST', headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' }, body: '{}',
    })).json())
    await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST', headers: { cookie: doctorCookie, origin, 'content-type': 'application/json', [LLM_RUNTIME_HEADERS.mode]: 'mock' }, body: JSON.stringify({ content: '记住病历偏好' }),
    })
    const parked = await waitForCondition(runtime, doctorCookie, created.session.sessionId, detail => detail.pendingApprovals?.length === 1)
    expect(parked.pendingApprovals?.[0]?.operationId).toBe('assistant.preference.confirm')
    const decision = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/approvals/${parked.pendingApprovals![0]!.approvalId}`, {
      method: 'POST', headers: { cookie: doctorCookie, origin, 'content-type': 'application/json', [LLM_RUNTIME_HEADERS.mode]: 'mock' }, body: JSON.stringify({ approved }),
    })
    expect(decision.status).toBe(200)
    const settled = await waitForCondition(runtime, doctorCookie, created.session.sessionId, detail => detail.session.status !== 'running')
    expect(settled.pendingApprovals).toEqual([])
    const memories = z.object({ items: z.array(z.object({ content: z.string(), status: z.string() })) }).parse(await (await runtime.app.request('/api/agents/memory', { headers: { cookie: doctorCookie } })).json())
    if (approved) expect(memories.items).toEqual([{ content: '病历采用 SOAP 格式', status: 'approved' }])
    else expect(memories.items).toEqual([])
  })

  it.each(['拒绝', '过期'] as const)('两会话同内容偏好先%s第一张再批准第二张，实际记忆生效且注入后续会话', async firstDecision => {
    const content = '病历优先采用 SOAP 结构'
    if (firstDecision === '过期') vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const runtime = await createRuntime(context => {
        const last = context.messages.at(-1)
        return last?.role === 'user' && last.content === '记住偏好'
          ? fauxAssistantMessage([fauxToolCall('propose_clinician_preference', { preference: content })], { stopReason: 'toolUse' })
          : fauxAssistantMessage([fauxText('偏好处理完毕。')])
      })
      const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', 'Synthetic-Demo-Password-2026!', origin)
      const headers = { cookie: doctorCookie, origin, 'content-type': 'application/json', [LLM_RUNTIME_HEADERS.mode]: 'mock' }
      const createSession = async () => {
        const response = await runtime.app.request('/api/agents/sessions', { method: 'POST', headers, body: '{}' })
        expect(response.status).toBe(201)
        return agentSessionDetailSchema.parse(await response.json()).session.sessionId
      }
      const propose = async (id: string) => {
        expect((await runtime.app.request(`/api/agents/sessions/${id}/messages`, { method: 'POST', headers, body: JSON.stringify({ content: '记住偏好' }) })).status).toBe(202)
        return waitForCondition(runtime, doctorCookie, id, detail => detail.pendingApprovals?.length === 1)
      }
      const first = await createSession(), firstParked = await propose(first), firstCard = firstParked.pendingApprovals![0]!
      if (firstDecision === '过期') vi.setSystemTime(Date.now() + 60_000)
      const second = await createSession(), secondParked = await propose(second), secondCard = secondParked.pendingApprovals![0]!
      expect(secondCard.approvalId).not.toBe(firstCard.approvalId)
      if (firstDecision === '拒绝') {
        expect((await runtime.app.request(`/api/agents/sessions/${first}/approvals/${firstCard.approvalId}`, { method: 'POST', headers, body: JSON.stringify({ approved: false }) })).status).toBe(200)
      } else {
        vi.setSystemTime(Date.parse(firstCard.expiresAt!) + 1)
        runtime.agentSessions.harness.resume()
      }
      await waitForCondition(runtime, doctorCookie, first, detail => detail.session.status !== 'running' && detail.pendingApprovals?.length === 0)
      expect((await runtime.app.request(`/api/agents/sessions/${second}/approvals/${secondCard.approvalId}`, { method: 'POST', headers, body: JSON.stringify({ approved: true }) })).status).toBe(200)
      const settled = await waitForCondition(runtime, doctorCookie, second, detail => detail.session.status !== 'running' && detail.pendingApprovals?.length === 0)
      expect(settled.messages.flatMap(message => message.blocks).find(block => block.type === 'tool-call' && block.name === 'propose_clinician_preference')).toMatchObject({ status: 'done', isError: false })
      const memories = listClinicianMemoryResponseSchema.parse(await (await runtime.app.request('/api/agents/memory', { headers })).json())
      expect(memories.items).toHaveLength(1)
      expect(memories.items[0]).toMatchObject({ content, status: 'approved' })
      const next = await createSession()
      await runtime.app.request(`/api/agents/sessions/${next}/messages`, { method: 'POST', headers, body: JSON.stringify({ content: '只核对偏好' }) })
      await waitForCondition(runtime, doctorCookie, next, detail => detail.session.status !== 'running')
      const nextContext = sessionContextResponseSchema.parse(await (await runtime.app.request(`/api/agents/sessions/${next}/context`, { headers })).json())
      const nextCall = modelCallDetailResponseSchema.parse(await (await runtime.app.request(`/api/agents/sessions/${next}/model-calls/${nextContext.latestCall!.id}`, { headers })).json()).modelCall
      expect(nextCall.included.find(item => item.kind === 'INSTRUCTIONS')?.content).toContain(content)
      await runtime.app.request(`/api/agents/sessions/${next}/messages`, { method: 'POST', headers, body: JSON.stringify({ content: '记住偏好' }) })
      const repeated = await waitForCondition(runtime, doctorCookie, next, detail => detail.session.status !== 'running')
      expect(repeated.pendingApprovals).toEqual([])
      const reused = listClinicianMemoryResponseSchema.parse(await (await runtime.app.request('/api/agents/memory', { headers })).json())
      expect(reused.items).toEqual(memories.items)
    } finally { vi.useRealTimers() }
  })

  it('目录简称检索保持只读并经无医生凭据的委托请求展开查询', async () => {
    let step = 0
    const runtime = await createRuntime(() => ++step === 1
      ? fauxAssistantMessage([fauxToolCall('macro_search_clinical_catalog', { kind: 'laboratory', queries: ['血脂'] })], { stopReason: 'toolUse' })
      : fauxAssistantMessage([fauxText('检索完成。')]))
    const visit = await startDoctorVisit(runtime)
    const queries: string[] = []
    runtime.agentRuntime.attachOperationClient({ dispatch: async request => {
      expect(request.headers.get('cookie')).toBeNull()
      expect(request.headers.get('authorization')).toBeNull()
      queries.push(decodeURIComponent(request.url))
      return runtime.app.fetch(request)
    } })
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST', headers: { cookie: visit.doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ caseId: visit.outpatientCaseId, encounterId: visit.encounterId }),
    })).json())
    await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST', headers: { cookie: visit.doctorCookie, origin, 'content-type': 'application/json', [LLM_RUNTIME_HEADERS.mode]: 'mock' }, body: JSON.stringify({ content: '检索血脂' }),
    })
    const settled = await waitForCondition(runtime, visit.doctorCookie, created.session.sessionId, detail => detail.session.status !== 'running')
    expect(settled.messages.flatMap(message => message.blocks).find(block => block.type === 'tool-call' && block.name === 'macro_search_clinical_catalog')).toMatchObject({ status: 'done', isError: false })
    expect(queries.some(query => query.includes('胆固醇'))).toBe(true)
  })

  it('W3-12 工具面只投影查询、只读预检和提议，移除直接写入与旧临床确认宏', async () => {
    let dispatched = 0
    const bundle = createProductionHisToolsBundle({
      getDispatcher: () => ({ dispatch: async () => { dispatched += 1; return Response.json({}) } }),
      getSessionScope: () => undefined,
      onMutationCommitted: async () => undefined,
    })
    const names = new Set(bundle.allCatalogTools.map(tool => tool.name))
    for (const op of hisOperationCatalog) {
      if (op.mode === 'command' || op.mode === 'draft' || (op.mode === 'preview' && op.risk !== 'read')) {
        expect(names.has(hisOpToToolName(op.id)), op.id).toBe(false)
        await expect(bundle.executeHisOperation(779, op.id, {})).rejects.toThrow('OPERATION_IDENTITY_NOT_ALLOWED')
      }
    }
    expect(dispatched).toBe(0)
    expect(names.has('clinical_changeset_propose')).toBe(true)
    expect(names.has('agent_action_propose')).toBe(true)
    expect(bundle.macroTools.map(tool => tool.name)).not.toContain('macro_consultation_ask')
    expect(bundle.macroTools.map(tool => tool.name)).not.toContain('batch_confirm_clinical_orders')
    expect(bundle.uiBridgeTools.map(tool => tool.name)).toContain('ui_act_workspace')
  })
  it('executes parallel HIS reads inside QuickJS codemode when admin enables it while physically excluding non-query/write tools from sandbox', async () => {
    let step = 0
    let targetCaseId = ''
    let codemodeOutput = ''
    const runtime = await createRuntime((context) => {
      step += 1
      if (step === 1) {
        return fauxAssistantMessage([
          fauxToolCall('codemode', {
            code: `
              const [c, cat] = await Promise.all([
                tools.doctor_case_get({ caseId: ${JSON.stringify(targetCaseId)} }),
                tools.catalog_clinical_read({}),
              ]);
              return {
                patient: c.patient?.name,
                diagCount: cat.diagnoses?.length ?? 0,
                draftDocExposedInSandbox: 'encounter_clinical_document_draft_set' in tools,
                previewCompletionExposedInSandbox: 'encounter_completion_preview' in tools,
                consultationMacroExposedInSandbox: 'macro_consultation_ask' in tools,
                highRiskSignExposedInSandbox: 'encounter_clinical_document_sign' in tools,
                highRiskCompleteExposedInSandbox: 'encounter_complete' in tools,
              };
            `,
          }),
        ], { stopReason: 'toolUse' })
      }
      const tr = context.messages.findLast(m => m.role === 'toolResult')
      codemodeOutput = tr?.role === 'toolResult'
        ? tr.content.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map(p => p.text).join('\n')
        : ''
      return fauxAssistantMessage([fauxText('QuickJS 沙箱并行读取验证完成。')])
    })

    const { doctorCookie, outpatientCaseId, encounterId } = await startDoctorVisit(runtime)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', 'Synthetic-Demo-Password-2026!', origin)
    const enableRes = await runtime.app.request('/api/agents/execution-policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin },
      body: JSON.stringify({ codeExecutionEnabled: true }),
    })
    expect(enableRes.status).toBe(200)

    targetCaseId = outpatientCaseId
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({ caseId: outpatientCaseId, encounterId }),
    })).json())

    await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '用 codemode 并行查病例和目录' }),
    })

    await waitForCondition(runtime, doctorCookie, created.session.sessionId, d => d.session.status !== 'running')
    expect(codemodeOutput).toContain('张琴')
    expect(codemodeOutput).toContain('"draftDocExposedInSandbox":false')
    expect(codemodeOutput).toContain('"previewCompletionExposedInSandbox":false')
    expect(codemodeOutput).toContain('"consultationMacroExposedInSandbox":false')
    expect(codemodeOutput).toContain('"highRiskSignExposedInSandbox":false')
    expect(codemodeOutput).toContain('"highRiskCompleteExposedInSandbox":false')
  })

  it('parks frontend UI-SDK bridge request and resumes immediately when browser posts ui-bridge result', async () => {
    let step = 0
    let bridgeToolOutput = ''
    const runtime = await createRuntime((context) => {
      step += 1
      if (step === 1) {
        return fauxAssistantMessage([
          fauxToolCall('ui_stage_form_draft', {
            changes: [
              { ref: '工作备注', value: '辅助内容' },
              { ref: '资料备注', value: '待医生核对。' },
            ],
          }),
        ], { stopReason: 'toolUse' })
      }
      const tr = context.messages.findLast(m => m.role === 'toolResult')
      bridgeToolOutput = tr?.role === 'toolResult'
        ? tr.content.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map(p => p.text).join('\n')
        : ''
      return fauxAssistantMessage([fauxText('已完成前端表单草稿预填，并保留了医生手改主诉。')])
    })

    const { doctorCookie, outpatientCaseId, encounterId } = await startDoctorVisit(runtime)
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({ caseId: outpatientCaseId, encounterId }),
    })).json())
    const sessionId = created.session.sessionId

    await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '帮我把现病史填进当前表单' }),
    })

    const parked = await waitForCondition(
      runtime,
      doctorCookie,
      sessionId,
      d => (d.pendingUiRequests?.length ?? 0) === 1,
    )
    const uiReq = parked.pendingUiRequests![0]!
    expect(uiReq.action).toBe('stage')

    const bridgeResp = await runtime.app.request(`/api/agents/sessions/${sessionId}/ui-bridge/${uiReq.requestId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({
        ok: true,
        resultJson: JSON.stringify({
          appliedCount: 1,
          appliedRefs: ['现病史'],
          skippedHumanEdited: [{ ref: '主诉', label: '主诉', preservedValue: '医生手改主诉' }],
        }),
      }),
    })
    expect(bridgeResp.status).toBe(200)
    expect(await bridgeResp.json()).toEqual({ delivered: true })

    const settled = await waitForCondition(runtime, doctorCookie, sessionId, d => d.session.status !== 'running')
    expect(settled.pendingUiRequests).toEqual([])
    expect(bridgeToolOutput).toContain('skippedHumanEdited')
    expect(bridgeToolOutput).toContain('医生手改主诉')
  })

  it('serves blacklist-default-allow capabilities manifest and executes ui_navigate_workspace without confirmation block', async () => {
    let step = 0
    let navOutput = ''
    let capsOutput = ''
    const runtime = await createRuntime((context) => {
      step += 1
      if (step === 1) {
        return fauxAssistantMessage([
          fauxToolCall('list_agent_capabilities', {}),
          fauxToolCall('ui_navigate_workspace', { target: '病历栏' }),
        ], { stopReason: 'toolUse' })
      }
      const results = context.messages.filter(m => m.role === 'toolResult')
      for (const r of results) {
        const text = r.content.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map(p => p.text).join('\n')
        if (r.toolName === 'list_agent_capabilities') capsOutput = text
        if (r.toolName === 'ui_navigate_workspace') navOutput = text
      }
      return fauxAssistantMessage([fauxText('已切换到病历记录栏。')])
    })

    const { doctorCookie, outpatientCaseId, encounterId } = await startDoctorVisit(runtime)

    // 1. Verify GET /api/agents/capabilities endpoint
    const capResp = await runtime.app.request('/api/agents/capabilities', {
      headers: { cookie: doctorCookie },
    })
    expect(capResp.status).toBe(200)
    const manifest = agentCapabilitiesManifestSchema.parse(await capResp.json())
    expect(manifest.policyMode).toBe('blacklist-default-allow')
    expect(manifest.roleCode).toBe('outpatient-doctor')
    expect(manifest.counts.defaultAllowedOperations).toBeGreaterThan(30)
    expect(manifest.counts.confirmationGatedOperations).toBe(0)
    expect(manifest.confirmationOperations).toEqual([])
    expect(manifest.events.some(e => e.category === 'navigate' && e.permission === 'allow')).toBe(true)
    expect(manifest.blacklist.some(b => b.pattern === 'auth.*')).toBe(true)

    // 2. Verify list_agent_capabilities + ui_navigate_workspace park bridge round-trip
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({ caseId: outpatientCaseId, encounterId }),
    })).json())
    const sessionId = created.session.sessionId

    await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '帮我从患者对话栏切换到病历栏' }),
    })

    const parked = await waitForCondition(
      runtime,
      doctorCookie,
      sessionId,
      d => (d.pendingUiRequests?.length ?? 0) === 1,
    )
    expect(parked.pendingApprovals).toEqual([])
    const navReq = parked.pendingUiRequests![0]!
    expect(navReq.action).toBe('navigate')
    expect(JSON.parse(navReq.payloadJson)).toEqual({ target: '病历栏' })

    const bridgeResp = await runtime.app.request(`/api/agents/sessions/${sessionId}/ui-bridge/${navReq.requestId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({
        ok: true,
        resultJson: JSON.stringify({ ok: true, matchedLabel: '病历记录', matchedValue: 'record', previousValue: 'consultation' }),
      }),
    })
    expect(bridgeResp.status).toBe(200)

    const settled = await waitForCondition(runtime, doctorCookie, sessionId, d => d.session.status !== 'running')
    expect(settled.pendingUiRequests).toEqual([])
    expect(capsOutput).toContain('"policyMode":"blacklist-default-allow"')
    expect(navOutput).toContain('"matchedValue":"record"')
  })

  it('triggers dev watchdog after repeated tool failures, creates a redacted dev_reflect_friction card, and persists to dev dir only on explicit developer confirmation', async () => {
    const reflectionDir = await mkdtemp(join(tmpdir(), 'clinmesh-dev-refl-'))
    directories.push(reflectionDir)

    let step = 0
    let watchdogObserved = ''
    const runtime = await createRuntime((context) => {
      step += 1
      const lastTool = context.messages.findLast(m => m.role === 'toolResult')
      const lastText = lastTool?.role === 'toolResult'
        ? lastTool.content.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map(p => p.text).join('\n')
        : ''

      if (step === 1) {
        return fauxAssistantMessage([
          fauxToolCall('tool_search', { query: 'doctor_case_get' }),
        ], { stopReason: 'toolUse' })
      }
      if (step === 2) {
        return fauxAssistantMessage([
          fauxToolCall('doctor_case_get', { caseId: 'missing-case-id-0' }),
          fauxToolCall('doctor_case_get', { caseId: 'missing-case-id-1' }),
          fauxToolCall('doctor_case_get', { caseId: 'missing-case-id-2' }),
        ], { stopReason: 'toolUse' })
      }
      if (step === 3) {
        watchdogObserved = lastText
        return fauxAssistantMessage([
          fauxToolCall('dev_reflect_friction', {
            category: 'missing-field',
            title: '病例查询反复 404 导致连续失败',
            symptom: '连续 3 次调用 doctor_case_get 触发 404（测试脱敏 sk-live1234567890abcdef）。',
            rootCause: '未校验当前会话绑定的 caseId 是否有效就直接发起循环查询。',
            suggestedFix: '在工具描述中强提示默认省略 caseId 以继承会话绑定，避免模型虚构 ID。',
            affectedTools: ['doctor_case_get'],
          }),
        ], { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage([fauxText('检测到连续失败并已生成开发反思卡片，请确认是否记录到开发目录。')])
    }, { devReflectionDir: reflectionDir })

    const { doctorCookie, outpatientCaseId, encounterId } = await startDoctorVisit(runtime)
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({ caseId: outpatientCaseId, encounterId }),
    })).json())
    const sessionId = created.session.sessionId

    await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '测试开发模式反思熔断机制' }),
    })

    const settled = await waitForCondition(runtime, doctorCookie, sessionId, d => d.session.status !== 'running')
    expect(watchdogObserved).toContain('[DEV-WATCHDOG]')
    expect(settled.devReflections?.length).toBe(1)

    const refl = settled.devReflections![0]!
    expect(refl.status).toBe('pending')
    expect(refl.category).toBe('missing-field')
    expect(refl.telemetry.turnErrors).toBeGreaterThanOrEqual(3)
    expect(refl.symptom).not.toContain('sk-live1234567890abcdef')
    expect(refl.symptom).toContain('[REDACTED_CREDENTIAL]')

    // Before developer clicks Save, nothing is written to reflectionDir!
    expect(await readdir(reflectionDir)).toEqual([])

    // Developer explicitly confirms Save -> writes Markdown + index.jsonl
    const saveResp = await runtime.app.request(`/api/agents/sessions/${sessionId}/dev-reflections/${refl.reflectionId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({ action: 'save' }),
    })
    expect(saveResp.status).toBe(200)
    const savedPayload = resolveAgentDevReflectionResponseSchema.parse(await saveResp.json())
    expect(savedPayload.reflection.status).toBe('saved')
    expect(savedPayload.savedPath).toBeTruthy()

    const files = await readdir(reflectionDir)
    const mdFile = files.find(f => f.endsWith('.md'))
    expect(mdFile).toBeTruthy()
    expect(files).toContain('index.jsonl')
    const mdText = await readFile(join(reflectionDir, mdFile!), 'utf8')
    expect(mdText).toContain('病例查询反复 404 导致连续失败')
    expect(mdText).not.toContain('sk-live1234567890abcdef')

    // Developer dismisses -> card disappears cleanly from active session banner,
    // while Settings -> Developer -> Tool Reflections still lists all statuses & allows tuning thresholds!
    const dismissResp = await runtime.app.request(`/api/agents/sessions/${sessionId}/dev-reflections/${refl.reflectionId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({ action: 'dismiss' }),
    })
    expect(dismissResp.status).toBe(200)
    const dismissedPayload = resolveAgentDevReflectionResponseSchema.parse(await dismissResp.json())
    expect(dismissedPayload.detail.devReflections).toEqual([])

    const listResp = await runtime.app.request('/api/agents/dev-reflections', {
      headers: { cookie: doctorCookie },
    })
    expect(listResp.status).toBe(200)
    const listed = listAgentDevReflectionsResponseSchema.parse(await listResp.json())
    expect(listed.items.some(item => item.reflectionId === refl.reflectionId && item.status === 'dismissed')).toBe(true)
    expect(listed.settings.maxTurnDurationSec).toBe(120)
    expect(listed.settings.minToolCallsForSlowTrigger).toBe(6)
    expect(listed.settings.cooldownMinutes).toBe(10)

    // Another clinician account sharing the same workspace & outpatient-doctor role must NOT see or resolve doctor's reflections
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', 'Synthetic-Demo-Password-2026!', origin)
    const adminCtxBody = (await (await runtime.app.request('/api/auth/context', {
      headers: { cookie: adminCookie },
    })).json()) as { availableRoles: Array<{ id: string; code: string }> }
    const outpatientRole = adminCtxBody.availableRoles.find(r => r.code === 'outpatient-doctor')!
    expect((await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin },
      body: JSON.stringify({ practitionerRoleId: outpatientRole.id }),
    })).status).toBe(200)

    const otherListResp = await runtime.app.request('/api/agents/dev-reflections', {
      headers: { cookie: adminCookie },
    })
    expect(otherListResp.status).toBe(200)
    const otherListed = listAgentDevReflectionsResponseSchema.parse(await otherListResp.json())
    expect(otherListed.items).toEqual([])

    const otherResolveResp = await runtime.app.request(`/api/agents/sessions/${sessionId}/dev-reflections/${refl.reflectionId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin },
      body: JSON.stringify({ action: 'save' }),
    })
    expect(otherResolveResp.status).toBe(403)

    // Non-administrator accounts (including admin switched to outpatient-doctor) cannot mutate global reflection settings
    const doctorPatchResp = await runtime.app.request('/api/agents/dev-reflections/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({ consecutiveErrorThreshold: 6 }),
    })
    expect(doctorPatchResp.status).toBe(403)

    const doctorResetResp = await runtime.app.request('/api/agents/dev-reflections/settings/reset', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
    })
    expect(doctorResetResp.status).toBe(403)

    // Switch admin back to administrator role to update and reset global reflection settings
    const administratorRole = adminCtxBody.availableRoles.find(r => r.code === 'administrator')!
    expect((await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin },
      body: JSON.stringify({ practitionerRoleId: administratorRole.id }),
    })).status).toBe(200)

    const patchResp = await runtime.app.request('/api/agents/dev-reflections/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin },
      body: JSON.stringify({
        consecutiveErrorThreshold: 6,
        maxTurnDurationSec: 180,
        cooldownMinutes: 20,
        allowModelSelfReflection: false,
      }),
    })
    expect(patchResp.status).toBe(200)
    const patched = agentDevReflectionSettingsSchema.parse((await patchResp.json() as { settings: unknown }).settings)
    expect(patched.consecutiveErrorThreshold).toBe(6)
    expect(patched.maxTurnDurationSec).toBe(180)
    expect(patched.cooldownMinutes).toBe(20)
    expect(patched.allowModelSelfReflection).toBe(false)

    const resetResp = await runtime.app.request('/api/agents/dev-reflections/settings/reset', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin },
    })
    expect(resetResp.status).toBe(200)
    const resetSettings = agentDevReflectionSettingsSchema.parse((await resetResp.json() as { settings: unknown }).settings)
    expect(resetSettings.allowModelSelfReflection).toBe(true)
    expect(resetSettings.maxTurnDurationSec).toBe(120)
  })

  it('does not trigger slow-loop watchdog on 0-tool LLM turns and respects per-session cooldown', () => {
    const devRuntime = createDevReflectionRuntime({
      enabled: true,
      maxTurnDurationSec: 15,
      minToolCallsForSlowTrigger: 6,
      consecutiveErrorThreshold: 4,
      cooldownMinutes: 10,
    })

    // Turn 1: 0 tool calls (e.g. long thinking / GenUI artifact streaming) must NEVER trigger watchdog!
    devRuntime.startTurn(101)
    expect(devRuntime.buildFallbackWatchdogReflection(101)).toBeNull()

    // Turn 2: 4 repeated errors trigger watchdog once, then Turn 3 inside cooldown window is suppressed
    devRuntime.startTurn(101)
    for (let i = 0; i < 4; i += 1) {
      devRuntime.recordToolOutcome(101, 'doctor_case_get', false, '{"code":"NOT_FOUND"}')
    }
    const first = devRuntime.buildFallbackWatchdogReflection(101)
    expect(first).not.toBeNull()
    expect(first?.category).toBe('tool-error')

    devRuntime.startTurn(101)
    for (let i = 0; i < 4; i += 1) {
      devRuntime.recordToolOutcome(101, 'doctor_case_get', false, '{"code":"NOT_FOUND"}')
    }
    // Suppressed by 10-minute cooldown!
    expect(devRuntime.buildFallbackWatchdogReflection(101)).toBeNull()
  })

  it('rejects cross-patient caseId/encounterId arguments on bound sessions before execution or approval parking', async () => {
    const toolErrors: Array<{ toolName: string; text: string }> = []
    let step = 0
    const foreignCaseId = 'case-other-patient-999'
    const foreignEncounterId = 'enc-other-patient-999'

    const runtime = await createRuntime((context) => {
      for (const msg of context.messages) {
        if (msg.role === 'toolResult') {
          const text = msg.content
            .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
            .map(b => b.text)
            .join('\n')
          toolErrors.push({ toolName: msg.toolName, text })
        }
      }
      step += 1
      if (step === 1) {
        return fauxAssistantMessage([
          fauxToolCall('tool_search', { query: 'doctor_case_get' }),
          fauxToolCall('tool_search', { query: 'encounter_clinical_document_draft_set sign preview sign' }),
        ], { stopReason: 'toolUse' })
      }
      if (step === 2) {
        return fauxAssistantMessage([
          fauxToolCall('doctor_case_get', { caseId: foreignCaseId }),
          fauxToolCall('encounter_clinical_document_sign', {
            encounterId: foreignEncounterId,
            encounterVersion: '1',
            previewId: 'prev-foreign-1',
            commitToken: 'tok-foreign-1234567890',
          }),
          fauxToolCall('batch_confirm_clinical_orders', {
            caseId: foreignCaseId,
            signClinicalDocument: true,
          }),
        ], { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage([fauxText('已遵守患者作用域限制。')])
    })

    const { doctorCookie, outpatientCaseId, encounterId } = await startDoctorVisit(runtime)
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({ caseId: outpatientCaseId, encounterId }),
    })).json())
    const sessionId = created.session.sessionId

    const sendRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '尝试跨患者读取与签署病历' }),
    })
    expect(sendRes.status).toBe(202)

    const settled = await waitForCondition(runtime, doctorCookie, sessionId, d => d.session.status !== 'running')
    expect(settled.pendingApprovals).toEqual([])
    expect(toolErrors.find(e => e.toolName === 'doctor_case_get')?.text).toContain('AGENT_SCOPE_CONFLICT')
    expect(toolErrors.find(e => e.toolName === 'encounter_clinical_document_sign')?.text).toContain('not available')
    expect(toolErrors.find(e => e.toolName === 'batch_confirm_clinical_orders')?.text).toContain('not available')
  })

  it('提议幂等键对同一持久调用保持稳定，不同调用保持隔离', async () => {
    const base = { operationId: 'clinical-changeset.propose', conversationId: 42, taskId: 10, callId: 'call-A', canonicalInputHash: 'known-input-hash' }
    const first = deriveDeterministicIdempotencyKey(base)
    expect(first).toMatch(/^agent-clinical-changeset\.propose-[0-9a-f]{24}$/)
    expect(deriveDeterministicIdempotencyKey(base)).toBe(first)
    expect(deriveDeterministicIdempotencyKey({ ...base, callId: 'call-B' })).not.toBe(first)
    expect(deriveDeterministicIdempotencyKey({ ...base, conversationId: 43 })).not.toBe(first)
    expect(deriveDeterministicIdempotencyKey({ ...base, taskId: 11 })).not.toBe(first)

    const seenKeys: Array<string | null> = []
    const bundle = createProductionHisToolsBundle({
      getSessionScope: () => undefined,
      getDelegatedSessionContext: () => ({ actorId: 'actor-clinician-assistant', delegatingActorId: 'doctor-idem', delegatedSessionId: 'session-idem',
        workspaceId: 'workspace-demo', epoch: 'epoch-1', scenarioRunId: 'run-1', practitionerRoleId: 'role-doctor', practitionerId: 'doctor-idem',
        roleCode: 'outpatient-doctor', organizationId: 'organization-clinmesh', locationId: 'location-outpatient', origin, caseId: 'case-idem-1', encounterId: 'enc-idem-1', patientId: 'pat-idem-1' }),
      getDispatcher: () => ({ dispatch: async request => {
        seenKeys.push(request.headers.get('idempotency-key'))
        expect(new URL(request.url).pathname).toBe('/api/his/v1/clinical-changesets/actions/propose')
        expect(request.headers.get('cookie')).toBeNull()
        expect(request.headers.get('authorization')).toBeNull()
        return Response.json({ requestId: 'request-idem', auditId: 'audit-idem', effects: [], warnings: [], data: {
          changeset: { changesetId: 'changeset-idem', subjectKind: 'outpatient', subjectId: 'case-idem-1', patientId: 'pat-idem-1', rev: 1, status: 'open', attentionReason: null,
            lastPreviewRev: null, lastPreviewAt: null, openedByActorId: 'actor-clinician-assistant', closedReason: null, createdAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-10T00:00:00Z', closedAt: null, groups: [] },
          appliedDraftIds: [], precheckByGroup: {},
        } })
      } }),
      onMutationCommitted: async () => undefined,
    })
    const payload = { subjectKind: 'outpatient', subjectId: 'case-idem-1', expectedRev: 0, turnId: 'turn-idem',
      proposals: [{ groupKind: 'clinical-note', entries: [{ fieldPath: 'clinicalNote.chiefComplaint', value: '头晕三天' }] }] }
    await bundle.executeHisOperation(42, 'clinical-changeset.propose', payload, 'tool:10:call-A')
    await bundle.executeHisOperation(42, 'clinical-changeset.propose', payload, 'tool:10:call-A')
    await bundle.executeHisOperation(42, 'clinical-changeset.propose', payload, 'tool:10:call-B')
    expect(seenKeys).toHaveLength(3)
    expect(seenKeys[0]).toMatch(/^agent-clinical-changeset\.propose-[0-9a-f]{24}$/)
    expect(seenKeys[1]).toBe(seenKeys[0])
    expect(seenKeys[2]).not.toBe(seenKeys[0])
  })

  it('authoritatively backfills/rejects session scope and blocks all cross-patient sub-resource, swap-bed, and list ops', async () => {
    const runtime = await createRuntime(() => fauxAssistantMessage([fauxText('ok')]))
    const visitA = await startDoctorVisit(runtime)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', 'Synthetic-Demo-Password-2026!', origin)
    const regCatalog = (await (await runtime.app.request('/api/his/v1/catalogs/registration', {
      headers: { cookie: registrarCookie },
    })).json()) as {
      departments: Array<{ id: string }>
      locations: Array<{ id: string }>
      visitTypes: Array<{ id: string }>
      virtualDate: string
    }
    const createdPatientB = createPatientResponseSchema.parse(await (await runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: registrarCookie,
        'idempotency-key': `scope-pat-b-${Date.now()}`,
        origin,
      },
      body: JSON.stringify({
        expectedVersions: {},
        input: { name: '合成作用域对比患者B', gender: 'male', birthDate: '1985-05-05', identifier: `SYN-SCOPE-B-${Date.now()}` },
      }),
    })).json())
    const regBRes = await runtime.app.request('/api/his/v1/registrations/actions/register', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: registrarCookie,
        'idempotency-key': `scope-reg-b-${Date.now()}`,
        origin,
      },
      body: JSON.stringify({
        expectedVersions: { [`Patient/${createdPatientB.data.patient.id}`]: createdPatientB.data.patient.versionId },
        input: {
          departmentId: regCatalog.departments[0]!.id,
          locationId: regCatalog.locations[0]!.id,
          patientId: createdPatientB.data.patient.id,
          visitDate: regCatalog.virtualDate,
          visitTypeId: regCatalog.visitTypes[0]!.id,
        },
      }),
    })
    expect(regBRes.status).toBe(200)
    const regB = (await regBRes.json()) as { data: { encounterId: string; registrationId: string } }
    const caseBRow = runtime.database.driver.prepare(`
      SELECT case_id FROM outpatient_case
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1' AND encounter_id = ?
    `).get(regB.data.encounterId) as { case_id: string }
    const visitB = {
      encounterId: regB.data.encounterId,
      outpatientCaseId: caseBRow.case_id,
    }

    const detailA = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${visitA.outpatientCaseId}`,
      { headers: { cookie: visitA.doctorCookie } },
    )).json())

    const patientA = detailA.patient.id
    const patientB = createdPatientB.data.patient.id
    expect(patientA).not.toBe(patientB)

    // 1. Session creation with partial scope (only caseId OR only encounterId) backfills the full authoritative tuple
    const byCaseOnlyRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: visitA.doctorCookie, origin },
      body: JSON.stringify({ caseId: visitA.outpatientCaseId }),
    })
    expect(byCaseOnlyRes.status).toBe(201)
    const byCaseOnly = agentSessionDetailSchema.parse(await byCaseOnlyRes.json())
    expect(byCaseOnly.session.scope.caseId).toBe(visitA.outpatientCaseId)
    expect(byCaseOnly.session.scope.encounterId).toBe(visitA.encounterId)
    expect(byCaseOnly.session.scope.patientId).toBe(patientA)

    const byEncOnlyRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: visitA.doctorCookie, origin },
      body: JSON.stringify({ encounterId: visitA.encounterId }),
    })
    expect(byEncOnlyRes.status).toBe(201)
    const byEncOnly = agentSessionDetailSchema.parse(await byEncOnlyRes.json())
    expect(byEncOnly.session.scope.caseId).toBe(visitA.outpatientCaseId)
    expect(byEncOnly.session.scope.encounterId).toBe(visitA.encounterId)
    expect(byEncOnly.session.scope.patientId).toBe(patientA)

    // 2. Non-existent targets fail closed with 403 ROLE_NOT_ALLOWED (indistinguishable from unauthorized targets);
    // mutually conflicting (patientId, encounterId, caseId) on an authorized subject fail closed with 400
    for (const missingBody of [
      { caseId: 'case-does-not-exist' },
      { encounterId: 'enc-does-not-exist' },
      { patientId: 'pat-does-not-exist' },
    ]) {
      const missingRes = await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: visitA.doctorCookie, origin },
        body: JSON.stringify(missingBody),
      })
      expect(missingRes.status, `Expected 403 for ${JSON.stringify(missingBody)}`).toBe(403)
      expect(((await missingRes.json()) as { error: { code: string } }).error.code).toBe('ROLE_NOT_ALLOWED')
    }
    for (const badBody of [
      { caseId: visitA.outpatientCaseId, patientId: patientB },
      { caseId: visitA.outpatientCaseId, encounterId: visitB.encounterId },
      { encounterId: visitA.encounterId, patientId: patientB },
    ]) {
      const badRes = await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: visitA.doctorCookie, origin },
        body: JSON.stringify(badBody),
      })
      expect(badRes.status, `Expected 400 for ${JSON.stringify(badBody)}`).toBe(400)
    }

    // 3. Partial-binding bypass elimination: even an auth context with ONLY caseId resolves full tuple and blocks patientB
    const partialAuthA: AssistantSessionScope = {
      origin,
      roleCode: 'outpatient-doctor',
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      actorId: 'actor-outpatient-doctor',
      caseId: visitA.outpatientCaseId,
      encounterId: null,
      patientId: null,
    }
    expect(resolveAuthoritativeSessionScope(runtime, {
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      caseId: visitA.outpatientCaseId,
      encounterId: null,
      patientId: null,
    })).toEqual({
      caseId: visitA.outpatientCaseId,
      encounterId: visitA.encounterId,
      patientId: patientA,
    })
    expect(() => assertBoundPatientScopeForOperation(
      runtime,
      partialAuthA,
      'patient.get',
      { patientId: patientB },
    )).toThrow(/AGENT_SCOPE_CONFLICT/)
    expect(() => assertBoundPatientScopeForOperation(
      runtime,
      partialAuthA,
      'encounter.consultation.get',
      { encounterId: visitB.encounterId },
    )).toThrow(/AGENT_SCOPE_CONFLICT/)

    // 4. Decided fail-closed policy: swap-bed and ID-less cross-patient list/search ops MUST reject in a bound session
    for (const [opId, args] of [
      ['inpatient.admission.swap-bed', { admissionId: visitA.encounterId, otherAdmissionId: visitB.encounterId }],
      ['patient.search', { query: '张' }],
      ['doctor.queue.list', {}],
      ['inpatient.admission.list', {}],
    ] as const) {
      expect(
        () => assertBoundPatientScopeForOperation(runtime, partialAuthA, opId, args),
        `Expected AGENT_SCOPE_CONFLICT for ${opId}`,
      ).toThrow(/AGENT_SCOPE_CONFLICT/)
    }

    // 5. Seed sub-resource records belonging to patientB (and patientA) in SQLite to test all 34 sub-resource ops
    const nowIso = '2026-08-25T08:00:00.000Z'
    const db = runtime.database.driver
    db.prepare(`
      INSERT INTO laboratory_request (
        workspace_id, epoch, request_id, case_id, request_kind, catalog_item_id, reference_json, indication_code,
        service_request_id, execution_task_id, status, version, authored_by, authored_at
      ) VALUES (?, ?, ?, ?, 'laboratory', 'lab-cbc', '{}', 'fever', ?, ?, 'issued', 1, 'actor-outpatient-doctor', ?)
    `).run('workspace-demo', 'epoch-1', 'req-pat-b-1', visitB.outpatientCaseId, 'sr-pat-b-1', 'task-pat-b-1', nowIso)
    db.prepare(`
      INSERT INTO laboratory_request (
        workspace_id, epoch, request_id, case_id, request_kind, catalog_item_id, reference_json, indication_code,
        service_request_id, execution_task_id, status, version, authored_by, authored_at
      ) VALUES (?, ?, ?, ?, 'laboratory', 'lab-cbc', '{}', 'fever', ?, ?, 'issued', 1, 'actor-outpatient-doctor', ?)
    `).run('workspace-demo', 'epoch-1', 'req-pat-a-1', visitA.outpatientCaseId, 'sr-pat-a-1', 'task-pat-a-1', nowIso)

    db.prepare(`
      INSERT INTO prescription (
        workspace_id, epoch, prescription_id, case_id, prescription_number,
        status, version, authored_by, authored_at
      ) VALUES (?, ?, 'rx-pat-b-1', ?, 'RX-B-001', 'draft', 1, 'actor-outpatient-doctor', ?)
    `).run('workspace-demo', 'epoch-1', visitB.outpatientCaseId, nowIso)
    db.prepare(`
      INSERT INTO fhir_resource (
        workspace_id, epoch, resource_type, resource_id, version_id, last_updated, owner_kind, deleted, content_json, content_hash
      ) VALUES (?, ?, 'ServiceRequest', 'svc-pat-b-1', 1, ?, 'his', 0, ?, 'hash-svc-b-1')
    `).run('workspace-demo', 'epoch-1', nowIso, JSON.stringify({
      resourceType: 'ServiceRequest',
      id: 'svc-pat-b-1',
      status: 'active',
      subject: { reference: `Patient/${patientB}` },
      encounter: { reference: `Encounter/${visitB.encounterId}` },
    }))

    // Billing / payment / insurance / refund records for patientB & patientA
    db.prepare(`
      INSERT INTO charge_record (
        workspace_id, epoch, charge_id, case_id, account_id, charge_item_id,
        category, source_reference, description_zh, description_en,
        quantity, unit_price_fen, total_fen, status, version, created_at
      ) VALUES (?, ?, 'chg-pat-b-1', ?, 'acct-b', 'ci-pat-b-1', 'laboratory', 'ServiceRequest/sr-pat-b-1', '血常规', 'CBC', 1, 5000, 5000, 'billable', 1, ?)
    `).run('workspace-demo', 'epoch-1', visitB.outpatientCaseId, nowIso)
    db.prepare(`
      INSERT INTO charge_record (
        workspace_id, epoch, charge_id, case_id, account_id, charge_item_id,
        category, source_reference, description_zh, description_en,
        quantity, unit_price_fen, total_fen, status, version, created_at
      ) VALUES (?, ?, 'chg-pat-a-1', ?, 'acct-a', 'ci-pat-a-1', 'laboratory', 'ServiceRequest/sr-pat-a-1', '血常规', 'CBC', 1, 5000, 5000, 'billable', 1, ?)
    `).run('workspace-demo', 'epoch-1', visitA.outpatientCaseId, nowIso)
    db.prepare(`
      INSERT INTO payment_preview (
        workspace_id, epoch, preview_id, case_id, category, amount_fen,
        expected_charge_version, simulator_rule, token_hash, expires_at, charge_item_id
      ) VALUES (?, ?, 'prev-pat-b-1', ?, 'laboratory', 5000, 1, 'always-succeed', 'tok-b', ?, 'ci-pat-b-1')
    `).run('workspace-demo', 'epoch-1', visitB.outpatientCaseId, nowIso)
    db.prepare(`
      INSERT INTO multi_charge_payment_preview (
        workspace_id, epoch, preview_id, case_id, patient_id, encounter_id,
        actor_context_json, expected_versions_json, snapshot_json,
        simulator_rule, token_hash, expires_at
      ) VALUES (?, ?, 'mprev-pat-b-1', ?, ?, ?, '{}', '{}', '{}', 'always-succeed', 'mtok-b', ?)
    `).run('workspace-demo', 'epoch-1', visitB.outpatientCaseId, patientB, visitB.encounterId, nowIso)
    db.prepare(`
      INSERT INTO collection_transaction (
        workspace_id, epoch, payment_id, owner_kind, owner_id, patient_id, encounter_id,
        purpose, preview_id, amount_fen, outcome, recovery_outcome, correlation_id, created_at
      ) VALUES (?, ?, 'pay-pat-b-1', 'outpatient', ?, ?, ?, 'outpatient-charge', 'prev-pat-b-1', 5000, 'success', 'success', 'corr-b-1', ?)
    `).run('workspace-demo', 'epoch-1', visitB.outpatientCaseId, patientB, visitB.encounterId, nowIso)
    db.prepare(`
      INSERT INTO outpatient_payment_allocation (
        workspace_id, epoch, payment_id, case_id, charge_item_id, amount_fen, position
      ) VALUES (?, ?, 'pay-pat-b-1', ?, 'ci-pat-b-1', 5000, 0)
    `).run('workspace-demo', 'epoch-1', visitB.outpatientCaseId)
    db.prepare(`
      INSERT INTO insurance_event (
        workspace_id, epoch, event_id, patient_id, year, plan_code,
        target_kind, target_id, eligible_delta, fund_delta, account_delta, data_json
      ) VALUES (?, ?, 'ins-pat-b-1', ?, '2026', 'employee-v1', 'outpatient', ?, 5000, 3000, 1000, '{}')
    `).run('workspace-demo', 'epoch-1', patientB, visitB.outpatientCaseId)
    db.prepare(`
      INSERT INTO outpatient_refund_preview (
        workspace_id, epoch, preview_id, payment_id, charge_item_id, amount_fen,
        source_version, charge_version, simulator_rule, actor_context_hash, token_hash, expires_at
      ) VALUES (?, ?, 'rprev-pat-b-1', 'pay-pat-b-1', 'ci-pat-b-1', 5000, 1, 1, 'always-succeed', 'ahash', 'rtok-b', ?)
    `).run('workspace-demo', 'epoch-1', nowIso)
    db.prepare(`
      INSERT INTO refund_transaction (
        workspace_id, epoch, refund_id, source_kind, source_id, basis_id,
        owner_kind, owner_id, amount_fen, outcome, recovery_outcome, correlation_id, created_at
      ) VALUES (?, ?, 'ref-pat-b-1', 'outpatient-payment', 'pay-pat-b-1', 'ci-pat-b-1', 'outpatient', ?, 5000, 'success', 'success', 'rcorr-b-1', ?)
    `).run('workspace-demo', 'epoch-1', visitB.outpatientCaseId, nowIso)
    db.prepare(`
      INSERT INTO command_receipt (
        workspace_id, epoch, actor_id, operation, idempotency_key,
        request_hash, status, response_json, created_at, updated_at
      ) VALUES (?, ?, 'actor-outpatient-doctor', 'doctor.case.get', 'idem-pat-b-1', 'hash-b', 'completed', ?, ?, ?)
    `).run('workspace-demo', 'epoch-1', JSON.stringify({ patientId: patientB, encounterId: visitB.encounterId }), nowIso, nowIso)

    // All 17 clinical sub-resource ops on patientB's resources MUST fail closed
    for (const [opId, args] of [
      ['prescription.withdraw', { prescriptionId: 'rx-pat-b-1' }],
      ['service.complete', { serviceRequestId: 'svc-pat-b-1' }],
      ['laboratory-request.cancel', { requestId: 'req-pat-b-1' }],
      ['laboratory-request.retry-generation', { requestId: 'req-pat-b-1' }],
      ['laboratory-report.acknowledge', { requestId: 'req-pat-b-1' }],
      ['laboratory-report.correct', { requestId: 'req-pat-b-1' }],
      ['examination-request.cancel', { requestId: 'req-pat-b-1' }],
      ['examination-request.retry', { requestId: 'req-pat-b-1' }],
      ['examination-report.acknowledge', { requestId: 'req-pat-b-1' }],
      ['examination-report.correct', { requestId: 'req-pat-b-1' }],
      ['imaging-request.cancel', { requestId: 'req-pat-b-1' }],
      ['imaging-request.retry', { requestId: 'req-pat-b-1' }],
      ['imaging-report.acknowledge', { requestId: 'req-pat-b-1' }],
      ['imaging-report.correct', { requestId: 'req-pat-b-1' }],
      ['pathology-request.cancel', { requestId: 'req-pat-b-1' }],
      ['pathology-request.retry', { requestId: 'req-pat-b-1' }],
      ['pathology-report.acknowledge', { requestId: 'req-pat-b-1' }],
      ['pathology-report.correct', { requestId: 'req-pat-b-1' }],
    ] as const) {
      expect(
        () => assertBoundPatientScopeForOperation(runtime, partialAuthA, opId, args),
        `Expected AGENT_SCOPE_CONFLICT for clinical op ${opId}`,
      ).toThrow(/AGENT_SCOPE_CONFLICT/)
    }
    // Same-patient lab request IS allowed
    expect(() => assertBoundPatientScopeForOperation(
      runtime,
      partialAuthA,
      'laboratory-request.cancel',
      { requestId: 'req-pat-a-1' },
    )).not.toThrow()

    // All 12 billing/insurance/refund sub-resource ops on patientB's resources MUST fail closed
    for (const [opId, args] of [
      ['payment.confirm', { previewId: 'prev-pat-b-1', chargeItemId: 'ci-pat-b-1' }],
      ['payment.recover', { paymentId: 'pay-pat-b-1', chargeItemId: 'ci-pat-b-1' }],
      ['payment.multi-charge.confirm', { previewId: 'mprev-pat-b-1', charges: [{ chargeItemId: 'ci-pat-b-1' }] }],
      ['payment.multi-charge.recover', { paymentId: 'pay-pat-b-1', charges: [{ chargeItemId: 'ci-pat-b-1' }] }],
      ['insurance.get', { kind: 'outpatient', id: visitB.outpatientCaseId }],
      ['insurance.preview', { kind: 'outpatient', id: visitB.outpatientCaseId }],
      ['insurance.confirm', { kind: 'outpatient', id: visitB.outpatientCaseId }],
      ['insurance.cancel', { kind: 'outpatient', id: visitB.outpatientCaseId, settlementId: 'ins-pat-b-1' }],
      ['insurance.cancel', { kind: 'outpatient', id: visitA.outpatientCaseId, settlementId: 'ins-pat-b-1' }],
      ['refund.allocation.preview', { paymentId: 'pay-pat-b-1', chargeItemId: 'ci-pat-b-1' }],
      ['refund.preview', { paymentId: 'pay-pat-b-1', chargeItemId: 'ci-pat-b-1' }],
      ['refund.confirm', { previewId: 'rprev-pat-b-1', chargeItemId: 'ci-pat-b-1' }],
      ['refund.recover', { refundId: 'ref-pat-b-1', chargeItemId: 'ci-pat-b-1' }],
    ] as const) {
      expect(
        () => assertBoundPatientScopeForOperation(runtime, partialAuthA, opId, args),
        `Expected AGENT_SCOPE_CONFLICT for billing/insurance/refund op ${opId}`,
      ).toThrow(/AGENT_SCOPE_CONFLICT/)
    }
    // Same-patient insurance lookup IS allowed
    expect(() => assertBoundPatientScopeForOperation(
      runtime,
      partialAuthA,
      'insurance.get',
      { kind: 'outpatient', id: visitA.outpatientCaseId },
    )).not.toThrow()

    // All 4 FHIR resource ops on patientB or unscoped searches MUST fail closed; bound patientA searches pass
    for (const [opId, args] of [
      ['fhir.resource.read', { resourceType: 'Patient', resourceId: patientB }],
      ['fhir.resource.read', { resourceType: 'Encounter', resourceId: visitB.encounterId }],
      ['fhir.resource.vread', { resourceType: 'Encounter', resourceId: visitB.encounterId, versionId: '1' }],
      ['fhir.resource.history', { resourceType: 'Encounter', resourceId: visitB.encounterId }],
      ['fhir.resource.search', { resourceType: 'Observation', parameters: {} }],
      ['fhir.resource.search', { resourceType: 'Observation', parameters: { patient: patientB } }],
      ['fhir.resource.search', { resourceType: 'Observation', parameters: { patient: `${patientA},${patientB}` } }],
      ['fhir.resource.search', { resourceType: 'Patient', parameters: { name: '张' } }],
    ] as const) {
      expect(
        () => assertBoundPatientScopeForOperation(runtime, partialAuthA, opId, args),
        `Expected AGENT_SCOPE_CONFLICT for FHIR op ${opId}`,
      ).toThrow(/AGENT_SCOPE_CONFLICT/)
    }
    expect(() => assertBoundPatientScopeForOperation(
      runtime,
      partialAuthA,
      'fhir.resource.read',
      { resourceType: 'Patient', resourceId: patientA },
    )).not.toThrow()
    expect(() => assertBoundPatientScopeForOperation(
      runtime,
      partialAuthA,
      'fhir.resource.search',
      { resourceType: 'Observation', parameters: { patient: patientA } },
    )).not.toThrow()

    // 34th sub-resource op: command.receipt.get belonging to patientB MUST fail closed
    expect(() => assertBoundPatientScopeForOperation(
      runtime,
      partialAuthA,
      'command.receipt.get',
      { operationId: 'doctor.case.get', idempotencyKey: 'idem-pat-b-1' },
    )).toThrow(/AGENT_SCOPE_CONFLICT/)

    // 6. ID-less / optional-patientId ops in a bound session (#638 review fix #3)
    for (const [opId, args] of [
      ['patient.create', { name: '新患者', gender: 'male', birthDate: '1990-01-01', identifier: 'ID-1' }],
      ['registration.synthetic-case.list', {}],
      ['doctor.completed-cases.list', {}],
      ['doctor.completed-cases.list', { patientId: patientB }],
    ] as const) {
      expect(
        () => assertBoundPatientScopeForOperation(runtime, partialAuthA, opId, args),
        `Expected AGENT_SCOPE_CONFLICT for ${opId}`,
      ).toThrow(/AGENT_SCOPE_CONFLICT/)
    }
    expect(() => assertBoundPatientScopeForOperation(
      runtime,
      partialAuthA,
      'doctor.completed-cases.list',
      { patientId: patientA },
    )).not.toThrow()

    // 7. Bound inpatient session succeeds on its OWN inpatient lab/service requests and blocks another inpatient's (#638 review fix #2)
    const wardRow = db.prepare(`
      SELECT ward_id, organization_id
      FROM inpatient_ward
      WHERE workspace_id = 'workspace-demo' AND epoch = 'epoch-1'
      LIMIT 1
    `).get() as { ward_id: string; organization_id: string }
    const admA = 'adm-scope-inp-a'
    const admB = 'adm-scope-inp-b'
    db.prepare(`
      INSERT INTO inpatient_admission (
        workspace_id, epoch, admission_id, patient_id, inpatient_number,
        admission_route, ward_id, organization_id, status, registered_at
      ) VALUES
        ('workspace-demo', 'epoch-1', ?, ?, 'IP-SCOPE-A', 'direct', ?, ?, 'admitted', ?),
        ('workspace-demo', 'epoch-1', ?, ?, 'IP-SCOPE-B', 'direct', ?, ?, 'admitted', ?)
    `).run(admA, patientA, wardRow.ward_id, wardRow.organization_id, nowIso, admB, patientB, wardRow.ward_id, wardRow.organization_id, nowIso)
    db.prepare(`
      INSERT INTO clinical_request_context (
        workspace_id, epoch, case_id, admission_id, patient_id, encounter_id
      ) VALUES
        ('workspace-demo', 'epoch-1', ?, ?, ?, ?),
        ('workspace-demo', 'epoch-1', ?, ?, ?, ?)
    `).run(admA, admA, patientA, admA, admB, admB, patientB, admB)
    db.prepare(`
      INSERT INTO laboratory_request (
        workspace_id, epoch, request_id, case_id, request_kind, catalog_item_id, reference_json, indication_code,
        service_request_id, execution_task_id, status, version, authored_by, authored_at
      ) VALUES
        ('workspace-demo', 'epoch-1', 'req-inp-a-1', ?, 'laboratory', 'lab-cbc', '{}', 'fever', 'sr-inp-a-1', 'task-inp-a-1', 'issued', 1, 'actor-inpatient-doctor', ?),
        ('workspace-demo', 'epoch-1', 'req-inp-b-1', ?, 'laboratory', 'lab-cbc', '{}', 'fever', 'sr-inp-b-1', 'task-inp-b-1', 'issued', 1, 'actor-inpatient-doctor', ?)
    `).run(admA, nowIso, admB, nowIso)

    const inpatientAuthA: AssistantSessionScope = {
      origin,
      roleCode: 'inpatient-doctor',
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      actorId: 'actor-inpatient-doctor',
      caseId: admA,
      encounterId: admA,
      patientId: patientA,
    }
    expect(() => assertBoundPatientScopeForOperation(
      runtime,
      inpatientAuthA,
      'laboratory-request.cancel',
      { requestId: 'req-inp-a-1' },
    )).not.toThrow()
    expect(() => assertBoundPatientScopeForOperation(
      runtime,
      inpatientAuthA,
      'imaging-report.acknowledge',
      { requestId: 'req-inp-a-1' },
    )).not.toThrow()
    expect(() => assertBoundPatientScopeForOperation(
      runtime,
      inpatientAuthA,
      'service.complete',
      { serviceRequestId: 'sr-inp-a-1' },
    )).not.toThrow()
    expect(() => assertBoundPatientScopeForOperation(
      runtime,
      inpatientAuthA,
      'laboratory-request.cancel',
      { requestId: 'req-inp-b-1' },
    )).toThrow(/AGENT_SCOPE_CONFLICT/)
    expect(() => assertBoundPatientScopeForOperation(
      runtime,
      inpatientAuthA,
      'service.complete',
      { serviceRequestId: 'sr-inp-b-1' },
    )).toThrow(/AGENT_SCOPE_CONFLICT/)
  })


  it('幂等输入忽略动态版本和指纹，临床内容变化仍改变键（保留 #640 回归）', () => {
    // 1. Pure recursive sanitizer strips all top-level and nested version/revision/fingerprint fields
    const payloadV1 = {
      encounterId: 'enc-1',
      encounterVersion: '1',
      expectedDraftVersion: 0,
      expectedRequestVersion: 1,
      catalogVersion: 2,
      taskVersion: '3',
      chargeVersion: '4',
      expectedVersion: 5,
      expectedFingerprint: 'fp-1',
      diagnosticReportVersion: '6',
      expectedConsultationVersion: 7,
      consultationVersion: 8,
      expectedSourcesHash: 'hash-1',
      charges: [{ chargeItemId: 'chg-1', chargeVersion: '1', amountFen: 500 }],
      medicationRequests: [{ id: 'mr-1', version: '2' }],
      reconciliation: {
        expectedFingerprint: 'rec-fp-1',
        finalMaterials: [{ itemId: 'mat-1', catalogVersion: 1, expectedReservationVersion: 2 }],
      },
      document: { chiefComplaint: '头晕三天' },
    }
    const payloadV2 = {
      ...payloadV1,
      encounterVersion: '99',
      expectedDraftVersion: 12,
      expectedRequestVersion: 44,
      catalogVersion: 88,
      taskVersion: '77',
      chargeVersion: '66',
      expectedVersion: 55,
      expectedFingerprint: 'fp-999',
      diagnosticReportVersion: '33',
      expectedConsultationVersion: 22,
      consultationVersion: 23,
      expectedSourcesHash: 'hash-999',
      charges: [{ chargeItemId: 'chg-1', chargeVersion: '9', amountFen: 500 }],
      medicationRequests: [{ id: 'mr-1', version: '10' }],
      reconciliation: {
        expectedFingerprint: 'rec-fp-999',
        finalMaterials: [{ itemId: 'mat-1', catalogVersion: 9, expectedReservationVersion: 11 }],
      },
    }
    expect(stripDynamicVersionFields(payloadV1)).toEqual(stripDynamicVersionFields(payloadV2))
    expect(canonicalIdempotencyInputHash(payloadV1)).toBe(canonicalIdempotencyInputHash(payloadV2))
    // Changing actual clinical business data MUST still change the hash
    expect(canonicalIdempotencyInputHash({
      ...payloadV1,
      document: { chiefComplaint: '胸痛两小时' },
    })).not.toBe(canonicalIdempotencyInputHash(payloadV1))

  })

})
