import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from '@earendil-works/pi-ai'
import { agentCapabilitiesManifestSchema, requiresClinicianConfirmation } from '@clinmesh/contracts/agent-capabilities'
import {
  agentDevReflectionSettingsSchema,
  agentSessionDetailSchema,
  listAgentDevReflectionsResponseSchema,
  LLM_RUNTIME_HEADERS,
  resolveAgentDevReflectionResponseSchema,
} from '@clinmesh/contracts/agent-sessions'
import {
  clinicalCatalogSchema,
  createPatientResponseSchema,
  diagnosisDraftResponseSchema,
  doctorCaseDetailSchema,
  scenarioStateSchema,
} from '@clinmesh/contracts/his'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { inpatientCommandResponseSchema } from '@clinmesh/contracts/inpatient'
import {
  inpatientChargesSchema,
  inpatientFullClinicalResponseSchema,
  inpatientFullClinicalSchema,
  inpatientPharmacySchema,
} from '@clinmesh/contracts/inpatient-clinical'
import {
  inpatientSurgeryCatalogSchema,
  inpatientSurgeryResponseSchema,
  inpatientSurgerySchema,
} from '@clinmesh/contracts/inpatient-surgery'
import {
  assertBoundPatientScopeForOperation,
  resolveAuthoritativeSessionScope,
} from '../src/composition/agent-scope-resolver.ts'
import {
  APPROVAL_SUMMARY_MAP,
  APPROVAL_TITLE_MAP,
  canonicalIdempotencyInputHash,
  createDevReflectionRuntime,
  createProductionHisToolsBundle,
  deriveDeterministicIdempotencyKey,
  formatApprovalSummary,
  formatApprovalTitle,
  hisOpToToolName,
  stripDynamicVersionFields,
  type EphemeralHisAuthContext,
} from '../src/modules/agent-runtime/index.ts'
import { createTestClinMeshRuntime as createClinMeshRuntime } from './fixtures/test-runtime.ts'
import { signInitialOutpatientDocument } from './fixtures/outpatient-order-gate.ts'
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
  it.each(['single', 'batch'] as const)('shows all eight diagnosis states in the %s approval before any diagnosis is recorded', async mode => {
    let step = 0
    let confirmationInput: { encounterId: string; encounterVersion: string; expectedDraftVersion: number }
    const runtime = await createRuntime(() => {
      step += 1
      if (mode === 'single' && step === 1) return fauxAssistantMessage([
        fauxToolCall('tool_search', { query: 'encounter_diagnosis_confirm' }),
      ], { stopReason: 'toolUse' })
      if (step === (mode === 'single' ? 2 : 1)) return fauxAssistantMessage([
        mode === 'single'
          ? fauxToolCall('encounter_diagnosis_confirm', confirmationInput)
          : fauxToolCall('batch_confirm_clinical_orders', { confirmDiagnosis: true }),
      ], { stopReason: 'toolUse' })
      return fauxAssistantMessage([fauxText('诊断保持草稿，等待医生确认。')])
    })
    const { doctorCookie, outpatientCaseId, encounterId } = await startDoctorVisit(runtime)
    const casePath = `/api/his/v1/doctor/cases/${outpatientCaseId}`
    const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(casePath, { headers: { cookie: doctorCookie } })).json())
    const catalog = clinicalCatalogSchema.parse(await (await runtime.app.request('/api/his/v1/catalogs/clinical', { headers: { cookie: doctorCookie } })).json())
    const diagnoses = catalog.diagnoses.slice(0, 8)
    expect(diagnoses).toHaveLength(8)
    const states = ['provisional', 'unconfirmed', 'confirmed', 'refuted', 'provisional', 'unconfirmed', 'confirmed', 'refuted'] as const
    const labels = ['初步诊断', '疑似/待查', '确诊', '已排除', '初步诊断', '疑似/待查', '确诊', '已排除']
    const saved = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/diagnosis/draft`, {
      method: 'PUT', headers: { 'content-type': 'application/json', cookie: doctorCookie, origin, 'idempotency-key': 'diagnosis-approval-draft' },
      body: JSON.stringify({ expectedVersions: { [`Encounter/${encounterId}`]: detail.encounter.versionId }, input: {
        expectedDraftVersion: detail.diagnosis?.draftVersion ?? 0,
        entries: diagnoses.map((diagnosis, index) => ({ catalogItemId: diagnosis.id, role: index === 0 ? 'primary' : 'secondary', verificationStatus: states[index] })),
      } }),
    })
    expect(saved.status).toBe(200)
    const draft = diagnosisDraftResponseSchema.parse(await saved.json()).data
    confirmationInput = { encounterId, encounterVersion: detail.encounter.versionId, expectedDraftVersion: draft.draftVersion }
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({ caseId: outpatientCaseId, encounterId }),
    })).json())
    const sessionId = created.session.sessionId
    const sent = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: doctorCookie, origin, [LLM_RUNTIME_HEADERS.mode]: 'mock' },
      body: JSON.stringify({ content: '请准备确认当前八条诊断，保留每条核实状态。' }),
    })
    expect(sent.status).toBe(202)
    const parked = await waitForCondition(runtime, doctorCookie, sessionId, value => value.pendingApprovals?.length === 1)
    const approval = parked.pendingApprovals![0]!
    const diagnosisDetails = approval.details!.filter(item => item.badge === '主诊断' || item.badge === '次诊断')
    expect(diagnosisDetails).toHaveLength(8)
    for (const [index, item] of diagnosisDetails.entries()) {
      expect(item.badge).toBe(index === 0 ? '主诊断' : '次诊断')
      expect(item.value).toContain(diagnoses[index]!.nameZh)
      expect(item.value).toContain(labels[index]!)
    }
    const unchanged = doctorCaseDetailSchema.parse(await (await runtime.app.request(casePath, { headers: { cookie: doctorCookie } })).json())
    expect(unchanged.diagnosis?.confirmation).toBeUndefined()
  })

  it('autonomously drafts & previews clinical document, parks high-risk sign behind clinician approval (reject -> 0 writes, approve -> SQLite signed)', async () => {
    let step = 0
    let targetEncounterId = ''
    let savedEncounterVersion = '3'
    let capturedPreviewId = ''
    let capturedCommitToken = ''
    let rejectedObserved = false

    const runtime = await createRuntime((context) => {
      const lastToolResult = context.messages.findLast(m => m.role === 'toolResult')
      const lastToolText = lastToolResult?.role === 'toolResult'
        ? lastToolResult.content
            .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
            .map(p => p.text)
            .join('\n')
        : ''

      step += 1
      if (step === 1) {
        return fauxAssistantMessage([
          fauxToolCall('macro_outpatient_write_preflight', {}),
        ], { stopReason: 'toolUse' })
      }
      if (step === 2) {
        const parsed = JSON.parse(lastToolText) as { case?: { encounter?: { versionId?: string } } }
        savedEncounterVersion = parsed.case?.encounter?.versionId ?? '3'
        return fauxAssistantMessage([
          fauxToolCall('tool_search', { query: 'encounter_clinical_document_draft_set sign preview sign' }),
        ], { stopReason: 'toolUse' })
      }
      if (step === 3) {
        return fauxAssistantMessage([
          fauxToolCall('encounter_clinical_document_draft_set', {
            encounterId: targetEncounterId,
            encounterVersion: savedEncounterVersion,
            expectedDraftVersion: 0,
            document: {
              chiefComplaint: '反复头晕一周',
              historyOfPresentIllness: '患者近一周起立时反复头晕、眼前发黑，休息后可缓解。',
              priorMedicalHistory: '既往高血压病史，规律服药。',
              allergyHistory: '否认已知药物过敏。',
              familyHistory: '否认特殊家族病史。',
              menstrualHistory: '已绝经。',
              obstetricHistory: '孕2产2。',
              physicalExamination: '神志清，BP 162/96 mmHg，P 82次/分，SpO2 98%。',
              auxiliaryExamination: '暂未见新发本院辅助检查报告。',
              assessment: '高血压伴头晕待查。',
              disposition: '门诊监测血压并随访。',
              followUp: '一周后复诊，症状加重随时急诊。',
            },
          }),
        ], { stopReason: 'toolUse' })
      }
      if (step === 4) {
        return fauxAssistantMessage([
          fauxToolCall('encounter_clinical_document_sign_preview', {
            encounterId: targetEncounterId,
            encounterVersion: savedEncounterVersion,
            expectedDraftVersion: 1,
          }),
        ], { stopReason: 'toolUse' })
      }
      if (step === 5) {
        const parsed = JSON.parse(lastToolText) as { data?: { previewId?: string; commitToken?: string } }
        capturedPreviewId = parsed.data?.previewId ?? ''
        capturedCommitToken = parsed.data?.commitToken ?? ''
        // First sign attempt -> clinician will REJECT
        return fauxAssistantMessage([
          fauxToolCall('encounter_clinical_document_sign', {
            encounterId: targetEncounterId,
            encounterVersion: savedEncounterVersion,
            previewId: capturedPreviewId,
            commitToken: capturedCommitToken,
          }),
        ], { stopReason: 'toolUse' })
      }
      if (step === 6) {
        if (lastToolText.includes('DOCTOR_REJECTED') || lastToolText.includes('拒绝')) {
          rejectedObserved = true
        }
        // Second sign attempt -> clinician will APPROVE
        return fauxAssistantMessage([
          fauxToolCall('encounter_clinical_document_sign', {
            encounterId: targetEncounterId,
            encounterVersion: savedEncounterVersion,
            previewId: capturedPreviewId,
            commitToken: capturedCommitToken,
          }),
        ], { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage([
        fauxText(`病历已按医生确认正式签署完成。`),
      ])
    })

    const { doctorCookie, outpatientCaseId, encounterId } = await startDoctorVisit(runtime)
    targetEncounterId = encounterId

    // Create clinician assistant session bound to the outpatient encounter
    const createResp = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({ caseId: outpatientCaseId, encounterId }),
    })
    expect(createResp.status).toBe(201)
    const created = agentSessionDetailSchema.parse(await createResp.json())
    const sessionId = created.session.sessionId

    // Send user prompt in mock mode
    const sendResp = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '帮我自动写好结构化病历草稿并发起签署确认' }),
    })
    expect(sendResp.status).toBe(202)

    // Wait until parked on the first high-risk sign approval card!
    const parked1 = await waitForCondition(
      runtime,
      doctorCookie,
      sessionId,
      d => (d.pendingApprovals?.length ?? 0) === 1,
    )
    expect(parked1.pendingApprovals![0]!.operationId).toBe('encounter.clinical-document.sign')
    expect(parked1.mutationVersion).toBeGreaterThanOrEqual(2) // draft + preview already ran autonomously!

    // Verify SQLite: draft IS persisted, signed is still 0 while parked!
    const midDetail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${outpatientCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(midDetail.clinicalDocument?.draft?.chiefComplaint).toBe('反复头晕一周')
    expect(midDetail.clinicalDocument?.signed.length ?? 0).toBe(0)

    // 1) REJECT first approval -> verify 0 signed docs in SQLite!
    const rejectResp = await runtime.app.request(
      `/api/agents/sessions/${sessionId}/approvals/${parked1.pendingApprovals![0]!.approvalId}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
        body: JSON.stringify({ approved: false, reason: '需先复核体征' }),
      },
    )
    expect(rejectResp.status).toBe(200)

    // Wait for second sign attempt to park
    const parked2 = await waitForCondition(
      runtime,
      doctorCookie,
      sessionId,
      d => (d.pendingApprovals?.length ?? 0) === 1 && d.pendingApprovals![0]!.approvalId !== parked1.pendingApprovals![0]!.approvalId,
    )
    expect(rejectedObserved).toBe(true)

    const afterRejectDetail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${outpatientCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(afterRejectDetail.clinicalDocument?.signed.length ?? 0).toBe(0)

    // 2) APPROVE second approval -> verify real signed clinical document commits to SQLite!
    const approveResp = await runtime.app.request(
      `/api/agents/sessions/${sessionId}/approvals/${parked2.pendingApprovals![0]!.approvalId}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
        body: JSON.stringify({ approved: true }),
      },
    )
    expect(approveResp.status).toBe(200)

    const settled = await waitForCondition(
      runtime,
      doctorCookie,
      sessionId,
      d => d.session.status !== 'running',
    )
    expect(settled.pendingApprovals).toEqual([])
    expect(settled.session.status).toBe('idle')

    const finalDetail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${outpatientCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(finalDetail.clinicalDocument?.signed.length).toBe(1)
    expect(finalDetail.clinicalDocument?.signed[0]?.content.chiefComplaint).toBe('反复头晕一周')
  })

  it('executes parallel HIS reads inside QuickJS codemode while physically excluding high-risk commits from sandbox', async () => {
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
              { ref: '主诉', value: '尝试覆写手改主诉' },
              { ref: '现病史', value: '近一周反复头晕。' },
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
    expect(manifest.counts.confirmationGatedOperations).toBeGreaterThan(5)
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

  it.each([
    { verificationStatus: 'confirmed', editBeforeApproval: false },
    { verificationStatus: 'provisional', editBeforeApproval: false },
    { verificationStatus: 'unconfirmed', editBeforeApproval: false },
    { verificationStatus: 'confirmed', editBeforeApproval: true },
  ] as const)('checks a $verificationStatus primary diagnosis before batching a prescription (edit before approval=$editBeforeApproval)', async ({ verificationStatus, editBeforeApproval }) => {
    let step = 0
    let targetCaseId = ''
    let targetEncounterId = ''
    let caseSnapshotText = ''
    let consultReplyText = ''
    let batchReceiptText = ''

    const runtime = await createRuntime((context) => {
      step += 1
      const lastTool = context.messages.findLast(m => m.role === 'toolResult')
      const lastToolText = lastTool?.role === 'toolResult'
        ? lastTool.content.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map(p => p.text).join('\n')
        : ''

      if (step === 1) {
        return fauxAssistantMessage([
          fauxToolCall('codemode', {
            code: `
              const c = await tools.doctor_case_get({ caseId: ${JSON.stringify(targetCaseId)} });
              const cat = await tools.catalog_clinical_read({});
              return {
                consultationVersion: c.consultation?.version,
                labDraftVersion: c.laboratoryDraftVersion,
                encounterVersion: c.encounter?.versionId,
                firstDiag: cat.diagnoses?.[0],
              };
            `,
          }),
        ], { stopReason: 'toolUse' })
      }
      if (step === 2) {
        caseSnapshotText = lastToolText
        return fauxAssistantMessage([
          fauxToolCall('macro_consultation_ask', {
            message: '请问这种头晕是一阵一阵的，还是持续性的？',
          }),
        ], { stopReason: 'toolUse' })
      }
      if (step === 3) {
        consultReplyText = lastToolText
        // Save clinical doc + diagnosis drafts inside codemode, then batch-confirm everything in ONE approval card!
        return fauxAssistantMessage([
          fauxToolCall('codemode', {
            code: `
              const fresh = await tools.doctor_case_get({ caseId: ${JSON.stringify(targetCaseId)} });
              const cat = await tools.catalog_clinical_read({});
              await tools.encounter_clinical_document_draft_set({
                encounterId: ${JSON.stringify(targetEncounterId)},
                encounterVersion: fresh.encounter.versionId,
                expectedDraftVersion: 0,
                document: {
                  chiefComplaint: '反复头晕一周',
                  historyOfPresentIllness: '患者近一周反复头晕，无意识障碍。',
                  priorMedicalHistory: '既往高血压病史5年。',
                  allergyHistory: '否认药物过敏史。',
                  familyHistory: '否认特殊家族病史。',
                  menstrualHistory: '已绝经。',
                  obstetricHistory: '孕2产2。',
                  physicalExamination: '神志清，生命体征平稳。',
                  auxiliaryExamination: '待完善心电图检查。',
                  assessment: '高血压伴头晕。',
                  disposition: '完善检查并监测血压。',
                  followUp: '一周后复诊。',
                },
              });
              const diag = cat.diagnoses.find(d => d.id === 'diagnosis-fever');
              await tools.encounter_diagnosis_draft_set({
                encounterId: ${JSON.stringify(targetEncounterId)},
                encounterVersion: fresh.encounter.versionId,
                expectedDraftVersion: fresh.diagnosis?.draftVersion ?? 0,
                entries: [{ catalogItemId: diag.id, role: 'primary', verificationStatus: ${JSON.stringify(verificationStatus)} }],
              });
              const medication = cat.medications.find(m => m.id === 'medication-acetaminophen');
              await tools.encounter_prescription_draft_set({
                encounterId: ${JSON.stringify(targetEncounterId)},
                encounterVersion: fresh.encounter.versionId,
                expectedDraftVersion: 0,
                items: [{
                  catalogItemId: medication.id, courseDays: medication.defaultCourseDays, doseText: medication.allowedDoseTexts[0],
                  frequencyCode: medication.allowedFrequencyCodes[0], quantity: medication.defaultQuantity, routeCode: medication.allowedRouteCodes[0],
                }],
              });
              const exams = await tools.doctor_case_examination_services_list({ caseId: ${JSON.stringify(targetCaseId)} });
              return { exam: exams.items?.[0] ?? null };
            `,
          }),
        ], { stopReason: 'toolUse' })
      }
      if (step === 4) {
        const examMatch = lastToolText.match(/"id":"([^"]+)"/)
        const examServiceId = examMatch?.[1] ?? 'examination-ecg-12-lead'
        return fauxAssistantMessage([
          fauxToolCall('batch_confirm_clinical_orders', {
            title: '批量确认签署病历、诊断、心电图与处方（共 4 项）',
            signClinicalDocument: true,
            confirmDiagnosis: true,
            issuePrescription: true,
            examinationRequests: [
              { serviceId: examServiceId, serviceName: '常规十二导联心电图', indication: '头晕待查评估心律' },
            ],
          }),
        ], { stopReason: 'toolUse' })
      }
      batchReceiptText = lastToolText
      return fauxAssistantMessage([fauxText('已一次性完成病历签署、诊断确认与检查开立。')])
    })

    const { doctorCookie, outpatientCaseId, encounterId } = await startDoctorVisit(runtime)
    targetCaseId = outpatientCaseId
    targetEncounterId = encounterId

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
      body: JSON.stringify({ content: '你来问诊并一次性准备好病历、诊断和心电图让我一次确认' }),
    })

    const readCase = async () => doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${outpatientCaseId}`, { headers: { cookie: doctorCookie } },
    )).json())
    if (verificationStatus !== 'confirmed') {
      const rejected = await waitForCondition(runtime, doctorCookie, sessionId, d => d.session.status !== 'running')
      expect(rejected.pendingApprovals).toEqual([])
      expect(batchReceiptText).toContain('DIAGNOSIS_UNCONFIRMED')
      expect(batchReceiptText).toContain('verificationStatus')
      const unchanged = await readCase()
      expect(unchanged.diagnosis?.draft?.entries[0]?.verificationStatus).toBe(verificationStatus)
      expect(unchanged.medicationConclusion?.draft?.items).toHaveLength(1)
      expect(unchanged.clinicalDocument?.signed).toEqual([])
      expect(unchanged.diagnosis?.confirmation).toBeUndefined()
      expect(unchanged.examinationRequests?.requests ?? []).toEqual([])
      expect(unchanged.medicationConclusion?.prescription).toBeUndefined()
      return
    }

    const parked = await waitForCondition(
      runtime,
      doctorCookie,
      sessionId,
      d => (d.pendingApprovals?.length ?? 0) === 1,
    )
    const card = parked.pendingApprovals![0]!
    expect(card.operationId).toBe('batch.clinical-orders.confirm')
    expect(card.title).toContain('共 4 项')
    expect(card.details?.length).toBe(4)
    expect(card.details?.some(d => d.badge === '病历' && d.value.includes('反复头晕一周'))).toBe(true)
    expect(card.details?.some(d => d.badge === '主诊断' && d.value.includes('确诊'))).toBe(true)
    expect(card.details?.some(d => d.badge === '功能检查' && d.label === '常规十二导联心电图')).toBe(true)

    if (editBeforeApproval) {
      const current = await readCase()
      const edited = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/diagnosis/draft`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', cookie: doctorCookie, origin, 'idempotency-key': 'edit-while-approval-pending' },
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${encounterId}`]: current.encounter.versionId },
          input: { expectedDraftVersion: current.diagnosis?.draftVersion, entries: [
            { catalogItemId: 'diagnosis-fever', role: 'primary', verificationStatus: 'confirmed', note: '审批期间修改' },
          ] },
        }),
      })
      expect(edited.status).toBe(200)
    }

    const approveResp = await runtime.app.request(`/api/agents/sessions/${sessionId}/approvals/${card.approvalId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({ approved: true }),
    })
    expect(approveResp.status).toBe(200)

    const settled = await waitForCondition(runtime, doctorCookie, sessionId, d => d.session.status !== 'running')
    expect(settled.pendingApprovals).toEqual([])
    expect(caseSnapshotText).toContain('"consultationVersion":')
    expect(caseSnapshotText).toContain('"labDraftVersion":0')
    expect(consultReplyText).toContain('"ok":true')
    const finalDetail = await readCase()
    if (editBeforeApproval) {
      expect(batchReceiptText).toContain('WORKFLOW_CONFLICT')
      expect(finalDetail.diagnosis?.draft?.entries[0]?.note).toBe('审批期间修改')
      expect(finalDetail.clinicalDocument?.signed).toEqual([])
      expect(finalDetail.diagnosis?.confirmation).toBeUndefined()
      expect(finalDetail.examinationRequests?.requests ?? []).toEqual([])
      expect(finalDetail.medicationConclusion?.prescription).toBeUndefined()
      return
    }
    expect(batchReceiptText).toContain('"succeededCount":4')
    expect(batchReceiptText).toContain('"failedCount":0')

    expect(finalDetail.clinicalDocument?.signed.length).toBe(1)
    expect(finalDetail.diagnosis?.confirmation).toBeTruthy()
    expect(finalDetail.examinationRequests?.requests.length).toBe(1)
    expect(finalDetail.medicationConclusion?.prescription?.items[0]?.catalogItemId).toBe('medication-acetaminophen')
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
          fauxToolCall('codemode', {
            code: `
              const errs = [];
              for (let i = 0; i < 3; i++) {
                try {
                  await tools.doctor_case_get({ caseId: 'missing-case-id-' + i });
                } catch (e) {
                  errs.push(String(e));
                }
              }
              return errs;
            `,
          }),
        ], { stopReason: 'toolUse' })
      }
      if (step === 2) {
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
    expect(toolErrors.find(e => e.toolName === 'encounter_clinical_document_sign')?.text).toContain('AGENT_SCOPE_CONFLICT')
    expect(toolErrors.find(e => e.toolName === 'batch_confirm_clinical_orders')?.text).toContain('AGENT_SCOPE_CONFLICT')
  })

  it('derives deterministic idempotency keys from durable tool call scope so retries replay receipts safely', async () => {
    const seenKeys: string[] = []
    const bundle = createProductionHisToolsBundle({
      getDispatcher: () => ({
        dispatch: async (request) => {
          seenKeys.push(request.headers.get('idempotency-key') ?? '')
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      }),
      getAuthContext: () => ({
        origin: 'http://localhost',
        roleCode: 'outpatient-doctor',
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        caseId: 'case-idem-1',
        encounterId: 'enc-idem-1',
        patientId: 'pat-idem-1',
      }),
      onMutationCommitted: async () => undefined,
    })

    const payload = {
      encounterId: 'enc-idem-1',
      encounterVersion: '3',
      expectedDraftVersion: 1,
    }
    await bundle.executeHisOperation(42, 'encounter.diagnosis.confirm', payload, 'tool:10:call-A')
    await bundle.executeHisOperation(42, 'encounter.diagnosis.confirm', payload, 'tool:10:call-A')
    await bundle.executeHisOperation(42, 'encounter.diagnosis.confirm', payload, 'tool:10:call-B')

    expect(seenKeys).toHaveLength(3)
    expect(seenKeys[0]).toMatch(/^agent-encounter\.diagnosis\.confirm-[0-9a-f]{24}$/)
    expect(seenKeys[0]).toBe(seenKeys[1])
    expect(seenKeys[2]).not.toBe(seenKeys[0])
  })

  it('keeps zero ghost operation IDs in agent-his-tools approval maps and excludes all high-risk-write ops from codemode', () => {
    const catalogById = new Map(hisOperationCatalog.map(op => [op.id, op]))

    for (const opId of Object.keys(APPROVAL_TITLE_MAP)) {
      expect(catalogById.has(opId), `ghost opId in APPROVAL_TITLE_MAP: ${opId}`).toBe(true)
    }
    for (const opId of Object.keys(APPROVAL_SUMMARY_MAP)) {
      expect(catalogById.has(opId), `ghost opId in APPROVAL_SUMMARY_MAP: ${opId}`).toBe(true)
    }

    const bundle = createProductionHisToolsBundle({
      getDispatcher: () => undefined,
      getAuthContext: () => undefined,
      onMutationCommitted: async () => undefined,
    })
    const toolByName = new Map(bundle.allCatalogTools.map(tool => [tool.name, tool]))

    for (const op of hisOperationCatalog) {
      const tool = toolByName.get(hisOpToToolName(op.id))
      expect(tool, `missing tool for ${op.id}`).toBeDefined()
      if (op.risk === 'high-risk-write') {
        expect(APPROVAL_TITLE_MAP[op.id], `missing explicit approval title for ${op.id}`).toBeTruthy()
        expect(APPROVAL_SUMMARY_MAP[op.id], `missing explicit approval summary for ${op.id}`).toBeTruthy()
        expect(formatApprovalTitle(op)).not.toContain('确认执行高危临床操作：')
        expect(formatApprovalSummary(op).length).toBeGreaterThan(4)
        expect(tool!.callers, `high-risk tool must be excluded from codemode: ${op.id}`).toEqual(['model'])
      } else {
        expect(tool!.callers, `allow tool should be callable from codemode: ${op.id}`).toEqual(['model', 'tools'])
      }
    }
  })

  it('requires approval to switch a disease pack off for a patient, while running the exam stays read-only', () => {
    const operation = (id: string) => hisOperationCatalog.find(op => op.id === id)!
    expect(requiresClinicianConfirmation(operation('doctor.case.disease-packs.toggle'))).toBe(true)
    expect(requiresClinicianConfirmation(operation('inpatient.disease-packs.toggle'))).toBe(true)
    expect(requiresClinicianConfirmation(operation('admin.disease-packs.exam.run'))).toBe(false)
  })

  it('parks administrator disease pack activation behind approval: reject keeps the draft, approve activates and records the activation', async () => {
    expect(hisOperationCatalog.find(op => op.id === 'admin.disease-packs.exam.run')?.risk).toBe('read')
    const packId = 'familial-hypercholesterolemia'
    const toolName = hisOpToToolName('admin.disease-packs.activate')
    let step = 0
    let rejectedObserved = false
    const runtime = await createRuntime((context) => {
      step += 1
      const toolResult = context.messages.findLast(m => m.role === 'toolResult')
      const lastText = toolResult?.role === 'toolResult'
        ? toolResult.content.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map(p => p.text).join('\n')
        : ''
      if (step === 1) return fauxAssistantMessage([fauxToolCall('tool_search', { query: toolName })], { stopReason: 'toolUse' })
      if (step === 2 || step === 3) {
        if (step === 3 && (lastText.includes('DOCTOR_REJECTED') || lastText.includes('拒绝'))) rejectedObserved = true
        return fauxAssistantMessage([fauxToolCall(toolName, { packId, note: '考卷通过，申请上线' })], { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage([fauxText('已启用专病包')])
    })
    const registry = runtime.workflow.diseasePacks.registry
    registry.demotePackToDraft(packId, ['模拟随版本发布的草稿包'])
    const activationRows = () => runtime.database.driver
      .prepare('SELECT activated_by_actor_id FROM disease_pack_registry_activation WHERE pack_id = ?')
      .all(packId)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local')

    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin },
      body: JSON.stringify({}),
    })).json())
    const sessionId = created.session.sessionId
    const sendResp = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin, [LLM_RUNTIME_HEADERS.mode]: 'mock' },
      body: JSON.stringify({ content: '启用家族性高胆固醇血症专病包' }),
    })
    expect(sendResp.status).toBe(202)

    const decide = async (approvalId: string, approved: boolean) => {
      const res = await runtime.app.request(`/api/agents/sessions/${sessionId}/approvals/${approvalId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie, origin },
        body: JSON.stringify(approved ? { approved } : { approved, reason: '先看考卷报告' }),
      })
      expect(res.status).toBe(200)
    }

    const parked1 = await waitForCondition(runtime, adminCookie, sessionId, d => (d.pendingApprovals?.length ?? 0) === 1)
    const card1 = parked1.pendingApprovals![0]!
    expect(card1.operationId).toBe('admin.disease-packs.activate')
    expect(card1.risk).toBe('high-risk-write')
    expect(card1.title).toBe(APPROVAL_TITLE_MAP['admin.disease-packs.activate'])
    expect(registry.getEffective(packId).pack.manifest.status).toBe('draft')
    expect(activationRows()).toEqual([])

    await decide(card1.approvalId, false)
    const parked2 = await waitForCondition(
      runtime,
      adminCookie,
      sessionId,
      d => (d.pendingApprovals?.length ?? 0) === 1 && d.pendingApprovals![0]!.approvalId !== card1.approvalId,
    )
    expect(rejectedObserved).toBe(true)
    expect(registry.getEffective(packId).pack.manifest.status).toBe('draft')
    expect(activationRows()).toEqual([])

    await decide(parked2.pendingApprovals![0]!.approvalId, true)
    const settled = await waitForCondition(runtime, adminCookie, sessionId, d => d.session.status !== 'running', 60_000)
    expect(settled.pendingApprovals).toEqual([])
    expect(registry.getEffective(packId).pack.manifest.status).toBe('active')
    expect(activationRows()).toEqual([{ activated_by_actor_id: expect.any(String) }])
  }, 120_000)

  it('parks inpatient order issue, dispense, surgery execute, and charge reverse behind clinician approval and excludes all four from codemode', async () => {
    type RoleTurnPlan = {
      step: number
      codemodeOutput: string
      rejectedObserved: boolean
      run: (context: Parameters<CustomMockResponder>[0]) => ReturnType<CustomMockResponder>
    }
    let activePlan: RoleTurnPlan | null = null

    const runtime = await createRuntime((context) => {
      if (!activePlan) return fauxAssistantMessage([fauxText('idle')])
      return activePlan.run(context)
    })

    const password = 'Synthetic-Demo-Password-2026!'
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password, origin)
    const inpatientDoctorCookie = await signIn(runtime, 'inpatient-doctor@demo.clinmesh.local', password, origin)
    const wardNurseCookie = await signIn(runtime, 'ward-nurse@demo.clinmesh.local', password, origin)
    const pharmacistCookie = await signIn(runtime, 'pharmacist@demo.clinmesh.local', password, origin)
    const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password, origin)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password, origin)

    const postHis = async (cookie: string, path: string, body: unknown, key: string) => {
      const res = await runtime.app.request(path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie,
          'idempotency-key': key,
          origin,
        },
        body: JSON.stringify(body),
      })
      expect(res.status, `${path}: ${await res.clone().text()}`).toBe(200)
      return res.json()
    }

    const createdPatient = createPatientResponseSchema.parse(await postHis(
      registrarCookie,
      '/api/his/v1/patients',
      {
        expectedVersions: {},
        input: { name: '合成住院红线患者', gender: 'female', birthDate: '1980-01-01', identifier: `SYN-HR-${Date.now()}` },
      },
      'hr-patient-create',
    ))

    const registered = inpatientCommandResponseSchema.parse(await postHis(
      registrarCookie,
      '/api/his/v1/inpatient/admissions',
      {
        input: {
          expectedEpoch: 'epoch-1',
          patientId: createdPatient.data.patient.id,
          patientVersion: createdPatient.data.patient.versionId,
          admissionRoute: 'direct',
          wardId: 'ward-general',
          depositFen: 100_000,
        },
      },
      'hr-admission-register',
    )).data.admission

    const admission = inpatientCommandResponseSchema.parse(await postHis(
      wardNurseCookie,
      `/api/his/v1/inpatient/admissions/${registered.id}/receive`,
      { input: { encounterVersion: registered.versionId, bedId: 'bed-general-1' } },
      'hr-admission-receive',
    )).data.admission

    const admissionPath = `/api/his/v1/inpatient/admissions/${admission.id}`
    const diagnosed = inpatientFullClinicalResponseSchema.parse(await postHis(
      inpatientDoctorCookie,
      `${admissionPath}/diagnoses/confirm`,
      {
        input: {
          encounterVersion: admission.versionId,
          expectedRevision: 0,
          entries: [{ catalogItemId: 'diagnosis-type-2-diabetes-hyperglycemia', role: 'primary', admissionCondition: '1' }],
        },
      },
      'hr-diag-confirm',
    )).data

    const readLastToolText = (context: Parameters<CustomMockResponder>[0]) => {
      const tr = context.messages.findLast(m => m.role === 'toolResult')
      return tr?.role === 'toolResult'
        ? tr.content.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map(p => p.text).join('\n')
        : ''
    }

    const runApprovalRoundTrip = async (params: {
      cookie: string
      prompt: string
      codemodeCheckExpr: string
      toolName: string
      expectedOperationId: string
      expectedTitle: string
      expectedDetailLabels?: readonly string[]
      toolArgs: Parameters<typeof fauxToolCall>[1]
      verifyZeroWritesBeforeApprove: () => Promise<void>
      verifyCommittedAfterApprove: () => Promise<void>
    }) => {
      const plan: RoleTurnPlan = {
        step: 0,
        codemodeOutput: '',
        rejectedObserved: false,
        run: (context) => {
          plan.step += 1
          const lastText = readLastToolText(context)
          if (plan.step === 1) {
            return fauxAssistantMessage([
              fauxToolCall('codemode', { code: `return (${params.codemodeCheckExpr});` }),
            ], { stopReason: 'toolUse' })
          }
          if (plan.step === 2) {
            plan.codemodeOutput = lastText
            return fauxAssistantMessage([
              fauxToolCall('tool_search', { query: params.toolName }),
            ], { stopReason: 'toolUse' })
          }
          if (plan.step === 3) {
            return fauxAssistantMessage([
              fauxToolCall(params.toolName, params.toolArgs),
            ], { stopReason: 'toolUse' })
          }
          if (plan.step === 4) {
            if (lastText.includes('DOCTOR_REJECTED') || lastText.includes('拒绝')) {
              plan.rejectedObserved = true
            }
            return fauxAssistantMessage([
              fauxToolCall(params.toolName, params.toolArgs),
            ], { stopReason: 'toolUse' })
          }
          return fauxAssistantMessage([fauxText(`已完成 ${params.expectedOperationId}`)])
        },
      }
      activePlan = plan

      const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: params.cookie, origin },
        body: JSON.stringify({}),
      })).json())
      const sessionId = created.session.sessionId

      const sendResp = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: params.cookie,
          origin,
          [LLM_RUNTIME_HEADERS.mode]: 'mock',
        },
        body: JSON.stringify({ content: params.prompt }),
      })
      expect(sendResp.status).toBe(202)

      const parked1 = await waitForCondition(runtime, params.cookie, sessionId, d => (d.pendingApprovals?.length ?? 0) === 1)
      expect(parked1.pendingApprovals![0]!.operationId).toBe(params.expectedOperationId)
      expect(parked1.pendingApprovals![0]!.title).toBe(params.expectedTitle)
      expect(parked1.pendingApprovals![0]!.risk).toBe('high-risk-write')
      if (params.expectedDetailLabels !== undefined) {
        const detailLabels = (parked1.pendingApprovals![0]!.details ?? []).map(d => d.label)
        for (const label of params.expectedDetailLabels) {
          expect(detailLabels, `${params.expectedOperationId} details`).toContain(label)
        }
      }
      expect(plan.codemodeOutput).toContain('"exposed":false')
      await params.verifyZeroWritesBeforeApprove()

      const rejectResp = await runtime.app.request(
        `/api/agents/sessions/${sessionId}/approvals/${parked1.pendingApprovals![0]!.approvalId}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: params.cookie, origin },
          body: JSON.stringify({ approved: false, reason: '人工暂缓执行' }),
        },
      )
      expect(rejectResp.status).toBe(200)

      const parked2 = await waitForCondition(
        runtime,
        params.cookie,
        sessionId,
        d => (d.pendingApprovals?.length ?? 0) === 1 && d.pendingApprovals![0]!.approvalId !== parked1.pendingApprovals![0]!.approvalId,
      )
      expect(plan.rejectedObserved).toBe(true)
      await params.verifyZeroWritesBeforeApprove()

      const approveResp = await runtime.app.request(
        `/api/agents/sessions/${sessionId}/approvals/${parked2.pendingApprovals![0]!.approvalId}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: params.cookie, origin },
          body: JSON.stringify({ approved: true }),
        },
      )
      expect(approveResp.status).toBe(200)

      const settled = await waitForCondition(runtime, params.cookie, sessionId, d => d.session.status !== 'running')
      expect(settled.pendingApprovals).toEqual([])
      expect(settled.session.status).toBe('idle')
      await params.verifyCommittedAfterApprove()
    }

    await runApprovalRoundTrip({
      cookie: inpatientDoctorCookie,
      prompt: '开立住院二甲双胍长期医嘱',
      codemodeCheckExpr: `{ exposed: 'inpatient_order_issue' in tools }`,
      toolName: 'inpatient_order_issue',
      expectedOperationId: 'inpatient.order.issue',
      expectedTitle: '正式开立住院医嘱',
      expectedDetailLabels: ['住院单', '医嘱类型', '项目标识', '用法用量'],
      toolArgs: {
        admissionId: admission.id,
        encounterVersion: diagnosed.encounterVersion,
        duration: 'long',
        clinicalOverride: {
          reasonCode: 'result-pending-follow-up',
          note: '入院首日同步监测肾功能',
          acknowledgedAlerts: ['RENAL_CREATININE_MISSING'],
        },
        selection: {
          kind: 'medication',
          catalogItemId: 'medication-metformin',
          catalogVersion: 1,
          doseText: '0.5 g',
          doseQuantity: 1,
          frequencyCode: 'BID',
          routeCode: 'PO',
        },
      },
      verifyZeroWritesBeforeApprove: async () => {
        const clinical = inpatientFullClinicalSchema.parse(await (await runtime.app.request(
          `${admissionPath}/clinical`,
          { headers: { cookie: inpatientDoctorCookie } },
        )).json())
        expect(clinical.orders).toHaveLength(0)
      },
      verifyCommittedAfterApprove: async () => {
        const clinical = inpatientFullClinicalSchema.parse(await (await runtime.app.request(
          `${admissionPath}/clinical`,
          { headers: { cookie: inpatientDoctorCookie } },
        )).json())
        expect(clinical.orders).toHaveLength(1)
      },
    })

    const clinicalAfterOrder = inpatientFullClinicalSchema.parse(await (await runtime.app.request(
      `${admissionPath}/clinical`,
      { headers: { cookie: inpatientDoctorCookie } },
    )).json())
    const issuedOrder = clinicalAfterOrder.orders[0]!
    await postHis(
      wardNurseCookie,
      `${admissionPath}/orders/verify`,
      { input: { orderId: issuedOrder.id, expectedOrderVersion: issuedOrder.version } },
      'hr-order-verify',
    )
    const clockState = scenarioStateSchema.parse(await (await runtime.app.request('/api/sim/v1/scenario-runs/current', {
      headers: { cookie: adminCookie },
    })).json())
    await postHis(
      adminCookie,
      `/api/sim/v1/scenario-runs/${clockState.scenarioRunId}/actions/advance-time`,
      { input: { expectedVirtualTime: clockState.virtualTime, targetVirtualTime: '2026-08-25T01:00:00.000Z' } },
      'hr-advance-time',
    )
    const pharmacyBefore = inpatientPharmacySchema.parse(await (await runtime.app.request(
      `${admissionPath}/pharmacy`,
      { headers: { cookie: pharmacistCookie } },
    )).json())
    const firstExec = pharmacyBefore.executions[0]!
    const medLot = pharmacyBefore.medications.find(m => m.id === issuedOrder.catalogItemId)!.lots[0]!

    await runApprovalRoundTrip({
      cookie: pharmacistCookie,
      prompt: '执行住院发药',
      codemodeCheckExpr: `{ exposed: 'inpatient_execution_dispense' in tools }`,
      toolName: 'inpatient_execution_dispense',
      expectedOperationId: 'inpatient.execution.dispense',
      expectedTitle: '药房确认住院发药',
      expectedDetailLabels: ['住院单', '执行单', '发药批次'],
      toolArgs: {
        admissionId: admission.id,
        executionId: firstExec.id,
        expectedExecutionVersion: firstExec.version,
        lotSelections: [{ lotId: medLot.id, expectedVersion: medLot.version, quantity: 1 }],
      },
      verifyZeroWritesBeforeApprove: async () => {
        const pharmacy = inpatientPharmacySchema.parse(await (await runtime.app.request(
          `${admissionPath}/pharmacy`,
          { headers: { cookie: pharmacistCookie } },
        )).json())
        expect(pharmacy.executions.find(e => e.id === firstExec.id)?.status).toBe('pending')
      },
      verifyCommittedAfterApprove: async () => {
        const pharmacy = inpatientPharmacySchema.parse(await (await runtime.app.request(
          `${admissionPath}/pharmacy`,
          { headers: { cookie: pharmacistCookie } },
        )).json())
        expect(pharmacy.executions.find(e => e.id === firstExec.id)?.status).toBe('dispensed')
      },
    })

    const chargesBefore = inpatientChargesSchema.parse(await (await runtime.app.request(
      `${admissionPath}/charges`,
      { headers: { cookie: cashierCookie } },
    )).json())
    const reversibleCharge = chargesBefore.charges.find(c => c.amountFen > 0 && c.reversalOf === undefined)!
    expect(reversibleCharge).toBeDefined()

    await runApprovalRoundTrip({
      cookie: cashierCookie,
      prompt: '冲正这笔住院费用',
      codemodeCheckExpr: `{ exposed: 'inpatient_charge_reverse' in tools }`,
      toolName: 'inpatient_charge_reverse',
      expectedOperationId: 'inpatient.charge.reverse',
      expectedTitle: '全额冲正住院费用明细',
      toolArgs: {
        admissionId: admission.id,
        chargeId: reversibleCharge.id,
        expectedChargeVersion: reversibleCharge.version,
        reason: '人工复核计费调整全额冲正',
      },
      verifyZeroWritesBeforeApprove: async () => {
        const charges = inpatientChargesSchema.parse(await (await runtime.app.request(
          `${admissionPath}/charges`,
          { headers: { cookie: cashierCookie } },
        )).json())
        expect(charges.charges.some(c => c.reversalOf === reversibleCharge.id)).toBe(false)
      },
      verifyCommittedAfterApprove: async () => {
        const charges = inpatientChargesSchema.parse(await (await runtime.app.request(
          `${admissionPath}/charges`,
          { headers: { cookie: cashierCookie } },
        )).json())
        expect(charges.charges.some(c => c.reversalOf === reversibleCharge.id && c.amountFen === -reversibleCharge.amountFen)).toBe(true)
      },
    })

    const clinicalBeforeSurgery = inpatientFullClinicalSchema.parse(await (await runtime.app.request(
      `${admissionPath}/clinical`,
      { headers: { cookie: inpatientDoctorCookie } },
    )).json())
    const surgeryCatalog = inpatientSurgeryCatalogSchema.parse(await (await runtime.app.request(
      '/api/his/v1/inpatient/surgery-catalog',
      { headers: { cookie: inpatientDoctorCookie } },
    )).json())
    const procedure = surgeryCatalog.procedures[0]!
    const surgeonId = surgeryCatalog.practitioners[0]?.id ?? 'practitioner-inpatient-doctor'
    const requestedSurgery = inpatientSurgeryResponseSchema.parse(await postHis(
      inpatientDoctorCookie,
      `${admissionPath}/surgeries/request`,
      {
        input: {
          encounterVersion: clinicalBeforeSurgery.encounterVersion,
          surgeryType: 'elective',
          procedureId: procedure.id,
          catalogVersion: procedure.version,
          plannedFor: '2026-08-25T10:00:00+08:00',
          locationId: 'location-catheterization-lab',
          surgeonPractitionerId: surgeonId,
          anesthesiaMethod: 'local-infiltration',
          preopOrderPolicy: 'continue-active',
          reason: '合成手术审批红线验证',
        },
      },
      'hr-surgery-request',
    ))
    const surgeryReq = requestedSurgery.data.requests[0]!

    const afterPreop = inpatientSurgeryResponseSchema.parse(await postHis(
      wardNurseCookie,
      `${admissionPath}/surgeries/check-preop`,
      {
        input: {
          requestId: surgeryReq.id,
          expectedRequestVersion: surgeryReq.version,
          note: '术前双人核对完成',
        },
      },
      'hr-surgery-preop',
    ))
    const preopVersion = afterPreop.data.requests.find(r => r.id === surgeryReq.id)!.version

    const afterConsent = inpatientSurgeryResponseSchema.parse(await postHis(
      inpatientDoctorCookie,
      `${admissionPath}/surgeries/confirm-consent`,
      {
        input: {
          requestId: surgeryReq.id,
          expectedRequestVersion: preopVersion,
          expectedDiagnosisRevision: clinicalBeforeSurgery.diagnosis.revision,
          signerRole: 'patient',
          signerName: '合成住院红线患者',
          patientChoice: 'agree',
        },
      },
      'hr-surgery-consent',
    ))
    const readyVersion = afterConsent.data.requests.find(r => r.id === surgeryReq.id)!.version

    await runApprovalRoundTrip({
      cookie: inpatientDoctorCookie,
      prompt: '登记并确认执行本次手术',
      codemodeCheckExpr: `{ exposed: 'inpatient_surgery_execute' in tools }`,
      toolName: 'inpatient_surgery_execute',
      expectedOperationId: 'inpatient.surgery.execute',
      expectedTitle: '一次性确认实施手术与耗材/台内用药',
      toolArgs: {
        admissionId: admission.id,
        requestId: surgeryReq.id,
        expectedRequestVersion: readyVersion,
        procedureId: procedure.id,
        catalogVersion: procedure.version,
        materials: [],
        note: '经医生一键确认执行',
      },
      verifyZeroWritesBeforeApprove: async () => {
        const surgeries = inpatientSurgerySchema.parse(await (await runtime.app.request(
          `${admissionPath}/surgeries`,
          { headers: { cookie: inpatientDoctorCookie } },
        )).json())
        expect(surgeries.executions).toHaveLength(0)
      },
      verifyCommittedAfterApprove: async () => {
        const surgeries = inpatientSurgerySchema.parse(await (await runtime.app.request(
          `${admissionPath}/surgeries`,
          { headers: { cookie: inpatientDoctorCookie } },
        )).json())
        expect(surgeries.executions).toHaveLength(1)
      },
    })
  })

  it('refreshes HIS auth context on submitUiBridgeResult across a real process restart and returns structured AGENT_AUTH_CONTEXT_EXPIRED when auth is missing', async () => {
    const missingAuthBundle = createProductionHisToolsBundle({
      getDispatcher: () => ({ dispatch: async () => new Response('{}', { status: 200 }) }),
      getAuthContext: () => undefined,
      onMutationCommitted: async () => undefined,
    })
    let authErrText = ''
    try {
      await missingAuthBundle.executeHisOperation(1, 'doctor.case.get', { caseId: 'case-1' })
    } catch (error) {
      authErrText = error instanceof Error ? error.message : String(error)
    }
    const parsedAuthErr = JSON.parse(authErrText) as { status: number; error: { code: string; recoverable: boolean } }
    expect(parsedAuthErr.status).toBe(401)
    expect(parsedAuthErr.error.code).toBe('AGENT_AUTH_CONTEXT_EXPIRED')
    expect(parsedAuthErr.error.recoverable).toBe(true)

    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-ui-bridge-restart-'))
    directories.push(dir)
    const dbPath = join(dir, 'clinmesh.sqlite')

    const makeResponder = (caseId: string): CustomMockResponder => (context) => {
      const toolResults = context.messages.filter(m => m.role === 'toolResult')
      if (toolResults.length === 0) {
        return fauxAssistantMessage([
          fauxToolCall('ui_read_workspace', {}),
        ], { stopReason: 'toolUse' })
      }
      if (toolResults.length === 1) {
        return fauxAssistantMessage([
          fauxToolCall('macro_clinical_briefing', { caseId }),
        ], { stopReason: 'toolUse' })
      }
      const caseResultText = JSON.stringify(toolResults[1])
      return fauxAssistantMessage([
        fauxText(`重启恢复成功，已读取病例数据（含字段标志=${caseResultText.includes('encounter')}）。`),
      ])
    }

    let activeCaseId = ''
    const runtime1 = await createClinMeshRuntime({
      authBaseUrl: origin,
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      chatCompletionsProvider: personaProvider,
      consultationModel: 'synthetic-consultation',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: dbPath,
      demoPassword: 'Synthetic-Demo-Password-2026!',
      migrationMode: 'apply',
      mockResponder: (ctx, opts, model) => makeResponder(activeCaseId)(ctx, opts, model),
      mockTokensPerSecond: 10_000,
      outboxRetryDelayMs: 0,
      patientPersonaModel: 'synthetic-persona',
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: [origin],
    })
    runtimes.push(runtime1)

    const started = await startDoctorVisit(runtime1)
    const { doctorCookie } = started
    const detail = doctorCaseDetailSchema.parse(await (await runtime1.app.request(
      `/api/his/v1/doctor/cases/${started.outpatientCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    activeCaseId = started.outpatientCaseId
    const mockHeaders = {
      cookie: doctorCookie,
      origin,
      'content-type': 'application/json',
      [LLM_RUNTIME_HEADERS.mode]: 'mock',
      [LLM_RUNTIME_HEADERS.provider]: 'mock',
      [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
    }

    const session = agentSessionDetailSchema.parse(await (await runtime1.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'UI Bridge 重启鉴权刷新验证',
        encounterId: started.encounterId,
        caseId: started.outpatientCaseId,
        patientId: detail.patient.id,
      }),
    })).json())
    const sessionId = session.session.sessionId

    const sendRes = await runtime1.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders,
      body: JSON.stringify({ content: '先读取页面状态，再读取病例详情' }),
    })
    expect(sendRes.status).toBe(202)

    let pendingRequestId = ''
    const parkDeadline = Date.now() + 8_000
    while (Date.now() < parkDeadline) {
      const snap = agentSessionDetailSchema.parse(await (await runtime1.app.request(
        `/api/agents/sessions/${sessionId}`,
        { headers: { cookie: doctorCookie } },
      )).json())
      if ((snap.pendingUiRequests?.length ?? 0) > 0) {
        pendingRequestId = snap.pendingUiRequests![0]!.requestId
        break
      }
      await new Promise(r => setTimeout(r, 40))
    }
    expect(pendingRequestId).toMatch(/^uibr-/)

    await runtime1.close()
    runtimes.pop()

    const runtime2 = await createClinMeshRuntime({
      authBaseUrl: origin,
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      chatCompletionsProvider: personaProvider,
      consultationModel: 'synthetic-consultation',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: dbPath,
      demoPassword: 'Synthetic-Demo-Password-2026!',
      migrationMode: 'verify',
      mockResponder: (ctx, opts, model) => makeResponder(activeCaseId)(ctx, opts, model),
      mockTokensPerSecond: 10_000,
      outboxRetryDelayMs: 0,
      patientPersonaModel: 'synthetic-persona',
      syntheaProvider: new StubSyntheaProvider(),
      trustedOrigins: [origin],
    })
    runtimes.push(runtime2)

    expect(runtime2.agentSessions!.activeHisAuthCount).toBe(0)

    const bridgeResp = await runtime2.app.request(
      `/api/agents/sessions/${sessionId}/ui-bridge/${pendingRequestId}`,
      {
        method: 'POST',
        headers: mockHeaders,
        body: JSON.stringify({
          ok: true,
          resultJson: JSON.stringify({ route: '/doctor', fields: { chiefComplaint: '头晕' } }),
        }),
      },
    )
    expect(bridgeResp.status).toBe(200)
    const bridgeBody = z.object({ delivered: z.boolean() }).strict().parse(await bridgeResp.json())
    expect(bridgeBody.delivered).toBe(true)
    expect(runtime2.agentSessions!.activeHisAuthCount).toBe(1)

    const finalDetail = await waitForCondition(
      runtime2,
      doctorCookie,
      sessionId,
      d => d.session.status === 'idle',
      10_000,
    )
    const assistantText = finalDetail.messages
      .filter(m => m.role === 'assistant')
      .flatMap(m => m.blocks)
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      .map(b => b.text)
      .join('\n')
    expect(assistantText).toContain('重启恢复成功')
    expect(assistantText).toContain('含字段标志=true')

    // Post-restart wake binding must be released once the resumed submission settles (zero FIFO leak)
    const releaseDeadline = Date.now() + 3_000
    while (runtime2.agentSessions!.providers.activeEphemeralBindingCount > 0 && Date.now() < releaseDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    expect(runtime2.agentSessions!.providers.activeEphemeralBindingCount).toBe(0)
  })

  it('uses deterministic idempotency keys in executeHisOperation so replaying the same single-step write does not duplicate orders', async () => {
    const keyA1 = deriveDeterministicIdempotencyKey({
      operationId: 'encounter.clinical-document.draft.set',
      conversationId: 10,
      taskId: 100,
      callId: 'call_1',
      canonicalInputHash: 'abc123',
    })
    const keyA2 = deriveDeterministicIdempotencyKey({
      operationId: 'encounter.clinical-document.draft.set',
      conversationId: 10,
      taskId: 100,
      callId: 'call_1',
      canonicalInputHash: 'abc123',
    })
    const keyDifferentConv = deriveDeterministicIdempotencyKey({
      operationId: 'encounter.clinical-document.draft.set',
      conversationId: 11,
      taskId: 100,
      callId: 'call_1',
      canonicalInputHash: 'abc123',
    })
    const keyDifferentTask = deriveDeterministicIdempotencyKey({
      operationId: 'encounter.clinical-document.draft.set',
      conversationId: 10,
      taskId: 101,
      callId: 'call_1',
      canonicalInputHash: 'abc123',
    })
    const keyB = deriveDeterministicIdempotencyKey({
      operationId: 'encounter.clinical-document.draft.set',
      conversationId: 10,
      taskId: 100,
      callId: 'call_2',
      canonicalInputHash: 'abc123',
    })
    expect(keyA1).toBe(keyA2)
    expect(keyA1).not.toBe(keyDifferentConv)
    expect(keyA1).not.toBe(keyDifferentTask)
    expect(keyA1).not.toBe(keyB)
    expect(keyA1.length).toBeGreaterThanOrEqual(8)
    expect(keyA1.length).toBeLessThanOrEqual(128)

    const runtime = await createRuntime(() => fauxAssistantMessage([fauxText('ok')]))
    const started = await startDoctorVisit(runtime)
    const { doctorCookie } = started
    const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.outpatientCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())

    const capturedKeys: string[] = []
    const bundle = createProductionHisToolsBundle({
      getDispatcher: () => ({
        dispatch: async (req: Request) => {
          const key = req.headers.get('idempotency-key')
          if (key !== null) capturedKeys.push(key)
          return runtime.app.request(req)
        },
      }),
      getAuthContext: () => ({
        cookie: doctorCookie,
        origin,
        roleCode: 'outpatient-doctor',
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        caseId: started.outpatientCaseId,
        encounterId: started.encounterId,
      }),
      onMutationCommitted: async () => undefined,
    })

    const draftInput = {
      encounterId: started.encounterId,
      encounterVersion: detail.encounter.versionId,
      expectedDraftVersion: 0,
      document: {
        chiefComplaint: '阵发性头晕3天',
        historyOfPresentIllness: '站起时加重，无意识丧失',
        priorMedicalHistory: '否认高血压及糖尿病史',
        allergyHistory: '否认药物过敏史',
        familyHistory: '否认特殊家族病史',
        menstrualHistory: '已绝经',
        obstetricHistory: '孕2产2',
        physicalExamination: '神清，血压 118/74 mmHg',
        auxiliaryExamination: '待完善检验检查',
        assessment: '待排查体位性低血压及前庭功能异常',
        disposition: '完善检查后随访',
        followUp: '一周后复诊',
      },
    }
    const fixedKey = deriveDeterministicIdempotencyKey({
      operationId: 'encounter.clinical-document.draft.set',
      callId: 'call-single-write-replay-1',
    })

    const firstResult = await bundle.executeHisOperation(
      1,
      'encounter.clinical-document.draft.set',
      draftInput,
      { idempotencyKey: fixedKey },
    ) as { auditId: string; requestId: string }
    const replayResult = await bundle.executeHisOperation(
      1,
      'encounter.clinical-document.draft.set',
      draftInput,
      { idempotencyKey: fixedKey },
    ) as { auditId: string; requestId: string }

    expect(capturedKeys).toEqual([fixedKey, fixedKey])
    expect(replayResult.auditId).toBe(firstResult.auditId)
    expect(replayResult.requestId).toBe(firstResult.requestId)

    capturedKeys.length = 0
    const caseAfterDraft = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.outpatientCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(caseAfterDraft.clinicalDocument?.draft?.version).toBe(1)

    const previewInput = {
      encounterId: started.encounterId,
      encounterVersion: caseAfterDraft.encounter.versionId,
      expectedDraftVersion: 1,
    }
    const prev1 = await bundle.executeHisOperation(1, 'encounter.clinical-document.sign.preview', previewInput) as { auditId: string }
    const prev2 = await bundle.executeHisOperation(1, 'encounter.clinical-document.sign.preview', previewInput) as { auditId: string }
    expect(capturedKeys).toHaveLength(2)
    expect(capturedKeys[0]).toBe(capturedKeys[1])
    expect(prev2.auditId).toBe(prev1.auditId)
  })

  it('short-circuits encounter.complete on batch_confirm_clinical_orders prerequisite failure, returns partial_failed + isError=true, and deduplicates duplicate approval wakes', async () => {
    let activeCaseId = ''
    let activeEncounterId = ''

    const runtime = await createRuntime((context) => {
      const toolResults = context.messages.filter(m => m.role === 'toolResult')
      if (toolResults.length === 0) {
        return fauxAssistantMessage([
          fauxToolCall('batch_confirm_clinical_orders', {
            title: '批量签署、开立检验并完诊',
            caseId: activeCaseId,
            encounterId: activeEncounterId,
            signClinicalDocument: true,
            laboratoryRequests: [
              {
                catalogItemId: 'nonexistent-synthetic-lab-id-404',
                serviceName: '无效检验测试项',
                indicationCode: 'clinical-evaluation',
              },
            ],
            completeEncounter: true,
          }),
        ], { stopReason: 'toolUse' })
      }
      const batchResult = toolResults[0] as { isError?: boolean; content?: Array<{ type: string; text?: string }> }
      const rawText = batchResult.content?.map(c => c.text ?? '').join('') ?? ''
      return fauxAssistantMessage([
        fauxText(`BATCH_DONE|isError=${String(batchResult.isError)}|payload=${rawText}`),
      ])
    })

    const started = await startDoctorVisit(runtime)
    const { doctorCookie } = started
    const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.outpatientCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    activeCaseId = started.outpatientCaseId
    activeEncounterId = started.encounterId

    const saveDraftRes = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/clinical-document/draft`,
      {
        method: 'PUT',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          'idempotency-key': 'batch-test-doc-draft-001',
        },
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: detail.encounter.versionId },
          input: {
            expectedDraftVersion: 0,
            document: {
              chiefComplaint: '反复头晕3天',
              historyOfPresentIllness: '起立时明显，无晕厥',
              priorMedicalHistory: '无特殊',
              allergyHistory: '否认药物过敏史',
              familyHistory: '否认特殊家族病史',
              menstrualHistory: '已绝经',
              obstetricHistory: '孕2产2',
              physicalExamination: '血压 118/76 mmHg，心率 74 次/分',
              auxiliaryExamination: '待完善检验',
              assessment: '待查头晕原因',
              disposition: '拟完善检验并随访',
              followUp: '一周后复诊',
            },
          },
        }),
      },
    )
    expect(saveDraftRes.status, await saveDraftRes.clone().text()).toBe(200)

    const catalogRes = await runtime.app.request('/api/his/v1/catalogs/clinical', {
      headers: { cookie: doctorCookie },
    })
    expect(catalogRes.status).toBe(200)
    const clinicalCatalog = await catalogRes.json() as { diagnoses: Array<{ id: string }> }
    const detailBeforeDiag = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.outpatientCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const diagDraftRes = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`,
      {
        method: 'PUT',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          'idempotency-key': 'batch-test-diag-draft-001',
        },
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: detailBeforeDiag.encounter.versionId },
          input: {
            expectedDraftVersion: detailBeforeDiag.diagnosis?.draftVersion ?? 0,
            entries: [{ catalogItemId: clinicalCatalog.diagnoses[0]!.id, role: 'primary', verificationStatus: 'confirmed' }],
          },
        }),
      },
    )
    expect(diagDraftRes.status, await diagDraftRes.clone().text()).toBe(200)
    const diagDraftPayload = await diagDraftRes.json() as { data: { draftVersion: number } }
    const detailBeforeConfirm = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.outpatientCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const diagConfirmRes = await runtime.app.request(
      `/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`,
      {
        method: 'POST',
        headers: {
          cookie: doctorCookie,
          origin,
          'content-type': 'application/json',
          'idempotency-key': 'batch-test-diag-confirm-001',
        },
        body: JSON.stringify({
          expectedVersions: { [`Encounter/${started.encounterId}`]: detailBeforeConfirm.encounter.versionId },
          input: { expectedDraftVersion: diagDraftPayload.data.draftVersion },
        }),
      },
    )
    expect(diagConfirmRes.status, await diagConfirmRes.clone().text()).toBe(200)

    const mockHeaders = {
      cookie: doctorCookie,
      origin,
      'content-type': 'application/json',
      [LLM_RUNTIME_HEADERS.mode]: 'mock',
      [LLM_RUNTIME_HEADERS.provider]: 'mock',
      [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
    }

    const session = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        title: '批量提交容错与防重验证',
        encounterId: started.encounterId,
        caseId: started.outpatientCaseId,
        patientId: detail.patient.id,
      }),
    })).json())
    const sessionId = session.session.sessionId

    const sendRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders,
      body: JSON.stringify({ content: '一键签署病历、开立检验并完诊' }),
    })
    expect(sendRes.status).toBe(202)

    const parked = await waitForCondition(
      runtime,
      doctorCookie,
      sessionId,
      d => (d.pendingApprovals?.length ?? 0) === 1,
      8_000,
    )
    const approvalId = parked.pendingApprovals![0]!.approvalId

    const approveRes = await runtime.app.request(
      `/api/agents/sessions/${sessionId}/approvals/${approvalId}`,
      {
        method: 'POST',
        headers: mockHeaders,
        body: JSON.stringify({ approved: true }),
      },
    )
    expect(approveRes.status).toBe(200)

    const done = await waitForCondition(
      runtime,
      doctorCookie,
      sessionId,
      d => d.session.status === 'idle',
      10_000,
    )

    const duplicateApproveRes = await runtime.app.request(
      `/api/agents/sessions/${sessionId}/approvals/${approvalId}`,
      {
        method: 'POST',
        headers: mockHeaders,
        body: JSON.stringify({ approved: true }),
      },
    )
    expect(duplicateApproveRes.status).toBe(404)

    const assistantText = done.messages
      .filter(m => m.role === 'assistant')
      .flatMap(m => m.blocks)
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      .map(b => b.text)
      .join('\n')
    expect(assistantText).toContain('BATCH_DONE|isError=true|payload=')
    const payloadJson = assistantText.slice(assistantText.indexOf('|payload=') + '|payload='.length)
    const batchPayload = JSON.parse(payloadJson) as {
      ok: boolean
      status: string
      succeededCount: number
      failedCount: number
      skippedCount: number
      items: Array<{ step: string; ok: boolean; skipped?: boolean; error?: string }>
    }
    expect(batchPayload.ok).toBe(false)
    expect(batchPayload.status).toBe('partial_failed')
    expect(batchPayload.succeededCount).toBe(1)
    expect(batchPayload.failedCount).toBe(2)
    expect(batchPayload.skippedCount).toBe(1)
    expect(batchPayload.items.find(i => i.step === '签署门诊病历')?.ok).toBe(true)
    expect(batchPayload.items.find(i => i.step === '检验：无效检验测试项')?.ok).toBe(false)
    const completeItem = batchPayload.items.find(i => i.step === '门诊完诊')
    expect(completeItem).toMatchObject({ ok: false, skipped: true })
    expect(completeItem?.error).toContain('前置临床提交存在失败项')

    const caseAfter = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.outpatientCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(caseAfter.clinicalDocument?.signed).toHaveLength(1)
    expect(caseAfter.encounter.status).not.toBe('finished')

    let dispatchCount = 0
    let authAvailable = true
    const docState: {
      items: Array<{ approvalId: string }>
      mutationVersion: number
      completedBatches?: Record<string, { isError: boolean; text: string; completedAt: string }>
    } = {
      items: [{ approvalId: 'appr-timeout-noauth' }, { approvalId: 'appr-replay-dedup' }],
      mutationVersion: 0,
      completedBatches: {
        'appr-replay-dedup': {
          isError: false,
          text: JSON.stringify({ ok: true, status: 'succeeded', succeededCount: 1, failedCount: 0, skippedCount: 0, items: [{ step: '签署门诊病历', ok: true }] }),
          completedAt: '2026-11-30T00:00:00.000Z',
        },
      },
    }
    const directBundle = createProductionHisToolsBundle({
      getDispatcher: () => ({
        dispatch: async (req: Request) => {
          dispatchCount += 1
          return runtime.app.request(req)
        },
      }),
      getAuthContext: () => (authAvailable
        ? {
            cookie: doctorCookie,
            origin,
            roleCode: 'outpatient-doctor',
            workspaceId: 'workspace-demo',
            epoch: 'epoch-1',
            caseId: started.outpatientCaseId,
            encounterId: started.encounterId,
          }
        : undefined),
      onMutationCommitted: async () => undefined,
    })
    const batchTool = directBundle.macroTools.find(t => t.name === 'batch_confirm_clinical_orders')!

    const makeDirectApi = (checkpointApprovalId: string, signalState: { kind: 'expired' } | { kind: 'delivered'; value: { approved: boolean } }) => ({
      conversationId: 1,
      taskId: 1,
      callId: `call-${checkpointApprovalId}`,
      now: () => Date.now(),
      wake: { kind: 'signal' as const },
      checkpoint: { approvalId: checkpointApprovalId, args: {} },
      snapshot: async () => docState,
      commit: async (fn: (tx: { doc: () => Promise<typeof docState> }) => Promise<void>) => {
        await fn({ doc: async () => docState })
      },
      readSignal: async () => signalState,
    })

    authAvailable = false
    const timeoutRes = await batchTool.execute(
      { laboratoryRequests: [{ catalogItemId: 'bad-lab', serviceName: '坏项' }], completeEncounter: true },
      makeDirectApi('appr-timeout-noauth', { kind: 'expired' }) as never,
      {} as never,
    ) as { isError?: boolean; output: Array<{ text: string }> }
    expect(timeoutRes.isError).toBe(true)
    expect(JSON.parse(timeoutRes.output[0]!.text)).toMatchObject({ approved: false, reason: 'DOCTOR_APPROVAL_TIMEOUT' })
    expect(docState.items.some(i => i.approvalId === 'appr-timeout-noauth')).toBe(false)

    const replayRes = await batchTool.execute(
      { signClinicalDocument: true },
      makeDirectApi('appr-replay-dedup', { kind: 'delivered', value: { approved: true } }) as never,
      {} as never,
    ) as { isError?: boolean; output: Array<{ text: string }>; structuredOutput?: unknown }
    expect(dispatchCount).toBe(0)
    expect(replayRes.isError).toBe(false)
    expect(replayRes.structuredOutput).toMatchObject({ ok: true, status: 'succeeded', succeededCount: 1 })
    expect(docState.items.some(i => i.approvalId === 'appr-replay-dedup')).toBe(false)

    authAvailable = true
    const failedRes = await batchTool.execute(
      {
        laboratoryRequests: [{ catalogItemId: 'nonexistent-lab-all-fail', serviceName: '全失败检验' }],
        completeEncounter: true,
      },
      makeDirectApi('appr-all-failed', { kind: 'delivered', value: { approved: true } }) as never,
      {} as never,
    ) as { isError?: boolean; output: Array<{ text: string }>; structuredOutput?: unknown }
    expect(failedRes.isError).toBe(true)
    expect(failedRes.structuredOutput).toMatchObject({
      ok: false,
      status: 'failed',
      succeededCount: 0,
      failedCount: 2,
      skippedCount: 1,
    })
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

    // 2. Non-existent or mutually conflicting (patientId, encounterId, caseId) fail closed with 400
    for (const badBody of [
      { caseId: 'case-does-not-exist' },
      { encounterId: 'enc-does-not-exist' },
      { patientId: 'pat-does-not-exist' },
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
    const partialAuthA: EphemeralHisAuthContext = {
      cookie: visitA.doctorCookie,
      origin,
      roleCode: 'outpatient-doctor',
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      actorId: 'actor-outpatient-doctor',
      caseId: visitA.outpatientCaseId,
      encounterId: null,
      patientId: null,
    }
    expect(resolveAuthoritativeSessionScope(runtime.database, {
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
      runtime.database,
      partialAuthA,
      'patient.get',
      { patientId: patientB },
    )).toThrow(/AGENT_SCOPE_CONFLICT/)
    expect(() => assertBoundPatientScopeForOperation(
      runtime.database,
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
        () => assertBoundPatientScopeForOperation(runtime.database, partialAuthA, opId, args),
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
        () => assertBoundPatientScopeForOperation(runtime.database, partialAuthA, opId, args),
        `Expected AGENT_SCOPE_CONFLICT for clinical op ${opId}`,
      ).toThrow(/AGENT_SCOPE_CONFLICT/)
    }
    // Same-patient lab request IS allowed
    expect(() => assertBoundPatientScopeForOperation(
      runtime.database,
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
        () => assertBoundPatientScopeForOperation(runtime.database, partialAuthA, opId, args),
        `Expected AGENT_SCOPE_CONFLICT for billing/insurance/refund op ${opId}`,
      ).toThrow(/AGENT_SCOPE_CONFLICT/)
    }
    // Same-patient insurance lookup IS allowed
    expect(() => assertBoundPatientScopeForOperation(
      runtime.database,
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
        () => assertBoundPatientScopeForOperation(runtime.database, partialAuthA, opId, args),
        `Expected AGENT_SCOPE_CONFLICT for FHIR op ${opId}`,
      ).toThrow(/AGENT_SCOPE_CONFLICT/)
    }
    expect(() => assertBoundPatientScopeForOperation(
      runtime.database,
      partialAuthA,
      'fhir.resource.read',
      { resourceType: 'Patient', resourceId: patientA },
    )).not.toThrow()
    expect(() => assertBoundPatientScopeForOperation(
      runtime.database,
      partialAuthA,
      'fhir.resource.search',
      { resourceType: 'Observation', parameters: { patient: patientA } },
    )).not.toThrow()

    // 34th sub-resource op: command.receipt.get belonging to patientB MUST fail closed
    expect(() => assertBoundPatientScopeForOperation(
      runtime.database,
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
        () => assertBoundPatientScopeForOperation(runtime.database, partialAuthA, opId, args),
        `Expected AGENT_SCOPE_CONFLICT for ${opId}`,
      ).toThrow(/AGENT_SCOPE_CONFLICT/)
    }
    expect(() => assertBoundPatientScopeForOperation(
      runtime.database,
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

    const inpatientAuthA: EphemeralHisAuthContext = {
      cookie: visitA.doctorCookie,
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
      runtime.database,
      inpatientAuthA,
      'laboratory-request.cancel',
      { requestId: 'req-inp-a-1' },
    )).not.toThrow()
    expect(() => assertBoundPatientScopeForOperation(
      runtime.database,
      inpatientAuthA,
      'imaging-report.acknowledge',
      { requestId: 'req-inp-a-1' },
    )).not.toThrow()
    expect(() => assertBoundPatientScopeForOperation(
      runtime.database,
      inpatientAuthA,
      'service.complete',
      { serviceRequestId: 'sr-inp-a-1' },
    )).not.toThrow()
    expect(() => assertBoundPatientScopeForOperation(
      runtime.database,
      inpatientAuthA,
      'laboratory-request.cancel',
      { requestId: 'req-inp-b-1' },
    )).toThrow(/AGENT_SCOPE_CONFLICT/)
    expect(() => assertBoundPatientScopeForOperation(
      runtime.database,
      inpatientAuthA,
      'service.complete',
      { serviceRequestId: 'sr-inp-b-1' },
    )).toThrow(/AGENT_SCOPE_CONFLICT/)
  })

  it('strips all dynamic optimistic-lock version/fingerprint fields from idempotency keys across executeHisOperation, single-step tools, and macro_consultation_ask retry (#640)', async () => {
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

    // 2. End-to-end executeHisOperation: incrementing encounterVersion/expectedDraftVersion reuses the exact same
    // idempotency key and hits CommandExecutor 409 conflict instead of creating a duplicate write
    const runtime = await createRuntime(() => fauxAssistantMessage([fauxText('ok')]))
    const started = await startDoctorVisit(runtime)
    const { doctorCookie } = started
    const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.outpatientCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())

    const capturedKeys: string[] = []
    const bundle = createProductionHisToolsBundle({
      getDispatcher: () => ({
        dispatch: async (req: Request) => {
          const key = req.headers.get('idempotency-key')
          if (key !== null) capturedKeys.push(key)
          return runtime.app.request(req)
        },
      }),
      getAuthContext: () => ({
        cookie: doctorCookie,
        origin,
        roleCode: 'outpatient-doctor',
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        caseId: started.outpatientCaseId,
        encounterId: started.encounterId,
      }),
      onMutationCommitted: async () => undefined,
    })

    const baseDraft = {
      encounterId: started.encounterId,
      encounterVersion: detail.encounter.versionId,
      expectedDraftVersion: 0,
      document: {
        chiefComplaint: '幂等版本剥离验证主诉',
        historyOfPresentIllness: '站起时加重',
        priorMedicalHistory: '无',
        allergyHistory: '无',
        familyHistory: '无',
        menstrualHistory: '已绝经',
        obstetricHistory: '孕2产2',
        physicalExamination: '神清',
        auxiliaryExamination: '待查',
        assessment: '待排查',
        disposition: '随访',
        followUp: '一周复诊',
      },
    }

    await bundle.executeHisOperation(42, 'encounter.clinical-document.draft.set', baseDraft, 'call-ver-strip-1')
    const afterFirst = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.outpatientCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(afterFirst.clinicalDocument?.draft?.version).toBe(1)

    await expect(bundle.executeHisOperation(
      42,
      'encounter.clinical-document.draft.set',
      {
        ...baseDraft,
        encounterVersion: afterFirst.encounter.versionId,
        expectedDraftVersion: 1,
      },
      'call-ver-strip-1',
    )).rejects.toThrow(/409|idempotency key was already used/i)
    expect(capturedKeys).toHaveLength(2)
    expect(capturedKeys[0]).toBe(capturedKeys[1])

    // 3. macro_consultation_ask retry path produces identical idempotency-key even when consultationVersion increments
    const retryKeys: string[] = []
    let mockConsultationVersion = 3
    const macroBundle = createProductionHisToolsBundle({
      getDispatcher: () => ({
        dispatch: async (req: Request) => {
          const pathname = new URL(req.url).pathname
          if (pathname.endsWith('/doctor/cases/case-macro-1')) {
            return new Response(JSON.stringify({
              encounter: { id: 'enc-macro-1', versionId: `v-${mockConsultationVersion}` },
              taskId: 'task-macro-1',
              taskVersion: `tv-${mockConsultationVersion}`,
              consultation: {
                version: mockConsultationVersion,
                turns: [{ kind: 'text', speaker: 'doctor', messageText: '既往有无高血压？' }],
              },
            }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          if (pathname.endsWith('/actions/retry-consultation-reply')) {
            retryKeys.push(req.headers.get('idempotency-key') ?? '')
            return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          if (pathname.endsWith('/consultation/messages') || pathname.endsWith('/actions/ask-consultation')) {
            return new Response(JSON.stringify({
              data: {
                consultationVersion: mockConsultationVersion + 1,
                doctorTurn: { messageText: '有无胸痛？' },
                patientTurn: { messageText: '无明显胸痛。' },
              },
            }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          return new Response('{}', { status: 404 })
        },
      }),
      getAuthContext: () => ({
        cookie: doctorCookie,
        origin,
        roleCode: 'outpatient-doctor',
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        caseId: 'case-macro-1',
        encounterId: 'enc-macro-1',
      }),
      onMutationCommitted: async () => undefined,
    })

    const macroAskTool = macroBundle.macroTools.find(t => t.name === 'macro_consultation_ask')!
    const fakeApi = {
      conversationId: 77,
      taskId: 88,
      callId: 'call-macro-retry-1',
    } as never
    await macroAskTool.execute({ message: '有无胸痛？' }, fakeApi, new AbortController().signal as never)
    mockConsultationVersion = 4
    await macroAskTool.execute({ message: '有无胸痛？' }, fakeApi, new AbortController().signal as never)
    expect(retryKeys).toHaveLength(2)
    expect(retryKeys[0]).toBeTruthy()
    expect(retryKeys[0]).toBe(retryKeys[1])
  })

  it('macro_search_clinical_catalog(laboratory) supports short queries without appending 测定, lists full catalog on empty queries, and returns catalog overview on miss', async () => {
    const { createProductionHisToolsBundle } = await import('../src/modules/agent-runtime/application/agent-his-tools.ts')
    const sampleCatalog = [
      { id: 'hospital-lab-pci-creatinine', code: 'PCI-LAB-CREATININE', nameZh: '肌酐（质量浓度）', doctorOrderable: true, allowedIndicationCodes: ['clinical-assessment'] },
      { id: 'hospital-lab-pci-potassium', code: 'PCI-LAB-POTASSIUM', nameZh: '钾', doctorOrderable: true, allowedIndicationCodes: ['clinical-assessment'] },
      { id: 'hospital-lab-ldl', code: 'CM-LAB-2000404A', nameZh: '低密度脂蛋白胆固醇测定', doctorOrderable: true, allowedIndicationCodes: ['clinical-evaluation'] },
    ]
    const seenQueries: Array<string | null> = []
    const macroBundle = createProductionHisToolsBundle({
      getDispatcher: () => ({
        dispatch: async (req: Request) => {
          const url = new URL(req.url)
          if (url.pathname.endsWith('/reference-catalogs/laboratory')) {
            const q = url.searchParams.get('query')
            seenQueries.push(q)
            const matched = !q
              ? sampleCatalog
              : sampleCatalog.filter(item => item.nameZh.includes(q) || item.code.toLowerCase().includes(q.toLowerCase()))
            return new Response(JSON.stringify({ items: matched, total: matched.length, page: 1, pageSize: 30 }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          }
          return new Response('{}', { status: 404 })
        },
      }),
      getAuthContext: () => ({
        cookie: 'session=ok',
        origin: 'http://localhost',
        roleCode: 'outpatient-doctor',
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        caseId: 'case-lab-1',
        encounterId: 'enc-lab-1',
      }),
      onMutationCommitted: async () => undefined,
    })

    const searchTool = macroBundle.macroTools.find(t => t.name === 'macro_search_clinical_catalog')!
    const fakeApi = { conversationId: 91, taskId: 92, callId: 'call-lab-search' } as never

    const readToolText = (res: { output?: Array<{ type: string; text?: string }> }): string => {
      const first = res.output?.[0]
      return first && typeof first.text === 'string' ? first.text : ''
    }

    // 1. Empty queries returns all orderable lab items directly
    const emptyRes = await searchTool.execute({ kind: 'laboratory', queries: [] }, fakeApi, new AbortController().signal as never)
    const emptyJson = JSON.parse(readToolText(emptyRes)) as { total: number; items: Array<{ id: string }> }
    expect(emptyJson.total).toBe(3)
    expect(emptyJson.items.map(i => i.id)).toContain('hospital-lab-pci-creatinine')

    // 2. Short queries (肌酐 / 肾功 / 钾 / 血脂) match without broken 测定 suffix
    seenQueries.length = 0
    const shortRes = await searchTool.execute({ kind: 'laboratory', queries: ['肌酐', '肾功', '钾', '血脂'] }, fakeApi, new AbortController().signal as never)
    const shortJson = JSON.parse(readToolText(shortRes)) as { results: Record<string, Array<{ id: string }>>; availableCatalogTotal?: number }
    expect(seenQueries).not.toContain('肌酐测定')
    expect(seenQueries).not.toContain('钾测定')
    expect(shortJson.results['肌酐']?.some(i => i.id === 'hospital-lab-pci-creatinine')).toBe(true)
    expect(shortJson.results['肾功']?.some(i => i.id === 'hospital-lab-pci-creatinine')).toBe(true)
    expect(shortJson.results['钾']?.some(i => i.id === 'hospital-lab-pci-potassium')).toBe(true)
    expect(shortJson.results['血脂']?.some(i => i.id === 'hospital-lab-ldl')).toBe(true)
    expect(shortJson.availableCatalogTotal).toBeUndefined()

    // 3. Missed keyword attaches availableCatalogTotal & availableCatalogItems so model stops blind-retrying
    const missRes = await searchTool.execute({ kind: 'laboratory', queries: ['不存在的检验'] }, fakeApi, new AbortController().signal as never)
    const missJson = JSON.parse(readToolText(missRes)) as {
      results: Record<string, unknown[]>
      availableCatalogTotal: number
      availableCatalogItems: Array<{ id: string }>
      note: string
    }
    expect(missJson.results['不存在的检验']).toEqual([])
    expect(missJson.availableCatalogTotal).toBe(3)
    expect(missJson.availableCatalogItems).toHaveLength(3)
    expect(missJson.note).toContain('请勿反复换词重试')
  })

  it('batch_confirm_clinical_orders preflight rejects unsigned outpatient clinical document before parking an approval card', async () => {
    let activeCaseId = ''
    let activeEncounterId = ''
    const observedErrors: string[] = []

    const runtime = await createRuntime((context) => {
      const toolResults = context.messages.filter(m => m.role === 'toolResult')
      if (toolResults.length === 0) {
        return fauxAssistantMessage([
          fauxToolCall('batch_confirm_clinical_orders', {
            title: '尝试未签病历直接批量开检验',
            caseId: activeCaseId,
            encounterId: activeEncounterId,
            laboratoryRequests: [
              {
                catalogItemId: 'lab-synthetic-1',
                serviceName: '超敏肌钙蛋白 I',
                indicationCode: 'clinical-evaluation',
              },
            ],
          }),
        ], { stopReason: 'toolUse' })
      }
      if (toolResults.length === 1) {
        const firstText = toolResults[0]!.content
          .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
          .map(p => p.text)
          .join('\n')
        observedErrors.push(firstText)
        return fauxAssistantMessage([
          fauxToolCall('batch_confirm_clinical_orders', {
            title: '尝试无草稿直接签病历',
            caseId: activeCaseId,
            encounterId: activeEncounterId,
            signClinicalDocument: true,
          }),
        ], { stopReason: 'toolUse' })
      }
      const secondText = toolResults[1]!.content
        .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
        .map(p => p.text)
        .join('\n')
      observedErrors.push(secondText)
      return fauxAssistantMessage([fauxText('PREFLIGHT_VERIFIED')])
    })

    const started = await startDoctorVisit(runtime)
    activeCaseId = started.outpatientCaseId
    activeEncounterId = started.encounterId

    const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.outpatientCaseId}`,
      { headers: { cookie: started.doctorCookie } },
    )).json())

    const session = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: started.doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        title: '批量开单前置病历门禁预检',
        encounterId: started.encounterId,
        caseId: started.outpatientCaseId,
        patientId: detail.patient.id,
      }),
    })).json())
    const sessionId = session.session.sessionId

    const sendRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: started.doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
        [LLM_RUNTIME_HEADERS.provider]: 'mock',
        [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
      },
      body: JSON.stringify({ content: '帮我直接开肌钙蛋白' }),
    })
    expect(sendRes.status).toBe(202)

    const done = await waitForCondition(
      runtime,
      started.doctorCookie,
      sessionId,
      d => d.session.status === 'idle' && d.messages.some(m => m.role === 'assistant'),
      10_000,
    )
    expect(done.pendingApprovals ?? []).toHaveLength(0)
    expect(observedErrors).toHaveLength(2)
    expect(observedErrors[0]).toContain('CLINICAL_DOCUMENT_UNSIGNED')
    expect(observedErrors[0]).toContain('encounter_clinical_document_draft_set')
    expect(observedErrors[1]).toContain('CLINICAL_DOCUMENT_DRAFT_MISSING')
  })

  it('batch_confirm_clinical_orders preflight rejects incomplete EMR draft, missing confirmDiagnosis with signClinicalDocument, and missing prescription draft', async () => {
    let activeCaseId = ''
    let activeEncounterId = ''
    const observedErrors: string[] = []

    const runtime = await createRuntime((context) => {
      const toolResults = context.messages.filter(m => m.role === 'toolResult')
      const extractText = (idx: number) => toolResults[idx]!.content
        .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
        .map(p => p.text)
        .join('\n')

      if (toolResults.length === 0) {
        return fauxAssistantMessage([
          fauxToolCall('macro_clinical_document_patch_draft', {
            caseId: activeCaseId,
            encounterId: activeEncounterId,
            patch: {
              chiefComplaint: '间断胸骨后闷痛 6 小时。',
              historyOfPresentIllness: '6 小时前出现胸骨后闷痛伴出汗。',
            },
          }),
        ], { stopReason: 'toolUse' })
      }
      if (toolResults.length === 1) {
        return fauxAssistantMessage([
          fauxToolCall('batch_confirm_clinical_orders', {
            title: '尝试不完整病历草稿签署',
            caseId: activeCaseId,
            encounterId: activeEncounterId,
            signClinicalDocument: true,
          }),
        ], { stopReason: 'toolUse' })
      }
      if (toolResults.length === 2) {
        observedErrors.push(extractText(1))
        return fauxAssistantMessage([
          fauxToolCall('macro_clinical_document_patch_draft', {
            caseId: activeCaseId,
            encounterId: activeEncounterId,
            patch: {
              assessment: '急性胸痛待查，高危 ACS 需排查。',
              disposition: '立即行 12 导联心电图及高敏肌钙蛋白急查。',
              followUp: '检验回报后立即复核并决定收住院。',
            },
          }),
        ], { stopReason: 'toolUse' })
      }
      if (toolResults.length === 3) {
        return fauxAssistantMessage([
          fauxToolCall('batch_confirm_clinical_orders', {
            title: '仅传 signClinicalDocument 漏传 confirmDiagnosis 时开检验',
            caseId: activeCaseId,
            encounterId: activeEncounterId,
            signClinicalDocument: true,
            laboratoryRequests: [
              {
                catalogItemId: 'lab-synthetic-1',
                serviceName: '高敏心肌肌钙蛋白 I',
                indicationCode: 'clinical-evaluation',
              },
            ],
          }),
        ], { stopReason: 'toolUse' })
      }
      if (toolResults.length === 4) {
        observedErrors.push(extractText(3))
        return fauxAssistantMessage([
          fauxToolCall('batch_confirm_clinical_orders', {
            title: '无处方草稿尝试签发处方',
            caseId: activeCaseId,
            encounterId: activeEncounterId,
            issuePrescription: true,
          }),
        ], { stopReason: 'toolUse' })
      }
      observedErrors.push(extractText(4))
      return fauxAssistantMessage([fauxText('PREFLIGHT_GUARDS_VERIFIED')])
    })

    const started = await startDoctorVisit(runtime)
    activeCaseId = started.outpatientCaseId
    activeEncounterId = started.encounterId

    const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${started.outpatientCaseId}`,
      { headers: { cookie: started.doctorCookie } },
    )).json())

    const session = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: started.doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        title: '批量确认真实模型前置护栏验证',
        encounterId: started.encounterId,
        caseId: started.outpatientCaseId,
        patientId: detail.patient.id,
      }),
    })).json())
    const sessionId = session.session.sessionId

    const sendRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: started.doctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
        [LLM_RUNTIME_HEADERS.provider]: 'mock',
        [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
      },
      body: JSON.stringify({ content: '帮我签病历并开急查' }),
    })
    expect(sendRes.status).toBe(202)

    const done = await waitForCondition(
      runtime,
      started.doctorCookie,
      sessionId,
      d => d.session.status === 'idle' && d.messages.some(m => m.role === 'assistant'),
      15_000,
    )
    expect(done.pendingApprovals ?? []).toHaveLength(0)
    expect(observedErrors).toHaveLength(3)
    expect(observedErrors[0]).toContain('CLINICAL_DOCUMENT_DRAFT_INCOMPLETE')
    expect(observedErrors[1]).toContain('DIAGNOSIS_UNCONFIRMED')
    expect(observedErrors[2]).toContain('PRESCRIPTION_DRAFT_MISSING')
  })

  it('inpatient-doctor assistant exposes macro_inpatient_briefing and inpatient prompt while hiding outpatient-only visible read tools', async () => {
    let capturedBriefingOutput = ''

    const runtime = await createRuntime((context) => {
      const toolResults = context.messages.filter(m => m.role === 'toolResult')
      if (toolResults.length === 0) {
        return fauxAssistantMessage([
          fauxToolCall('macro_inpatient_briefing', {}),
        ], { stopReason: 'toolUse' })
      }
      capturedBriefingOutput = toolResults[0]!.content
        .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
        .map(p => p.text)
        .join('\n')
      return fauxAssistantMessage([fauxText('INPATIENT_BRIEFING_OK')])
    })

    const inpatientDoctorCookie = await signIn(
      runtime,
      'inpatient-doctor@demo.clinmesh.local',
      'Synthetic-Demo-Password-2026!',
      origin,
    )
    const admissionsRes = await runtime.app.request('/api/his/v1/inpatient/admissions', {
      headers: { cookie: inpatientDoctorCookie },
    })
    expect(admissionsRes.status).toBe(200)
    const admissionsJson = await admissionsRes.json() as { items: Array<{ id: string; patientId: string }> }
    const firstAdmission = admissionsJson.items[0]

    const sessionRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: inpatientDoctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        title: '住院病区助手工具与提示词验证',
        ...(firstAdmission ? { encounterId: firstAdmission.id, caseId: firstAdmission.id, patientId: firstAdmission.patientId } : {}),
      }),
    })
    expect(sessionRes.status).toBe(201)
    const session = agentSessionDetailSchema.parse(await sessionRes.json())
    const sessionId = session.session.sessionId

    const sendRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        cookie: inpatientDoctorCookie,
        origin,
        'content-type': 'application/json',
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
        [LLM_RUNTIME_HEADERS.provider]: 'mock',
        [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
      },
      body: JSON.stringify({ content: '梳理当前住院患者情况' }),
    })
    expect(sendRes.status).toBe(202)

    await waitForCondition(
      runtime,
      inpatientDoctorCookie,
      sessionId,
      d => d.session.status === 'idle' && d.messages.some(m => m.role === 'assistant'),
      10_000,
    )

    const ctxRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/context`, {
      headers: { cookie: inpatientDoctorCookie },
    })
    expect(ctxRes.status).toBe(200)
    const ctxJson = await ctxRes.json() as { latestCall: { id: string } | null }
    expect(ctxJson.latestCall).not.toBeNull()
    const callDetailRes = await runtime.app.request(
      `/api/agents/sessions/${sessionId}/model-calls/${ctxJson.latestCall!.id}`,
      { headers: { cookie: inpatientDoctorCookie } },
    )
    expect(callDetailRes.status).toBe(200)
    const callDetailJson = await callDetailRes.json() as {
      modelCall: { included: Array<{ kind: string; label: string; content: string }> }
    }
    const instructionsText = callDetailJson.modelCall.included
      .filter(item => item.kind === 'INSTRUCTIONS')
      .map(item => item.content)
      .join('\n')
    const toolDefLabels = callDetailJson.modelCall.included
      .filter(item => item.kind === 'TOOL_DEFINITION')
      .map(item => item.label)

    expect(instructionsText).toContain('macro_inpatient_briefing')
    expect(instructionsText).not.toContain('read_visible_case_summary')
    expect(instructionsText).not.toContain('macro_consultation_ask')
    expect(toolDefLabels).toContain('macro_inpatient_briefing')
    expect(toolDefLabels).not.toContain('read_visible_case_summary')
    expect(toolDefLabels).not.toContain('read_lab_results')
    expect(toolDefLabels).not.toContain('macro_clinical_briefing')
    expect(toolDefLabels).not.toContain('batch_confirm_clinical_orders')
    if (firstAdmission) {
      expect(capturedBriefingOutput).toContain(firstAdmission.id)
    }
  })

  it('re-confirms an updated diagnosis draft inside batch_confirm_clinical_orders even when an earlier diagnosis was already confirmed', async () => {
    let activeCaseId = ''
    let activeEncounterId = ''

    const runtime = await createRuntime((context) => {
      const toolResults = context.messages.filter(m => m.role === 'toolResult')
      if (toolResults.length === 0) {
        return fauxAssistantMessage([
          fauxToolCall('batch_confirm_clinical_orders', {
            title: '更新并重新确认最终诊断',
            caseId: activeCaseId,
            encounterId: activeEncounterId,
            confirmDiagnosis: true,
          }),
        ], { stopReason: 'toolUse' })
      }
      const batchResult = toolResults[0] as { isError?: boolean; content?: Array<{ type: string; text?: string }> }
      const rawText = batchResult.content?.map(c => c.text ?? '').join('') ?? ''
      return fauxAssistantMessage([
        fauxText(`RECONFIRM_DONE|isError=${String(batchResult.isError)}|payload=${rawText}`),
      ])
    })

    const started = await startDoctorVisit(runtime)
    const { doctorCookie } = started
    activeCaseId = started.outpatientCaseId
    activeEncounterId = started.encounterId

    const catalogRes = await runtime.app.request('/api/his/v1/catalogs/clinical', {
      headers: { cookie: doctorCookie },
    })
    expect(catalogRes.status).toBe(200)
    const catalog = await catalogRes.json() as { diagnoses: Array<{ id: string; code: string }> }
    expect(catalog.diagnoses.length).toBeGreaterThanOrEqual(2)
    const initialDiag = catalog.diagnoses[0]!
    const upgradedDiag = catalog.diagnoses[1]!

    // 1. Confirm initial diagnosis (revision 1)
    const d0 = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${activeCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const draft1Res = await runtime.app.request(`/api/his/v1/encounters/${activeEncounterId}/diagnosis/draft`, {
      method: 'PUT',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json', 'idempotency-key': 'reconfirm-dx-draft-1' },
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${activeEncounterId}`]: d0.encounter.versionId },
        input: { expectedDraftVersion: d0.diagnosis?.draftVersion ?? 0, entries: [{ catalogItemId: initialDiag.id, role: 'primary', verificationStatus: 'confirmed' }] },
      }),
    })
    expect(draft1Res.status).toBe(200)
    const draft1 = await draft1Res.json() as { data: { draftVersion: number } }
    const d1 = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${activeCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const confirm1Res = await runtime.app.request(`/api/his/v1/encounters/${activeEncounterId}/diagnosis/actions/confirm`, {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json', 'idempotency-key': 'reconfirm-dx-confirm-1' },
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${activeEncounterId}`]: d1.encounter.versionId },
        input: { expectedDraftVersion: draft1.data.draftVersion },
      }),
    })
    expect(confirm1Res.status).toBe(200)

    // 2. Save an upgraded diagnosis draft (unconfirmed)
    const d2 = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${activeCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const draft2Res = await runtime.app.request(`/api/his/v1/encounters/${activeEncounterId}/diagnosis/draft`, {
      method: 'PUT',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json', 'idempotency-key': 'reconfirm-dx-draft-2' },
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${activeEncounterId}`]: d2.encounter.versionId },
        input: { expectedDraftVersion: d2.diagnosis?.draftVersion ?? 1, entries: [{ catalogItemId: upgradedDiag.id, role: 'primary', verificationStatus: 'confirmed' }] },
      }),
    })
    expect(draft2Res.status).toBe(200)

    // 3. Call batch_confirm_clinical_orders({ confirmDiagnosis: true }) and approve
    const mockHeaders = {
      cookie: doctorCookie,
      origin,
      'content-type': 'application/json',
      [LLM_RUNTIME_HEADERS.mode]: 'mock',
      [LLM_RUNTIME_HEADERS.provider]: 'mock',
      [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
    }
    const session = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        title: '诊断重确认验证',
        encounterId: activeEncounterId,
        caseId: activeCaseId,
        patientId: d0.patient.id,
      }),
    })).json())
    const sessionId = session.session.sessionId

    const sendRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders,
      body: JSON.stringify({ content: '重新确认升级后的主诊断' }),
    })
    expect(sendRes.status).toBe(202)

    const parked = await waitForCondition(
      runtime,
      doctorCookie,
      sessionId,
      d => (d.pendingApprovals?.length ?? 0) === 1,
      8_000,
    )
    const approval = parked.pendingApprovals![0]!
    expect(JSON.stringify(approval.details)).toContain('更新并重新确认临床诊断')

    const approveRes = await runtime.app.request(
      `/api/agents/sessions/${sessionId}/approvals/${approval.approvalId}`,
      {
        method: 'POST',
        headers: mockHeaders,
        body: JSON.stringify({ approved: true }),
      },
    )
    expect(approveRes.status).toBe(200)

    const done = await waitForCondition(
      runtime,
      doctorCookie,
      sessionId,
      d => d.session.status === 'idle',
      10_000,
    )
    const assistantText = done.messages
      .filter(m => m.role === 'assistant')
      .flatMap(m => m.blocks)
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      .map(b => b.text)
      .join('\n')
    expect(assistantText).toContain('RECONFIRM_DONE|isError=false|payload=')
    expect(assistantText).toContain('已按新诊断草稿更新确认')

    const after = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${activeCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(after.diagnosis?.draft).toBeUndefined()
    expect(after.diagnosis?.confirmation?.entries.find(e => e.role === 'primary')?.catalogItemId).toBe(upgradedDiag.id)
  })

  it('batch_confirm_clinical_orders blocks completeEncounter without prescription on provisional primary and pins reviewedVersions for diagnosis-only batches', async () => {
    let phase: 'block-complete' | 'stale-diagnosis' = 'block-complete'
    let step = 0
    let activeCaseId = ''
    let activeEncounterId = ''

    const runtime = await createRuntime((context) => {
      step += 1
      const lastToolResult = [...context.messages].reverse().find(m => m.role === 'toolResult')
      const lastToolText = lastToolResult && lastToolResult.role === 'toolResult'
        ? lastToolResult.content
            .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
            .map(p => p.text)
            .join('\n')
        : ''
      if (step === 1) {
        if (phase === 'block-complete') {
          return fauxAssistantMessage([
            fauxToolCall('batch_confirm_clinical_orders', {
              title: '无处方完诊预检测试',
              caseId: activeCaseId,
              encounterId: activeEncounterId,
              confirmDiagnosis: true,
              confirmNoMedicationReason: '对症观察暂无需处方用药',
              completeEncounter: true,
            }),
          ], { stopReason: 'toolUse' })
        }
        return fauxAssistantMessage([
          fauxToolCall('batch_confirm_clinical_orders', {
            title: '纯诊断确认版本锁定测试',
            caseId: activeCaseId,
            encounterId: activeEncounterId,
            confirmDiagnosis: true,
          }),
        ], { stopReason: 'toolUse' })
      }
      return fauxAssistantMessage([
        fauxText(`BATCH_GUARD_DONE|isError=${lastToolResult?.role === 'toolResult' && lastToolResult.isError === true}|text=${lastToolText}`),
      ])
    })

    const started = await startDoctorVisit(runtime)
    const { doctorCookie } = started
    activeCaseId = started.outpatientCaseId
    activeEncounterId = started.encounterId
    await signInitialOutpatientDocument(runtime, doctorCookie, activeCaseId)

    const catalogRes = await runtime.app.request('/api/his/v1/catalogs/clinical', { headers: { cookie: doctorCookie } })
    const catalog = await catalogRes.json() as { diagnoses: Array<{ id: string }> }
    const diagA = catalog.diagnoses[0]!
    const diagB = catalog.diagnoses[1]!

    const d0 = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${activeCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    // 1. Save a provisional primary diagnosis draft
    const draftRes = await runtime.app.request(`/api/his/v1/encounters/${activeEncounterId}/diagnosis/draft`, {
      method: 'PUT',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json', 'idempotency-key': 'batch-guard-draft-1' },
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${activeEncounterId}`]: d0.encounter.versionId },
        input: { expectedDraftVersion: d0.diagnosis?.draftVersion ?? 0, entries: [{ catalogItemId: diagA.id, role: 'primary', verificationStatus: 'provisional' }] },
      }),
    })
    expect(draftRes.status).toBe(200)

    const mockHeaders = {
      cookie: doctorCookie,
      origin,
      'content-type': 'application/json',
      [LLM_RUNTIME_HEADERS.mode]: 'mock',
      [LLM_RUNTIME_HEADERS.provider]: 'mock',
      [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
    }
    const createSession = async (title: string) => agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ title, encounterId: activeEncounterId, caseId: activeCaseId, patientId: d0.patient.id }),
    })).json()).session.sessionId

    // Case A: completeEncounter + confirmNoMedicationReason on provisional primary must be blocked BEFORE parking
    const sessionA = await createSession('纯完诊门禁验证')
    expect((await runtime.app.request(`/api/agents/sessions/${sessionA}/messages`, {
      method: 'POST', headers: mockHeaders, body: JSON.stringify({ content: '无用药直接完诊' }),
    })).status).toBe(202)
    const doneA = await waitForCondition(runtime, doctorCookie, sessionA, d => d.session.status === 'idle', 10_000)
    expect(doneA.pendingApprovals ?? []).toEqual([])
    const textA = doneA.messages.filter(m => m.role === 'assistant').flatMap(m => m.blocks)
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text').map(b => b.text).join('\n')
    expect(textA).toContain('BATCH_GUARD_DONE|isError=true|text=DIAGNOSIS_UNCONFIRMED')

    // Case B: diagnosis-only batch (no issuePrescription) pins reviewedVersions.diagnosis and rejects stale approval
    phase = 'stale-diagnosis'
    step = 0
    const sessionB = await createSession('非处方诊断版本锁定验证')
    expect((await runtime.app.request(`/api/agents/sessions/${sessionB}/messages`, {
      method: 'POST', headers: mockHeaders, body: JSON.stringify({ content: '确认当前初步诊断' }),
    })).status).toBe(202)
    const parkedB = await waitForCondition(runtime, doctorCookie, sessionB, d => (d.pendingApprovals?.length ?? 0) === 1, 8_000)

    // Mutate diagnosis draft while approval is pending
    const dBeforeEdit = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${activeCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    const editRes = await runtime.app.request(`/api/his/v1/encounters/${activeEncounterId}/diagnosis/draft`, {
      method: 'PUT',
      headers: { cookie: doctorCookie, origin, 'content-type': 'application/json', 'idempotency-key': 'batch-guard-draft-2' },
      body: JSON.stringify({
        expectedVersions: { [`Encounter/${activeEncounterId}`]: dBeforeEdit.encounter.versionId },
        input: { expectedDraftVersion: dBeforeEdit.diagnosis!.draftVersion, entries: [{ catalogItemId: diagB.id, role: 'primary', verificationStatus: 'confirmed' }] },
      }),
    })
    expect(editRes.status).toBe(200)

    expect((await runtime.app.request(
      `/api/agents/sessions/${sessionB}/approvals/${parkedB.pendingApprovals![0]!.approvalId}`,
      { method: 'POST', headers: mockHeaders, body: JSON.stringify({ approved: true }) },
    )).status).toBe(200)

    const doneB = await waitForCondition(runtime, doctorCookie, sessionB, d => d.session.status === 'idle', 10_000)
    const textB = doneB.messages.filter(m => m.role === 'assistant').flatMap(m => m.blocks)
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text').map(b => b.text).join('\n')
    expect(textB).toContain('BATCH_GUARD_DONE|isError=true|text=WORKFLOW_CONFLICT')

    // Modified draft must NOT have been silently confirmed
    const afterB = doctorCaseDetailSchema.parse(await (await runtime.app.request(
      `/api/his/v1/doctor/cases/${activeCaseId}`,
      { headers: { cookie: doctorCookie } },
    )).json())
    expect(afterB.diagnosis?.confirmation).toBeUndefined()
    expect(afterB.diagnosis?.draft?.entries[0]?.catalogItemId).toBe(diagB.id)
  })
})
