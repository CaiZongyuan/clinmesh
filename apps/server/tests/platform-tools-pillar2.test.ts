import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  getCurrentTools,
} from '@earendil-works/pi-ai'
import {
  agentSessionDetailSchema,
  LLM_RUNTIME_HEADERS,
} from '@clinmesh/contracts/agent-sessions'
import { createClinMeshRuntime } from '../src/runtime.ts'
import type { CustomMockResponder } from '../src/infrastructure/agents/byok-provider-resolver.ts'
import type { JsonChatCompletionsProvider } from '../src/infrastructure/ai/openai-chat-completions.ts'
import {
  createClinicalDataToolsBundle,
} from '../src/modules/agent-runtime/application/clinical-data-tools.ts'
import {
  createComputeToolsBundle,
} from '../src/modules/agent-runtime/application/compute-tools.ts'
import {
  persona,
  signIn,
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
  async completeJson() {
    return { content: JSON.stringify(persona), model: 'synthetic-persona' }
  },
}

async function createRuntime(mockResponder: CustomMockResponder) {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-pillar2-'))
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

function mockHeaders(cookie: string) {
  return {
    cookie,
    origin,
    'content-type': 'application/json',
    [LLM_RUNTIME_HEADERS.mode]: 'mock',
  }
}

async function waitForSessionStatus(
  runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
  cookie: string,
  sessionId: string,
  predicate: (detail: ReturnType<typeof agentSessionDetailSchema.parse>) => boolean,
  timeoutMs = 12_000,
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await runtime.app.request(`/api/agents/sessions/${sessionId}`, {
      headers: { cookie },
    })
    if (res.status === 200) {
      const detail = agentSessionDetailSchema.parse(await res.json())
      if (predicate(detail)) return detail
    }
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  throw new Error(`Timed out waiting for session ${sessionId}`)
}

describe('Pillar 2: Platform Backend Tools, Domain-Aware tool_search & Security Invariants', () => {
  it('loads deferred compute & research radar/wiki tools via tool_search(domain=...) and executes them', async () => {
    let step = 0
    let turn1Tools: string[] = []
    let turn2Tools: string[] = []
    let turn3Tools: string[] = []
    let lastComputeOutput = ''
    let lastWikiOutput = ''

    const runtime = await createRuntime((context) => {
      const offered = getCurrentTools(context.messages).map(t => t.name)
      const lastToolResult = context.messages.findLast(m => m.role === 'toolResult')
      const lastToolText = lastToolResult?.role === 'toolResult'
        ? lastToolResult.content
            .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
            .map(p => p.text)
            .join('\n')
        : ''

      if (offered.length === 0) {
        return fauxAssistantMessage([fauxText('平台工具测试会话')])
      }

      step += 1
      if (step === 1) {
        turn1Tools = offered
        return fauxAssistantMessage([
          fauxToolCall('tool_search', { domain: 'compute' }, { id: 'tc-search-compute' }),
          fauxToolCall('tool_search', { domain: 'research_studio', query: 'wiki radar' }, { id: 'tc-search-research' }),
        ], { stopReason: 'toolUse' })
      }
      if (step === 2) {
        turn2Tools = offered
        return fauxAssistantMessage([
          fauxToolCall('compute_list_providers', {}, { id: 'tc-comp-prov' }),
          fauxToolCall('research_wiki_list', {}, { id: 'tc-wiki-list' }),
        ], { stopReason: 'toolUse' })
      }
      turn3Tools = offered
      const results = context.messages.filter(m => m.role === 'toolResult')
      for (const r of results) {
        if (r.toolName === 'compute_list_providers') {
          lastComputeOutput = r.content.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map(p => p.text).join('\n')
        }
        if (r.toolName === 'research_wiki_list') {
          lastWikiOutput = r.content.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map(p => p.text).join('\n')
        }
      }
      return fauxAssistantMessage([fauxText(`已完成计算引擎与科研 Wiki 巡检。${lastToolText.slice(0, 20)}`)])
    })

    const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local', 'Synthetic-Demo-Password-2026!', origin)
    const createRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: mockHeaders(cookie),
      body: JSON.stringify({ title: 'Pillar 2 领域工具测试' }),
    })
    const created = agentSessionDetailSchema.parse(await createRes.json())
    const sessionId = created.session.sessionId

    const sendRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(cookie),
      body: JSON.stringify({ content: '帮我检查计算引擎状态与科研 Wiki 列表' }),
    })
    expect(sendRes.status).toBe(202)

    await waitForSessionStatus(
      runtime,
      cookie,
      sessionId,
      d => d.session.status === 'idle' && d.messages.some(m => m.role === 'assistant'),
    )

    // Turn 1: deferred tools NOT loaded yet -> compact prompt
    expect(turn1Tools).not.toContain('compute_list_providers')
    expect(turn1Tools).not.toContain('research_wiki_list')
    expect(turn1Tools).toContain('tool_search')

    // Turn 2: domain-loaded tools now available!
    expect(turn2Tools).toContain('compute_list_providers')
    expect(turn2Tools).toContain('compute_submit_job')
    expect(turn2Tools).toContain('research_wiki_list')
    expect(turn3Tools).toContain('compute_list_providers')

    // Outputs contain expected sanitized data + clinical firewall notice
    expect(lastComputeOutput).toContain('trusted-sql')
    expect(lastComputeOutput).not.toContain('allowedDataRoots')
    expect(lastWikiOutput).toContain('exploratory-research-only')
  })

  it('enforces compute security invariants: strips host paths, blocks non-admin local-uv, hard-forces allowPublishOnVerify=false', async () => {
    let submittedSpec: unknown
    const bundle = createComputeToolsBundle({
      bridgeRef: {
        current: {
          async listProviders() {
            return { providers: [], trustProfile: 'local-trusted' } as never
          },
          listJobs() {
            return { jobs: [], total: 0 } as never
          },
          getJob() {
            return {
              job: { id: 'job-1', workDir: '/secret/host/path', stdoutPath: '/secret/stdout.log' },
              attempts: [],
            } as never
          },
          async getJobLogs() {
            return { jobId: 'job-1', entries: [], nextCursor: 0, hasMore: false } as never
          },
          async submitJob(_actor, spec) {
            submittedSpec = spec
            return { job: { id: 'job-sql-1', status: 'completed', workDir: '/secret/dir' }, deduplicated: false } as never
          },
          async cancelJob() {
            return { job: { id: 'job-1', status: 'cancelled' } } as never
          },
        },
      },
      resolveActor: async () => ({
        actorId: 'doc-1',
        workspaceId: 'ws-1',
        epoch: 'epoch-1',
        roleCode: 'outpatient-doctor',
      }),
    })

    const fakeApi = { conversationId: 42 } as never
    const fakeCtx = {} as never

    // 1. Host paths redacted on getJob
    const getTool = bundle.tools.find(t => t.name === 'compute_get_job')!
    const getOut = await getTool.execute({ jobId: 'job-1' }, fakeApi, fakeCtx)
    const getText = (getOut as { output: Array<{ text: string }> }).output[0]!.text
    expect(getText).not.toContain('/secret/host/path')
    expect(getText).not.toContain('stdoutPath')

    // 2. Non-admin local-uv rejected
    const submitTool = bundle.tools.find(t => t.name === 'compute_submit_job')!
    await expect(
      submitTool.execute(
        {
          providerKind: 'local-uv',
          title: 'Malicious Script',
          program: { entrypoint: 'run.py', inlineScript: 'print(1)' },
        },
        fakeApi,
        fakeCtx,
      ),
    ).rejects.toThrow(/COMPUTE_LOCAL_UV_ADMIN_ONLY/)

    // 3. trusted-sql forces allowPublishOnVerify=false & deterministic idempotencyKey
    await submitTool.execute(
      {
        providerKind: 'trusted-sql',
        title: 'Safe SQL Agg',
        program: { entrypoint: 'sql', inlineScript: 'SELECT 1' },
        waitForCompletion: true,
      },
      fakeApi,
      fakeCtx,
    )
    expect((submittedSpec as { allowPublishOnVerify: boolean }).allowPublishOnVerify).toBe(false)
    expect((submittedSpec as { idempotencyKey: string }).idempotencyKey).toMatch(/^compute-agent:42:/)
  })

  it('enforces clinical-data double-layer CoT/CaseTruth scrubbing and bound patient scope', async () => {
    const bundle = createClinicalDataToolsBundle({
      bridgeRef: {
        current: {
          listPatientRecords() {
            return { items: [], total: 0 } as never
          },
          async inspectPatientRecord() {
            return {
              summary: { exportId: 'exp-1', patientId: 'pat-1' },
              fhirResources: [{ id: 'r1', cot: 'SECRET_COT', caseTruth: 'HIDDEN_DX' }],
            } as never
          },
          async exportPatientRecord() {
            return { summary: { exportId: 'exp-2', patientId: 'pat-1' } } as never
          },
          listTrajectories() {
            return { items: [], total: 0 } as never
          },
          async inspectTrajectory() {
            return {
              exportId: 'traj-1',
              manifest: { trajectoryId: 'traj-1', patientId: 'pat-1' },
              events: [{ kind: 'tool-call', thinking: 'LEAKED_THINKING', hiddenTruth: 'SECRET' }],
            } as never
          },
        },
      },
      resolveActor: async () => ({
        actorId: 'doc-1',
        workspaceId: 'ws-1',
        epoch: 'epoch-1',
        roleCode: 'outpatient-doctor',
        patientId: 'pat-1',
        encounterId: 'enc-1',
      }),
    })

    const fakeApi = { conversationId: 7 } as never
    const fakeCtx = {} as never

    // Bound patient scope prevents querying another patient
    const listTool = bundle.tools.find(t => t.name === 'clinical_records_list')!
    await expect(
      listTool.execute({ patientId: 'pat-OTHER' }, fakeApi, fakeCtx),
    ).rejects.toThrow(/PATIENT_SCOPE_MISMATCH/)

    // Scrubs CoT & Case Truth keys recursively
    const trajTool = bundle.tools.find(t => t.name === 'clinical_trajectory_get')!
    const trajOut = await trajTool.execute({ exportId: 'traj-1' }, fakeApi, fakeCtx)
    const trajText = (trajOut as { output: Array<{ text: string }> }).output[0]!.text
    expect(trajText).not.toContain('LEAKED_THINKING')
    expect(trajText).not.toContain('hiddenTruth')
  })
})
