import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type TranscriptContext,
} from '@earendil-works/pi-ai'
import { defineExtension } from '@earendil-works/pi-durable'
import {
  agentCapabilitiesManifestSchema,
  isHisOperationCallableFromCodeExecution,
} from '@clinmesh/contracts/agent-capabilities'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import { buildBackendArm } from '../benchmarks/agent-harness/backend-arms.ts'
import type { OutpatientBenchmarkFixture } from '../benchmarks/agent-harness/clinical-fixture.ts'
import {
  agentExecutionPolicyResponseSchema,
  agentSessionDetailSchema,
  LLM_RUNTIME_HEADERS,
} from '@clinmesh/contracts/agent-sessions'
import { doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import {
  loadDefaultCodemodeRuntime,
  type CodemodeRuntimeLoader,
} from '../src/modules/agent-runtime/index.ts'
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
const password = 'Synthetic-Demo-Password-2026!'
const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
const directories: string[] = []

function extractActiveSystemPrompt(context: TranscriptContext): string {
  const parts: string[] = []
  const sections = new Map<string, string>()
  for (const msg of context.messages) {
    if (msg.role !== 'system') continue
    if (typeof msg.content === 'string') {
      if (msg.content.length > 0) parts.push(msg.content)
    } else {
      const text = msg.content.map(c => c.text).join('\n')
      if (text.length > 0) parts.push(text)
    }
    if (msg.sections !== undefined) {
      for (const [key, value] of Object.entries(msg.sections)) {
        if (value === null) {
          sections.delete(key)
        } else {
          sections.set(key, value)
        }
      }
    }
  }
  for (const [key, value] of sections) {
    parts.push(`[section:${key}]\n${value}`)
  }
  return parts.join('\n\n')
}

function extractActiveToolNames(context: TranscriptContext): string[] {
  const active = new Set<string>()
  for (const msg of context.messages) {
    if (msg.role !== 'system') continue
    for (const added of msg.toolsAdded ?? []) {
      active.add(added.name)
    }
    for (const removed of msg.toolsRemoved ?? []) {
      active.delete(removed.name)
    }
  }
  return [...active]
}

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(r => r.close()))
  await Promise.all(directories.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

const personaProvider: JsonChatCompletionsProvider = {
  async completeJson(input) {
    if (input.model === 'synthetic-consultation') {
      return { content: JSON.stringify({ reply: '头晕伴轻微恶心，持续一周左右。' }), model: 'synthetic-consultation' }
    }
    return { content: JSON.stringify(persona), model: 'synthetic-persona' }
  },
}

async function createRuntime(
  mockResponder: CustomMockResponder,
  options?: {
    databasePath?: string
    codemodeRuntimeLoader?: CodemodeRuntimeLoader
  },
) {
  let databasePath = options?.databasePath
  if (databasePath === undefined) {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-codemode-policy-'))
    directories.push(dir)
    databasePath = join(dir, 'clinmesh.sqlite')
  }
  const runtime = await createClinMeshRuntime({
    authBaseUrl: origin,
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    chatCompletionsProvider: personaProvider,
    consultationModel: 'synthetic-consultation',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    databasePath,
    demoPassword: password,
    migrationMode: 'apply',
    mockResponder,
    mockTokensPerSecond: 10_000,
    outboxRetryDelayMs: 0,
    patientPersonaModel: 'synthetic-persona',
    syntheaProvider: new StubSyntheaProvider(),
    trustedOrigins: [origin],
    ...(options?.codemodeRuntimeLoader === undefined
      ? {}
      : { codemodeRuntimeLoader: options.codemodeRuntimeLoader }),
  })
  runtimes.push(runtime)
  return { runtime, databasePath }
}

async function startDoctorVisit(runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>) {
  const started = await startConsultationCase(runtime, password, origin)
  const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password, origin)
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
    await new Promise(resolveDelay => setTimeout(resolveDelay, 40))
  }
  throw new Error(`Timed out waiting for agent session ${sessionId} condition`)
}

describe('Workspace optional read-only code execution policy (Issue #702)', () => {
  it('defaults codeExecutionEnabled to false, enforces administrator RBAC (403 for non-admin), and persists across restarts without new business tables', async () => {
    const { runtime, databasePath } = await createRuntime(() => fauxAssistantMessage([fauxText('ok')]))
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password, origin)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password, origin)

    const initialRes = await runtime.app.request('/api/agents/execution-policy', {
      headers: { cookie: doctorCookie },
    })
    expect(initialRes.status).toBe(200)
    const initial = agentExecutionPolicyResponseSchema.parse(await initialRes.json())
    expect(initial.policy.codeExecutionEnabled).toBe(false)
    expect(initial.policy.updatedAt).toBeNull()

    const forbiddenRes = await runtime.app.request('/api/agents/execution-policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({ codeExecutionEnabled: true }),
    })
    expect(forbiddenRes.status).toBe(403)

    const enableRes = await runtime.app.request('/api/agents/execution-policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin },
      body: JSON.stringify({ codeExecutionEnabled: true }),
    })
    expect(enableRes.status).toBe(200)
    const enabled = agentExecutionPolicyResponseSchema.parse(await enableRes.json())
    expect(enabled.policy.codeExecutionEnabled).toBe(true)
    expect(enabled.policy.updatedAt).toBeTruthy()

    // Restart runtime on the same database and confirm persistence
    const idx = runtimes.indexOf(runtime)
    if (idx >= 0) runtimes.splice(idx, 1)
    await runtime.close()

    const { runtime: restarted } = await createRuntime(
      () => fauxAssistantMessage([fauxText('ok')]),
      { databasePath },
    )
    const restartedAdminCookie = await signIn(restarted, 'admin@demo.clinmesh.local', password, origin)
    const persistedRes = await restarted.app.request('/api/agents/execution-policy', {
      headers: { cookie: restartedAdminCookie },
    })
    expect(persistedRes.status).toBe(200)
    const persisted = agentExecutionPolicyResponseSchema.parse(await persistedRes.json())
    expect(persisted.policy.codeExecutionEnabled).toBe(true)

    // Turn back off
    const disableRes = await restarted.app.request('/api/agents/execution-policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: restartedAdminCookie, origin },
      body: JSON.stringify({ codeExecutionEnabled: false }),
    })
    expect(disableRes.status).toBe(200)
    const disabled = agentExecutionPolicyResponseSchema.parse(await disableRes.json())
    expect(disabled.policy.codeExecutionEnabled).toBe(false)
  })

  it('keeps codemode unmounted, zero-exposed in prompts/playbooks/namespaces/capabilities, and unloaded at runtime while OFF', async () => {
    let loaderCalls = 0
    const spyLoader: CodemodeRuntimeLoader = async () => {
      loaderCalls += 1
      return loadDefaultCodemodeRuntime()
    }

    let step = 0
    let observedSystemPrompt = ''
    let observedToolNames: string[] = []
    const observedToolOutputs: Record<string, string> = {}

    const { runtime } = await createRuntime((context) => {
      step += 1
      if (step === 1) {
        observedSystemPrompt = extractActiveSystemPrompt(context)
        observedToolNames = extractActiveToolNames(context)
        return fauxAssistantMessage([
          fauxToolCall('read_clinical_playbook', { name: 'inpatient-workflow' }),
          fauxToolCall('list_agent_capabilities', {}),
          fauxToolCall('tool_search', { query: 'clinical_case' }),
          fauxToolCall('tool_search', { query: 'cds' }),
        ], { stopReason: 'toolUse' })
      }
      for (const msg of context.messages) {
        if (msg.role === 'toolResult') {
          const text = msg.content
            .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
            .map(p => p.text)
            .join('\n')
          observedToolOutputs[msg.toolName] = `${observedToolOutputs[msg.toolName] ?? ''}\n${text}`
        }
      }
      return fauxAssistantMessage([fauxText('已完成检查。')])
    }, { codemodeRuntimeLoader: spyLoader })

    const { doctorCookie, outpatientCaseId, encounterId } = await startDoctorVisit(runtime)

    // Capabilities HTTP endpoint reflects disabled state with zero codemode exposure
    const capRes = await runtime.app.request('/api/agents/capabilities', {
      headers: { cookie: doctorCookie },
    })
    expect(capRes.status).toBe(200)
    const capManifest = agentCapabilitiesManifestSchema.parse(await capRes.json())
    expect(capManifest.codeExecutionEnabled).toBe(false)
    expect(capManifest.events.flatMap(e => e.tools)).not.toContain('codemode')
    expect(JSON.stringify(capManifest)).not.toMatch(/codemode|QuickJS|代码执行|沙箱/i)

    // Create session & run turn while OFF
    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({ caseId: outpatientCaseId, encounterId }),
    })).json())

    const sendRes = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '检查可用工具与能力清单' }),
    })
    expect(sendRes.status).toBe(202)
    await waitForCondition(runtime, doctorCookie, created.session.sessionId, d => d.session.status !== 'running')

    // Zero codemode mounting, zero prompt/playbook/namespace/capability exposure, zero runtime import
    expect(loaderCalls).toBe(0)
    expect(observedToolNames).toContain('tool_search')
    expect(observedToolNames).not.toContain('codemode')
    expect(observedSystemPrompt.length).toBeGreaterThan(100)
    expect(observedSystemPrompt).not.toMatch(/codemode|QuickJS|代码执行/i)
    expect(observedToolOutputs.read_clinical_playbook).not.toMatch(/codemode|QuickJS|代码执行/i)
    expect(observedToolOutputs.tool_search).not.toMatch(/codemode|QuickJS|代码执行/i)
    expect(observedToolOutputs.list_agent_capabilities).toContain('"codeExecutionEnabled":false')
    expect(observedToolOutputs.list_agent_capabilities).not.toMatch(/codemode|QuickJS|代码执行|沙箱/i)

    // Confirm zero static top-level import of codemode modules in agent-session-service.ts
    const sessionServiceSource = await readFile(
      resolve(import.meta.dirname, '../src/modules/agent-runtime/application/agent-session-service.ts'),
      'utf8',
    )
    expect(sessionServiceSource).not.toMatch(/^import\s+.*from\s+['"]@earendil-works\/pi-(?:durable\/codemode|codemode)['"]/m)
  })

  it('lazily loads codemode when admin enables it, allows query orchestration, deterministically rejects draft/preview/command/consultation-macro/preference tools, and hides again when disabled', async () => {
    let loaderCalls = 0
    const spyLoader: CodemodeRuntimeLoader = async () => {
      loaderCalls += 1
      return loadDefaultCodemodeRuntime()
    }

    let phase: 'enabled-run' | 'disabled-run' = 'enabled-run'
    let step = 0
    let targetCaseId = ''
    let targetEncounterId = ''
    let codemodeResultText = ''
    let listCapResultText = ''
    let enabledToolNames: string[] = []
    let disabledToolNames: string[] = []
    let disabledSystemPrompt = ''

    const { runtime } = await createRuntime((context) => {
      step += 1
      if (phase === 'enabled-run') {
        if (step === 1) {
          enabledToolNames = extractActiveToolNames(context)
          return fauxAssistantMessage([
            fauxToolCall('list_agent_capabilities', {}),
            fauxToolCall('codemode', {
              code: `
                const [caseDetail, catalog, mappingsList] = await Promise.all([
                  tools.doctor_case_get({ caseId: ${JSON.stringify(targetCaseId)} }),
                  tools.catalog_clinical_read({}),
                  tools.catalog_concept_mappings_list({ reviewQueueOnly: true }),
                ]);
                const forbiddenNames = [
                  'catalog_concept_mappings_propose',
                  'encounter_clinical_document_draft_set',
                  'encounter_diagnosis_draft_set',
                  'encounter_completion_preview',
                  'encounter_clinical_document_sign_preview',
                  'encounter_consultation_ask',
                  'encounter_clinical_document_sign',
                  'encounter_complete',
                  'macro_clinical_briefing',
                  'macro_safety_completion_audit',
                  'macro_outpatient_write_preflight',
                  'macro_consultation_ask',
                  'propose_clinician_preference',
                ];
                const checks = {};
                for (const name of forbiddenNames) {
                  const exposed = name in tools;
                  let callRejected = false;
                  try {
                    await tools[name]({ encounterId: ${JSON.stringify(targetEncounterId)} });
                  } catch (_err) {
                    callRejected = true;
                  }
                  checks[name] = { exposed, callRejected };
                }
                return {
                  patientName: caseDetail.patient?.name,
                  diagnosisCatalogCount: catalog.diagnoses?.length ?? 0,
                  conceptMappingListTotal: mappingsList.total ?? -1,
                  catalogMacroExposed: 'macro_search_clinical_catalog' in tools,
                  checks,
                };
              `,
            }),
          ], { stopReason: 'toolUse' })
        }
        for (const msg of context.messages) {
          if (msg.role === 'toolResult') {
            const text = msg.content
              .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
              .map(p => p.text)
              .join('\n')
            if (msg.toolName === 'codemode') codemodeResultText = text
            if (msg.toolName === 'list_agent_capabilities') listCapResultText = text
          }
        }
        return fauxAssistantMessage([fauxText('只读代码执行验证完成。')])
      }

      disabledToolNames = extractActiveToolNames(context)
      disabledSystemPrompt = extractActiveSystemPrompt(context)
      return fauxAssistantMessage([fauxText('关闭后已恢复默认直调模式。')])
    }, { codemodeRuntimeLoader: spyLoader })

    const { doctorCookie, outpatientCaseId, encounterId } = await startDoctorVisit(runtime)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password, origin)
    targetCaseId = outpatientCaseId
    targetEncounterId = encounterId

    // Still zero loader calls before enabling
    expect(loaderCalls).toBe(0)

    // Enable as admin
    const enableRes = await runtime.app.request('/api/agents/execution-policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin },
      body: JSON.stringify({ codeExecutionEnabled: true }),
    })
    expect(enableRes.status).toBe(200)
    expect(loaderCalls).toBe(1)

    // Capabilities HTTP now exposes codemode
    const capEnabled = agentCapabilitiesManifestSchema.parse(await (await runtime.app.request('/api/agents/capabilities', {
      headers: { cookie: doctorCookie },
    })).json())
    expect(capEnabled.codeExecutionEnabled).toBe(true)
    expect(capEnabled.events.find(e => e.id === 'event.compute')?.tools).toContain('codemode')

    const created = agentSessionDetailSchema.parse(await (await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: doctorCookie, origin },
      body: JSON.stringify({ caseId: outpatientCaseId, encounterId }),
    })).json())
    const sessionId = created.session.sessionId

    const send1 = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '使用只读代码执行查询病例并核验写操作隔离' }),
    })
    expect(send1.status).toBe(202)
    await waitForCondition(runtime, doctorCookie, sessionId, d => d.session.status !== 'running')

    expect(enabledToolNames).toContain('codemode')
    expect(listCapResultText).toContain('"codeExecutionEnabled":true')
    expect(listCapResultText).toContain('"codemode"')
    expect(codemodeResultText).toContain('张琴')
    expect(codemodeResultText).toContain('"conceptMappingListTotal":0')
    expect(codemodeResultText).toContain('"catalogMacroExposed":true')
    for (const forbidden of [
      'catalog_concept_mappings_propose',
      'encounter_clinical_document_draft_set',
      'encounter_diagnosis_draft_set',
      'encounter_completion_preview',
      'encounter_clinical_document_sign_preview',
      'encounter_consultation_ask',
      'encounter_clinical_document_sign',
      'encounter_complete',
      'macro_clinical_briefing',
      'macro_safety_completion_audit',
      'macro_outpatient_write_preflight',
      'macro_consultation_ask',
      'propose_clinician_preference',
    ]) {
      expect(codemodeResultText, `must exclude & reject ${forbidden}`).toContain(
        `"${forbidden}":{"exposed":false,"callRejected":true}`,
      )
    }

    // Disable as admin and confirm existing session immediately drops codemode
    const disableRes = await runtime.app.request('/api/agents/execution-policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin },
      body: JSON.stringify({ codeExecutionEnabled: false }),
    })
    expect(disableRes.status).toBe(200)

    phase = 'disabled-run'
    const send2 = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        origin,
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
      },
      body: JSON.stringify({ content: '继续下一轮对话' }),
    })
    expect(send2.status).toBe(202)
    await waitForCondition(runtime, doctorCookie, sessionId, d => d.session.status !== 'running' && d.messages.length >= 4)

    expect(disabledToolNames).toContain('tool_search')
    expect(disabledToolNames).not.toContain('codemode')
    expect(disabledSystemPrompt.length).toBeGreaterThan(100)
    expect(disabledSystemPrompt).not.toMatch(/codemode|QuickJS|代码执行/i)

    const capDisabled = agentCapabilitiesManifestSchema.parse(await (await runtime.app.request('/api/agents/capabilities', {
      headers: { cookie: doctorCookie },
    })).json())
    expect(capDisabled.codeExecutionEnabled).toBe(false)
    expect(capDisabled.events.flatMap(e => e.tools)).not.toContain('codemode')
  })

  it('keeps benchmark B6-hybrid-codemode arm executable with read-only callers and tolerates workspace switch-off gracefully', async () => {
    const backendArmsSource = await readFile(
      resolve(import.meta.dirname, '../benchmarks/agent-harness/backend-arms.ts'),
      'utf8',
    )
    expect(backendArmsSource).not.toMatch(/^import\s+.*from\s+['"]@earendil-works\/pi-(?:durable\/codemode|codemode)['"]/m)

    const { runtime } = await createRuntime(() => fauxAssistantMessage([fauxText('ok')]))
    const { doctorCookie, outpatientCaseId, encounterId } = await startDoctorVisit(runtime)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password, origin)

    const fixture: OutpatientBenchmarkFixture = {
      runtime,
      directory: '',
      origin,
      password,
      doctorCookie,
      adminCookie,
      caseId: outpatientCaseId,
      outpatientCaseId,
      encounterId,
      patientName: '张琴',
      hiddenCaseTruth: '2 型糖尿病',
      publishedLabRequestIds: [],
      publishedLabReportIds: [],
      diagnosisCatalogSample: [],
      medicationCatalogSample: [],
      executeOp: async () => ({}),
      close: async () => undefined,
    }

    // 1. Switch-off tolerance when respecting default-off workspace policy
    const disabledArm = await buildBackendArm('B6-hybrid-codemode', fixture, {
      codemodeWorkspacePolicy: 'respect-workspace',
    })
    try {
      expect(disabledArm.codeExecutionActive).toBe(false)
      expect(disabledArm.disabledReason).toBeTruthy()
      const disabledToolNames = disabledArm.extensions.flatMap(ext => (ext.tools ?? []).map(t => t.name))
      expect(disabledToolNames).not.toContain('codemode')
      expect(disabledArm.instructions).not.toMatch(/codemode|QuickJS/i)
    } finally {
      await disabledArm.cleanup()
    }

    // 2. Default benchmark run auto-enables workspace toggle and mounts read-only-query codemode
    const enabledArm = await buildBackendArm('B6-hybrid-codemode', fixture)
    try {
      expect(enabledArm.codeExecutionActive).toBe(true)
      const allTools = enabledArm.extensions.flatMap(ext => ext.tools ?? [])
      const toolByName = new Map(allTools.map(tool => [tool.name, tool]))
      expect(toolByName.has('codemode')).toBe(true)

      const outpatientOps = hisOperationCatalog.filter(op => op.roles.includes('outpatient-doctor'))
      for (const op of outpatientOps) {
        const toolName = op.id.replaceAll(/[^A-Za-z0-9_]/g, '_')
        const tool = toolByName.get(toolName)
        expect(tool, `missing B6 tool for ${op.id}`).toBeDefined()
        const expected = isHisOperationCallableFromCodeExecution(op) ? ['model', 'tools'] : ['model']
        expect(tool!.callers, `B6 callers mismatch for ${op.id}`).toEqual(expected)
      }
    } finally {
      await enabledArm.cleanup()
    }
  })

  it('safely falls back to default-off without crashing or loading codemode when persisted execution-policy doc entries are corrupt', async () => {
    const { runtime, databasePath } = await createRuntime(() => fauxAssistantMessage([fauxText('ok')]))
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password, origin)

    // Seed a persisted execution-policy document first
    const enableRes = await runtime.app.request('/api/agents/execution-policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin },
      body: JSON.stringify({ codeExecutionEnabled: true }),
    })
    expect(enableRes.status).toBe(200)

    const idx = runtimes.indexOf(runtime)
    if (idx >= 0) runtimes.splice(idx, 1)
    await runtime.close()

    // Corrupt the stored pi_document_revisions payload with null & invalid workspace entries
    const db = new Database(databasePath)
    try {
      const docRow = db
        .prepare(`SELECT id FROM pi_documents WHERE kind = ? LIMIT 1`)
        .get(JSON.stringify('clinmesh.execution_policy_config')) as { id: number } | undefined
      expect(docRow).toBeDefined()
      db.prepare(`UPDATE pi_document_revisions SET content = ? WHERE document_id = ?`).run(
        JSON.stringify({
          byWorkspace: {
            'workspace-demo': null,
            'workspace-malformed': { codeExecutionEnabled: 'yes', updatedAt: 123, extra: true },
          },
        }),
        docRow!.id,
      )
    } finally {
      db.close()
    }

    let loaderCalls = 0
    const spyLoader: CodemodeRuntimeLoader = async () => {
      loaderCalls += 1
      return loadDefaultCodemodeRuntime()
    }

    const { runtime: reopened } = await createRuntime(
      () => fauxAssistantMessage([fauxText('ok')]),
      { databasePath, codemodeRuntimeLoader: spyLoader },
    )
    expect(loaderCalls).toBe(0)

    const reopenedAdminCookie = await signIn(reopened, 'admin@demo.clinmesh.local', password, origin)
    const getRes = await reopened.app.request('/api/agents/execution-policy', {
      headers: { cookie: reopenedAdminCookie },
    })
    expect(getRes.status).toBe(200)
    const policy = agentExecutionPolicyResponseSchema.parse(await getRes.json())
    expect(policy.policy).toEqual({ codeExecutionEnabled: false, updatedAt: null })

    // Admin update cleanly recovers persisted document
    const recoverRes = await reopened.app.request('/api/agents/execution-policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: reopenedAdminCookie, origin },
      body: JSON.stringify({ codeExecutionEnabled: true }),
    })
    expect(recoverRes.status).toBe(200)
    expect(loaderCalls).toBe(1)
  })

  it('serializes concurrent PATCH(true) and PATCH(false) per workspace so slow cold import cannot overwrite newer disable', async () => {
    let releaseLoader!: () => void
    let loaderInvoked!: () => void
    const loaderStarted = new Promise<void>((resolveStarted) => {
      loaderInvoked = resolveStarted
    })
    const loaderGate = new Promise<void>((resolveGate) => {
      releaseLoader = resolveGate
    })

    const slowLoader: CodemodeRuntimeLoader = async () => {
      loaderInvoked()
      await loaderGate
      return loadDefaultCodemodeRuntime()
    }

    const { runtime, databasePath } = await createRuntime(
      () => fauxAssistantMessage([fauxText('ok')]),
      { codemodeRuntimeLoader: slowLoader },
    )
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password, origin)

    const enablePromise = runtime.app.request('/api/agents/execution-policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin },
      body: JSON.stringify({ codeExecutionEnabled: true }),
    })
    await loaderStarted

    let disableSettled = false
    const disablePromise = Promise.resolve(runtime.app.request('/api/agents/execution-policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin },
      body: JSON.stringify({ codeExecutionEnabled: false }),
    })).then((res) => {
      disableSettled = true
      return res
    })

    // Give the event loop several ticks to confirm PATCH(false) is serialized behind PATCH(true)
    await new Promise(resolveTick => setTimeout(resolveTick, 40))
    expect(disableSettled).toBe(false)

    releaseLoader()
    const [enableRes, disableRes] = await Promise.all([enablePromise, disablePromise])
    expect(enableRes.status).toBe(200)
    expect(disableRes.status).toBe(200)

    const currentRes = await runtime.app.request('/api/agents/execution-policy', {
      headers: { cookie: adminCookie },
    })
    expect(agentExecutionPolicyResponseSchema.parse(await currentRes.json()).policy.codeExecutionEnabled).toBe(false)

    // Verify SQLite persisted state matches false after restart
    const idx = runtimes.indexOf(runtime)
    if (idx >= 0) runtimes.splice(idx, 1)
    await runtime.close()

    const { runtime: restarted } = await createRuntime(
      () => fauxAssistantMessage([fauxText('ok')]),
      { databasePath },
    )
    const restartedAdminCookie = await signIn(restarted, 'admin@demo.clinmesh.local', password, origin)
    const persistedRes = await restarted.app.request('/api/agents/execution-policy', {
      headers: { cookie: restartedAdminCookie },
    })
    expect(agentExecutionPolicyResponseSchema.parse(await persistedRes.json()).policy.codeExecutionEnabled).toBe(false)
  })

  it('closes and discards an in-flight codemode runtime when close() runs before cold dynamic import settles, and cleans up on open() failure', async () => {
    let releaseLoader!: () => void
    let loaderInvoked!: () => void
    const loaderStarted = new Promise<void>((resolveStarted) => {
      loaderInvoked = resolveStarted
    })
    const loaderGate = new Promise<void>((resolveGate) => {
      releaseLoader = resolveGate
    })

    let inFlightClosedCount = 0
    const deferredStubLoader: CodemodeRuntimeLoader = async () => {
      loaderInvoked()
      await loaderGate
      return {
        extension: defineExtension({ name: 'test-codemode-in-flight', tools: [] }),
        tools: [],
        close: async () => {
          inFlightClosedCount += 1
        },
      }
    }

    const { runtime, databasePath } = await createRuntime(
      () => fauxAssistantMessage([fauxText('ok')]),
      { codemodeRuntimeLoader: deferredStubLoader },
    )
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password, origin)

    const enablePromise = runtime.app.request('/api/agents/execution-policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie, origin },
      body: JSON.stringify({ codeExecutionEnabled: true }),
    })
    await loaderStarted

    const idx = runtimes.indexOf(runtime)
    if (idx >= 0) runtimes.splice(idx, 1)
    const closePromise = runtime.close()

    releaseLoader()
    const [enableRes] = await Promise.all([enablePromise, closePromise])
    expect(enableRes.status).toBe(409)
    expect(inFlightClosedCount).toBe(1)

    // Verify open() catch path also releases initialCodemodeRuntime if startup fails after loading it
    const { runtime: seedRuntime } = await createRuntime(
      () => fauxAssistantMessage([fauxText('ok')]),
      { databasePath },
    )
    const seedAdminCookie = await signIn(seedRuntime, 'admin@demo.clinmesh.local', password, origin)
    const seedEnable = await seedRuntime.app.request('/api/agents/execution-policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: seedAdminCookie, origin },
      body: JSON.stringify({ codeExecutionEnabled: true }),
    })
    expect(seedEnable.status).toBe(200)
    const seedIdx = runtimes.indexOf(seedRuntime)
    if (seedIdx >= 0) runtimes.splice(seedIdx, 1)
    await seedRuntime.close()

    let failedOpenClosedCount = 0
    const invalidExtensionLoader: CodemodeRuntimeLoader = async () => ({
      // Invalid section key forces registry.install(...) to throw in open() after initialCodemodeRuntime is created
      extension: defineExtension({
        name: 'test-invalid-codemode-extension',
        sections: [{ key: 'INVALID SECTION KEY!', render: () => '' }],
      }),
      tools: [],
      close: async () => {
        failedOpenClosedCount += 1
      },
    })

    await expect(
      createRuntime(
        () => fauxAssistantMessage([fauxText('ok')]),
        { databasePath, codemodeRuntimeLoader: invalidExtensionLoader },
      ),
    ).rejects.toThrow()
    expect(failedOpenClosedCount).toBe(1)
  })
})
