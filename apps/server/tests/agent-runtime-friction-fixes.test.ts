import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai'
import {
  agentSessionDetailSchema,
  LLM_RUNTIME_HEADERS,
} from '@clinmesh/contracts/agent-sessions'
import {
  apiErrorSchema,
  doctorCaseDetailSchema,
} from '@clinmesh/contracts/his'
import {
  acuteBronchitis,
  caseBundle,
  createImagingRuntime,
  generateCase,
  mutation as imagingMutation,
  signIn as imagingSignIn,
  startConsultation as startImagingConsultation,
} from './fixtures/imaging-scenario.ts'
import { payOutpatientInvestigation } from './fixtures/pay-outpatient-investigation.ts'
import {
  createDevReflectionRuntime,
  createProductionHisToolsBundle,
} from '../src/modules/agent-runtime/index.ts'
import { compactHisOperationOutput } from '../src/modules/agent-runtime/application/agent-his-tools.ts'
import { createVisibleCaseReader } from '../src/modules/agent-runtime/application/agent-clinical-reader.ts'
import type { CustomMockResponder } from '../src/infrastructure/agents/byok-provider-resolver.ts'
import type { JsonChatCompletionsProvider } from '../src/infrastructure/ai/openai-chat-completions.ts'
import {
  persona,
  signIn,
  startConsultationCase,
  StubSyntheaProvider,
} from './fixtures/consultation.ts'
import {
  defaultOutpatientGateDocument,
  satisfyOutpatientOrderPrerequisites,
  signInitialOutpatientDocument,
} from './fixtures/outpatient-order-gate.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'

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
      return { content: JSON.stringify({ reply: '胸口压榨感持续约二十分钟，向左肩放射并伴冷汗。' }), model: 'synthetic-consultation' }
    }
    return { content: JSON.stringify(persona), model: 'synthetic-persona' }
  },
}

async function createRuntime(mockResponder: CustomMockResponder) {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-agent-friction-'))
  directories.push(dir)
  const runtime = await createClinMeshRuntime({
    authBaseUrl: origin,
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    chatCompletionsProvider: personaProvider,
    consultationModel: 'synthetic-consultation',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    databasePath: join(dir, 'clinmesh.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!',
    migrationMode: 'apply',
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
        'idempotency-key': `start-friction-${Date.now()}`,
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
  timeoutMs = 10_000,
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

describe('Clinician Assistant runtime friction fixes (#981)', () => {
  it('normalizes cross-kind fields in emit_clinical_suggestions, rejects all-invalid payloads, and succeeds inside codemode', async () => {
    const seenByCallId = new Map<string, { toolName: string; isError: boolean; text: string }>()
    let step = 0
    const runtime = await createRuntime((context) => {
      for (const msg of context.messages) {
        if (msg.role === 'toolResult') {
          const text = msg.content
            .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
            .map(b => b.text)
            .join('\n')
          seenByCallId.set(msg.toolCallId, { toolName: msg.toolName, isError: msg.isError, text })
        }
      }
      step += 1
      if (step === 1) {
        // Direct call with cross-kind extraneous fields from the flat JSON schema
        return fauxAssistantMessage([
          fauxToolCall('emit_clinical_suggestions', {
            suggestions: [
              {
                id: 's-ask',
                kind: 'ask-patient',
                label: '追问胸痛放射与大汗',
                question: '胸口闷痛有没有向左肩放射或出冷汗？',
                reason: '筛查急性冠脉综合征红旗症状',
                target: 'record', // extraneous cross-kind field
              },
              {
                id: 's-act',
                kind: 'assistant-action',
                label: '打包核对病历与检查',
                prompt: '请核对并补齐病历草稿与主诊断草稿，并打包心电图和肌钙蛋白申请待医生确认。',
                requiresConfirmationHint: true,
                reason: '模型常顺手附带的跨 kind 字段', // previously caused strict parse drop!
              },
              {
                id: 's-inspect',
                kind: 'inspect-record',
                label: '查看指南要点',
                target: 'guidelines',
                reason: '核对 ACS 评估门禁', // previously caused strict parse drop!
                field: 'not-a-record-field', // invalid field on non-record target should be stripped, not drop item
              },
            ],
          }),
        ], { stopReason: 'toolUse' })
      }
      if (step === 2) {
        // All-invalid payload should return isError: true rather than silent count: 0
        return fauxAssistantMessage([
          fauxToolCall('emit_clinical_suggestions', {
            suggestions: [
              {
                id: 'bad-action',
                kind: 'assistant-action',
                label: '缺少 prompt 的操作',
              },
            ],
          }),
        ], { stopReason: 'toolUse' })
      }
      if (step === 3) {
        // Calling emit_clinical_suggestions inside QuickJS codemode must succeed without structuredOutputSchema error!
        return fauxAssistantMessage([
          fauxToolCall('codemode', {
            code: `
              const res = await tools.emit_clinical_suggestions({
                suggestions: [
                  {
                    id: 'cm-act',
                    kind: 'assistant-action',
                    label: '沙箱发出的推荐动作',
                    prompt: '请核查患者最新检验指标并总结。',
                    reason: '跨 kind 字段应自动清洗',
                  },
                ],
              });
              console.log(JSON.stringify(res));
            `,
          }),
        ], { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage([fauxText('已完成临床推荐输出验证。')])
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
      body: JSON.stringify({ content: '验证推荐芯片清洗与沙箱调用' }),
    })
    expect(sendRes.status).toBe(202)
    const settled = await waitForCondition(runtime, doctorCookie, sessionId, d => d.session.status !== 'running')

    const seenToolResults = [...seenByCallId.values()]
    const emitResults = seenToolResults.filter(r => r.toolName === 'emit_clinical_suggestions')
    expect(emitResults).toHaveLength(2)

    const firstEmit = JSON.parse(emitResults[0]!.text) as { ok: boolean; count: number; suggestions: Array<{ id: string }> }
    expect(emitResults[0]!.isError).toBe(false)
    expect(firstEmit.ok).toBe(true)
    expect(firstEmit.count).toBe(3)
    expect(firstEmit.suggestions.map(s => s.id)).toEqual(['s-ask', 's-act', 's-inspect'])

    const secondEmit = emitResults[1]!
    expect(secondEmit.isError).toBe(true)
    expect(secondEmit.text).toContain('dropped')

    const codemodeResult = seenToolResults.find(r => r.toolName === 'codemode')
    expect(codemodeResult).toBeDefined()
    expect(codemodeResult!.isError).toBe(false)
    expect(codemodeResult!.text).toContain('"count":1')
    expect(codemodeResult!.text).toContain('cm-act')

    expect(settled.ambientState?.latestSuggestedActions.map(a => a.id)).toEqual(['cm-act'])
  })

  it('revises and re-signs an already-signed clinical document in batch_confirm_clinical_orders when a newer draft exists', async () => {
    const batchReceipts: string[] = []
    let step = 0
    const runtime = await createRuntime((context) => {
      for (const msg of context.messages) {
        if (msg.role === 'toolResult' && msg.toolName === 'batch_confirm_clinical_orders') {
          const text = msg.content
            .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
            .map(b => b.text)
            .join('\n')
          batchReceipts.push(text)
        }
      }
      step += 1
      if (step === 1) {
        return fauxAssistantMessage([
          fauxToolCall('batch_confirm_clinical_orders', {
            title: '修订重签更新后的门诊病历',
            signClinicalDocument: true,
          }),
        ], { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage([fauxText('已完成病历正式修订重签。')])
    })

    const { doctorCookie, outpatientCaseId, encounterId } = await startDoctorVisit(runtime)
    await signInitialOutpatientDocument(runtime, doctorCookie, outpatientCaseId, {
      assessment: '初诊待查：拟先完善心电图及肌钙蛋白排查急性冠脉综合征。',
    }, origin)

    // Save an updated draft AFTER initial signing (simulating post-ECG/lab NSTEMI upgrade)
    const beforeDraftCase = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${outpatientCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(beforeDraftCase.clinicalDocument?.signed).toHaveLength(1)

    const updatedAssessment = '结合动态高敏肌钙蛋白升高及心电图 ST 段压低，修正诊断为非 ST 段抬高型心肌梗死（NSTEMI），建议立即收住心内科监护。'
    const draftSaveRes = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/clinical-document/draft`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        'idempotency-key': `revise-draft-${Date.now()}`,
      },
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${encounterId}`]: beforeDraftCase.encounter.versionId },
        input: {
          expectedDraftVersion: beforeDraftCase.clinicalDocument?.draft?.version ?? 0,
          document: {
            ...defaultOutpatientGateDocument,
            assessment: updatedAssessment,
          },
        },
      }),
    })
    expect(draftSaveRes.status).toBe(200)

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
      body: JSON.stringify({ content: '请将更新后的病历草稿正式修订重签' }),
    })
    expect(sendRes.status).toBe(202)

    const parked = await waitForCondition(runtime, doctorCookie, sessionId, d => (d.pendingApprovals?.length ?? 0) === 1)
    const approval = parked.pendingApprovals![0]!
    expect((approval.details ?? []).some(d => d.label.includes('修订'))).toBe(true)

    const approveRes = await runtime.app.request(
      `/api/agents/sessions/${sessionId}/approvals/${approval.approvalId}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
        body: JSON.stringify({ approved: true }),
      },
    )
    expect(approveRes.status).toBe(200)

    await waitForCondition(runtime, doctorCookie, sessionId, d => d.session.status !== 'running')

    const afterCase = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${outpatientCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(afterCase.clinicalDocument?.signed).toHaveLength(2)
    const latestSigned = afterCase.clinicalDocument!.signed.at(-1)!
    expect(latestSigned.revisionNumber).toBe(2)
    expect(latestSigned.content.assessment).toBe(updatedAssessment)

    const parsedReceipt = JSON.parse(batchReceipts.at(-1) ?? '{}') as {
      ok?: boolean
      items?: Array<{ step: string; ok: boolean; detail?: string }>
    }
    expect(parsedReceipt.ok).toBe(true)
    expect(parsedReceipt.items?.[0]?.detail).toContain('修订')
  })

  it('does not inflate devReflection turnToolCalls with internal HIS sub-calls inside macros', async () => {
    const devReflection = createDevReflectionRuntime({ enabled: true, maxTurnToolCalls: 10 })
    const conversationId = 9811
    devReflection.startTurn(conversationId)

    let dispatchCount = 0
    const bundle = createProductionHisToolsBundle({
      devReflection,
      getDispatcher: () => ({
        dispatch: async (request) => {
          dispatchCount += 1
          const url = new URL(request.url)
          if (url.pathname.includes('/laboratory')) {
            return new Response(JSON.stringify({
              total: 1,
              items: [{ id: 'lab-tsh', nameZh: '促甲状腺激素测定', code: '1200604A' }],
            }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          return new Response(JSON.stringify({
            id: 'case-1',
            encounter: { id: 'enc-1', versionId: '1', status: 'in-progress' },
            patient: { id: 'pat-1', name: '测试患者' },
            items: [],
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        },
      }),
      getAuthContext: () => ({
        origin,
        roleCode: 'outpatient-doctor',
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        caseId: 'case-1',
        encounterId: 'enc-1',
        patientId: 'pat-1',
      }),
      onMutationCommitted: async () => undefined,
    })

    const fakeApi = {
      conversationId,
      taskId: 1,
      callId: 'call-1',
      now: () => Date.now(),
    } as never

    const briefingTool = bundle.macroTools.find(t => t.name === 'macro_clinical_briefing')!
    const catalogSearchTool = bundle.macroTools.find(t => t.name === 'macro_search_clinical_catalog')!

    await briefingTool.execute({}, fakeApi, {} as never)
    await catalogSearchTool.execute({ kind: 'laboratory', queries: ['TSH', 'HbA1c', 'NT-proBNP', 'D-dimer'] }, fakeApi, {} as never)

    // 3 internal HTTP calls in briefing + 4 in catalog search = 7 dispatches,
    // but Dev Watchdog must only count 2 top-level model macro calls!
    expect(dispatchCount).toBe(7)
    expect(devReflection.getTelemetry(conversationId).turnToolCalls).toBe(2)
  })

  it('expands common clinical laboratory abbreviations (TSH, HbA1c, NT-proBNP) in macro_search_clinical_catalog', async () => {
    const requestedQueries: string[] = []
    const bundle = createProductionHisToolsBundle({
      getDispatcher: () => ({
        dispatch: async (request) => {
          const url = new URL(request.url)
          const q = url.searchParams.get('query') ?? ''
          requestedQueries.push(q)
          const items = q.includes('甲状腺')
            ? [{ id: 'lab-tsh', nameZh: '促甲状腺激素测定', code: '1200604A' }]
            : q.includes('糖化血红蛋白')
              ? [{ id: 'lab-hba1c', nameZh: '糖化血红蛋白测定', code: '1100301A' }]
              : q.includes('利钠肽')
                ? [{ id: 'lab-bnp', nameZh: '氨基末端脑利钠肽前体测定', code: '2100704A' }]
                : []
          return new Response(JSON.stringify({ total: items.length, items }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      }),
      getAuthContext: () => ({
        origin,
        roleCode: 'outpatient-doctor',
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        caseId: 'case-lab-1',
        encounterId: 'enc-lab-1',
        patientId: 'pat-lab-1',
      }),
      onMutationCommitted: async () => undefined,
    })

    const searchTool = bundle.macroTools.find(t => t.name === 'macro_search_clinical_catalog')!
    const res = await searchTool.execute(
      { kind: 'laboratory', queries: ['TSH', 'HbA1c', 'NT-proBNP'] },
      { conversationId: 9812, taskId: 1, callId: 'c1', now: () => Date.now() } as never,
      {} as never,
    )
    const text = (res as { output?: Array<{ text?: string }> }).output?.[0]?.text ?? '{}'
    const parsed = JSON.parse(text) as { results: Record<string, Array<{ id: string }>> }
    expect(parsed.results.TSH).toHaveLength(1)
    expect(parsed.results.HbA1c).toHaveLength(1)
    expect(parsed.results['NT-proBNP']).toHaveLength(1)
    expect(requestedQueries).toContain('甲状腺')
    expect(requestedQueries).toContain('糖化血红蛋白')
    expect(requestedQueries).toContain('利钠肽')
  })

  it('hoists misplaced sourceTurnId/sourceTurnSequence/roundNumber inside patch for macro_clinical_document_patch_draft', async () => {
    const runtime = await createRuntime(() => fauxAssistantMessage([fauxText('ok')]))
    const { doctorCookie, outpatientCaseId, encounterId } = await startDoctorVisit(runtime)
    const bundle = createProductionHisToolsBundle({
      getDispatcher: () => ({ dispatch: async req => await runtime.app.request(req) }),
      getAuthContext: () => ({
        origin,
        cookie: doctorCookie,
        roleCode: 'outpatient-doctor',
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        caseId: outpatientCaseId,
        encounterId,
      }),
      onMutationCommitted: async () => undefined,
    })
    const patchTool = bundle.macroTools.find(t => t.name === 'macro_clinical_document_patch_draft')!
    const res = await patchTool.execute(
      {
        patch: {
          historyOfPresentIllness: '胸痛持续 20 分钟伴大汗。',
          sourceTurnId: 'turn-1',
          sourceTurnSequence: 2,
          roundNumber: 1,
        },
      },
      {
        conversationId: 9813,
        taskId: 1,
        callId: 'c-patch',
        now: () => Date.now(),
        commit: async () => undefined,
      } as never,
      {} as never,
    )
    const toolRes = res as { isError?: boolean; output?: Array<{ text?: string }> }
    expect(toolRes.isError).toBe(false)
    expect(toolRes.output?.[0]?.text).toContain('"ok":true')
  })

  it('surfaces actionable diagnostics for diagnosis CATALOG_CONFLICT, consultation clue errors, and 400 INVALID_INPUT Zod paths', async () => {
    const runtime = await createRuntime(() => fauxAssistantMessage([fauxText('ok')]))
    const { doctorCookie, outpatientCaseId, encounterId } = await startDoctorVisit(runtime)
    const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${outpatientCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())

    // 1. Diagnosis CATALOG_CONFLICT names the failing catalogItemId
    const badDiagId = 'diag-nonexistent-xyz-981'
    const diagRes = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/diagnosis/draft`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        'idempotency-key': `bad-diag-${Date.now()}`,
      },
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${encounterId}`]: detail.encounter.versionId },
        input: {
          expectedDraftVersion: detail.diagnosis?.draftVersion ?? 0,
          entries: [{ catalogItemId: badDiagId, role: 'primary', verificationStatus: 'provisional' }],
        },
      }),
    })
    expect(diagRes.status).toBe(409)
    const diagErr = apiErrorSchema.parse(await diagRes.json())
    expect(diagErr.error.code).toBe('CATALOG_CONFLICT')
    expect(diagErr.error.message).toContain(badDiagId)

    // 2. Consultation clue unknown concept names the rejected conceptCode + allowed codes
    const patientTurn = detail.consultation?.turns.find(t => t.kind === 'text' && t.speaker === 'patient')
    expect(patientTurn).toBeDefined()
    const badConceptRes = await runtime.app.request(`/api/his/v1/doctor/cases/${outpatientCaseId}/consultation-clues`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        'idempotency-key': `bad-clue-concept-${Date.now()}`,
      },
      body: JSON.stringify({
        input: {
          throughSequence: patientTurn!.sequence,
          clues: [{
            conceptCode: 'unknown_fake_concept_981',
            assertion: 'present',
            subject: 'patient',
            temporality: 'current',
            speechAct: 'statement',
            sourceRefs: [{ turnId: patientTurn!.id, quote: patientTurn!.messageText.slice(0, 6) }],
          }],
        },
      }),
    })
    expect(badConceptRes.status).toBe(409)
    const badConceptErr = apiErrorSchema.parse(await badConceptRes.json())
    expect(badConceptErr.error.reason).toBe('CONSULTATION_CLUE_CONCEPT_UNKNOWN')
    expect(badConceptErr.error.message).toContain('unknown_fake_concept_981')
    expect(badConceptErr.error.message).toContain('概念码')

    // 3. Consultation clue out-of-range throughSequence names the offending sequence
    const badSourceRes = await runtime.app.request(`/api/his/v1/doctor/cases/${outpatientCaseId}/consultation-clues`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        'idempotency-key': `bad-clue-source-${Date.now()}`,
      },
      body: JSON.stringify({
        input: {
          throughSequence: 999,
          clues: [],
        },
      }),
    })
    expect(badSourceRes.status).toBe(409)
    const badSourceErr = apiErrorSchema.parse(await badSourceRes.json())
    expect(badSourceErr.error.reason).toBe('CONSULTATION_CLUE_SOURCE_INVALID')
    expect(badSourceErr.error.message).toContain('999')

    // 4. Structured HTTP 400 INVALID_INPUT surfaces safe Zod field paths
    const badPreviewRes = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/clinical-document/actions/preview-sign`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        'idempotency-key': `bad-preview-${Date.now()}`,
      },
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${encounterId}`]: detail.encounter.versionId },
        input: {},
      }),
    })
    expect(badPreviewRes.status).toBe(400)
    const badPreviewErr = apiErrorSchema.parse(await badPreviewRes.json())
    expect(badPreviewErr.error.code).toBe('INVALID_INPUT')
    expect(badPreviewErr.error.message).toContain('input.expectedDraftVersion')

    // 5. Custom fallback invalidInputMessage preserves Zod field paths (not swallowed)
    const badServiceRes = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/services/svc-1/actions/order`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        'idempotency-key': `bad-svc-${Date.now()}`,
      },
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${encounterId}`]: detail.encounter.versionId },
        input: { clinicalOverride: { reason: '' } },
      }),
    })
    expect(badServiceRes.status).toBe(400)
    const badServiceErr = apiErrorSchema.parse(await badServiceRes.json())
    expect(badServiceErr.error.code).toBe('INVALID_INPUT')
    expect(badServiceErr.error.message).toContain('The Hospital Service order request is invalid')
    expect(badServiceErr.error.message).toContain('input.clinicalOverride')

    // 6. Non-outpatient module routes (e.g. inpatient referrals) also surface Zod field paths
    const badReferralRes = await runtime.app.request('/api/his/v1/inpatient/referrals', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        'idempotency-key': `bad-ref-${Date.now()}`,
      },
      body: JSON.stringify({
        input: { encounterId, encounterVersion: detail.encounter.versionId, wardId: 'ward-general' },
      }),
    })
    expect(badReferralRes.status).toBe(400)
    const badReferralErr = apiErrorSchema.parse(await badReferralRes.json())
    expect(badReferralErr.error.code).toBe('INVALID_INPUT')
    expect(badReferralErr.error.message).toContain('input.reason')

    // 7. Strict root unrecognized_keys surfaces the rejected key name
    const badNoMedRes = await runtime.app.request(
      `/api/his/v1/encounters/${encounterId}/medication-conclusion/actions/confirm-no-medication`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: doctorCookie,
          origin,
          'idempotency-key': `bad-nomed-${Date.now()}`,
        },
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${encounterId}`]: detail.encounter.versionId },
          input: { expectedDraftVersion: 0, reason: 'unexpected-field' },
          unexpectedRootKey: true,
        }),
      },
    )
    expect(badNoMedRes.status).toBe(400)
    const badNoMedErr = apiErrorSchema.parse(await badNoMedRes.json())
    expect(badNoMedErr.error.code).toBe('INVALID_INPUT')
    expect(badNoMedErr.error.message).toContain('unexpectedRootKey')
  })

  it('hoists misplaced meta keys inside macro_clinical_document_patch_draft.patch through the real pi-durable tool validation harness', async () => {
    const toolResults: Array<{ toolName: string; isError: boolean; text: string }> = []
    let step = 0
    const runtime = await createRuntime((context) => {
      for (const msg of context.messages) {
        if (msg.role === 'toolResult') {
          const text = msg.content
            .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
            .map(b => b.text)
            .join('\n')
          toolResults.push({ toolName: msg.toolName, isError: msg.isError, text })
        }
      }
      step += 1
      if (step === 1) {
        return fauxAssistantMessage([
          fauxToolCall('macro_clinical_document_patch_draft', {
            patch: {
              historyOfPresentIllness: '快走后胸闷 3 周，持续数分钟缓解。',
              sourceTurnId: 'turn-1',
              sourceTurnSequence: 1,
              roundNumber: 1,
            },
          }),
        ], { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage([fauxText('PATCH_HARNESS_DONE')])
    })

    const { doctorCookie, outpatientCaseId, encounterId } = await startDoctorVisit(runtime)
    const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${outpatientCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())

    const sessionRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({
        title: '补丁宏真实校验层验证',
        encounterId,
        caseId: outpatientCaseId,
        patientId: detail.patient.id,
      }),
    })
    const { session } = agentSessionDetailSchema.parse(await sessionRes.json())

    const sendRes = await runtime.app.request(`/api/agents/sessions/${session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
        [LLM_RUNTIME_HEADERS.provider]: 'mock',
        [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
      },
      body: JSON.stringify({ content: '帮我增量写入病历' }),
    })
    expect(sendRes.status).toBe(202)
    await waitForCondition(runtime, doctorCookie, session.sessionId, d => d.session.status === 'idle', 10_000)

    const patchResult = toolResults.find(r => r.toolName === 'macro_clinical_document_patch_draft')
    expect(patchResult).toBeDefined()
    expect(patchResult!.isError).toBe(false)
    expect(patchResult!.text).toContain('"ok":true')
  })

  it('batch_confirm_clinical_orders executes confirmNoMedicationReason without illegal reason key and supports bundled inpatientReferral', async () => {
    const batchResults: Array<{ isError: boolean; text: string }> = []
    let step = 0
    let activeCaseId = ''
    let activeEncounterId = ''

    const runtime = await createRuntime((context) => {
      for (const msg of context.messages) {
        if (msg.role === 'toolResult' && msg.toolName === 'batch_confirm_clinical_orders') {
          const text = msg.content
            .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
            .map(b => b.text)
            .join('\n')
          batchResults.push({ isError: msg.isError, text })
        }
      }
      step += 1
      if (step === 1) {
        return fauxAssistantMessage([
          fauxToolCall('batch_confirm_clinical_orders', {
            title: '确诊 + 无需门诊用药 + 开立住院证 + 完诊',
            caseId: activeCaseId,
            encounterId: activeEncounterId,
            confirmDiagnosis: true,
            confirmNoMedicationReason: '确诊 NSTEMI 病情高危，转心内科住院按路径治疗，门诊不予开药',
            inpatientReferral: {
              wardId: 'ward-general',
              wardName: '心内一病区',
              reason: '急性非 ST 段抬高型心肌梗死高危，需住院监护与早期介入评估',
            },
            completeEncounter: true,
          }),
        ], { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage([fauxText('BATCH_NO_MED_REFERRAL_DONE')])
    })

    const started = await startDoctorVisit(runtime)
    const { doctorCookie } = started
    activeCaseId = started.outpatientCaseId
    activeEncounterId = started.encounterId
    await signInitialOutpatientDocument(runtime, doctorCookie, activeCaseId)

    const catalog = await (await runtime.app.request('/api/his/v1/catalogs/clinical', {
      headers: { cookie: doctorCookie },
    })).json() as { diagnoses: Array<{ id: string }> }
    const primaryDiag = catalog.diagnoses[0]!

    const detail0 = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${activeCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const diagDraftRes = await runtime.app.request(`/api/his/v1/encounters/${activeEncounterId}/diagnosis/draft`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        'idempotency-key': `batch-nomed-diag-${Date.now()}`,
      },
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${activeEncounterId}`]: detail0.encounter.versionId },
        input: {
          expectedDraftVersion: detail0.diagnosis?.draftVersion ?? 0,
          entries: [{ catalogItemId: primaryDiag.id, role: 'primary', verificationStatus: 'confirmed' }],
        },
      }),
    })
    expect(diagDraftRes.status).toBe(200)

    const sessionRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({
        title: '批量无需用药与转住院验证',
        encounterId: activeEncounterId,
        caseId: activeCaseId,
        patientId: detail0.patient.id,
      }),
    })
    const { session } = agentSessionDetailSchema.parse(await sessionRes.json())

    const sendRes = await runtime.app.request(`/api/agents/sessions/${session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
        [LLM_RUNTIME_HEADERS.provider]: 'mock',
        [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
      },
      body: JSON.stringify({ content: '确认诊断，不用开药，转住院并完诊' }),
    })
    expect(sendRes.status).toBe(202)

    const parked = await waitForCondition(
      runtime,
      doctorCookie,
      session.sessionId,
      d => (d.pendingApprovals?.length ?? 0) === 1,
      10_000,
    )
    const approval = parked.pendingApprovals![0]!
    expect((approval.details ?? []).some(d => d.label.includes('确认无需用药'))).toBe(true)
    expect((approval.details ?? []).some(d => d.label.includes('住院证'))).toBe(true)

    const approveRes = await runtime.app.request(
      `/api/agents/sessions/${session.sessionId}/approvals/${approval.approvalId}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
        body: JSON.stringify({ approved: true }),
      },
    )
    expect(approveRes.status).toBe(200)

    await waitForCondition(runtime, doctorCookie, session.sessionId, d => d.session.status === 'idle', 10_000)

    expect(batchResults.length).toBeGreaterThanOrEqual(1)
    const finalBatch = batchResults.at(-1)!
    expect(finalBatch.isError).toBe(false)
    expect(finalBatch.text).toContain('"status":"succeeded"')
    expect(finalBatch.text).toContain('"failedCount":0')
    expect(finalBatch.text).toContain('确认无需用药结论')
    expect(finalBatch.text).toContain('开立住院证')
    expect(finalBatch.text).toContain('门诊完诊')

    const referralsRes = await runtime.app.request('/api/his/v1/inpatient/referrals', {
      headers: { cookie: doctorCookie },
    })
    expect(referralsRes.status).toBe(200)
    const referralsBody = await referralsRes.json() as { items: Array<{ encounterId: string; wardId: string }> }
    expect(referralsBody.items.some(r => r.encounterId === activeEncounterId && r.wardId === 'ward-general')).toBe(true)
  })

  it('exposes examination report IDs and versions in read_imaging_reports and doctor_case_get so examination_report_acknowledge succeeds directly', async () => {
    const bundle = caseBundle({
      gender: 'male',
      index: [{ ...acuteBronchitis, resourceType: 'Condition' }],
      name: '功能检查回执合成患者',
    })
    bundle.entry = bundle.entry.filter(entry => entry.resource.id !== 'prior-fact-0')
    const item = await createImagingRuntime([bundle], { persona: true })
    runtimes.push(item.runtime)
    directories.push(item.directory)

    const adminCookie = await imagingSignIn(item.runtime)
    const source = await generateCase(item.runtime, adminCookie)
    const visit = await startImagingConsultation(item.runtime, adminCookie, source)
    const prereq = await satisfyOutpatientOrderPrerequisites(item.runtime, visit.doctor, visit.outpatientCaseId)

    const examDraft = await item.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/examination-request/draft`,
      imagingMutation(
        visit.doctor,
        {
          expectedVersions: { [`Encounter/${visit.encounterId}`]: prereq.encounterVersion },
          input: { expectedDraftVersion: 0, serviceId: 'examination-ecg-12-lead', indication: '胸部不适排查心肌缺血' },
        },
        'PUT',
      ),
    )
    expect(examDraft.status, await examDraft.clone().text()).toBe(200)

    const examIssue = await item.runtime.app.request(
      `/api/his/v1/encounters/${visit.encounterId}/examination-request/actions/issue`,
      imagingMutation(visit.doctor, {
        expectedVersions: { [`Encounter/${visit.encounterId}`]: prereq.encounterVersion },
        input: { expectedDraftVersion: 1 },
      }),
    )
    expect(examIssue.status, await examIssue.clone().text()).toBe(200)
    const issuedExam = (await examIssue.json()).data.request as { billing: { chargeItemId: string } }

    await payOutpatientInvestigation(item.runtime, {
      caseId: visit.outpatientCaseId,
      category: 'examination',
      chargeItemId: issuedExam.billing.chargeItemId,
    })
    while (await item.runtime.dispatcher.dispatchOnce() !== undefined) { /* drain outbox */ }

    const rawDetail = await (await item.runtime.app.request(
      `/api/his/v1/doctor/cases/${visit.outpatientCaseId}`,
      { headers: { cookie: visit.doctor } },
    )).json()
    const parsedDetail = doctorCaseDetailSchema.parse(rawDetail)
    expect(parsedDetail.examinationRequests?.requests[0]?.report).toBeDefined()

    // 1. read_imaging_reports includes requestId / requestVersion / diagnosticReportId / diagnosticReportVersion
    const visibleReader = createVisibleCaseReader(() => parsedDetail)
    const imagingText = visibleReader.readImagingReports?.({
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      roleCode: 'outpatient-doctor',
      encounterId: visit.encounterId,
      caseId: visit.outpatientCaseId,
    }) ?? ''
    const examReq = parsedDetail.examinationRequests!.requests[0]!
    expect(imagingText).toContain(`requestId=${examReq.id}`)
    expect(imagingText).toContain(`requestVersion=${examReq.version}`)
    expect(imagingText).toContain(`diagnosticReportId=${examReq.report!.diagnosticReportId}`)
    expect(imagingText).toContain(`diagnosticReportVersion=${examReq.report!.diagnosticReportVersion}`)

    // 2. compactHisOperationOutput('doctor.case.get', rawDetail) exposes the exact fields needed to acknowledge
    const compacted = compactHisOperationOutput('doctor.case.get', rawDetail) as {
      examinationRequests: Array<{
        requestId: string
        requestVersion: number
        diagnosticReportId: string | null
        diagnosticReportVersion: string | null
        acknowledged: boolean
      }>
    }
    const compactedExam = compacted.examinationRequests[0]!
    expect(compactedExam.requestId).toBe(examReq.id)
    expect(compactedExam.requestVersion).toBe(examReq.version)
    expect(compactedExam.diagnosticReportId).toBe(examReq.report!.diagnosticReportId)
    expect(compactedExam.diagnosticReportVersion).toBe(examReq.report!.diagnosticReportVersion)
    expect(compactedExam.acknowledged).toBe(false)

    // 3. Using ONLY those compacted fields, examination-report.acknowledge succeeds end-to-end
    const ackRes = await item.runtime.app.request(
      `/api/his/v1/examination-requests/${compactedExam.requestId}/reports/${compactedExam.diagnosticReportId}/actions/acknowledge`,
      imagingMutation(visit.doctor, {
        expectedVersions: { [`DiagnosticReport/${compactedExam.diagnosticReportId}`]: compactedExam.diagnosticReportVersion },
        input: { expectedRequestVersion: compactedExam.requestVersion },
      }),
    )
    expect(ackRes.status, await ackRes.clone().text()).toBe(200)
  })
})
