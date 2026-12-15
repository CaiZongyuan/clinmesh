// @vitest-environment jsdom
import type {
  AgentSessionDetail,
  AgentSessionSummary,
  ListAgentSessionsResponse,
} from '@clinmesh/contracts/agent-sessions'
import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { createRef, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DevReflectionsSettingsPage } from '../settings/dev-reflections-settings-page.tsx'
import {
  agentQueryKeys,
  type AgentActorScope,
} from './agent-query-keys.ts'
import {
  composeOutgoingAgentMessage,
  useClinicianChatController,
  type UseClinicianChatControllerOptions,
} from './use-clinician-chat-controller.ts'

const ACTOR_SCOPE: AgentActorScope = {
  workspaceId: 'workspace-demo',
  epoch: 'epoch-1',
  roleCode: 'outpatient-doctor',
}

const SESSION_CONTEXT = {
  actor: {
    actorId: 'actor-doc-1',
    userId: 'user-doc-1',
    email: 'doctor@demo.clinmesh.local',
    name: '王医生',
    roleCode: 'outpatient-doctor',
    roleLabel: '门诊医生',
    practitionerId: 'prac-1',
    practitionerRoleId: 'pr-1',
    workspaceId: 'workspace-demo',
    epoch: 'epoch-1',
    scenarioRunId: 'run-1',
  },
  availableRoles: [
    { id: 'pr-1', code: 'outpatient-doctor', label: '门诊医生' },
    { id: 'pr-2', code: 'inpatient-doctor', label: '住院医生' },
  ],
  workspace: {
    id: 'workspace-demo',
    name: '演示医院',
    epoch: 'epoch-1',
    scenarioRunId: 'run-1',
  },
} as unknown as SessionContext

function makeSummary(overrides: Partial<AgentSessionSummary> = {}): AgentSessionSummary {
  return {
    sessionId: 'asess-1',
    conversationId: 101,
    kind: 'clinician-assistant',
    title: '门诊胸痛评估',
    status: 'idle',
    scope: {
      workspaceId: ACTOR_SCOPE.workspaceId,
      epoch: ACTOR_SCOPE.epoch,
      roleCode: ACTOR_SCOPE.roleCode,
      encounterId: 'enc-1',
      caseId: 'case-1',
      patientId: 'pat-1',
    },
    patientName: '张琴',
    careSetting: 'outpatient',
    forkedFromSessionId: null,
    customInstructions: null,
    autoCompact: true,
    presentationEnabled: true,
    messageCount: 1,
    lastError: null,
    createdAt: '2026-12-01T09:00:00.000Z',
    updatedAt: '2026-12-01T09:00:00.000Z',
    ...overrides,
  }
}

function makeDetail(
  summaryOverrides: Partial<AgentSessionSummary> = {},
  detailOverrides: Partial<AgentSessionDetail> = {},
): AgentSessionDetail {
  return {
    session: makeSummary(summaryOverrides),
    messages: [
      {
        id: 'entry-1',
        entryId: 1,
        role: 'user',
        createdAt: '2026-12-01T09:00:00.000Z',
        blocks: [{ type: 'text', text: '请复核肌钙蛋白趋势' }],
        stopReason: null,
        errorMessage: null,
        streaming: false,
      },
    ],
    pendingApprovals: [],
    pendingUiRequests: [],
    devReflections: [],
    pendingOpenArtifactWakes: [],
    mutationVersion: 0,
    canRetryLatest: true,
    latestContextCall: null,
    queuedInputs: [],
    retryState: null,
    compactionState: { active: false },
    ...detailOverrides,
  }
}

class MockEventSource {
  static instances: MockEventSource[] = []
  readonly url: string
  readonly listeners = new Map<string, Set<(event: MessageEvent) => void>>()
  closed = false

  constructor(url: string) {
    this.url = url
    MockEventSource.instances.push(this)
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    const bucket = this.listeners.get(type) ?? new Set()
    bucket.add(listener)
    this.listeners.set(type, bucket)
  }

  removeEventListener(type: string, listener: (event: MessageEvent) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  close(): void {
    this.closed = true
  }

  emit(type: string, payload: unknown): void {
    const evt = new MessageEvent(type, { data: JSON.stringify(payload) })
    for (const listener of this.listeners.get(type) ?? []) {
      listener(evt)
    }
  }
}

function createWrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        {children}
      </QueryClientProvider>
    )
  }
}

afterEach(() => {
  cleanup()
  MockEventSource.instances = []
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('useClinicianChatController (#626)', () => {
  it('composes outgoing messages in canonical order (attached entities -> quote -> prompt)', () => {
    const result = composeOutgoingAgentMessage({
      rawText: '请结合这两项评估用药风险',
      quotedText: '肌酐 148 umol/L\neGFR 42',
      attachedEntities: [
        {
          id: 'ent-lab-1',
          kind: 'lab',
          label: '肾功能检验',
          summary: 'Cr 148',
          detailText: '肌酐 148 umol/L，较基线升高 30%',
        },
      ],
    })
    expect(result).toBe(
      '[临床引用: 肾功能检验]\n肌酐 148 umol/L，较基线升高 30%\n\n> 肌酐 148 umol/L\n> eGFR 42\n\n请结合这两项评估用药风险',
    )
  })

  it('syncs EventSource SSE snapshots directly into unified Query cache, patches scoped lists, and avoids cross-encounter leak', async () => {
    vi.stubGlobal('EventSource', MockEventSource)

    const session1 = makeSummary({ sessionId: 'asess-1', status: 'running' })
    const detail1 = makeDetail({ sessionId: 'asess-1', status: 'running' })
    const session2OtherEnc = makeSummary({
      sessionId: 'asess-enc2',
      scope: { ...ACTOR_SCOPE, encounterId: 'enc-2', caseId: null, patientId: null },
    })

    let listFetchCount = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost')
      if (url.pathname === '/api/agents/sessions') {
        listFetchCount += 1
        return new Response(JSON.stringify({ sessions: [session1] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-1') {
        return new Response(JSON.stringify(detail1), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/providers/catalog') {
        return new Response(JSON.stringify({ fetchedAt: '2026-12-01T09:00:00Z', providers: [], localProviders: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname.endsWith('/clinical-entities')) {
        return new Response(JSON.stringify({ encounterId: 'enc-1', caseId: 'case-1', entities: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    })

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    // Pre-populate both enc-1 sidebar list, enc-2 sidebar list, and __all__ list
    const enc1Key = agentQueryKeys.sessionList(ACTOR_SCOPE, 'enc-1')
    const enc2Key = agentQueryKeys.sessionList(ACTOR_SCOPE, 'enc-2')
    const allKey = agentQueryKeys.sessionListAll(ACTOR_SCOPE)
    queryClient.setQueryData<ListAgentSessionsResponse>(enc1Key, { sessions: [session1] })
    queryClient.setQueryData<ListAgentSessionsResponse>(enc2Key, { sessions: [session2OtherEnc] })

    const anchorRef = createRef<HTMLDivElement>()
    const { result } = renderHook(
      () => useClinicianChatController({
        locale: 'zh-CN',
        session: SESSION_CONTEXT,
        listEncounterId: undefined,
        open: true,
        defaultPresentationEnabled: true,
        clinicalEntitiesMode: 'session-bound',
        newSessionScope: { encounterId: null, caseId: null, patientId: null },
        autoSelectMode: 'manual',
        pollBackgroundRunningSessions: true,
        focusedArtifact: null,
        anchorContainerRef: anchorRef,
      }),
      { wrapper: createWrapper(queryClient) },
    )

    act(() => {
      result.current.selectExistingSession('asess-1')
    })

    await waitFor(() => {
      expect(MockEventSource.instances).toHaveLength(1)
      expect(result.current.activeDetail?.session.status).toBe('running')
    })

    const sse = MockEventSource.instances[0]!
    const baseListFetches = listFetchCount

    // First SSE running tick patches detail + enc-1 + __all__ without leaking into enc-2 or spamming GET /sessions
    const sseRunning = makeDetail({
      sessionId: 'asess-1',
      status: 'running',
      title: 'SSE 流式更新标题',
      updatedAt: '2026-12-01T09:01:00.000Z',
    })
    act(() => {
      sse.emit('snapshot', { type: 'snapshot', seq: 1, detail: sseRunning })
    })

    await waitFor(() => {
      expect(result.current.activeDetail?.session.title).toBe('SSE 流式更新标题')
    })
    expect(queryClient.getQueryData<AgentSessionDetail>(agentQueryKeys.sessionDetail('asess-1'))?.session.title).toBe('SSE 流式更新标题')
    expect(queryClient.getQueryData<ListAgentSessionsResponse>(allKey)?.sessions[0]?.title).toBe('SSE 流式更新标题')
    expect(queryClient.getQueryData<ListAgentSessionsResponse>(enc1Key)?.sessions[0]?.title).toBe('SSE 流式更新标题')
    expect(queryClient.getQueryData<ListAgentSessionsResponse>(enc2Key)?.sessions.map(s => s.sessionId)).toEqual(['asess-enc2'])
    expect(listFetchCount).toBe(baseListFetches)

    // Transition running -> idle updates cache immediately AND triggers list reconciliation
    const sseIdle = makeDetail({
      sessionId: 'asess-1',
      status: 'idle',
      title: 'SSE 已完成标题',
      updatedAt: '2026-12-01T09:02:00.000Z',
    })
    act(() => {
      sse.emit('snapshot', { type: 'snapshot', seq: 2, detail: sseIdle })
    })

    await waitFor(() => {
      expect(result.current.activeDetail?.session.status).toBe('idle')
      expect(listFetchCount).toBeGreaterThan(baseListFetches)
    })
  })

  it('polls session list on 3.5s interval ONLY when a non-selected background session is running', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.stubGlobal('EventSource', MockEventSource)

    let listFetchCount = 0
    const selectedRunning = makeSummary({ sessionId: 'asess-selected', status: 'running' })
    const backgroundRunning = makeSummary({ sessionId: 'asess-bg', status: 'running' })
    const backgroundIdle = makeSummary({ sessionId: 'asess-bg', status: 'idle' })
    let listPayload: AgentSessionSummary[] = [selectedRunning, backgroundIdle]

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost')
      if (url.pathname === '/api/agents/sessions') {
        listFetchCount += 1
        return new Response(JSON.stringify({ sessions: listPayload }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname.startsWith('/api/agents/sessions/asess-')) {
        const sid = url.pathname.split('/').pop()!
        return new Response(JSON.stringify(makeDetail({ sessionId: sid, status: 'running' })), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/providers/catalog') {
        return new Response(JSON.stringify({ fetchedAt: '2026-12-01T09:00:00Z', providers: [], localProviders: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ encounterId: 'enc-1', caseId: 'case-1', entities: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const anchorRef = createRef<HTMLDivElement>()
    const { result } = renderHook(
      () => useClinicianChatController({
        locale: 'zh-CN',
        session: SESSION_CONTEXT,
        listEncounterId: undefined,
        open: true,
        defaultPresentationEnabled: true,
        clinicalEntitiesMode: 'session-bound',
        newSessionScope: { encounterId: null, caseId: null, patientId: null },
        autoSelectMode: 'manual',
        pollBackgroundRunningSessions: true,
        focusedArtifact: null,
        anchorContainerRef: anchorRef,
      }),
      { wrapper: createWrapper(queryClient) },
    )

    act(() => {
      result.current.selectExistingSession('asess-selected')
    })

    await waitFor(() => {
      expect(listFetchCount).toBeGreaterThanOrEqual(1)
    })

    // Case 1: Only the selected session is running -> NO 3.5s background polling!
    const countBeforeAdvance = listFetchCount
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_500)
    })
    expect(listFetchCount).toBe(countBeforeAdvance)

    // Case 2: A NON-selected session is running -> 3.5s background polling activates!
    listPayload = [selectedRunning, backgroundRunning]
    act(() => {
      queryClient.setQueryData<ListAgentSessionsResponse>(
        agentQueryKeys.sessionListAll(ACTOR_SCOPE),
        { sessions: listPayload },
      )
    })
    const countWithBg = listFetchCount
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000)
    })
    expect(listFetchCount).toBeGreaterThan(countWithBg)

    vi.useRealTimers()
  })

  it('cleans up ghost session and retains composer draft when first send fails, and unifies recall/rename/settings/stop/catalog refresh', async () => {
    vi.stubGlobal('EventSource', MockEventSource)

    const deletedIds: string[] = []
    const createBodies: Array<Record<string, unknown>> = []
    let catalogRefreshParam: string | null = null
    let listFetchCount = 0
    let failNextSend = true

    const initialSession = makeSummary({ sessionId: 'asess-live', title: '原标题', autoCompact: true })
    const initialDetail = makeDetail({ sessionId: 'asess-live', title: '原标题', autoCompact: true })
    const renamedSummary = makeSummary({ sessionId: 'asess-live', title: '重命名后标题' })
    const updatedSettingsSummary = makeSummary({ sessionId: 'asess-live', title: '重命名后标题', autoCompact: false })
    const recalledDetail = makeDetail({ sessionId: 'asess-live', title: '重命名后标题' })
    const stoppedDetail = makeDetail({ sessionId: 'asess-live', title: '重命名后标题', status: 'idle', updatedAt: '2026-12-01T10:05:00.000Z' })

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost')
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url.pathname === '/api/agents/sessions' && method === 'GET') {
        listFetchCount += 1
        return new Response(JSON.stringify({ sessions: [initialSession] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        createBodies.push(body)
        return new Response(JSON.stringify(makeDetail({ sessionId: 'asess-ghost-1' })), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-ghost-1/messages' && method === 'POST') {
        if (failNextSend) {
          return new Response(JSON.stringify({ error: { code: 'LLM_PROVIDER_UNCONFIGURED', message: '未配置模型密钥' } }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify(makeDetail({ sessionId: 'asess-ghost-1' })), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-ghost-1' && method === 'DELETE') {
        deletedIds.push('asess-ghost-1')
        return new Response(JSON.stringify({ deleted: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-live' && method === 'GET') {
        return new Response(JSON.stringify(initialDetail), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-live/rename' && method === 'POST') {
        return new Response(JSON.stringify({ session: renamedSummary }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-live' && method === 'PATCH') {
        return new Response(JSON.stringify({ session: updatedSettingsSummary }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-live/queue/9' && method === 'DELETE') {
        return new Response(JSON.stringify({
          recalled: true,
          content: '服务端权威撤回草稿',
          detail: recalledDetail,
        }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-live/stop' && method === 'POST') {
        return new Response(JSON.stringify(stoppedDetail), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/providers/catalog') {
        catalogRefreshParam = url.searchParams.get('refresh')
        return new Response(JSON.stringify({
          fetchedAt: '2026-12-01T10:00:00.000Z',
          providers: [],
          localProviders: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ encounterId: 'enc-1', caseId: 'case-1', entities: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const anchorRef = createRef<HTMLDivElement>()
    const opts: UseClinicianChatControllerOptions = {
      locale: 'zh-CN',
      session: SESSION_CONTEXT,
      listEncounterId: undefined,
      open: true,
      defaultPresentationEnabled: true,
      clinicalEntitiesMode: 'session-bound',
      newSessionScope: { encounterId: null, caseId: null, patientId: null },
      autoSelectMode: 'manual',
      focusedArtifact: null,
      anchorContainerRef: anchorRef,
    }
    const { result } = renderHook(() => useClinicianChatController(opts), {
      wrapper: createWrapper(queryClient),
    })

    // 1. Quote-only send fails on fresh session -> omits empty title, deletes ghost session, retains draft & sets actionError
    act(() => {
      result.current.setQuotedText('血压 180/110 mmHg')
      result.current.setComposerText('   ')
    })
    act(() => {
      result.current.handleSend()
    })

    await waitFor(() => {
      expect(deletedIds).toEqual(['asess-ghost-1'])
      expect(result.current.displayedError?.code).toBe('LLM_PROVIDER_UNCONFIGURED')
    })
    expect(createBodies[0]?.title).toBeUndefined()
    expect(result.current.quotedText).toBe('血压 180/110 mmHg')
    failNextSend = false

    // 2. Select live session -> rename & updateSettings patch unified detail cache directly
    act(() => {
      result.current.selectExistingSession('asess-live')
    })
    await waitFor(() => {
      expect(result.current.activeDetail?.session.title).toBe('原标题')
    })

    act(() => {
      result.current.renameMutation.mutate({ sessionId: 'asess-live', title: '重命名后标题' })
    })
    await waitFor(() => {
      expect(
        queryClient.getQueryData<AgentSessionDetail>(agentQueryKeys.sessionDetail('asess-live'))?.session.title,
      ).toBe('重命名后标题')
    })

    act(() => {
      result.current.handleSaveSessionSettings({ autoCompact: false })
    })
    await waitFor(() => {
      expect(
        queryClient.getQueryData<AgentSessionDetail>(agentQueryKeys.sessionDetail('asess-live'))?.session.autoCompact,
      ).toBe(false)
    })

    // 3. recallQueue consumes server-returned content
    act(() => {
      result.current.recallQueueMutation.mutate(9)
    })
    await waitFor(() => {
      expect(result.current.composerText).toBe('服务端权威撤回草稿')
    })

    // 4. stopMutation updates detail cache and invalidates session list
    const listFetchesBeforeStop = listFetchCount
    act(() => {
      result.current.stopMutation.mutate()
    })
    await waitFor(() => {
      expect(
        queryClient.getQueryData<AgentSessionDetail>(agentQueryKeys.sessionDetail('asess-live'))?.session.updatedAt,
      ).toBe('2026-12-01T10:05:00.000Z')
      expect(listFetchCount).toBeGreaterThan(listFetchesBeforeStop)
    })

    // 5. refreshCatalog always sends ?refresh=1
    act(() => {
      result.current.refreshCatalog()
    })
    await waitFor(() => {
      expect(catalogRefreshParam).toBe('1')
    })
  })

  it('updates unified agentQueryKeys.sessionDetail cache when DevReflectionsSettingsPage resolves a reflection', async () => {
    const resolvedDetail = makeDetail(
      { sessionId: 'asess-refl-1', title: '反思会话' },
      { devReflections: [] },
    )

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost')
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.pathname === '/api/agents/dev-reflections' && method === 'GET') {
        const defaultSettings = {
          enabled: true,
          allowModelSelfReflection: true,
          consecutiveErrorThreshold: 3,
          maxTurnToolCalls: 12,
          maxTurnDurationSec: 90,
          minToolCallsForSlowTrigger: 4,
          maxTurnApprovals: 3,
          cooldownMinutes: 15,
        }
        return new Response(JSON.stringify({
          outputDir: '.dev-reflections',
          settings: defaultSettings,
          defaults: defaultSettings,
          total: 1,
          items: [
            {
              reflectionId: 'refl-1',
              sessionId: 'asess-refl-1',
              sessionTitle: '反思会话',
              roleCode: 'outpatient-doctor',
              status: 'pending',
              source: 'watchdog',
              category: 'schema-friction',
              title: '检验查询重复调用',
              symptom: '连续 3 次重复查询',
              rootCause: '缺少摘要字段',
              suggestedFix: '增加汇总视图',
              affectedTools: ['his_query'],
              telemetry: {
                turnToolCalls: 6,
                turnErrors: 3,
                turnApprovals: 0,
                turnDurationMs: 4200,
                topErrorCode: 'TIMEOUT',
              },
              savedPath: null,
              createdAt: '2026-12-01T09:00:00.000Z',
            },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname === '/api/agents/sessions/asess-refl-1/dev-reflections/refl-1' && method === 'POST') {
        return new Response(JSON.stringify({
          reflection: {
            reflectionId: 'refl-1',
            status: 'dismissed',
            source: 'watchdog',
            category: 'schema-friction',
            title: '检验查询重复调用',
            symptom: '连续 3 次重复查询',
            rootCause: '缺少摘要字段',
            suggestedFix: '增加汇总视图',
            affectedTools: ['his_query'],
            telemetry: {
              turnToolCalls: 6,
              turnErrors: 3,
              turnApprovals: 0,
              turnDurationMs: 4200,
              topErrorCode: 'TIMEOUT',
            },
            savedPath: null,
            createdAt: '2026-12-01T09:00:00.000Z',
          },
          savedPath: null,
          detail: resolvedDetail,
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    })

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })

    render(
      <QueryClientProvider client={queryClient}>
        <DevReflectionsSettingsPage locale="zh-CN" />
      </QueryClientProvider>,
    )

    const ignoreBtn = await screen.findByRole('button', { name: '忽略' })
    fireEvent.click(ignoreBtn)

    await waitFor(() => {
      const cached = queryClient.getQueryData<AgentSessionDetail>(
        agentQueryKeys.sessionDetail('asess-refl-1'),
      )
      expect(cached?.session.sessionId).toBe('asess-refl-1')
      expect(cached?.devReflections).toEqual([])
    })
  })

  it('preserves freshly created sessions after ambiguous send failures and reconciles accepted turns', async () => {
    const deletedIds: string[] = []
    let createCount = 0
    let reconcileMode: 'accepted' | 'unreachable' = 'accepted'

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost')
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.pathname === '/api/agents/sessions' && method === 'GET') {
        return new Response(JSON.stringify({ sessions: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions' && method === 'POST') {
        createCount += 1
        return new Response(JSON.stringify(makeDetail({ sessionId: `asess-ambig-${createCount}` })), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (/^\/api\/agents\/sessions\/asess-ambig-\d+\/messages$/.test(url.pathname) && method === 'POST') {
        throw new TypeError('Failed to fetch')
      }
      if (url.pathname === '/api/agents/sessions/asess-ambig-1' && method === 'GET') {
        if (reconcileMode === 'accepted') {
          return new Response(JSON.stringify(makeDetail(
            { sessionId: 'asess-ambig-1', status: 'running', messageCount: 1 },
            {
              messages: [{
                id: 'entry-1',
                entryId: 1,
                role: 'user',
                createdAt: '2026-12-01T10:00:00.000Z',
                blocks: [{ type: 'text', text: '网络抖动但服务端已接收的消息' }],
                stopReason: null,
                errorMessage: null,
                streaming: false,
              }],
            },
          )), { status: 200, headers: { 'content-type': 'application/json' } })
        }
      }
      if (url.pathname === '/api/agents/sessions/asess-ambig-2' && method === 'GET') {
        throw new TypeError('Still offline')
      }
      if (/^\/api\/agents\/sessions\/asess-ambig-\d+$/.test(url.pathname) && method === 'DELETE') {
        deletedIds.push(url.pathname.split('/').pop() ?? '')
        return new Response(JSON.stringify({ deleted: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    })

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const anchorRef = createRef<HTMLDivElement>()
    const opts: UseClinicianChatControllerOptions = {
      locale: 'zh-CN',
      session: SESSION_CONTEXT,
      listEncounterId: 'enc-1',
      open: true,
      defaultPresentationEnabled: false,
      clinicalEntitiesMode: 'session-bound',
      newSessionScope: { encounterId: 'enc-1', caseId: 'case-1', patientId: 'pat-1' },
      autoSelectMode: 'manual',
      focusedArtifact: null,
      anchorContainerRef: anchorRef,
    }
    const { result } = renderHook(() => useClinicianChatController(opts), {
      wrapper: createWrapper(queryClient),
    })

    // Case 1: POST drops over network, GET reconciliation confirms server accepted the turn -> recover seamlessly without DELETE
    act(() => {
      result.current.setComposerText('网络抖动但服务端已接收的消息')
    })
    act(() => {
      result.current.handleSend()
    })
    await waitFor(() => {
      expect(result.current.selectedSessionId).toBe('asess-ambig-1')
      expect(result.current.activeDetail?.session.status).toBe('running')
      expect(result.current.composerText).toBe('')
    })
    expect(deletedIds).toEqual([])
    expect(queryClient.getQueryData<AgentSessionDetail>(agentQueryKeys.sessionDetail('asess-ambig-1'))?.messages).toHaveLength(1)

    // Case 2: POST drops AND GET reconciliation fails (offline) -> preserve session (no DELETE) and keep draft
    reconcileMode = 'unreachable'
    act(() => {
      result.current.startNewDraftSession()
      result.current.setComposerText('离线未确认草稿')
    })
    act(() => {
      result.current.handleSend()
    })
    await waitFor(() => {
      expect(result.current.displayedError).not.toBeNull()
    })
    expect(deletedIds).toEqual([])
    expect(result.current.composerText).toBe('离线未确认草稿')
  })

  const createControllerFixture = () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const opts: UseClinicianChatControllerOptions = {
      locale: 'zh-CN',
      session: SESSION_CONTEXT,
      listEncounterId: 'enc-1',
      open: true,
      defaultPresentationEnabled: false,
      clinicalEntitiesMode: 'session-bound',
      newSessionScope: { encounterId: 'enc-1', caseId: 'case-1', patientId: 'pat-1' },
      autoSelectMode: 'manual',
      focusedArtifact: null,
      anchorContainerRef: createRef<HTMLDivElement>(),
    }
    return renderHook(() => useClinicianChatController(opts), {
      wrapper: createWrapper(queryClient),
    })
  }

  it('reconciles full-window forked turns via lastMessageId without deleting (#655)', async () => {
    const deletedIds: string[] = []
    const getReconcileHits: string[] = []

    const makeWindowMessages = (startEntryId: number, count: number) =>
      Array.from({ length: count }, (_, idx) => {
        const entryId = startEntryId + idx
        return {
          id: `entry-${entryId}`,
          entryId,
          role: idx % 2 === 0 ? 'user' as const : 'assistant' as const,
          createdAt: '2026-12-02T01:00:00.000Z',
          blocks: [{ type: 'text' as const, text: `历史消息 #${entryId}` }],
          stopReason: idx % 2 === 1 ? 'stop' : null,
          errorMessage: null,
          streaming: false,
        }
      })

    const sourceMessages = makeWindowMessages(1, 500)
    const forkedInitialMessages = makeWindowMessages(1, 500)
    const forkedCompletedMessages = makeWindowMessages(2, 500)
    const sourceDetail = makeDetail(
      { sessionId: 'asess-src-500', messageCount: 500, updatedAt: '2026-12-02T01:00:00.000Z' },
      { messages: sourceMessages },
    )

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost')
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.pathname === '/api/agents/sessions' && method === 'GET') {
        return new Response(JSON.stringify({ sessions: [sourceDetail.session] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-src-500' && method === 'GET') {
        return new Response(JSON.stringify(sourceDetail), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-src-500/fork' && method === 'POST') {
        return new Response(JSON.stringify(makeDetail(
          {
            sessionId: 'asess-fork-500',
            forkedFromSessionId: 'asess-src-500',
            messageCount: 500,
            status: 'idle',
            updatedAt: '2026-12-02T01:00:00.000Z',
          },
          { messages: forkedInitialMessages },
        )), { status: 201, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname === '/api/agents/sessions/asess-fork-500/messages' && method === 'POST') {
        throw new TypeError('Failed to fetch')
      }
      if (url.pathname === '/api/agents/sessions/asess-fork-500' && method === 'GET') {
        getReconcileHits.push('asess-fork-500')
        return new Response(JSON.stringify(makeDetail(
          {
            sessionId: 'asess-fork-500',
            forkedFromSessionId: 'asess-src-500',
            messageCount: 500,
            status: 'idle',
            updatedAt: '2026-12-02T01:00:05.000Z',
          },
          { messages: forkedCompletedMessages },
        )), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname === '/api/agents/sessions/asess-fork-500' && method === 'DELETE') {
        deletedIds.push('asess-fork-500')
        return new Response(JSON.stringify({ deleted: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    })

    const { result } = createControllerFixture()
    act(() => {
      result.current.selectExistingSession('asess-src-500')
    })
    await waitFor(() => {
      expect(result.current.activeDetail?.messages).toHaveLength(500)
    })
    act(() => {
      result.current.handleEditAndBranch(sourceMessages[498]!)
    })
    act(() => {
      result.current.setComposerText('满500窗口分叉后的修改消息')
    })
    act(() => {
      result.current.handleSend()
    })
    await waitFor(() => {
      expect(result.current.selectedSessionId).toBe('asess-fork-500')
      expect(result.current.activeDetail?.messages.at(-1)?.id).toBe('entry-501')
    })
    expect(deletedIds).toEqual([])
    expect(getReconcileHits).toContain('asess-fork-500')
  })

  it('reconciles unstructured proxy 503 responses before deciding to keep or delete fresh sessions (#655)', async () => {
    const deletedIds: string[] = []
    const getReconcileHits: string[] = []
    let createSeq = 0

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost')
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.pathname === '/api/agents/sessions' && method === 'GET') {
        return new Response(JSON.stringify({ sessions: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions' && method === 'POST') {
        createSeq += 1
        return new Response(JSON.stringify(makeDetail(
          { sessionId: `asess-proxy-503-${createSeq}`, messageCount: 0, updatedAt: '2026-12-02T02:00:00.000Z' },
          { messages: [] },
        )), { status: 201, headers: { 'content-type': 'application/json' } })
      }
      if (/^\/api\/agents\/sessions\/asess-proxy-503-\d+\/messages$/.test(url.pathname) && method === 'POST') {
        return new Response('<html>503 Service Temporarily Unavailable</html>', {
          status: 503,
          headers: { 'content-type': 'text/html' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-proxy-503-1' && method === 'GET') {
        getReconcileHits.push('asess-proxy-503-1')
        return new Response(JSON.stringify(makeDetail(
          { sessionId: 'asess-proxy-503-1', status: 'running', messageCount: 1, updatedAt: '2026-12-02T02:00:02.000Z' },
          {
            messages: [{
              id: 'entry-503-1',
              entryId: 1,
              role: 'user',
              createdAt: '2026-12-02T02:00:02.000Z',
              blocks: [{ type: 'text', text: '网关503但已入队的消息' }],
              stopReason: null,
              errorMessage: null,
              streaming: false,
            }],
          },
        )), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname === '/api/agents/sessions/asess-proxy-503-2' && method === 'GET') {
        getReconcileHits.push('asess-proxy-503-2')
        return new Response(JSON.stringify(makeDetail(
          { sessionId: 'asess-proxy-503-2', status: 'idle', messageCount: 0, updatedAt: '2026-12-02T02:00:00.000Z' },
          { messages: [] },
        )), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (/^\/api\/agents\/sessions\/asess-proxy-503-\d+$/.test(url.pathname) && method === 'DELETE') {
        deletedIds.push(url.pathname.split('/').pop() ?? '')
        return new Response(JSON.stringify({ deleted: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    })

    const { result } = createControllerFixture()

    // Accepted turn behind unstructured proxy 503 -> reconcile & keep
    act(() => {
      result.current.setComposerText('网关503但已入队的消息')
    })
    act(() => {
      result.current.handleSend()
    })
    await waitFor(() => {
      expect(result.current.selectedSessionId).toBe('asess-proxy-503-1')
      expect(result.current.activeDetail?.session.status).toBe('running')
    })
    expect(deletedIds).toEqual([])
    expect(getReconcileHits).toContain('asess-proxy-503-1')

    // Untouched empty session behind unstructured proxy 503 -> reconcile & clean up
    act(() => {
      result.current.startNewDraftSession()
      result.current.setComposerText('网关503且确实未落库')
    })
    act(() => {
      result.current.handleSend()
    })
    await waitFor(() => {
      expect(deletedIds).toContain('asess-proxy-503-2')
    })
    expect(getReconcileHits).toContain('asess-proxy-503-2')
  })

  it('immediately deletes fresh empty sessions on confirmed pre-submission 503 without GET reconciliation (#655)', async () => {
    const deletedIds: string[] = []
    const getReconcileHits: string[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost')
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.pathname === '/api/agents/sessions' && method === 'GET') {
        return new Response(JSON.stringify({ sessions: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions' && method === 'POST') {
        return new Response(JSON.stringify(makeDetail(
          { sessionId: 'asess-unconfigured-503', messageCount: 0, updatedAt: '2026-12-02T02:00:00.000Z' },
          { messages: [] },
        )), { status: 201, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname === '/api/agents/sessions/asess-unconfigured-503/messages' && method === 'POST') {
        return new Response(JSON.stringify({
          error: { code: 'LLM_PROVIDER_UNCONFIGURED', message: '未配置模型 API Key' },
        }), { status: 503, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname === '/api/agents/sessions/asess-unconfigured-503' && method === 'GET') {
        getReconcileHits.push('asess-unconfigured-503')
        return new Response('{}', { status: 404 })
      }
      if (url.pathname === '/api/agents/sessions/asess-unconfigured-503' && method === 'DELETE') {
        deletedIds.push('asess-unconfigured-503')
        return new Response(JSON.stringify({ deleted: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    })

    const { result } = createControllerFixture()
    act(() => {
      result.current.setComposerText('未配置模型Key直接拒绝')
    })
    act(() => {
      result.current.handleSend()
    })
    await waitFor(() => {
      expect(deletedIds).toEqual(['asess-unconfigured-503'])
    })
    expect(getReconcileHits).toEqual([])
  })

  it('does not treat metadata updatedAt changes alone as an accepted turn when submit fails (#655)', async () => {
    const deletedIds: string[] = []
    const getReconcileHits: string[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost')
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.pathname === '/api/agents/sessions' && method === 'GET') {
        return new Response(JSON.stringify({ sessions: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions' && method === 'POST') {
        return new Response(JSON.stringify(makeDetail(
          { sessionId: 'asess-meta-only-500', title: '新临床助手对话', messageCount: 0, updatedAt: '2026-12-03T01:00:00.000Z' },
          { messages: [] },
        )), { status: 201, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname === '/api/agents/sessions/asess-meta-only-500/messages' && method === 'POST') {
        return new Response(JSON.stringify({
          error: { code: 'INTERNAL_SERVER_ERROR', message: '提交阶段瞬时失败' },
        }), { status: 500, headers: { 'content-type': 'application/json' } })
      }
      // Server committed metadata title + updatedAt before conversation.submit failed: no new message, idle, empty queue
      if (url.pathname === '/api/agents/sessions/asess-meta-only-500' && method === 'GET') {
        getReconcileHits.push('asess-meta-only-500')
        return new Response(JSON.stringify(makeDetail(
          {
            sessionId: 'asess-meta-only-500',
            title: '请保留这条草稿避免误清空',
            status: 'idle',
            messageCount: 0,
            updatedAt: '2026-12-03T01:00:03.000Z',
          },
          { messages: [], queuedInputs: [] },
        )), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.pathname === '/api/agents/sessions/asess-meta-only-500' && method === 'DELETE') {
        deletedIds.push('asess-meta-only-500')
        return new Response(JSON.stringify({ deleted: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    })

    const { result } = createControllerFixture()
    act(() => {
      result.current.setComposerText('请保留这条草稿避免误清空')
    })
    act(() => {
      result.current.handleSend()
    })
    await waitFor(() => {
      expect(deletedIds).toEqual(['asess-meta-only-500'])
      expect(result.current.displayedError).not.toBeNull()
    })
    expect(getReconcileHits).toEqual(['asess-meta-only-500'])
    expect(result.current.selectedSessionId).toBeNull()
    expect(result.current.composerText).toBe('请保留这条草稿避免误清空')
  })

  it('optimistically hides resolved approval cards without flashing on stale SSE/HTTP frames, and restores on error', async () => {
    vi.stubGlobal('EventSource', MockEventSource)

    const approval = {
      approvalId: 'appr-no-flash-1',
      taskId: 11,
      callId: 'tc-11',
      operationId: 'batch.clinical-orders.confirm',
      toolName: 'batch_confirm_clinical_orders',
      title: '正式签署门诊病历',
      summary: '确认后落库首版结构化病历',
      risk: 'high-risk-write' as const,
      details: [{ label: '正式签署门诊病历', value: '主诉：胸闷 5 小时', badge: '病历' }],
      argumentsPreview: '{}',
      createdAt: '2026-12-01T09:00:00.000Z',
      expiresAt: '2026-12-01T10:00:00.000Z',
    }
    const detailWithApproval = makeDetail(
      { sessionId: 'asess-appr', status: 'running' },
      { pendingApprovals: [approval] },
    )
    let resolvePost: ((response: Response) => void) | undefined
    let shouldFailPost = false

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, 'http://localhost')
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.pathname === '/api/agents/sessions' && method === 'GET') {
        return new Response(JSON.stringify({ sessions: [detailWithApproval.session] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/agents/sessions/asess-appr' && method === 'GET') {
        return new Response(JSON.stringify(detailWithApproval), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname.startsWith('/api/agents/sessions/asess-appr/approvals/') && method === 'POST') {
        if (shouldFailPost) {
          return new Response(JSON.stringify({ error: { code: 'NETWORK_ERROR', message: '瞬时异常' } }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          })
        }
        return await new Promise<Response>((resolve) => {
          resolvePost = resolve
        })
      }
      if (url.pathname === '/api/agents/providers/catalog') {
        return new Response(JSON.stringify({ fetchedAt: '2026-12-01T09:00:00Z', providers: [], localProviders: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ encounterId: 'enc-1', caseId: 'case-1', entities: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const anchorRef = createRef<HTMLDivElement>()
    const { result } = renderHook(
      () => useClinicianChatController({
        locale: 'zh-CN',
        session: SESSION_CONTEXT,
        listEncounterId: undefined,
        open: true,
        defaultPresentationEnabled: true,
        clinicalEntitiesMode: 'session-bound',
        newSessionScope: { encounterId: null, caseId: null, patientId: null },
        autoSelectMode: 'manual',
        focusedArtifact: null,
        anchorContainerRef: anchorRef,
      }),
      { wrapper: createWrapper(queryClient) },
    )

    act(() => {
      result.current.selectExistingSession('asess-appr')
    })
    await waitFor(() => {
      expect(result.current.pendingApprovals).toHaveLength(1)
      expect(MockEventSource.instances).toHaveLength(1)
    })

    // 1. Click approve -> card vanishes IMMEDIATELY (before HTTP returns)
    act(() => {
      result.current.resolveApprovalMutation.mutate({ approvalId: 'appr-no-flash-1', approved: true })
    })
    await waitFor(() => {
      expect(result.current.pendingApprovals).toHaveLength(0)
      expect(typeof resolvePost).toBe('function')
    })

    // 2. Stale in-flight SSE snapshot still containing the approval MUST NOT cause it to flash back
    act(() => {
      MockEventSource.instances[0]!.emit('snapshot', {
        type: 'snapshot',
        seq: 1,
        detail: detailWithApproval,
      })
    })
    expect(result.current.pendingApprovals).toHaveLength(0)

    // 3. Even if the HTTP response still echoed the approval, sanitized cache + optimistic guard keep it hidden
    await act(async () => {
      resolvePost?.(new Response(JSON.stringify(detailWithApproval), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
    })
    await waitFor(() => {
      expect(result.current.resolveApprovalMutation.isPending).toBe(false)
    })
    expect(result.current.pendingApprovals).toHaveLength(0)
    expect(queryClient.getQueryData<AgentSessionDetail>(agentQueryKeys.sessionDetail('asess-appr'))?.pendingApprovals).toHaveLength(0)

    // 4. On genuine HTTP failure for a new approval, card rolls back cleanly for retry
    const secondApproval = { ...approval, approvalId: 'appr-no-flash-2' }
    const detailWithSecond = makeDetail(
      { sessionId: 'asess-appr', status: 'running' },
      { pendingApprovals: [secondApproval] },
    )
    act(() => {
      MockEventSource.instances[0]!.emit('snapshot', {
        type: 'snapshot',
        seq: 2,
        detail: detailWithSecond,
      })
    })
    await waitFor(() => {
      expect(result.current.pendingApprovals.map(item => item.approvalId)).toEqual(['appr-no-flash-2'])
    })

    shouldFailPost = true
    act(() => {
      result.current.resolveApprovalMutation.mutate({ approvalId: 'appr-no-flash-2', approved: true })
    })
    await waitFor(() => {
      expect(result.current.displayedError).not.toBeNull()
      expect(result.current.pendingApprovals.map(item => item.approvalId)).toEqual(['appr-no-flash-2'])
    })
  })
})
