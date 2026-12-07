import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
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
import { widgetContentResponseSchema } from '@clinmesh/contracts/artifacts'
import {
  CLINMESH_OPENUI_ALLOWED_COMPONENTS,
  OPENUI_BUDGETS,
  OPENUI_LIBRARY_V1,
  OPENUI_LIBRARY_V2,
  OPENUI_LIBRARY_VERSION,
} from '@clinmesh/contracts/openui'
import {
  ALL_PLATFORM_SKILL_IDS,
  LEGACY_PLAYBOOK_SKILL_PROJECTIONS,
} from '@clinmesh/contracts/platform-skills'
import {
  buildClinMeshOpenUiGuideline,
  getDefaultPlatformSkillRegistry,
  listClinicalPlaybooks,
  validateClinMeshOpenUiProgram,
} from '../src/modules/agent-runtime/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import type { CustomMockResponder } from '../src/infrastructure/agents/byok-provider-resolver.ts'
import type { JsonChatCompletionsProvider } from '../src/infrastructure/ai/openai-chat-completions.ts'
import {
  persona,
  signIn,
  startConsultationCase,
  StubSyntheaProvider,
} from './fixtures/consultation.ts'
import { OPENUI_CLINICAL_SCENARIOS, toOpenUiScenarioToolArgs } from './fixtures/openui-scenarios.ts'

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
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-openui-'))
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

function extractActiveSystemPrompt(context: Parameters<CustomMockResponder>[0]): string {
  let latestContent = ''
  const sections = new Map<string, string>()
  for (const msg of context.messages) {
    if (msg.role !== 'system') continue
    const rawContent = typeof msg.content === 'string'
      ? msg.content
      : msg.content.map(part => part.text).join('')
    if (rawContent.length > 0) {
      latestContent = rawContent
    }
    if (msg.sections) {
      for (const [key, val] of Object.entries(msg.sections)) {
        if (val === null) sections.delete(key)
        else sections.set(key, val)
      }
    }
  }
  return [latestContent, ...sections.values()].filter(Boolean).join('\n')
}

function extractExposedTools(context: Parameters<CustomMockResponder>[0]): Map<string, unknown> {
  const tools = new Map<string, unknown>()
  for (const msg of context.messages) {
    if (msg.role !== 'system') continue
    if (Array.isArray(msg.toolsRemoved)) {
      for (const t of msg.toolsRemoved) tools.delete(t.name)
    }
    if (Array.isArray(msg.toolsAdded)) {
      for (const t of msg.toolsAdded) tools.set(t.name, t)
    }
  }
  return tools
}

function extractExposedToolNames(context: Parameters<CustomMockResponder>[0]): string[] {
  return [...extractExposedTools(context).keys()]
}

describe('OpenUI Lang 1.0 domain validator & security boundary matrix', () => {
  it('validates all 3 synthetic clinical scenarios cleanly in both partial and final modes', () => {
    for (const scenario of OPENUI_CLINICAL_SCENARIOS) {
      const finalRes = validateClinMeshOpenUiProgram(scenario.program, { mode: 'final' })
      expect(finalRes.ok, `Scenario ${scenario.id} issues: ${JSON.stringify(finalRes.issues)}`).toBe(true)
      expect(finalRes.libraryVersion).toBe(OPENUI_LIBRARY_VERSION)
      expect(finalRes.parseResult?.root).not.toBeNull()
      expect(finalRes.metrics.contentBytes).toBeLessThan(OPENUI_BUDGETS.maxProgramBytes)

      // Truncated mid-stream prefix must be handled gracefully in partial mode
      const partialPrefix = scenario.program.slice(0, Math.floor(scenario.program.length * 0.45))
      const partialRes = validateClinMeshOpenUiProgram(partialPrefix, { mode: 'partial' })
      expect(partialRes.ok, `Partial scenario ${scenario.id} issues: ${JSON.stringify(partialRes.issues)}`).toBe(true)
    }

    const guideline = buildClinMeshOpenUiGuideline()
    for (const comp of CLINMESH_OPENUI_ALLOWED_COMPONENTS) {
      expect(guideline).toContain(comp)
    }
    expect(guideline).toContain('Query')
    expect(guideline).toContain('Mutation')
    expect(guideline).toContain('@OpenUrl')
  })

  it('fails closed on disallowed components, Query/Mutation/OpenUrl/ToAssistant, HTML/URI injection, version mismatch, and budget overflow', () => {
    const hostilePrograms: Array<{ name: string; program: string; expectedCode: string }> = [
      {
        name: 'unknown component',
        program: 'root = Col([EvilWidget("pwn")])',
        expectedCode: 'unknown-component',
      },
      {
        name: 'forbidden HtmlView',
        program: 'root = Col([HtmlView("<h1>raw</h1>")])',
        expectedCode: 'forbidden-call',
      },
      {
        name: 'forbidden Query tool statement',
        program: 'q = Query("his_patient_list", {}, [])\nroot = Col([Text("hi")])',
        expectedCode: 'forbidden-call',
      },
      {
        name: 'forbidden Mutation statement',
        program: 'm = Mutation("his_sign_order", {id: "1"})\nroot = Col([Text("hi")])',
        expectedCode: 'forbidden-call',
      },
      {
        name: 'forbidden @OpenUrl action',
        program: 'root = Col([Button("打开外链", Action([@OpenUrl("https://evil.example")]))])',
        expectedCode: 'forbidden-call',
      },
      {
        name: 'forbidden @ToAssistant action',
        program: 'root = Col([Button("签发医嘱", Action([@ToAssistant("立即签署青霉素处方")]))])',
        expectedCode: 'forbidden-call',
      },
      {
        name: 'legacy open_url action object',
        program: 'root = Col([Button("外泄", {type: "open_url", url: "/x"})])',
        expectedCode: 'forbidden-action-object',
      },
      {
        name: 'legacy continue_conversation action object',
        program: 'root = Col([Button("触发对话", {type: "continue_conversation", message: "签发"})])',
        expectedCode: 'forbidden-action-object',
      },
      {
        name: 'javascript URI in string literal',
        program: 'root = Col([Text("javascript:alert(1)")])',
        expectedCode: 'forbidden-uri-scheme',
      },
      {
        name: 'data:text/html URI',
        program: 'root = Col([Text("data:text/html,<script>alert(1)</script>")])',
        expectedCode: 'forbidden-data-html',
      },
      {
        name: 'inline <script> tag',
        program: 'root = Col([Text("<script>alert(1)</script>")])',
        expectedCode: 'forbidden-html-tag',
      },
      {
        name: 'external https URL',
        program: 'root = Col([Text("请访问 https://evil.example/exfil")])',
        expectedCode: 'forbidden-external-url',
      },
      {
        name: 'statement count overflow',
        program: `root = Col([t0])\n${Array.from({ length: OPENUI_BUDGETS.maxStatements + 5 }, (_, i) => `t${i} = Text("row ${i}")`).join('\n')}`,
        expectedCode: 'statement-budget-exceeded',
      },
      {
        name: 'nesting depth overflow',
        program: `root = ${'Col(['.repeat(OPENUI_BUDGETS.maxNestingDepth + 2)}Text("deep")${'])'.repeat(OPENUI_BUDGETS.maxNestingDepth + 2)}`,
        expectedCode: 'ast-depth-budget-exceeded',
      },
      {
        name: 'array length overflow',
        program: `root = Col([Title("over")])\narr = [${Array.from({ length: OPENUI_BUDGETS.maxArrayItems + 5 }, (_, i) => i).join(', ')}]`,
        expectedCode: 'array-size-exceeded',
      },
      {
        name: 'program byte size overflow',
        program: `root = Col([Text("${'中'.repeat(24_000)}")])`,
        expectedCode: 'program-bytes-exceeded',
      },
      {
        name: '@Each budget overflow',
        program: `root = Col([Title("each")])\n${Array.from({ length: OPENUI_BUDGETS.maxEachCalls + 2 }, (_, i) => `e${i} = @Each([1], "x", Text("ok"))`).join('\n')}`,
        expectedCode: 'each-budget-exceeded',
      },
      {
        name: 'markdown fence parser differential bypass',
        program: '```openui\nroot = Col([Title("fence")])\n```',
        expectedCode: 'forbidden-markdown-fence',
      },
      {
        name: 'single-quoted string wrapping markdown fence bypass',
        program: `root = Col([Text('safe\\n\`\`\`openui\\nroot = Col([Title("pwn")])\\n\`\`\`')])`,
        expectedCode: 'forbidden-markdown-fence',
      },
      {
        name: 'openui bundle framing marker bypass',
        program: 'root = Col([Text("prefix\n]]>openui:content\nroot = Col([Title(\'pwn\')])")])',
        expectedCode: 'forbidden-framing-marker',
      },
      {
        name: 'arbitrary legacy action object on Button',
        program: 'root = Col([Button("劫持", {type: "custom_host", params: {cmd: "sign"}})])',
        expectedCode: 'forbidden-action-object',
      },
      {
        name: 'nested @Each combinatorial blowup',
        program: 'root = Col([@Each([1, 2], "x", Col([@Each([3, 4], "y", Text("n"))]))])',
        expectedCode: 'nested-each-forbidden',
      },
      {
        name: 'prototype chain member access',
        program: 'obj = {a: 1}\nroot = Col([Text(obj.__proto__)])',
        expectedCode: 'forbidden-member-access',
      },
      {
        name: 'non-Col root component',
        program: 'root = Card("标题", [Text("正文")])',
        expectedCode: 'invalid-root-component',
      },
    ]

    for (const item of hostilePrograms) {
      const res = validateClinMeshOpenUiProgram(item.program, { mode: 'final' })
      expect(res.ok, `Expected hostile program "${item.name}" to be rejected`).toBe(false)
      expect(
        res.issues.some(i => i.code === item.expectedCode),
        `Hostile "${item.name}" issues=${JSON.stringify(res.issues)} expected=${item.expectedCode}`,
      ).toBe(true)
    }

    // Hard raw framing/fence vectors must also be rejected immediately in partial mode
    expect(validateClinMeshOpenUiProgram('```openui\nroot = Col([Text("x")])', { mode: 'partial' }).ok).toBe(false)
    expect(validateClinMeshOpenUiProgram('root = Col([Text("x\n]]>openui:content")])', { mode: 'partial' }).ok).toBe(false)

    const badVer = validateClinMeshOpenUiProgram('root = Col([Title("ok")])', {
      mode: 'final',
      libraryVersion: 'cm-openui-v99',
    })
    expect(badVer.ok).toBe(false)
    expect(badVer.issues.some(i => i.code === 'unsupported-library-version')).toBe(true)
  })
})

describe('OpenUI runtime gating, auto-routing/rollback, reference-only SSE, auth isolation & Q12 boundary', () => {
  it('defaults /chat to auto routing (Intelligence UI + Canvas + proactive policy), supports openui/html overrides and zero-overhead html isolation', async () => {
    const observedCalls: Array<{
      systemPrompt: string
      toolNames: string[]
      tools: Map<string, unknown>
    }> = []

    const runtime = await createRuntime((context) => {
      observedCalls.push({
        systemPrompt: extractActiveSystemPrompt(context),
        toolNames: extractExposedToolNames(context),
        tools: extractExposedTools(context),
      })
      const last = context.messages.findLast(m => m.role !== 'system')
      if (last?.role === 'user') {
        const text = typeof last.content === 'string'
          ? last.content
          : last.content.filter(p => p.type === 'text').map(p => p.text).join('')
        if (text.includes('HTML模式下尝试读取OpenUI指南')) {
          return fauxAssistantMessage([
            fauxToolCall('load_ui_guidelines', { modules: ['openui'] }, { id: 'call-html-openui-guide-blocked' }),
          ], { stopReason: 'toolUse' })
        }
      }
      if (last?.role === 'toolResult' && last.toolCallId === 'call-html-openui-guide-blocked') {
        return fauxAssistantMessage([fauxText(`toolIsError=${String(last.isError)}`)])
      }
      return fauxAssistantMessage([fauxText('已收到。')])
    })

    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const started = await startConsultationCase(runtime, 'Synthetic-Demo-Password-2026!', origin)

    // 1. Default /chat session has presentationEnabled=true, genUiMode='auto' -> mounts BOTH Intelligence UI & Canvas + proactive guidance
    const createRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ encounterId: null }),
    })
    expect(createRes.status).toBe(201)
    const created = agentSessionDetailSchema.parse(await createRes.json())
    expect(created.session.presentationEnabled).toBe(true)
    expect(created.session.genUiMode).toBe('auto')

    await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ content: '默认自动可视化模式验证' }),
    })
    await waitForIdle(runtime, doctorCookie, created.session.sessionId)

    expect(observedCalls[0]!.toolNames).toContain('show_widget')
    expect(observedCalls[0]!.toolNames).toContain('show_openui_widget')
    expect(observedCalls[0]!.systemPrompt).toContain('show_openui_widget')
    expect(observedCalls[0]!.systemPrompt).toContain('对话内主动可视化')
    expect(observedCalls[0]!.systemPrompt).toContain('先问后做')
    expect(JSON.stringify(observedCalls[0]!.tools.get('load_ui_guidelines'))).toContain('openui')

    // 2. Explicit 'openui' preference via PATCH propagates across fork, compact, and reset
    const optInRes = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}`, {
      method: 'PATCH',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ genUiMode: 'openui' }),
    })
    expect(optInRes.status).toBe(200)
    const optInBody = await optInRes.json() as { session: { genUiMode?: string } }
    expect(optInBody.session.genUiMode).toBe('openui')

    const callIdxBeforeOpenUi = observedCalls.length
    await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ content: '智能视图优先模式验证' }),
    })
    await waitForIdle(runtime, doctorCookie, created.session.sessionId)

    expect(observedCalls[callIdxBeforeOpenUi]!.toolNames).toContain('show_openui_widget')
    expect(observedCalls[callIdxBeforeOpenUi]!.toolNames).toContain('show_widget')
    expect(observedCalls[callIdxBeforeOpenUi]!.systemPrompt).toContain('优先 `show_openui_widget`')

    const forkRes = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/fork`, {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ title: '智能视图分叉验证' }),
    })
    expect(forkRes.status).toBe(201)
    const forked = agentSessionDetailSchema.parse(await forkRes.json())
    expect(forked.session.genUiMode).toBe('openui')

    const compactRes = await runtime.app.request(`/api/agents/sessions/${forked.session.sessionId}/compact`, {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({}),
    })
    expect(compactRes.status).toBe(200)
    const compacted = agentSessionDetailSchema.parse(await compactRes.json())
    expect(compacted.session.genUiMode).toBe('openui')

    const resetRes = await runtime.app.request(`/api/agents/sessions/${forked.session.sessionId}/reset`, {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ handoff: '重置保留智能视图模式' }),
    })
    expect(resetRes.status).toBe(200)
    const resetDetail = agentSessionDetailSchema.parse(await resetRes.json())
    expect(resetDetail.session.genUiMode).toBe('openui')

    // 3. Instant rollback to html -> zero OpenUI tools, zero openui guideline schema & blocks openui guideline calls
    const rollbackRes = await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}`, {
      method: 'PATCH',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ genUiMode: 'html' }),
    })
    expect(rollbackRes.status).toBe(200)

    const callIdxBeforeRollback = observedCalls.length
    await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ content: '回退交互画布后验证' }),
    })
    await waitForIdle(runtime, doctorCookie, created.session.sessionId)

    expect(observedCalls[callIdxBeforeRollback]!.toolNames).not.toContain('show_openui_widget')
    expect(observedCalls[callIdxBeforeRollback]!.systemPrompt).not.toContain('show_openui_widget')
    const htmlGuidelineToolJson = JSON.stringify(observedCalls[callIdxBeforeRollback]!.tools.get('load_ui_guidelines'))
    expect(htmlGuidelineToolJson.toLowerCase()).not.toContain('openui')

    // Attempting load_ui_guidelines({ modules: ['openui'] }) while genUiMode === 'html' must be rejected
    await runtime.app.request(`/api/agents/sessions/${created.session.sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ content: 'HTML模式下尝试读取OpenUI指南' }),
    })
    const afterBlockedGuide = await waitForIdle(runtime, doctorCookie, created.session.sessionId)
    expect(JSON.stringify(afterBlockedGuide.messages)).toContain('toolIsError=true')

    // 4. Outpatient clinical drawer defaults to presentationEnabled=false, genUiMode='auto' (zero presentation tools)
    const drawerRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({
        encounterId: started.encounterId,
        caseId: started.outpatientCaseId,
      }),
    })
    const drawer = agentSessionDetailSchema.parse(await drawerRes.json())
    expect(drawer.session.presentationEnabled).toBe(false)
    expect(drawer.session.genUiMode).toBe('auto')

    // 5. Patient Agent still receives zero tools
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
      requestId: 'patient-openui-iso-1',
      turnConfig: runtime.agentSessions.providers.resolveTurnConfig('patient', new Headers({
        [LLM_RUNTIME_HEADERS.mode]: 'mock',
        [LLM_RUNTIME_HEADERS.provider]: 'mock',
        [LLM_RUNTIME_HEADERS.modelId]: 'clinmesh-mock',
      }))!,
    })
    expect(patientTurn.stopReason).toBe('stop')
    expect(observedCalls[observedCalls.length - 1]!.toolNames).toEqual([])
  })

  it('executes load_ui_guidelines(openui) -> show_openui_widget (reference-only SSE), enforces 403 isolation, blocks HTML artifact promotion, and rejects hostile OpenUI payloads', async () => {
    const scenario = OPENUI_CLINICAL_SCENARIOS[0]!
    let observedOpenUiGuideline = ''
    let step = 0

    const runtime = await createRuntime((context) => {
      const last = context.messages.findLast(m => m.role !== 'system')
      if (last?.role === 'user') {
        const text = typeof last.content === 'string'
          ? last.content
          : last.content.filter(p => p.type === 'text').map(p => p.text).join('')
        if (text.includes('生成OpenUI血压趋势')) {
          step = 1
          return fauxAssistantMessage([
            fauxToolCall('load_ui_guidelines', { modules: ['openui'] }, { id: 'call-openui-guide-1' }),
          ], { stopReason: 'toolUse' })
        }
        if (text.includes('尝试恶意OpenUI')) {
          step = 10
          return fauxAssistantMessage([
            fauxToolCall('show_openui_widget', {
              title: '恶意注入测试',
              program: 'root = Col([Button("外链", Action([@OpenUrl("https://evil.example")]))])',
              sources: [],
            }, { id: 'call-openui-hostile-1' }),
          ], { stopReason: 'toolUse' })
        }
      }
      if (last?.role === 'toolResult') {
        if (step === 1 && last.toolCallId === 'call-openui-guide-1') {
          observedOpenUiGuideline = last.content.filter(p => p.type === 'text').map(p => p.text).join('')
          step = 2
          return fauxAssistantMessage([
            fauxToolCall('show_openui_widget', toOpenUiScenarioToolArgs(scenario), { id: scenario.callId }),
          ], { stopReason: 'toolUse' })
        }
        if (step === 2 && last.toolCallId === scenario.callId) {
          return fauxAssistantMessage([fauxText('已通过 OpenUI 原生组件渲染血压趋势视图。')])
        }
        if (step === 10 && last.toolCallId === 'call-openui-hostile-1') {
          return fauxAssistantMessage([fauxText('该视图未通过安全校验。')])
        }
      }
      return fauxAssistantMessage([fauxText('完成。')])
    })

    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const nurseCookie = await signIn(runtime, 'triage@demo.clinmesh.local')

    const createRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ encounterId: null, presentationEnabled: true, genUiMode: 'openui' }),
    })
    expect(createRes.status).toBe(201)
    const created = agentSessionDetailSchema.parse(await createRes.json())
    const sessionId = created.session.sessionId

    // 1. Valid OpenUI scenario via load_ui_guidelines(['openui']) -> show_openui_widget
    await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ content: '生成OpenUI血压趋势' }),
    })
    const afterWidget = await waitForIdle(runtime, doctorCookie, sessionId)

    expect(observedOpenUiGuideline).toContain(OPENUI_LIBRARY_VERSION)
    expect(observedOpenUiGuideline).toContain('Chart')

    // Settled session snapshot must NOT embed full OpenUI program text
    const serialized = JSON.stringify(afterWidget)
    expect(serialized).not.toContain('较基线 -18 mmHg')

    const widgetBlock = afterWidget.messages
      .flatMap(m => m.blocks)
      .find(b => b.type === 'widget' && b.callId === scenario.callId)
    expect(widgetBlock).toBeDefined()
    if (widgetBlock?.type === 'widget') {
      expect(widgetBlock.status).toBe('ready')
      expect(widgetBlock.format).toBe('openui')
      expect(widgetBlock.libraryVersion).toBe(OPENUI_LIBRARY_VERSION)
      expect(widgetBlock.previewProgram).toBeUndefined()
      expect(widgetBlock.previewHtml).toBeUndefined()
      expect(widgetBlock.contentRef).toBe(`/api/agents/sessions/${sessionId}/widgets/${scenario.callId}`)
    }

    // Authorized GET /widgets/:callId returns OpenUI program + libraryVersion + html: ''
    const contentRes = await runtime.app.request(
      `/api/agents/sessions/${sessionId}/widgets/${scenario.callId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(contentRes.status).toBe(200)
    const content = widgetContentResponseSchema.parse(await contentRes.json())
    expect(content.format).toBe('openui')
    expect(content.libraryVersion).toBe(OPENUI_LIBRARY_VERSION)
    expect(content.program).toBe(scenario.program)
    expect(content.html).toBe('')
    expect(content.sources).toHaveLength(2)

    // Cross-role access is strictly forbidden (403)
    const nurseRes = await runtime.app.request(
      `/api/agents/sessions/${sessionId}/widgets/${scenario.callId}`,
      { headers: { cookie: nurseCookie } },
    )
    expect(nurseRes.status).toBe(403)

    // Q12 boundary: promoting OpenUI widget to HTML agent_artifacts is explicitly rejected (400)
    const promoteRes = await runtime.app.request('/api/artifacts/from-widget', {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ sessionId, callId: scenario.callId }),
    })
    expect(promoteRes.status).toBe(400)
    const promoteErr = await promoteRes.json() as { error?: { code?: string } }
    expect(promoteErr.error?.code).toBe('ARTIFACT_INVALID')

    // Export markdown distinguishes OpenUI widget cleanly
    const exportRes = await runtime.app.request(`/api/agents/sessions/${sessionId}/export`, {
      headers: { cookie: doctorCookie },
    })
    expect(exportRes.status).toBe(200)
    const exported = await exportRes.json() as { markdown: string }
    expect(exported.markdown).toContain('智能视图')

    // 2. Hostile OpenUI program fails tool validation -> widget block marked status: 'error'
    await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ content: '尝试恶意OpenUI' }),
    })
    const afterHostile = await waitForIdle(
      runtime,
      doctorCookie,
      sessionId,
      d => d.messages.some(m => m.blocks.some(b => b.type === 'widget' && b.callId === 'call-openui-hostile-1')),
    )
    const hostileBlock = afterHostile.messages
      .flatMap(m => m.blocks)
      .find(b => b.type === 'widget' && b.callId === 'call-openui-hostile-1')
    expect(hostileBlock?.type).toBe('widget')
    if (hostileBlock?.type === 'widget') {
      expect(hostileBlock.status).toBe('error')
      expect(hostileBlock.format).toBe('openui')
    }
  })

  it('compiles all cm-openui-v2 positive templates and rejects all openui-invalid examples in clinmesh-openui skill', async () => {
    const templatesPath = resolve(import.meta.dirname, '../../cli/skills/clinmesh-openui/references/templates.md')
    const markdown = (await readFile(templatesPath, 'utf8')).replaceAll('\r\n', '\n')

    const validBlocks = [...markdown.matchAll(/```openui\n([\s\S]*?)\n```/g)].map(m => m[1]!)
    const invalidBlocks = [...markdown.matchAll(/```openui-invalid\n([\s\S]*?)\n```/g)].map(m => m[1]!)

    expect(validBlocks.length).toBeGreaterThanOrEqual(2)
    expect(invalidBlocks.length).toBeGreaterThanOrEqual(3)

    for (const [idx, block] of validBlocks.entries()) {
      const res = validateClinMeshOpenUiProgram(block, { mode: 'final', libraryVersion: OPENUI_LIBRARY_V2 })
      expect(res.ok, `Positive openui template #${idx + 1} failed: ${JSON.stringify(res.issues)}`).toBe(true)
    }
    for (const [idx, block] of invalidBlocks.entries()) {
      const res = validateClinMeshOpenUiProgram(block, { mode: 'final', libraryVersion: OPENUI_LIBRARY_V2 })
      expect(res.ok, `Negative openui-invalid example #${idx + 1} unexpectedly passed`).toBe(false)
    }
  })

  it('enforces cm-openui-v1 vs cm-openui-v2 version scoping, self-healing line/signature diagnostics, and safe-action budgets', () => {
    const v2Program = [
      'root = Col([tabs, nav, ask], "md")',
      'tabs = Tabs([t1], "a", "line")',
      't1 = TabItem("a", "指标", [Text("正常")])',
      'nav = NavButton("看数据", "/data", "outline")',
      'ask = AskAssistantButton("生成随访建议", "请帮我起草随访沟通要点", "secondary")',
    ].join('\n')

    expect(validateClinMeshOpenUiProgram(v2Program, { libraryVersion: OPENUI_LIBRARY_V2 }).ok).toBe(true)
    const v1Rejected = validateClinMeshOpenUiProgram(v2Program, { libraryVersion: OPENUI_LIBRARY_V1 })
    expect(v1Rejected.ok).toBe(false)
    expect(v1Rejected.issues.some(i => i.code === 'unknown-component')).toBe(true)

    const pieProgram = 'root = Col([Chart("构成", "pie", ["A", "B"], [{name: "例数", values: [10, 20]}])])'
    expect(validateClinMeshOpenUiProgram(pieProgram, { libraryVersion: OPENUI_LIBRARY_V2 }).ok).toBe(true)
    expect(validateClinMeshOpenUiProgram(pieProgram, { libraryVersion: OPENUI_LIBRARY_V1 }).ok).toBe(false)

    const typoProgram = 'root = Col([s])\ns = Stat("HbA1c", 6.8)'
    const typoRes = validateClinMeshOpenUiProgram(typoProgram, { libraryVersion: OPENUI_LIBRARY_V2 })
    expect(typoRes.ok).toBe(false)
    const typoIssue = typoRes.issues.find(i => i.code === 'unknown-component')
    expect(typoIssue?.line).toBe(2)
    expect(typoIssue?.suggestion).toContain('Metric')

    const hostileNav = 'root = Col([NavButton("跳", $ok ? "/data" : "/api/admin/secrets")])\n$ok = true'
    expect(validateClinMeshOpenUiProgram(hostileNav, { libraryVersion: OPENUI_LIBRARY_V2 }).issues.some(i => i.code === 'invalid-nav-path')).toBe(true)

    const tooManySafeActions = [
      'root = Col([b1, b2, b3, b4, b5, b6, b7, b8, b9])',
      ...Array.from({ length: 9 }, (_, i) => `b${i + 1} = NavButton("入口${i + 1}", "/data")`),
    ].join('\n')
    expect(validateClinMeshOpenUiProgram(tooManySafeActions, { libraryVersion: OPENUI_LIBRARY_V2 }).issues.some(i => i.code === 'safe-action-budget-exceeded')).toBe(true)
  })

  it('loads all 15 Platform Skills as single source of truth, projects all 11 legacy playbooks, enforces role scoping, and mounts list_platform_skills/read_platform_skill', async () => {
    const registry = getDefaultPlatformSkillRegistry()
    expect(registry.size).toBe(ALL_PLATFORM_SKILL_IDS.length)

    const playbooks = listClinicalPlaybooks()
    expect(playbooks).toHaveLength(LEGACY_PLAYBOOK_SKILL_PROJECTIONS.length)
    for (const proj of LEGACY_PLAYBOOK_SKILL_PROJECTIONS) {
      const found = playbooks.find(p => p.id === proj.playbookId)
      expect(found, `Missing projected playbook ${proj.playbookId}`).toBeDefined()
      expect(found!.content.length).toBeGreaterThan(40)
    }

    const builtinRead = registry.readSkill({ skillId: 'clinmesh-compute', roleCode: 'outpatient-doctor' })
    expect(builtinRead.content).not.toContain('clinmesh compute submit')
    const cliRead = registry.readSkill({ skillId: 'clinmesh-compute', roleCode: 'outpatient-doctor', includeCliExamples: true })
    expect(cliRead.content).toContain('clinmesh compute submit')

    expect(() => registry.readSkill({ skillId: 'clinmesh-administrator', roleCode: 'outpatient-doctor' })).toThrow(/PLATFORM_SKILL_FORBIDDEN/)

    let observedTools: string[] = []
    let observedPrompt = ''
    const runtime = await createRuntime((context) => {
      const tools = extractExposedToolNames(context)
      if (tools.length > 0 && observedTools.length === 0) {
        observedTools = tools
        observedPrompt = extractActiveSystemPrompt(context)
      }
      return fauxAssistantMessage([fauxText('已检索平台技能目录。')])
    })
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local')
    const createRes = await runtime.app.request('/api/agents/sessions', {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ encounterId: null }),
    })
    const sessionId = agentSessionDetailSchema.parse(await createRes.json()).session.sessionId
    await runtime.app.request(`/api/agents/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: mockHeaders(doctorCookie),
      body: JSON.stringify({ content: '列出当前可用的平台技能' }),
    })
    await waitForIdle(runtime, doctorCookie, sessionId)

    expect(observedTools).toContain('list_platform_skills')
    expect(observedTools).toContain('read_platform_skill')
    expect(observedPrompt).toContain('clinmesh-openui')
    expect(observedPrompt).toContain('clinmesh-app-builder')
    expect(observedPrompt).toContain('clinmesh-data-studio')
  })
})
