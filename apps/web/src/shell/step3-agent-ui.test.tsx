// @vitest-environment jsdom

import { useState } from 'react'
import { buildRoleAgentCapabilitiesManifest } from '@clinmesh/contracts/agent-capabilities'
import type {
  AgentSessionDetail,
  LlmProviderCatalogResponse,
  ModelCallDetail,
  ModelCallSummary,
  SessionContextResponse,
} from '@clinmesh/contracts/agent-sessions'
import { LLM_RUNTIME_HEADERS } from '@clinmesh/contracts/agent-sessions'
import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createAgent } from '@ui-sdk/react/agent'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { useActiveEncounterStore } from './active-encounter-context.tsx'
import { AgentPresenceOverlay } from './agent-presence-overlay.tsx'
import { useAgentPresenceStore } from './agent-presence-store.ts'
import { useClinicalSuggestionsBridgeStore } from './clinical-suggestions-bridge.ts'
import {
  doctorCaseDetailQueryKey,
  useConsultationAmbientStore,
} from './consultation-ambient-store.ts'
import { useSpaceNavigationStore } from './space-navigation-store.ts'
import { resolveAgentApproval, submitAgentUiBridgeResult } from '../features/assistant/agent-sessions-api.ts'
import { ClinicianAssistantSidebar } from '../features/assistant/clinician-assistant-sidebar.tsx'
import { ModelsSettingsPage } from '../features/settings/models-settings-page.tsx'
import { clinmeshUiAgentBridge } from './ui-agent-bridge.ts'
import { WorkspaceTabs } from './workspace-card-layout.tsx'
import {
  buildLlmRequestHeaders,
  DEFAULT_LLM_SETTINGS,
  readLlmSettings,
  writeLlmSettings,
} from './llm-settings-storage.ts'

declare global {
  var __UI_SDK_STRICT__: boolean | undefined
}

const agent = createAgent()

function createTestQueryClient() {
  return new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  })
}

function renderWithRouter(element: React.ReactElement) {
  const rootRoute = createRootRoute()
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    component: () => element,
  })
  const modelsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings/models',
    component: () => <div>Models Route</div>,
  })
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, modelsRoute]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  const queryClient = createTestQueryClient()
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

const doctorSession: SessionContext = {
  actor: {
    actorId: 'actor-doctor',
    epoch: 'epoch-1',
    locationId: 'location-outpatient',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-doctor',
    practitionerRoleId: 'practitioner-role-doctor',
    roleCode: 'outpatient-doctor',
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [{
    code: 'outpatient-doctor',
    id: 'practitioner-role-doctor',
    locationId: 'location-outpatient',
    organizationId: 'organization-clinmesh',
    practitionerId: 'practitioner-doctor',
    practitionerName: '张医生',
  }],
  user: {
    email: 'doctor@demo.clinmesh.local',
    id: 'user-doctor',
    name: '张医生',
  },
}

const sampleCallSummary: ModelCallSummary = {
  id: 'mcall-1',
  seq: 1,
  purpose: 'TURN',
  provider: 'mock',
  model: 'mock-clinmesh-v1',
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
  startedAt: new Date(Date.now() - 600).toISOString(),
  endedAt: new Date().toISOString(),
  durationMs: 420,
  status: 'COMPLETED',
  usage: {
    promptTokens: 1_240,
    inputTokens: 1_240,
    outputTokens: 180,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 1_420,
    source: 'SIMULATED',
  },
  estimate: {
    byKind: {
      INSTRUCTIONS: 320,
      CLINICAL_CONTEXT: 180,
      COMPACTED_SUMMARY: 0,
      TOOL_DEFINITION: 240,
      USER_MESSAGE: 120,
      ASSISTANT_MESSAGE: 0,
      REASONING: 80,
      TOOL_CALL: 100,
      TOOL_RESULT: 200,
    },
    inputTokens: 1_240,
    outputTokens: 180,
    excludedTokens: 0,
  },
  includedCount: 4,
  excludedCount: 0,
  responseToolNames: ['read_visible_case_summary'],
  hasDetail: true,
}

const sampleCallDetail: ModelCallDetail = {
  ...sampleCallSummary,
  included: [
    {
      kind: 'INSTRUCTIONS',
      blobId: 'blob-sys',
      label: 'system-instructions',
      content: '你是 ClinMesh 中国公立医院仿真 HIS 的临床助手。',
      tokens: 320,
    },
    {
      kind: 'CLINICAL_CONTEXT',
      blobId: 'blob-clin',
      label: 'clinical-scope',
      content: '【当前临床作用域上下文】\n当前接诊 Encounter ID：enc-1',
      tokens: 180,
    },
    {
      kind: 'TOOL_DEFINITION',
      blobId: 'blob-tool',
      label: 'read_visible_case_summary',
      source: 'BUILTIN',
      content: '{"name":"read_visible_case_summary"}',
      tokens: 240,
    },
    {
      kind: 'USER_MESSAGE',
      blobId: 'blob-user',
      content: '总结当前症状',
      tokens: 120,
    },
  ],
  excluded: [],
  response: [
    {
      kind: 'ASSISTANT_MESSAGE',
      blobId: 'blob-resp',
      content: '### 问诊建议\n\n- 核对体温与咳嗽持续时间',
      tokens: 180,
    },
  ],
}

const sampleCatalogResponse: LlmProviderCatalogResponse = {
  discoveryEnabled: true,
  scannedAt: new Date().toISOString(),
  serverDefault: {
    serverDefaultConfigured: false,
    serverDefaultProvider: null,
    serverDefaultModel: null,
  },
  localProviders: [
    {
      id: 'pi:local-gw',
      source: 'pi',
      providerKey: 'local-gw',
      displayName: 'Pi Gateway',
      api: 'openai-completions',
      baseUrlHost: 'gateway.local',
      originPath: '~/.pi/agent/models.json',
      authReady: true,
      authKind: 'api-key',
      defaultModelId: 'deepseek-r1',
      defaultThinkingLevel: 'high',
      models: [
        {
          id: 'deepseek-r1',
          name: 'DeepSeek R1',
          api: 'openai-completions',
          contextWindow: 131_072,
          maxTokens: 8_192,
          reasoning: true,
          supportedThinkingLevels: ['off', 'low', 'medium', 'high'],
          supportsAdaptiveThinking: false,
          isDefault: true,
        },
      ],
    },
    {
      id: 'claude:local',
      source: 'claude',
      providerKey: 'claude-code',
      displayName: 'Claude Code',
      api: 'anthropic-messages',
      baseUrlHost: 'api.anthropic.com',
      originPath: '~/.claude/settings.json',
      authReady: true,
      authKind: 'bearer-token',
      defaultModelId: 'claude-sonnet-4-6',
      defaultThinkingLevel: 'medium',
      models: [
        {
          id: 'claude-sonnet-4-6',
          name: 'claude-sonnet-4-6 (Sonnet)',
          api: 'anthropic-messages',
          contextWindow: 1_000_000,
          maxTokens: 16_384,
          reasoning: true,
          supportedThinkingLevels: ['off', 'low', 'medium', 'high', 'max'],
          supportsAdaptiveThinking: true,
          isDefault: true,
        },
      ],
    },
    {
      id: 'codex:openai',
      source: 'codex',
      providerKey: 'openai',
      displayName: 'Codex · OpenAI',
      api: 'openai-responses',
      baseUrlHost: 'api.openai.com',
      originPath: '~/.codex/config.toml',
      authReady: true,
      authKind: 'bearer-token',
      defaultModelId: 'gpt-5.4',
      defaultThinkingLevel: 'xhigh',
      models: [
        {
          id: 'gpt-5.4',
          name: 'GPT-5.4 Codex',
          api: 'openai-responses',
          contextWindow: 400_000,
          maxTokens: 16_384,
          reasoning: true,
          supportedThinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'],
          supportsAdaptiveThinking: false,
          isDefault: true,
        },
      ],
    },
  ],
}

let previousStrictMode: boolean | undefined

beforeAll(() => {
  previousStrictMode = globalThis.__UI_SDK_STRICT__
  globalThis.__UI_SDK_STRICT__ = true
})

afterAll(() => {
  globalThis.__UI_SDK_STRICT__ = previousStrictMode
})

beforeEach(() => {
  localStorage.clear()
  writeLlmSettings(DEFAULT_LLM_SETTINGS)
  useActiveEncounterStore.getState().clearActiveEncounter()
  useConsultationAmbientStore.getState().resetAmbientOverride()
  useSpaceNavigationStore.getState().setRightSidebarTab(null)
  useClinicalSuggestionsBridgeStore.setState({
    headerStatus: { pendingSuggestionCount: 0, pendingApprovalCount: 0 },
    centerDraftByCaseId: {},
    autoAcceptedIdsByCaseId: {},
    undoSnapshotsByCaseId: {},
    optimisticStatusByCaseId: {},
    revertedIdsByCaseId: {},
    flashingCenterTarget: null,
    pendingApplyQueue: [],
    pendingUndoQueue: [],
    pendingLocateRequest: null,
    pendingServerResolveQueue: [],
  })
  vi.stubGlobal('scrollTo', vi.fn())
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Step 3 Models settings and Claude-style Clinician Assistant UI + Context Inspector', () => {
  it('names every ModelsSettingsPage control, redacts API key in agent snapshot, and toggles Mock Mode', async () => {
    const user = userEvent.setup()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/agents/providers/status') {
        return Response.json({
          serverDefaultConfigured: false,
          serverDefaultProvider: null,
          serverDefaultModel: null,
        })
      }
      if (url.pathname === '/api/agents/providers/catalog') {
        return Response.json(sampleCatalogResponse)
      }
      if (url.pathname === '/api/agents/providers/test') {
        return Response.json({
          ok: true,
          provider: 'mock',
          modelId: 'mock-clinmesh-v1',
          latencyMs: 5,
          replyPreview: 'OK (Mock Mode)',
          message: 'Mock 模式连接正常。',
        })
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`)
    }))

    renderWithRouter(<ModelsSettingsPage locale="zh-CN" />)
    const apiKeyInput = await screen.findByLabelText('API Key（仅存本机浏览器）')
    await user.type(apiKeyInput, 'sk-local-secret-value-12345')

    const snapshot = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more')
    expect(snapshot.length).toBeGreaterThan(0)
    for (const entry of snapshot) {
      expect(entry.label, `${entry.component} (${entry.ref}) missing label`).toBeTruthy()
    }
    expect(JSON.stringify(snapshot)).not.toContain('sk-local-secret-value-12345')

    const mockSwitch = screen.getByRole('switch', { name: '演示 / Mock 模式' })
    await user.click(mockSwitch)
    expect(readLlmSettings().mockMode).toBe(true)

    await user.click(screen.getByRole('button', { name: '测试连接' }))
    await screen.findByText(/Mock 模式连接正常/)

    // Local CLI providers card renders discovered pi/claude/codex providers and applies in 1 click
    await screen.findByTestId('local-provider-card-claude:local')
    await user.click(screen.getByRole('button', { name: '将本地服务商 Claude Code 用于临床助手' }))
    expect(readLlmSettings().mockMode).toBe(false)
    expect(readLlmSettings().assistant.localProviderId).toBe('claude:local')
    expect(readLlmSettings().assistant.modelId).toBe('claude-sonnet-4-6')
  })

  it('renders unified WorkProcessBlock, History Popover, ContextOccupancyRing, ContextInspectorOverlay, /context command, and IME Enter guard', async () => {
    const user = userEvent.setup()
    const sentPayloads: string[] = []
    const clipboardSpy = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardSpy },
    })

    const sessionDetail: AgentSessionDetail = {
      session: {
        sessionId: 'asess-1',
        conversationId: 1,
        kind: 'clinician-assistant',
        title: '病例讨论',
        scope: {
          workspaceId: 'workspace-demo',
          epoch: 'epoch-1',
          roleCode: 'outpatient-doctor',
          encounterId: 'enc-1',
          caseId: 'case-1',
          patientId: 'pat-1',
        },
        forkedFromSessionId: null,
        status: 'idle',
        lastError: null,
        messageCount: 2,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      messages: [
        {
          id: 'entry-1',
          entryId: 1,
          role: 'user',
          createdAt: new Date().toISOString(),
          blocks: [{ type: 'text', text: '总结当前症状' }],
          stopReason: null,
          errorMessage: null,
          streaming: false,
        },
        {
          id: 'entry-2',
          entryId: 2,
          role: 'assistant',
          createdAt: new Date().toISOString(),
          blocks: [
            { type: 'thinking', thinking: '先核对主诉和既往史。' },
            {
              type: 'tool-call',
              callId: 'tc-1',
              name: 'read_visible_case_summary',
              argumentsJson: '{}',
              status: 'done',
              output: '- 患者：张琴',
            },
            { type: 'text', text: '### 问诊建议\n\n- 核对体温与咳嗽持续时间' },
          ],
          stopReason: 'stop',
          errorMessage: null,
          streaming: false,
          model: 'mock-clinmesh-v1',
          provider: 'mock',
          durationMs: 420,
          usage: sampleCallSummary.usage,
          modelCallId: sampleCallSummary.id,
        },
      ],
      canRetryLatest: true,
      latestContextCall: sampleCallSummary,
    }

    const sessionContextResponse: SessionContextResponse = {
      sessionId: 'asess-1',
      defaultContextWindow: 128_000,
      modelCalls: [sampleCallSummary],
      contextEvents: [],
      latestCall: sampleCallSummary,
    }

    useActiveEncounterStore.getState().setActiveEncounter({
      encounterId: 'enc-1',
      caseId: 'case-1',
      patientId: 'pat-1',
      patientName: '张琴',
    })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/agents/providers/catalog' && (!init?.method || init.method === 'GET')) {
        return Response.json(sampleCatalogResponse)
      }
      if (url.pathname === '/api/agents/sessions' && (!init?.method || init.method === 'GET')) {
        return Response.json({ sessions: [sessionDetail.session] })
      }
      if (url.pathname === '/api/agents/sessions/asess-1' && (!init?.method || init.method === 'GET')) {
        return Response.json(sessionDetail)
      }
      if (url.pathname === '/api/agents/sessions/asess-1/context' && (!init?.method || init.method === 'GET')) {
        return Response.json(sessionContextResponse)
      }
      if (url.pathname === '/api/agents/sessions/asess-1/model-calls/mcall-1' && (!init?.method || init.method === 'GET')) {
        return Response.json({ modelCall: sampleCallDetail })
      }
      if (url.pathname === '/api/agents/sessions/asess-1/clinical-entities' && (!init?.method || init.method === 'GET')) {
        return Response.json({
          encounterId: 'enc-1',
          caseId: 'case-1',
          entities: [
            {
              id: 'vitals',
              kind: 'vitals',
              label: '主诉与生命体征（张琴）',
              summary: '发热咳嗽 3 天',
              detailText: '患者：张琴\n主诉：发热咳嗽 3 天',
            },
          ],
        })
      }
      if (url.pathname === '/api/agents/memory' && (!init?.method || init.method === 'GET')) {
        return Response.json({ items: [] })
      }
      if (url.pathname === '/api/agents/sessions/asess-1/messages' && init?.method === 'POST') {
        sentPayloads.push(String(init.body))
        return new Response(JSON.stringify({
          error: { code: 'LLM_PROVIDER_UNCONFIGURED', message: '未配置模型 API Key。' },
        }), { status: 503, headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`Unexpected fetch: ${url.pathname}`)
    }))

    renderWithRouter(
      <ClinicianAssistantSidebar
        locale="zh-CN"
        onCollapse={vi.fn()}
        onExpand={vi.fn()}
        open
        session={doctorSession}
      />,
    )

    await screen.findByText('问诊建议')

    // Sidebar carries data-agent-hidden="" so UI-SDK agents cannot accidentally click their own controls
    const snapshot = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more')
    expect(snapshot).toEqual([])
    const sidebarAside = document.querySelector('[data-clinmesh-assistant-sidebar]')
    expect(sidebarAside?.hasAttribute('data-agent-hidden')).toBe(true)

    // Unified WorkProcessBlock is collapsed initially; clicking expands thinking + tool row
    expect(screen.queryByText('先核对主诉和既往史。')).toBeNull()
    await user.click(screen.getByTestId('assistant-work-process-toggle'))
    expect(screen.getByText('先核对主诉和既往史。')).toBeTruthy()

    await user.click(screen.getByTestId('assistant-tool-toggle'))
    expect(screen.getByText('- 患者：张琴')).toBeTruthy()

    // Copy reply action copies Markdown text
    await user.click(screen.getByTestId('assistant-copy-reply'))
    expect(clipboardSpy).toHaveBeenCalledWith('### 问诊建议\n\n- 核对体温与咳嗽持续时间')

    // ContextOccupancyRing opens ContextInspectorOverlay and loads full snapshot details
    await user.click(screen.getByTestId('context-occupancy-ring'))
    expect(await screen.findByTestId('context-inspector-overlay')).toBeTruthy()
    expect(await screen.findByText('当前上下文构成')).toBeTruthy()
    expect(await screen.findByText('第 #1 次调用发送的内容')).toBeTruthy()
    expect(await screen.findByText('system-instructions')).toBeTruthy()

    // Escape closes ContextInspectorOverlay cleanly
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('context-inspector-overlay')).toBeNull())

    // Typing /context opens ContextInspectorOverlay directly without calling POST /messages
    const composer = screen.getByLabelText('向临床助手提问')
    await user.type(composer, '/context')
    expect(screen.getByTestId('assistant-slash-hint')).toBeTruthy()
    fireEvent.keyDown(composer, { key: 'Enter', keyCode: 13, isComposing: false })
    expect(await screen.findByTestId('context-inspector-overlay')).toBeTruthy()
    expect(sentPayloads).toHaveLength(0)

    await user.click(screen.getByTestId('context-inspector-close'))
    await waitFor(() => expect(screen.queryByTestId('context-inspector-overlay')).toBeNull())

    // History Popover opens with inline rename and non-blocking delete confirmation
    await user.click(screen.getByTestId('assistant-history-trigger'))
    expect(await screen.findByTestId('assistant-history-popover')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '删除会话：病例讨论' }))
    expect(await screen.findByTestId('assistant-history-delete-confirm')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '取消删除会话' }))
    await user.click(screen.getByTestId('assistant-history-trigger'))

    // IME composition Enter MUST NOT submit
    await user.type(composer, '头晕怎么办')
    fireEvent.keyDown(composer, { key: 'Enter', keyCode: 229, isComposing: true })
    expect(sentPayloads).toHaveLength(0)

    // Plain Enter submits and surfaces explicit unconfigured error with link to Models settings
    fireEvent.keyDown(composer, { key: 'Enter', keyCode: 13, isComposing: false })
    await waitFor(() => expect(sentPayloads).toHaveLength(1))
    await screen.findByText('前往模型与服务商设置')

    // Inline click-to-switch Model Picker discovers local pi/claude/codex models and switches immediately
    await user.click(screen.getByTestId('assistant-model-picker-trigger'))
    expect(await screen.findByTestId('assistant-model-picker-popover')).toBeTruthy()
    await user.click(screen.getByTestId('assistant-model-option-claude:local-claude-sonnet-4-6'))
    expect(readLlmSettings().assistant.localProviderId).toBe('claude:local')
    expect(readLlmSettings().assistant.modelId).toBe('claude-sonnet-4-6')

    // Inline click-to-switch Thinking Effort + Thinking Mode + Live Thinking toggle
    await user.click(screen.getByTestId('assistant-thinking-picker-trigger'))
    expect(await screen.findByTestId('assistant-thinking-picker-popover')).toBeTruthy()
    await user.click(screen.getByTestId('assistant-thinking-level-high'))
    await user.click(screen.getByTestId('assistant-thinking-mode-adaptive'))
    await user.click(screen.getByTestId('assistant-show-live-thinking-switch'))

    const updated = readLlmSettings()
    expect(updated.assistant.reasoningEffort).toBe('high')
    expect(updated.assistant.thinkingMode).toBe('adaptive')
    expect(updated.showLiveThinking).toBe(true)

    const headers = buildLlmRequestHeaders('assistant')
    expect(headers[LLM_RUNTIME_HEADERS.mode]).toBe('local')
    expect(headers[LLM_RUNTIME_HEADERS.localProvider]).toBe('claude:local')
    expect(headers[LLM_RUNTIME_HEADERS.modelId]).toBe('claude-sonnet-4-6')
    expect(headers[LLM_RUNTIME_HEADERS.reasoningEffort]).toBe('high')
    expect(headers[LLM_RUNTIME_HEADERS.thinkingMode]).toBe('adaptive')
    expect(headers[LLM_RUNTIME_HEADERS.apiKey]).toBeUndefined()
  })

  it('supports P0/P1/P2 assistant workflows: auto-compact default ON, /compact, /side ephemeral chat, @ clinical entity mentions, quote chip, preferences & clinician memory approval, minimap, history search/export, retry banner, and queued steer/followUp', async () => {
    const user = userEvent.setup()
    const sentRequests: Array<{ url: string; method: string; body?: string }> = []
    let memories = [
      {
        id: 'mem-1',
        content: '首选 SOAP 病历格式输出',
        status: 'pending' as const,
        source: 'assistant' as const,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ]

    const sessionDetail: AgentSessionDetail = {
      session: {
        sessionId: 'asess-2',
        conversationId: 2,
        kind: 'clinician-assistant',
        title: '多轮临床会诊',
        scope: {
          workspaceId: 'workspace-demo',
          epoch: 'epoch-1',
          roleCode: 'outpatient-doctor',
          encounterId: 'enc-1',
          caseId: 'case-1',
          patientId: 'pat-1',
        },
        forkedFromSessionId: null,
        customInstructions: null,
        autoCompact: true,
        status: 'running',
        lastError: null,
        messageCount: 4,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      messages: [
        {
          id: 'entry-1',
          entryId: 1,
          role: 'user',
          createdAt: new Date().toISOString(),
          blocks: [{ type: 'text', text: '第一轮：总结生命体征' }],
          stopReason: null,
          errorMessage: null,
          streaming: false,
        },
        {
          id: 'entry-2',
          entryId: 2,
          role: 'assistant',
          createdAt: new Date().toISOString(),
          blocks: [{ type: 'text', text: '体温 38.2°C，建议复查血常规。' }],
          stopReason: 'stop',
          errorMessage: null,
          streaming: false,
          model: 'mock-clinmesh-v1',
          provider: 'mock',
          durationMs: 380,
          ttftMs: 140,
          tokensPerSecond: 46.2,
          usage: sampleCallSummary.usage,
          modelCallId: sampleCallSummary.id,
        },
        {
          id: 'entry-3',
          entryId: 3,
          role: 'user',
          createdAt: new Date().toISOString(),
          blocks: [{ type: 'text', text: '第二轮：核对用药禁忌' }],
          stopReason: null,
          errorMessage: null,
          streaming: false,
        },
      ],
      canRetryLatest: true,
      latestContextCall: sampleCallSummary,
      queuedInputs: [
        { submissionId: 91, mode: 'followUp', content: '待发送的补充问题' },
      ],
      retryState: {
        attempt: 1,
        retryAt: new Date(Date.now() + 8_000).toISOString(),
        error: '429 Too Many Requests',
        isRateLimited: true,
      },
      compactionState: { active: false },
    }

    useActiveEncounterStore.getState().setActiveEncounter({
      encounterId: 'enc-1',
      caseId: 'case-1',
      patientId: 'pat-1',
      patientName: '张琴',
    })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = init?.method ?? 'GET'
      sentRequests.push({
        url: url.pathname + url.search,
        method,
        ...(init?.body ? { body: String(init.body) } : {}),
      })
      if (url.pathname === '/api/agents/providers/catalog') return Response.json(sampleCatalogResponse)
      if (url.pathname === '/api/agents/sessions' && method === 'GET') {
        return Response.json({ sessions: [sessionDetail.session] })
      }
      if (url.pathname === '/api/agents/sessions/asess-2' && method === 'GET') {
        return Response.json(sessionDetail)
      }
      if (url.pathname === '/api/agents/sessions/asess-2' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { customInstructions?: string | null; autoCompact?: boolean }
        return Response.json({
          session: {
            ...sessionDetail.session,
            ...(body.customInstructions !== undefined ? { customInstructions: body.customInstructions } : {}),
            ...(body.autoCompact !== undefined ? { autoCompact: body.autoCompact } : {}),
          },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-2/clinical-entities') {
        return Response.json({
          encounterId: 'enc-1',
          caseId: 'case-1',
          entities: [
            {
              id: 'lab:1',
              kind: 'lab',
              label: '检验：血常规',
              summary: 'WBC 12.4 × 10^9/L',
              detailText: '检验项目：血常规\n- WBC: 12.4 [high]',
            },
          ],
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-2/queue/91' && method === 'DELETE') {
        return Response.json({
          recalled: true,
          content: '待发送的补充问题',
          detail: { ...sessionDetail, queuedInputs: [] },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-2/messages' && method === 'POST') {
        return Response.json(sessionDetail)
      }
      if (url.pathname === '/api/agents/sessions/asess-2/side-question' && method === 'POST') {
        return Response.json({
          answer: '侧边核对：成人常规剂量为 0.5g q8h。',
          model: 'mock-clinmesh-v1',
          provider: 'mock',
          durationMs: 120,
          ttftMs: 40,
        })
      }
      if (url.pathname === '/api/agents/memory' && method === 'GET') {
        return Response.json({ items: memories })
      }
      if (url.pathname === '/api/agents/memory/mem-1' && method === 'PATCH') {
        memories = [{ ...memories[0]!, status: 'approved' as never }]
        return Response.json({ items: memories })
      }
      if (url.pathname === '/api/agents/sessions/search') {
        return Response.json({
          query: '血常规',
          matches: [{ session: sessionDetail.session, snippet: '建议复查血常规', matchedIn: 'message' }],
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-2/export') {
        return Response.json({
          sessionId: 'asess-2',
          title: '多轮临床会诊',
          filename: 'clinmesh-asess-2.md',
          markdown: '# 多轮临床会诊\n\n导出正文',
        })
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`)
    }))

    renderWithRouter(
      <ClinicianAssistantSidebar
        locale="zh-CN"
        onCollapse={vi.fn()}
        onExpand={vi.fn()}
        open
        session={doctorSession}
      />,
    )

    await screen.findByText('体温 38.2°C，建议复查血常规。')

    // Telemetry micro-footer, queued bar, retry countdown banner, and Turn Nav all render cleanly
    expect(screen.getByTestId('assistant-turn-telemetry').textContent).toContain('TTFT')
    expect(screen.getByTestId('assistant-turn-telemetry').textContent).toContain('46.2 tok/s')
    expect(screen.getByTestId('assistant-queued-bar')).toBeTruthy()
    expect(screen.getByTestId('assistant-retry-banner')).toBeTruthy()
    expect(screen.getByTestId('assistant-turn-nav-trigger')).toBeTruthy()

    // Strict-mode createAgent() check across ALL new controls
    const snapshot = agent.snapshot().filter(entry => !entry.offPage && entry.component !== 'more')
    for (const entry of snapshot) {
      expect(entry.label, `${entry.component} (${entry.ref}) missing label`).toBeTruthy()
    }

    // Composer remains ENABLED while streaming, allowing Steer / Queue + Recall
    const composer = screen.getByLabelText('向临床助手提问') as HTMLTextAreaElement
    expect(composer.disabled).toBe(false)
    await user.click(screen.getByTestId('assistant-queued-recall'))
    await waitFor(() => expect(composer.value).toContain('待发送的补充问题'))

    // Attach @ clinical entity chip and submit Steer while running
    await user.click(screen.getByTestId('assistant-mention-trigger'))
    await user.click(await screen.findByTestId('assistant-mention-option-lab:1'))
    expect(screen.getByTestId('assistant-entity-chip-lab:1')).toBeTruthy()
    await user.click(screen.getByTestId('assistant-steer-btn'))
    await waitFor(() => {
      const msgReq = sentRequests.find(r => r.url === '/api/agents/sessions/asess-2/messages' && r.method === 'POST')
      expect(msgReq?.body).toContain('"whenBusy":"steer"')
      expect(msgReq?.body).toContain('[临床引用: 检验：血常规]')
    })

    // Quote reply -> composer quote chip
    await user.click(screen.getByTestId('assistant-quote-reply'))
    expect(screen.getByTestId('assistant-quote-chip')).toBeTruthy()

    // Side Chat (/side) -> ask -> insert into main composer
    await user.click(screen.getByTestId('assistant-side-reply'))
    expect(await screen.findByTestId('assistant-side-chat-panel')).toBeTruthy()
    await user.type(screen.getByTestId('assistant-side-chat-input'), '核对剂量')
    await user.click(screen.getByTestId('assistant-side-chat-send'))
    await screen.findByText(/成人常规剂量/)
    await user.click(screen.getByTestId('assistant-side-chat-insert'))
    await waitFor(() => expect(composer.value).toContain('成人常规剂量'))

    // Preferences & Clinician Memory Approval popover
    await user.click(screen.getByTestId('assistant-preferences-trigger'))
    expect(await screen.findByTestId('assistant-preferences-popover')).toBeTruthy()
    expect(screen.getByTestId('assistant-pref-autocompact-switch').getAttribute('aria-checked')).toBe('true')
    await user.click(await screen.findByTestId('memory-approve-btn'))
    await waitFor(() => expect(sentRequests.some(r => r.url === '/api/agents/memory/mem-1' && r.method === 'PATCH')).toBe(true))
    await user.click(screen.getByTestId('assistant-preferences-trigger'))

    // History Popover: Cross-session search & Export Markdown
    await user.click(screen.getByTestId('assistant-history-trigger'))
    await user.type(await screen.findByTestId('assistant-history-search'), '血常规')
    expect(await screen.findByTestId('assistant-history-search-hit')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '清空搜索关键词' }))
    await user.click(await screen.findByTestId('assistant-history-export'))
    await waitFor(() => expect(sentRequests.some(r => r.url === '/api/agents/sessions/asess-2/export')).toBe(true))
  })

  it('defers Edit & Branch and New Conversation until the user actually sends, creating zero ghost sessions on cancel', async () => {
    const user = userEvent.setup()
    const mutations: Array<{ url: string; method: string; body?: string }> = []

    const idleSessionDetail: AgentSessionDetail = {
      session: {
        sessionId: 'asess-3',
        conversationId: 3,
        kind: 'clinician-assistant',
        title: '延迟分支验证',
        scope: {
          workspaceId: 'workspace-demo',
          epoch: 'epoch-1',
          roleCode: 'outpatient-doctor',
          encounterId: 'enc-1',
          caseId: 'case-1',
          patientId: 'pat-1',
        },
        forkedFromSessionId: null,
        customInstructions: null,
        autoCompact: true,
        status: 'idle',
        lastError: null,
        messageCount: 2,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      messages: [
        {
          id: 'entry-1',
          entryId: 1,
          role: 'user',
          createdAt: new Date().toISOString(),
          blocks: [{ type: 'text', text: '原始第一轮提问' }],
          stopReason: null,
          errorMessage: null,
          streaming: false,
        },
        {
          id: 'entry-2',
          entryId: 2,
          role: 'assistant',
          createdAt: new Date().toISOString(),
          blocks: [{ type: 'text', text: '原始第一轮回答。' }],
          stopReason: 'stop',
          errorMessage: null,
          streaming: false,
        },
      ],
      canRetryLatest: true,
      latestContextCall: null,
    }

    useActiveEncounterStore.getState().setActiveEncounter({
      encounterId: 'enc-1',
      caseId: 'case-1',
      patientId: 'pat-1',
      patientName: '张琴',
    })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = init?.method ?? 'GET'
      if (method !== 'GET') {
        mutations.push({
          url: url.pathname,
          method,
          ...(init?.body ? { body: String(init.body) } : {}),
        })
      }
      if (url.pathname === '/api/agents/providers/catalog') return Response.json(sampleCatalogResponse)
      if (url.pathname === '/api/agents/sessions' && method === 'GET') {
        return Response.json({ sessions: [idleSessionDetail.session] })
      }
      if (url.pathname === '/api/agents/sessions/asess-3' && method === 'GET') {
        return Response.json(idleSessionDetail)
      }
      if (url.pathname === '/api/agents/sessions/asess-3/clinical-entities' || url.pathname === '/api/agents/clinical-entities') {
        return Response.json({ encounterId: 'enc-1', caseId: 'case-1', entities: [] })
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`)
    }))

    renderWithRouter(
      <ClinicianAssistantSidebar
        locale="zh-CN"
        onCollapse={vi.fn()}
        onExpand={vi.fn()}
        open
        session={doctorSession}
      />,
    )

    await screen.findByText('原始第一轮回答。')
    const composer = screen.getByLabelText('向临床助手提问') as HTMLTextAreaElement

    // 1. Clicking Edit & Branch enters inline local draft mode ONLY — zero server fork/create mutations
    await user.click(screen.getByTestId('assistant-edit-branch-btn'))
    expect(screen.getByTestId('assistant-inline-editor')).toBeTruthy()
    expect((screen.getByTestId('assistant-inline-editor-input') as HTMLTextAreaElement).value).toBe('原始第一轮提问')
    expect(composer.value).toBe('')
    expect(mutations).toHaveLength(0)

    // 2. Canceling Edit & Branch exits cleanly with zero ghost sessions
    await user.click(screen.getByTestId('assistant-inline-editor-cancel'))
    expect(screen.queryByTestId('assistant-inline-editor')).toBeNull()
    expect(composer.value).toBe('')
    expect(mutations).toHaveLength(0)

    // 3. Clicking New Conversation enters local empty draft mode without creating a 0-message session
    await user.click(screen.getByRole('button', { name: '新建助手会话' }))
    expect(await screen.findByText('临床助手已就绪')).toBeTruthy()
    expect(mutations).toHaveLength(0)
  })

  it('renders inline clinician approval cards and auto-executes parked UI-SDK bridge requests', async () => {
    const user = userEvent.setup()
    const bridgeCalls: Array<{ url: string; body: Record<string, unknown> }> = []
    const approvalCalls: Array<{ url: string; body: Record<string, unknown> }> = []

    const prevBridge = (window as unknown as { __clinmeshAgent?: unknown }).__clinmeshAgent
    const mockBridge = {
      scopedSnapshot: vi.fn(() => [{ ref: '主诉', component: 'input', value: '反复头晕一周', label: '主诉' }]),
      getHumanEditedLabels: vi.fn(() => ['主诉']),
      drainHumanChanges: vi.fn(() => []),
      stage: vi.fn(async () => ({ applied: [], skippedHumanEdited: [] })),
      setConfirmPolicy: vi.fn(),
      act: vi.fn(async () => ({ result: { ok: true } })),
      undoAgent: vi.fn(async () => undefined),
    }
    ;(window as unknown as { __clinmeshAgent?: unknown }).__clinmeshAgent = mockBridge

    const nowIso = new Date().toISOString()
    const expiresIso = new Date(Date.now() + 300_000).toISOString()
    const parkedSessionDetail: AgentSessionDetail = {
      session: {
        sessionId: 'asess-4',
        conversationId: 4,
        kind: 'clinician-assistant',
        title: '病历代写与签署确认',
        scope: {
          workspaceId: 'workspace-demo',
          epoch: 'epoch-1',
          roleCode: 'outpatient-doctor',
          encounterId: 'enc-1',
          caseId: 'case-1',
          patientId: 'pat-1',
        },
        forkedFromSessionId: null,
        status: 'running',
        lastError: null,
        messageCount: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      messages: [
        {
          id: 'entry-1',
          entryId: 1,
          role: 'user',
          createdAt: nowIso,
          blocks: [{ type: 'text', text: '帮我代写门急诊病历并准备签署' }],
          stopReason: null,
          errorMessage: null,
          streaming: false,
        },
      ],
      canRetryLatest: false,
      latestContextCall: null,
      pendingApprovals: [
        {
          approvalId: 'appr-1',
          taskId: 1,
          callId: 'call-1',
          operationId: 'encounter.clinical-document.sign',
          toolName: 'encounter_clinical_document_sign',
          title: '签署门诊病历文书',
          summary: '将已预览的门诊病历文书正式签署并归档。',
          risk: 'high-risk-write',
          details: [
            { label: '主诉', value: '反复头晕一周', badge: '病历' },
            { label: '初步评估', value: '高血压伴头晕待查' },
          ],
          argumentsPreview: '{"encounterId":"enc-1"}',
          createdAt: nowIso,
          expiresAt: expiresIso,
        },
      ],
      pendingUiRequests: [
        {
          requestId: 'uibridge-1',
          taskId: 1,
          callId: 'call-2',
          action: 'scopedSnapshot',
          payloadJson: '{}',
          createdAt: nowIso,
          expiresAt: expiresIso,
        },
      ],
      devReflections: [
        {
          reflectionId: 'refl-1',
          source: 'watchdog',
          category: 'version-conflict',
          title: '工具连续出错（WORKFLOW_CONFLICT × 3）',
          symptom: '连续 3 次 409 版本冲突。',
          rootCause: '上游查询遗漏了版本号字段。',
          suggestedFix: '在 doctor_case_get 中透出 consultation.version。',
          affectedTools: ['encounter_consultation_ask'],
          telemetry: {
            turnToolCalls: 6,
            turnErrors: 3,
            turnApprovals: 0,
            turnDurationMs: 14_200,
            topErrorCode: 'WORKFLOW_CONFLICT',
          },
          status: 'pending',
          savedPath: null,
          createdAt: nowIso,
        },
      ],
      mutationVersion: 1,
    }

    useActiveEncounterStore.getState().setActiveEncounter({
      encounterId: 'enc-1',
      caseId: 'case-1',
      patientId: 'pat-1',
      patientName: '张琴',
    })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = init?.method ?? 'GET'
      if (url.pathname === '/api/agents/providers/catalog') return Response.json(sampleCatalogResponse)
      if (url.pathname === '/api/agents/sessions' && method === 'GET') {
        return Response.json({ sessions: [parkedSessionDetail.session] })
      }
      if (url.pathname === '/api/agents/sessions/asess-4' && method === 'GET') {
        return Response.json(parkedSessionDetail)
      }
      if (url.pathname === '/api/agents/sessions/asess-4/clinical-entities' || url.pathname === '/api/agents/clinical-entities') {
        return Response.json({ encounterId: 'enc-1', caseId: 'case-1', entities: [] })
      }
      if (url.pathname === '/api/agents/memory' && method === 'GET') {
        return Response.json({ items: [] })
      }
      if (url.pathname === '/api/agents/sessions/asess-4/ui-bridge/uibridge-1' && method === 'POST') {
        bridgeCalls.push({ url: url.pathname, body: JSON.parse(String(init?.body ?? '{}')) })
        return Response.json({ delivered: true })
      }
      if (url.pathname === '/api/agents/sessions/asess-4/approvals/appr-1' && method === 'POST') {
        approvalCalls.push({ url: url.pathname, body: JSON.parse(String(init?.body ?? '{}')) })
        return Response.json({ ...parkedSessionDetail, pendingApprovals: [] })
      }
      if (url.pathname === '/api/agents/sessions/asess-4/dev-reflections/refl-1' && method === 'POST') {
        const savedRefl = {
          ...parkedSessionDetail.devReflections![0]!,
          status: 'saved' as const,
          savedPath: '.dev-reflections/2026-11-28-version-conflict-refl-1.md',
        }
        return Response.json({
          reflection: savedRefl,
          savedPath: savedRefl.savedPath,
          detail: { ...parkedSessionDetail, devReflections: [savedRefl] },
        })
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`)
    }))

    try {
      renderWithRouter(
        <ClinicianAssistantSidebar
          locale="zh-CN"
          onCollapse={vi.fn()}
          onExpand={vi.fn()}
          open
          session={doctorSession}
        />,
      )

      // 1. Inline approval card renders with title & human-readable clinical details checklist
      expect(await screen.findByTestId('assistant-approval-card')).toBeTruthy()
      expect(screen.getByText('签署门诊病历文书')).toBeTruthy()
      expect(screen.getByTestId('assistant-approval-details').textContent).toContain('反复头晕一周')

      // 2. Parked UI-SDK bridge snapshot request executes automatically and posts back
      await waitFor(() => expect(bridgeCalls).toHaveLength(1))
      expect(mockBridge.scopedSnapshot).toHaveBeenCalledTimes(1)
      expect(bridgeCalls[0]?.body.ok).toBe(true)

      // 3. Clicking Approve submits { approved: true } to approval endpoint
      await user.click(screen.getByTestId('assistant-approval-approve'))
      await waitFor(() => expect(approvalCalls).toHaveLength(1))
      expect(approvalCalls[0]?.body).toEqual({ approved: true })

      // 4. Dev Reflection card renders telemetry & saves to .dev-reflections/ on click
      expect(await screen.findByTestId('assistant-dev-reflection-card')).toBeTruthy()
      await user.click(screen.getByTestId('assistant-dev-reflection-save'))
      expect((await screen.findByTestId('assistant-dev-reflection-saved-path')).textContent).toContain('.dev-reflections/')
    } finally {
      ;(window as unknown as { __clinmeshAgent?: unknown }).__clinmeshAgent = prevBridge
    }
  })

  it('allows default-allow tab navigation between consultation and record, drives Agent Presence visual effects, and renders capabilities manifest', async () => {
    const user = userEvent.setup()
    useAgentPresenceStore.getState().clearPresence()

    function DemoWorkspaceWithPresence() {
      const [tab, setTab] = useState('consultation')
      return (
        <main>
          <AgentPresenceOverlay locale="zh-CN" />
          <WorkspaceTabs
            id="demo-doctor-tabs"
            items={[
              { value: 'consultation', label: '问诊记录' },
              { value: 'record', label: '病历记录' },
              { value: 'diagnosis', label: '诊断' },
              { value: 'prescription', label: '处方' },
            ]}
            locale="zh-CN"
            onValueChange={setTab}
            value={tab}
          />
          <div data-testid="active-tab-value">{tab}</div>
        </main>
      )
    }

    const manifest = buildRoleAgentCapabilitiesManifest('outpatient-doctor')
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = init?.method ?? 'GET'
      if (url.pathname === '/api/agents/capabilities' && method === 'GET') {
        return Response.json(manifest)
      }
      if (url.pathname === '/api/agents/providers/catalog') return Response.json(sampleCatalogResponse)
      if (url.pathname === '/api/agents/sessions' && method === 'GET') return Response.json({ sessions: [] })
      if (url.pathname === '/api/agents/clinical-entities') {
        return Response.json({ encounterId: 'enc-1', caseId: 'case-1', entities: [] })
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`)
    }))

    renderWithRouter(
      <>
        <DemoWorkspaceWithPresence />
        <ClinicianAssistantSidebar
          locale="zh-CN"
          onCollapse={vi.fn()}
          onExpand={vi.fn()}
          open
          session={doctorSession}
        />
      </>,
    )

    expect((await screen.findByTestId('active-tab-value')).textContent).toBe('consultation')

    // 1. Default-allow navigation via bridge.navigate('病历栏') switches seamlessly from consultation -> record
    const navRes = await clinmeshUiAgentBridge.navigate('病历栏')
    expect(navRes.ok).toBe(true)
    expect(navRes.matchedValue).toBe('record')
    await waitFor(() => expect(screen.getByTestId('active-tab-value').textContent).toBe('record'))

    // 2. LLM habit: calling act([{ ref: '患者对话栏', action: 'press' }]) auto-translates to Tabs.setValue -> consultation
    const actRes = await clinmeshUiAgentBridge.act({
      steps: [{ ref: '患者对话栏', action: 'press' }],
    })
    expect(actRes.result.ok).toBe(true)
    await waitFor(() => expect(screen.getByTestId('active-tab-value').textContent).toBe('consultation'))

    // 3. Real Agent Presence events activate Active Border, Virtual Cursor, Highlight, Scan, and HUD (with WCAG Pause toggle)
    useAgentPresenceStore.getState().beginUiAction({
      category: 'navigate',
      headline: '正在切换至「病历记录」',
      badge: '切换 · 病历记录',
      targetRect: { top: 80, left: 140, width: 96, height: 32 },
      triggerClickRipple: true,
      scan: true,
    })

    expect(await screen.findByTestId('agent-presence-hud')).toBeTruthy()
    expect(screen.queryByTestId('agent-presence-motion-toggle')).toBeNull()
    expect(screen.getByTestId('agent-presence-border').getAttribute('data-active')).toBe('true')
    expect(screen.getByTestId('agent-presence-cursor').getAttribute('data-visible')).toBe('true')
    expect(screen.getByTestId('agent-presence-highlight').getAttribute('data-visible')).toBe('true')
    expect(screen.getByTestId('agent-presence-scan').getAttribute('data-scanning')).toBe('true')
    expect(screen.getByTestId('agent-presence-root').hasAttribute('data-agent-hidden')).toBe(true)

    // Settings-controlled FX pause hides visual overlays without cluttering the live HUD
    useAgentPresenceStore.getState().setEffectsPaused(true)
    await waitFor(() => expect(screen.getByTestId('agent-presence-border').getAttribute('data-active')).toBe('false'))
    expect(screen.getByTestId('agent-presence-cursor').getAttribute('data-visible')).toBe('false')
    useAgentPresenceStore.getState().setEffectsPaused(false)
    await waitFor(() => expect(screen.getByTestId('agent-presence-border').getAttribute('data-active')).toBe('true'))

    // Finishing the UI action when session is idle auto-closes Presence mode completely!
    useAgentPresenceStore.getState().finishUiAction(0)
    await waitFor(() => expect(screen.queryByTestId('agent-presence-hud')).toBeNull())
    expect(screen.getByTestId('agent-presence-border').getAttribute('data-active')).toBe('false')
    expect(useAgentPresenceStore.getState().active).toBe(false)

    // 4. Capabilities & Blacklist popover renders live manifest from /api/agents/capabilities
    await user.click(screen.getByTestId('assistant-capabilities-trigger'))
    expect(await screen.findByTestId('assistant-capabilities-popover')).toBeTruthy()
    expect(await screen.findByText('黑名单制 · 默认放行')).toBeTruthy()
    expect(screen.getByText('切换工作区栏位与界面导航')).toBeTruthy()
  })

  it('forwards assistant LLM runtime headers on resolveAgentApproval and submitAgentUiBridgeResult wake endpoints', async () => {
    writeLlmSettings({
      ...DEFAULT_LLM_SETTINGS,
      mockMode: false,
      provider: 'openai-compatible',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'sk-wake-forward-test-1234',
      assistant: {
        ...DEFAULT_LLM_SETTINGS.assistant,
        modelId: 'gpt-4.1-mini',
        localProviderId: '',
        reasoningEffort: 'medium',
        thinkingMode: 'auto',
      },
    })

    const capturedHeaders: Array<{ url: string; headers: Headers }> = []
    const minimalDetail: AgentSessionDetail = {
      session: {
        sessionId: 'asess-wake-1',
        conversationId: 9,
        kind: 'clinician-assistant',
        title: '审批恢复会话',
        scope: {
          workspaceId: 'workspace-demo',
          epoch: 'epoch-1',
          roleCode: 'outpatient-doctor',
          encounterId: 'enc-1',
          caseId: 'case-1',
          patientId: 'pat-1',
        },
        forkedFromSessionId: null,
        customInstructions: null,
        autoCompact: true,
        status: 'idle',
        lastError: null,
        messageCount: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      messages: [],
      canRetryLatest: false,
      latestContextCall: null,
      queuedInputs: [],
      compactionState: { active: false },
    }

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      capturedHeaders.push({ url, headers: new Headers(init?.headers) })
      if (url.includes('/approvals/')) {
        return new Response(JSON.stringify(minimalDetail), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ delivered: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }))

    await resolveAgentApproval('asess-wake-1', 'appr-1', { approved: true })
    await submitAgentUiBridgeResult('asess-wake-1', 'req-1', { ok: true, resultJson: '{}' })

    expect(capturedHeaders).toHaveLength(2)
    for (const entry of capturedHeaders) {
      expect(entry.headers.get(LLM_RUNTIME_HEADERS.mode)).toBe('live')
      expect(entry.headers.get(LLM_RUNTIME_HEADERS.provider)).toBe('openai-compatible')
      expect(entry.headers.get(LLM_RUNTIME_HEADERS.modelId)).toBe('gpt-4.1-mini')
      expect(entry.headers.get(LLM_RUNTIME_HEADERS.apiKey)).toBe('sk-wake-forward-test-1234')
      expect(entry.headers.get(LLM_RUNTIME_HEADERS.reasoningEffort)).toBe('medium')
    }
  })

  it('clears hasAgentUiEdits undo banner and data-agent-draft markers when assistant scope resets on encounter or epoch switch', async () => {
    const prevBridge = (window as unknown as { __clinmeshAgent?: unknown }).__clinmeshAgent
    const draftEl = document.createElement('input')
    draftEl.setAttribute('aria-label', '现病史')
    document.body.appendChild(draftEl)

    const mockBridge = {
      scopedSnapshot: vi.fn(() => []),
      getHumanEditedLabels: vi.fn(() => []),
      drainHumanChanges: vi.fn(() => []),
      findTargetElement: vi.fn(() => draftEl),
      stage: vi.fn(async () => ({
        applied: [{ ref: '现病史', key: 'value', before: '', value: '助手起草内容' }],
        skippedHumanEdited: [],
      })),
      setConfirmPolicy: vi.fn(),
      act: vi.fn(async () => ({ result: { ok: true } })),
      undoAgent: vi.fn(async () => undefined),
    }
    ;(window as unknown as { __clinmeshAgent?: unknown }).__clinmeshAgent = mockBridge

    const nowIso = new Date().toISOString()
    const expiresIso = new Date(Date.now() + 300_000).toISOString()
    const stagedSessionDetail: AgentSessionDetail = {
      session: {
        sessionId: 'asess-stage-reset',
        conversationId: 12,
        kind: 'clinician-assistant',
        title: '病历预填作用域复位测试',
        scope: {
          workspaceId: 'workspace-demo',
          epoch: 'epoch-1',
          roleCode: 'outpatient-doctor',
          encounterId: 'enc-1',
          caseId: 'case-1',
          patientId: 'pat-1',
        },
        forkedFromSessionId: null,
        status: 'running',
        lastError: null,
        messageCount: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      messages: [],
      canRetryLatest: false,
      latestContextCall: null,
      pendingUiRequests: [
        {
          requestId: 'uibridge-stage-1',
          taskId: 1,
          callId: 'call-stage-1',
          action: 'stage',
          payloadJson: JSON.stringify({
            changes: [{ ref: '现病史', value: '助手起草内容' }],
          }),
          createdAt: nowIso,
          expiresAt: expiresIso,
        },
      ],
      mutationVersion: 1,
    }

    useActiveEncounterStore.getState().setActiveEncounter({
      encounterId: 'enc-1',
      caseId: 'case-1',
      patientId: 'pat-1',
      patientName: '陈志远',
    })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = init?.method ?? 'GET'
      if (url.pathname === '/api/agents/providers/catalog') return Response.json(sampleCatalogResponse)
      if (url.pathname === '/api/agents/sessions' && method === 'GET') {
        const enc = url.searchParams.get('encounterId')
        return Response.json({ sessions: enc === 'enc-1' ? [stagedSessionDetail.session] : [] })
      }
      if (url.pathname === '/api/agents/sessions/asess-stage-reset' && method === 'GET') {
        return Response.json(stagedSessionDetail)
      }
      if (url.pathname.includes('/clinical-entities')) {
        return Response.json({ encounterId: 'enc-1', caseId: 'case-1', entities: [] })
      }
      if (url.pathname === '/api/agents/memory' && method === 'GET') {
        return Response.json({ items: [] })
      }
      if (url.pathname === '/api/agents/sessions/asess-stage-reset/ui-bridge/uibridge-stage-1' && method === 'POST') {
        return Response.json({ delivered: true })
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`)
    }))

    let updateSession!: (next: SessionContext) => void
    let resolveDeferredStage: ((value: { applied: Array<{ ref: string; key: string; before: string; value: string }>; skippedHumanEdited: never[] }) => void) | null = null

    function SidebarSessionHarness() {
      const [currentSession, setCurrentSession] = useState(doctorSession)
      updateSession = setCurrentSession
      return (
        <ClinicianAssistantSidebar
          locale="zh-CN"
          onCollapse={vi.fn()}
          onExpand={vi.fn()}
          open
          session={currentSession}
        />
      )
    }

    try {
      renderWithRouter(<SidebarSessionHarness />)

      expect(await screen.findByTestId('assistant-ui-undo-bar')).toBeTruthy()
      expect(draftEl.getAttribute('data-agent-draft')).toBe('true')

      // 1. Switch to another encounter -> undo banner and draft marks must reset cleanly.
      act(() => {
        useActiveEncounterStore.getState().setActiveEncounter({
          encounterId: 'enc-2',
          caseId: 'case-2',
          patientId: 'pat-2',
          patientName: '王淑芬',
        })
      })

      await waitFor(() => expect(screen.queryByTestId('assistant-ui-undo-bar')).toBeNull())
      expect(draftEl.hasAttribute('data-agent-draft')).toBe(false)

      // 2. Load a staged session in epoch-2, then advance to epoch-3 -> undo banner and draft marks must reset.
      const epochStageDetail: AgentSessionDetail = {
        ...stagedSessionDetail,
        session: {
          ...stagedSessionDetail.session,
          sessionId: 'asess-stage-epoch',
          scope: {
            ...stagedSessionDetail.session.scope,
            epoch: 'epoch-2',
            encounterId: 'enc-2',
            caseId: 'case-2',
            patientId: 'pat-2',
          },
        },
        pendingUiRequests: [
          {
            requestId: 'uibridge-stage-epoch-2',
            taskId: 2,
            callId: 'call-stage-2',
            action: 'stage',
            payloadJson: JSON.stringify({
              changes: [{ ref: '现病史', value: 'epoch-2 预填内容' }],
            }),
            createdAt: nowIso,
            expiresAt: expiresIso,
          },
        ],
      }

      const lateStageDetail: AgentSessionDetail = {
        ...stagedSessionDetail,
        session: {
          ...stagedSessionDetail.session,
          sessionId: 'asess-stage-late',
          scope: {
            ...stagedSessionDetail.session.scope,
            epoch: 'epoch-3',
            encounterId: 'enc-2',
            caseId: 'case-2',
            patientId: 'pat-2',
          },
        },
        pendingUiRequests: [
          {
            requestId: 'uibridge-stage-late',
            taskId: 3,
            callId: 'call-stage-3',
            action: 'stage',
            payloadJson: JSON.stringify({
              changes: [{ ref: '现病史', value: '晚到预填内容' }],
            }),
            createdAt: nowIso,
            expiresAt: expiresIso,
          },
        ],
      }

      let currentFetchPhase: 'epoch2' | 'late' | 'empty' = 'epoch2'
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), 'http://localhost')
        const method = init?.method ?? 'GET'
        if (url.pathname === '/api/agents/providers/catalog') return Response.json(sampleCatalogResponse)
        if (url.pathname === '/api/agents/sessions' && method === 'GET') {
          if (currentFetchPhase === 'empty') return Response.json({ sessions: [] })
          return Response.json({
            sessions: [currentFetchPhase === 'epoch2' ? epochStageDetail.session : lateStageDetail.session],
          })
        }
        if (url.pathname === '/api/agents/sessions/asess-stage-epoch' && method === 'GET') {
          return Response.json(epochStageDetail)
        }
        if (url.pathname === '/api/agents/sessions/asess-stage-late' && method === 'GET') {
          return Response.json(lateStageDetail)
        }
        if (url.pathname.includes('/clinical-entities')) {
          return Response.json({ encounterId: 'enc-2', caseId: 'case-2', entities: [] })
        }
        if (url.pathname === '/api/agents/memory' && method === 'GET') {
          return Response.json({ items: [] })
        }
        if (url.pathname.includes('/ui-bridge/') && method === 'POST') {
          return Response.json({ delivered: true })
        }
        throw new Error(`Unexpected fetch: ${method} ${url.pathname}`)
      }))

      act(() => {
        updateSession({
          ...doctorSession,
          actor: { ...doctorSession.actor, epoch: 'epoch-2' },
        })
      })

      expect(await screen.findByTestId('assistant-ui-undo-bar')).toBeTruthy()
      expect(draftEl.getAttribute('data-agent-draft')).toBe('true')

      // Advance epoch in place (e.g. Preview demo reset) -> undo banner and draft marks must reset.
      currentFetchPhase = 'late'
      mockBridge.stage.mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveDeferredStage = resolve
        }),
      )
      act(() => {
        updateSession({
          ...doctorSession,
          actor: { ...doctorSession.actor, epoch: 'epoch-3' },
        })
      })

      await waitFor(() => expect(screen.queryByTestId('assistant-ui-undo-bar')).toBeNull())
      expect(draftEl.hasAttribute('data-agent-draft')).toBe(false)

      // 3. While lateStageDetail's stage() is in flight, switch epoch again -> stale resolution must NOT re-set banner or draft attr.
      await waitFor(() => expect(resolveDeferredStage).not.toBeNull())
      currentFetchPhase = 'empty'
      act(() => {
        updateSession({
          ...doctorSession,
          actor: { ...doctorSession.actor, epoch: 'epoch-4' },
        })
      })
      await act(async () => {
        resolveDeferredStage!({
          applied: [{ ref: '现病史', key: 'value', before: '', value: '晚到预填内容' }],
          skippedHumanEdited: [],
        })
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(screen.queryByTestId('assistant-ui-undo-bar')).toBeNull()
      expect(draftEl.hasAttribute('data-agent-draft')).toBe(false)
    } finally {
      draftEl.remove()
      ;(window as unknown as { __clinmeshAgent?: unknown }).__clinmeshAgent = prevBridge
    }
  })

  it('renders outpatient dual-tab right sidebar (智能建议 | AI 助手), syncs header badge counts, and approves high-risk cards directly in Smart Suggestions', async () => {
    const user = userEvent.setup()
    const nowIso = new Date().toISOString()
    const resolvedApprovals: Array<{ approvalId: string; approved: boolean }> = []

    const sessionWithSuggestions: AgentSessionDetail = {
      session: {
        sessionId: 'asess-sug-1',
        conversationId: 21,
        kind: 'clinician-assistant',
        title: '门诊智能建议测试',
        scope: {
          workspaceId: 'workspace-demo',
          epoch: 'epoch-1',
          roleCode: 'outpatient-doctor',
          encounterId: 'enc-sug-1',
          caseId: 'case-sug-1',
          patientId: 'pat-sug-1',
        },
        forkedFromSessionId: null,
        status: 'idle',
        lastError: null,
        messageCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      messages: [],
      canRetryLatest: false,
      pendingApprovals: [
        {
          approvalId: 'appr-sug-1',
          taskId: 21,
          callId: 'tc-sign-1',
          operationId: 'encounter.clinical-document.sign',
          toolName: 'encounter_clinical_document_sign',
          title: '正式签署门急诊结构化病历',
          summary: '准备正式签署门诊病历',
          risk: 'high-risk-write',
          details: [{ label: '主诉', value: '发热咳嗽3天' }],
          argumentsPreview: '{}',
          createdAt: nowIso,
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        },
      ],
      clinicalSuggestions: [
        {
          id: 'sug-dx-cap',
          domain: 'diagnosis',
          source: 'agent',
          sourceLabel: 'AI 助手',
          title: '社区获得性肺炎',
          status: 'pending',
          catalogItemId: 'dx-cap',
          code: 'J18.900',
          display: '社区获得性肺炎',
          role: 'primary',
          verificationStatus: 'provisional',
          rationale: '发热咳嗽伴肺部感染表现',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
    }

    useActiveEncounterStore.getState().setActiveEncounter({
      encounterId: 'enc-sug-1',
      caseId: 'case-sug-1',
      patientId: 'pat-sug-1',
      patientName: '张琴',
      targetKind: 'outpatient',
    })

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = init?.method ?? 'GET'
      if (url.pathname === '/api/agents/providers/catalog') return Response.json(sampleCatalogResponse)
      if (url.pathname === '/api/agents/sessions' && method === 'GET') {
        return Response.json({ sessions: [sessionWithSuggestions.session] })
      }
      if (url.pathname === '/api/agents/sessions/asess-sug-1' && method === 'GET') {
        return Response.json(sessionWithSuggestions)
      }
      if (url.pathname.includes('/clinical-entities')) {
        return Response.json({ encounterId: 'enc-sug-1', caseId: 'case-sug-1', entities: [] })
      }
      if (url.pathname === '/api/agents/memory' && method === 'GET') {
        return Response.json({ items: [] })
      }
      if (url.pathname.includes('/disease-packs')) {
        return Response.json({ packs: [], preloads: [] })
      }
      if (url.pathname.includes('/clinical-scores')) {
        return Response.json({ scores: [] })
      }
      if (url.pathname.includes('/clinical-prompts')) {
        return Response.json({ cards: [] })
      }
      if (url.pathname.includes('/guideline-topics')) {
        return Response.json({ items: [] })
      }
      if (url.pathname === '/api/agents/sessions/asess-sug-1/approvals/appr-sug-1' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { approved: boolean }
        resolvedApprovals.push({ approvalId: 'appr-sug-1', approved: body.approved })
        return Response.json({
          ...sessionWithSuggestions,
          pendingApprovals: [],
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-sug-1/suggestions/sug-dx-cap/resolve' && method === 'POST') {
        return Response.json({
          suggestion: { ...sessionWithSuggestions.clinicalSuggestions![0]!, status: 'accepted' },
          detail: {
            ...sessionWithSuggestions,
            clinicalSuggestions: [{ ...sessionWithSuggestions.clinicalSuggestions![0]!, status: 'accepted' }],
          },
        })
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`)
    }))

    renderWithRouter(
      <ClinicianAssistantSidebar
        locale="zh-CN"
        onCollapse={vi.fn()}
        onExpand={vi.fn()}
        open
        session={doctorSession}
      />,
    )

    // Outpatient doctor sees dual segmented tabs and auto-lands on 智能建议 when server suggestions exist with 0 messages
    expect(await screen.findByTestId('assistant-right-tabs')).toBeTruthy()
    expect(await screen.findByTestId('clinical-suggestions-pane')).toBeTruthy()
    expect(screen.getByTestId('clinical-overview-section')).toBeTruthy()
    expect(screen.getByTestId('suggestions-action-dock')).toBeTruthy()
    // Draft groups default to collapsed; expand diagnosis group to inspect the suggestion card
    expect(screen.getByTestId('draft-group-diagnosis').getAttribute('data-group-open')).toBe('false')
    await user.click(screen.getByTestId('draft-group-toggle-diagnosis'))
    expect(await screen.findByTestId('clinical-suggestion-card-sug-dx-cap')).toBeTruthy()
    expect(screen.getByTestId('assistant-tab-suggestions-count').textContent).toBe('1')

    // Bridge headerStatus syncs live counts for top-bar trigger badge
    await waitFor(() => {
      expect(useClinicalSuggestionsBridgeStore.getState().headerStatus).toEqual({
        pendingSuggestionCount: 1,
        pendingApprovalCount: 1,
      })
    })

    // High-risk approval card renders directly inside Smart Suggestions tab and can be approved without leaving the tab
    const suggestionsPane = screen.getByTestId('clinical-suggestions-pane')
    const approvalsStack = screen.getByTestId('suggestions-approvals-stack')
    expect(approvalsStack.textContent).toContain('正式签署门急诊结构化病历')
    await user.click(screen.getAllByTestId('assistant-approval-approve')[0]!)
    await waitFor(() => {
      expect(resolvedApprovals).toEqual([{ approvalId: 'appr-sug-1', approved: true }])
    })
    expect(suggestionsPane).toBeTruthy()

    // Switching to AI 助手 and back to 智能建议 keeps preference persisted
    await user.click(screen.getByTestId('assistant-tab-chat'))
    await waitFor(() => {
      expect(screen.queryByTestId('clinical-suggestions-pane')).toBeNull()
    })
    await user.click(screen.getByTestId('assistant-tab-suggestions'))
    expect(await screen.findByTestId('clinical-suggestions-pane')).toBeTruthy()
    expect(useSpaceNavigationStore.getState().rightSidebarTab).toBe('suggestions')
  })

  it('does not auto-reopen the evidence guideline drawer after closing and reopening the right sidebar from Smart Suggestions', async () => {
    const user = userEvent.setup()
    const nowIso = new Date().toISOString()

    const sessionDetail: AgentSessionDetail = {
      session: {
        sessionId: 'asess-guide-1',
        conversationId: 22,
        kind: 'clinician-assistant',
        title: '指南抽屉生命周期回归',
        scope: {
          workspaceId: 'workspace-demo',
          epoch: 'epoch-1',
          roleCode: 'outpatient-doctor',
          encounterId: 'enc-guide-1',
          caseId: 'case-guide-1',
          patientId: 'pat-guide-1',
        },
        forkedFromSessionId: null,
        status: 'idle',
        lastError: null,
        messageCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      messages: [],
      canRetryLatest: false,
      clinicalSuggestions: [],
    }

    useActiveEncounterStore.getState().setActiveEncounter({
      encounterId: 'enc-guide-1',
      caseId: 'case-guide-1',
      patientId: 'pat-guide-1',
      patientName: '张琴',
      targetKind: 'outpatient',
    })
    useSpaceNavigationStore.getState().setRightSidebarTab('suggestions')

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = init?.method ?? 'GET'
      if (url.pathname === '/api/agents/providers/catalog') return Response.json(sampleCatalogResponse)
      if (url.pathname === '/api/agents/sessions' && method === 'GET') {
        return Response.json({ sessions: [sessionDetail.session] })
      }
      if (url.pathname === '/api/agents/sessions/asess-guide-1' && method === 'GET') {
        return Response.json(sessionDetail)
      }
      if (url.pathname.includes('/clinical-entities')) {
        return Response.json({ encounterId: 'enc-guide-1', caseId: 'case-guide-1', entities: [] })
      }
      if (url.pathname === '/api/agents/memory' && method === 'GET') {
        return Response.json({ items: [] })
      }
      if (url.pathname.includes('/disease-packs')) {
        return Response.json({
          evaluatedAt: nowIso,
          packs: [{
            activationReason: 'trigger-matched',
            activationStatus: 'active',
            allowedTools: [],
            currentStageId: 'stage-initial',
            forbiddenActions: [],
            localizations: {},
            manualOverride: null,
            manualOverrideVersion: 0,
            matchedInapplicableIds: [],
            matchedInapplicables: [],
            matchedTriggerIds: ['trig-1'],
            matchedTriggers: [],
            packId: 'pack-chest-pain',
            packType: 'full',
            readinessTasks: [],
            recognitionCard: null,
            specialty: 'cardiology',
            stages: [{
              active: true,
              id: 'stage-initial',
              matchedFactIds: [],
              order: 0,
              orderSetIds: [],
              questionnaireItemCodes: [],
              taskIds: [],
              titleZh: '急诊分诊阶段',
              topicIds: ['topic-htn'],
            }],
            status: 'active',
            titleEn: 'Acute Chest Pain Pack',
            titleZh: '急性胸痛专病包',
            version: '1.0.0',
          }],
          preloads: [],
          subjectId: 'case-guide-1',
          subjectKind: 'outpatient',
        })
      }
      if (url.pathname.includes('/clinical-scores')) {
        return Response.json({ scores: [] })
      }
      if (url.pathname.includes('/clinical-prompts')) {
        return Response.json({ cards: [] })
      }
      if (url.pathname.includes('/guideline-topics')) {
        return Response.json({
          encounterId: 'enc-guide-1',
          evaluatedAt: nowIso,
          items: [{
            degradedReason: null,
            guidelines: [{
              documentType: 'guideline',
              id: 'src-1',
              locator: 'p.14',
              publisher: '中华医学会心血管病学分会',
              scope: '成人急性胸痛急诊评估',
              sourceHash: 'b'.repeat(64),
              text: '急性胸痛患者应在首诊 10 分钟内完成 12 导联心电图及高敏肌钙蛋白检测。',
              title: '中国急性胸痛诊治指南（2024）',
              url: 'https://example.org/guidelines/chest-pain-2024',
              version: '2024',
            }],
            limitations: ['仅供临床参考，最终诊疗决定由执业医师作出。'],
            missingPatientInputs: [],
            missingSources: [],
            navigation: '先评估高危特征再完成必查项目',
            patientIndicators: [],
            population: 'adult',
            status: 'available',
            topic: {
              fingerprint: 'a'.repeat(64),
              id: 'topic-htn',
              specialty: 'cardiology',
              titleEn: 'Acute Chest Pain Workup',
              titleZh: '急性胸痛急查路径',
              version: '1.0.0',
            },
          }],
        })
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`)
    }))

    function SidebarToggleHarness() {
      const [open, setOpen] = useState(true)
      return (
        <>
          <button
            data-testid="toggle-sidebar-btn"
            onClick={() => setOpen(v => !v)}
            type="button"
          >
            toggle
          </button>
          <ClinicianAssistantSidebar
            locale="zh-CN"
            onCollapse={() => setOpen(false)}
            onExpand={() => setOpen(true)}
            open={open}
            session={doctorSession}
          />
        </>
      )
    }

    renderWithRouter(<SidebarToggleHarness />)

    const suggestionsPane = await screen.findByTestId('clinical-suggestions-pane')
    const sharedSpecialtyDock = await screen.findByTestId('assistant-specialty-dock')
    expect(within(suggestionsPane).queryByRole('button', { name: '指南原文' })).toBeNull()
    const guideBtn = await within(sharedSpecialtyDock).findByRole('button', { name: '指南原文' })
    await user.click(guideBtn)
    expect(await screen.findByTestId('assistant-guideline-drawer')).toBeTruthy()

    // Dismiss the guideline drawer, then collapse and reopen the right sidebar -> drawer must NOT auto-open
    await user.keyboard('{Escape}')
    await waitFor(() => {
      expect(screen.queryByTestId('assistant-guideline-drawer')).toBeNull()
    })

    await user.click(screen.getByRole('button', { name: '收起临床助手' }))
    await waitFor(() => {
      expect(screen.queryByTestId('clinical-suggestions-pane')).toBeNull()
      expect(screen.queryByTestId('assistant-guideline-drawer')).toBeNull()
    })

    await user.click(screen.getByTestId('toggle-sidebar-btn'))
    const reopenedDock = await screen.findByTestId('assistant-specialty-dock')
    expect(await screen.findByTestId('clinical-suggestions-pane')).toBeTruthy()
    expect(screen.queryByTestId('assistant-guideline-drawer')).toBeNull()

    // Clicking "指南原文" again opens the drawer cleanly on demand
    await user.click(await within(reopenedDock).findByRole('button', { name: '指南原文' }))
    expect(await screen.findByTestId('assistant-guideline-drawer')).toBeTruthy()

    // Even if the sidebar is collapsed programmatically while the drawer is open, reopening stays clean
    fireEvent.click(screen.getByTestId('toggle-sidebar-btn'))
    await waitFor(() => {
      expect(screen.queryByTestId('clinical-suggestions-pane')).toBeNull()
      expect(screen.queryByTestId('assistant-guideline-drawer')).toBeNull()
    })
    await user.click(screen.getByTestId('toggle-sidebar-btn'))
    expect(await screen.findByTestId('clinical-suggestions-pane')).toBeTruthy()
    expect(screen.queryByTestId('assistant-guideline-drawer')).toBeNull()
  })

  it('Plan C: shares one AssistantSpecialtyDock across tabs, renders paused bar only when OFF, and gates auto-staging behind the master switch', async () => {
    const user = userEvent.setup()
    useSpaceNavigationStore.getState().setRightSidebarTab('suggestions')
    useActiveEncounterStore.getState().setActiveEncounter({
      caseId: 'case-plan-c',
      encounterId: 'enc-plan-c',
      patientId: 'pat-plan-c',
      patientName: '陈志远',
      targetKind: 'outpatient',
      canWrite: true,
    })

    const sessionId = 'asess-plan-c'
    const nowIso = '2026-08-24T09:10:00.000Z'
    const pendingDxSuggestion = {
      id: 'sug-dx-plan-c',
      domain: 'diagnosis' as const,
      source: 'agent' as const,
      sourceLabel: 'AI 助手',
      title: '急性冠脉综合征',
      status: 'pending' as const,
      catalogItemId: 'dx-acs',
      code: 'I24.901',
      display: '急性冠脉综合征',
      role: 'primary' as const,
      verificationStatus: 'provisional' as const,
      rationale: '典型胸骨后闷痛伴出汗',
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    const detailPayload: AgentSessionDetail = {
      session: {
        sessionId,
        conversationId: 301,
        kind: 'clinician-assistant',
        title: '陈志远 · 门诊伴随记录',
        status: 'idle',
        messageCount: 0,
        lastError: null,
        forkedFromSessionId: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        scope: {
          workspaceId: doctorSession.actor.workspaceId,
          epoch: doctorSession.actor.epoch,
          roleCode: 'outpatient-doctor',
          encounterId: 'enc-plan-c',
          caseId: 'case-plan-c',
          patientId: 'pat-plan-c',
        },
      },
      messages: [],
      canRetryLatest: false,
      latestContextCall: null,
      pendingApprovals: [],
      pendingUiRequests: [],
      clinicalSuggestions: [pendingDxSuggestion],
      mutationVersion: 1,
    }
    let resolvedAcceptCalls = 0

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.pathname === '/api/agents/providers/catalog') {
        return Response.json(sampleCatalogResponse)
      }
      if (url.pathname === '/api/agents/capabilities') {
        return Response.json(buildRoleAgentCapabilitiesManifest('outpatient-doctor'))
      }
      if (url.pathname === '/api/agents/sessions' && method === 'GET') {
        return Response.json({ sessions: [detailPayload.session] })
      }
      if (url.pathname === `/api/agents/sessions/${sessionId}` && method === 'GET') {
        return Response.json(detailPayload)
      }
      if (url.pathname === `/api/agents/sessions/${sessionId}/suggestions/sug-dx-plan-c/resolve` && method === 'POST') {
        resolvedAcceptCalls += 1
        return Response.json({
          suggestion: { ...pendingDxSuggestion, status: 'accepted' },
          detail: {
            ...detailPayload,
            clinicalSuggestions: [{ ...pendingDxSuggestion, status: 'accepted' }],
          },
        })
      }
      if (url.pathname.includes('/clinical-entities')) {
        return Response.json({ encounterId: 'enc-plan-c', caseId: 'case-plan-c', entities: [] })
      }
      if (url.pathname === '/api/agents/memory') {
        return Response.json({ items: [] })
      }
      if (url.pathname.includes('/disease-packs')) {
        return Response.json({ packs: [], preloads: [] })
      }
      if (url.pathname.includes('/clinical-prompts')) {
        return Response.json({ cards: [] })
      }
      if (url.pathname.includes('/clinical-scores')) {
        return Response.json({ scores: [] })
      }
      if (url.pathname.includes('/guideline-topics')) {
        return Response.json({ encounterId: 'enc-plan-c', evaluatedAt: nowIso, items: [] })
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`)
    }))

    const queryClient = createTestQueryClient()
    queryClient.setQueryData(
      doctorCaseDetailQueryKey(doctorSession.actor, 'case-plan-c'),
      {
        caseId: 'case-plan-c',
        status: 'in-progress',
        patient: {
          id: 'pat-plan-c',
          name: '陈志远',
          gender: 'male',
          birthDate: '1959-09-15',
        },
        encounter: { id: 'enc-plan-c', status: 'in-progress', version: '1' },
      },
    )

    const rootRoute = createRootRoute()
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: '/',
      component: () => (
        <ClinicianAssistantSidebar
          locale="zh-CN"
          onCollapse={() => {}}
          onExpand={() => {}}
          open
          session={doctorSession}
        />
      ),
    })
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ['/'] }),
    })

    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    )

    // 1. Standard mode starts with master auto-suggestion switch OFF -> suggestion loads as pending, paused bar is visible, and auto-staging is blocked
    expect(await screen.findByTestId('clinical-suggestions-pane')).toBeTruthy()
    expect(await screen.findByTestId('assistant-tab-suggestions-count')).toBeTruthy()
    expect(await screen.findByTestId('assistant-ambient-paused-bar')).toBeTruthy()
    expect(screen.getAllByTestId('assistant-specialty-dock')).toHaveLength(1)
    expect(screen.queryByTestId('assistant-ambient-bar')).toBeNull()
    expect(useClinicalSuggestionsBridgeStore.getState().pendingApplyQueue).toHaveLength(0)
    expect(resolvedAcceptCalls).toBe(0)

    // 2. Switching to AI 助手 tab keeps the single shared specialty dock and paused bar visible
    await user.click(screen.getByTestId('assistant-tab-chat'))
    expect(screen.getAllByTestId('assistant-specialty-dock')).toHaveLength(1)
    expect(screen.getByTestId('assistant-ambient-paused-bar')).toBeTruthy()
    await user.click(screen.getByTestId('assistant-tab-suggestions'))

    // 3. Clicking 「开启」 resumes the master switch -> paused bar disappears and pending safe suggestions auto-stage
    await user.click(screen.getByTestId('assistant-ambient-resume'))
    await waitFor(() => {
      expect(screen.queryByTestId('assistant-ambient-paused-bar')).toBeNull()
      expect(useConsultationAmbientStore.getState().ambientOverride).toBe(true)
      expect(useClinicalSuggestionsBridgeStore.getState().pendingApplyQueue).toHaveLength(1)
    })
    expect(useClinicalSuggestionsBridgeStore.getState().pendingApplyQueue[0]?.suggestion.id).toBe('sug-dx-plan-c')
    await waitFor(() => expect(resolvedAcceptCalls).toBe(1))
  })
})
