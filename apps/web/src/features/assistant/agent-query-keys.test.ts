import type {
  AgentSessionDetail,
  AgentSessionSummary,
  ListAgentSessionsResponse,
  SearchAgentSessionsResponse,
} from '@clinmesh/contracts/agent-sessions'
import { QueryClient } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'
import {
  AGENT_SESSION_SCOPE_ALL,
  AGENT_SESSION_SCOPE_NONE,
  agentQueryKeys,
  isAgentSessionQueryKey,
  patchSessionSummaryInDetailCache,
  patchSessionSummaryInLists,
  removeSessionFromCaches,
  writeSessionDetailCache,
} from './agent-query-keys.ts'

const ACTOR_SCOPE = {
  workspaceId: 'ws-demo',
  epoch: 'epoch-1',
  roleCode: 'outpatient-doctor',
} as const

function makeSummary(overrides: Partial<AgentSessionSummary> = {}): AgentSessionSummary {
  return {
    sessionId: 'asess-1',
    conversationId: 101,
    kind: 'clinician-assistant',
    title: '初始标题',
    status: 'idle',
    scope: {
      workspaceId: ACTOR_SCOPE.workspaceId,
      epoch: ACTOR_SCOPE.epoch,
      roleCode: ACTOR_SCOPE.roleCode,
      encounterId: 'enc-1',
      caseId: 'case-1',
      patientId: 'pat-1',
    },
    patientName: null,
    careSetting: 'outpatient',
    forkedFromSessionId: null,
    customInstructions: null,
    autoCompact: true,
    presentationEnabled: true,
    messageCount: 1,
    lastError: null,
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-01T08:00:00Z',
    ...overrides,
  }
}

function makeDetail(overrides: Partial<AgentSessionSummary> = {}): AgentSessionDetail {
  return {
    session: makeSummary(overrides),
    messages: [],
    pendingApprovals: [],
    pendingUiRequests: [],
    devReflections: [],
    pendingOpenArtifactWakes: [],
    mutationVersion: 0,
    canRetryLatest: false,
    latestContextCall: null,
    queuedInputs: [],
    retryState: null,
    compactionState: { active: false },
  }
}

describe('agent-query-keys', () => {
  it('classifies session queries separately from clinical entities and HIS workspace queries', () => {
    expect(isAgentSessionQueryKey(agentQueryKeys.sessionListAll(ACTOR_SCOPE))).toBe(true)
    expect(isAgentSessionQueryKey(agentQueryKeys.sessionList(ACTOR_SCOPE, 'enc-1'))).toBe(true)
    expect(isAgentSessionQueryKey(agentQueryKeys.sessionDetail('asess-1'))).toBe(true)
    expect(isAgentSessionQueryKey(agentQueryKeys.sessionContext('asess-1', 'call-1'))).toBe(true)
    expect(isAgentSessionQueryKey(agentQueryKeys.modelCallDetail('asess-1', 'call-1'))).toBe(true)
    expect(isAgentSessionQueryKey(agentQueryKeys.sessionSearch(ACTOR_SCOPE, 'enc-1', '胸痛'))).toBe(true)

    // Must return false so HIS mutation invalidation keeps refreshing @ clinical entities & workspace data
    expect(isAgentSessionQueryKey(agentQueryKeys.clinicalEntities({
      sessionId: 'asess-1',
      encounterId: 'enc-1',
      caseId: 'case-1',
    }))).toBe(false)
    expect(isAgentSessionQueryKey(['doctor-workbench', 'enc-1'])).toBe(false)
    expect(isAgentSessionQueryKey(agentQueryKeys.capabilities('outpatient-doctor'))).toBe(false)
    expect(isAgentSessionQueryKey(agentQueryKeys.clinicianMemories(ACTOR_SCOPE))).toBe(false)
  })

  it('isolates cross-encounter lists while keeping __all__ synchronized on patchSessionSummaryInLists', () => {
    const qc = new QueryClient()
    const enc1Key = agentQueryKeys.sessionList(ACTOR_SCOPE, 'enc-1')
    const enc2Key = agentQueryKeys.sessionList(ACTOR_SCOPE, 'enc-2')
    const noneKey = agentQueryKeys.sessionList(ACTOR_SCOPE, null)
    const allKey = agentQueryKeys.sessionListAll(ACTOR_SCOPE)

    expect(allKey[5]).toBe(AGENT_SESSION_SCOPE_ALL)
    expect(noneKey[5]).toBe(AGENT_SESSION_SCOPE_NONE)

    qc.setQueryData<ListAgentSessionsResponse>(enc1Key, { sessions: [makeSummary({ sessionId: 'asess-1' })] })
    qc.setQueryData<ListAgentSessionsResponse>(enc2Key, {
      sessions: [makeSummary({
        sessionId: 'asess-2',
        scope: { ...ACTOR_SCOPE, encounterId: 'enc-2', caseId: null, patientId: null },
      })],
    })
    qc.setQueryData<ListAgentSessionsResponse>(noneKey, { sessions: [] })
    qc.setQueryData<ListAgentSessionsResponse>(allKey, { sessions: [makeSummary({ sessionId: 'asess-1' })] })

    // Insert a brand-new enc-1 session: should update enc-1 and __all__, NOT leak into enc-2 or __none__
    const createdEnc1 = makeSummary({
      sessionId: 'asess-new-enc1',
      title: '新建 enc-1 会话',
      status: 'running',
      scope: { ...ACTOR_SCOPE, encounterId: 'enc-1', caseId: 'case-1', patientId: 'pat-1' },
    })
    patchSessionSummaryInLists(qc, ACTOR_SCOPE, createdEnc1, { insertIfMissing: true })

    expect(qc.getQueryData<ListAgentSessionsResponse>(enc1Key)?.sessions.map(s => s.sessionId)).toEqual(['asess-new-enc1', 'asess-1'])
    expect(qc.getQueryData<ListAgentSessionsResponse>(allKey)?.sessions.map(s => s.sessionId)).toEqual(['asess-new-enc1', 'asess-1'])
    expect(qc.getQueryData<ListAgentSessionsResponse>(enc2Key)?.sessions.map(s => s.sessionId)).toEqual(['asess-2'])
    expect(qc.getQueryData<ListAgentSessionsResponse>(noneKey)?.sessions).toEqual([])

    // Patch existing summary & remove cleanly
    const renamed = makeSummary({ sessionId: 'asess-1', title: '已重命名' })
    writeSessionDetailCache(qc, makeDetail({ sessionId: 'asess-1', title: '旧标题' }))
    patchSessionSummaryInDetailCache(qc, renamed)
    expect(qc.getQueryData<AgentSessionDetail>(agentQueryKeys.sessionDetail('asess-1'))?.session.title).toBe('已重命名')

    removeSessionFromCaches(qc, ACTOR_SCOPE, 'asess-1')
    expect(qc.getQueryData(agentQueryKeys.sessionDetail('asess-1'))).toBeUndefined()
    expect(qc.getQueryData<ListAgentSessionsResponse>(allKey)?.sessions.map(s => s.sessionId)).toEqual(['asess-new-enc1'])
  })

  it('cancels an in-flight stale GET before writeSessionDetailCache commits authoritative data', async () => {
    const qc = new QueryClient()
    const detailKey = agentQueryKeys.sessionDetail('asess-race')
    let aborted = false

    const staleDetail = makeDetail({ sessionId: 'asess-race', title: '旧 GET 回包', status: 'running' })
    const authoritative = makeDetail({ sessionId: 'asess-race', title: '权威 SSE 快照', status: 'idle' })

    const fetchPromise = qc.fetchQuery({
      queryKey: detailKey,
      queryFn: ({ signal }) => new Promise<AgentSessionDetail>((resolve, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true
          reject(new DOMException('Aborted', 'AbortError'))
        })
        setTimeout(() => resolve(staleDetail), 40)
      }),
    }).catch(() => undefined)

    writeSessionDetailCache(qc, authoritative)
    await fetchPromise

    expect(aborted).toBe(true)
    expect(qc.getQueryData<AgentSessionDetail>(detailKey)?.session.title).toBe('权威 SSE 快照')
    expect(qc.getQueryData<AgentSessionDetail>(detailKey)?.session.status).toBe('idle')
  })

  it('invalidates active cold-cache detail observer instead of stranding when patchSessionSummaryInDetailCache runs mid-GET', async () => {
    const qc = new QueryClient()
    const detailKey = agentQueryKeys.sessionDetail('asess-cold-handoff')
    let fetchAttempt = 0

    // Mount an active observer on cold cache so invalidateQueries triggers a fresh post-PATCH GET
    const { QueryObserver } = await import('@tanstack/react-query')
    const observer = new QueryObserver<AgentSessionDetail>(qc, {
      queryKey: detailKey,
      queryFn: ({ signal }) => {
        fetchAttempt += 1
        const attempt = fetchAttempt
        if (attempt === 1) {
          return new Promise<AgentSessionDetail>((resolve, reject) => {
            signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
            setTimeout(() => resolve(makeDetail({ sessionId: 'asess-cold-handoff', presentationEnabled: false })), 50)
          })
        }
        return Promise.resolve(makeDetail({ sessionId: 'asess-cold-handoff', presentationEnabled: true }))
      },
      retry: false,
    })
    const unsubscribe = observer.subscribe(() => {})

    try {
      // Simulate PATCH returning before cold initial GET completes
      patchSessionSummaryInDetailCache(
        qc,
        makeSummary({ sessionId: 'asess-cold-handoff', presentationEnabled: true }),
      )

      await new Promise(r => setTimeout(r, 80))
      expect(fetchAttempt).toBe(2)
      expect(qc.getQueryData<AgentSessionDetail>(detailKey)?.session.presentationEnabled).toBe(true)
    } finally {
      unsubscribe()
    }
  })

  it('patches and prunes cached search results on rename and delete so deleted threads are never re-selected', () => {
    const qc = new QueryClient()
    const scope = { workspaceId: 'ws-1', epoch: 'ep-1', roleCode: 'doctor' } as const
    const s1 = makeSummary({ sessionId: 'asess-search-1', title: '原始标题' })
    const s2 = makeSummary({ sessionId: 'asess-search-2', title: '保留会话' })
    const searchKey = agentQueryKeys.sessionSearch(scope, undefined, '标题')

    qc.setQueryData<SearchAgentSessionsResponse>(searchKey, {
      query: '标题',
      matches: [
        { session: s1, snippet: '原始标题', matchedIn: 'title' },
        { session: s2, snippet: '保留会话', matchedIn: 'title' },
      ],
    })

    patchSessionSummaryInLists(qc, scope, makeSummary({ sessionId: 'asess-search-1', title: '新标题' }))
    expect(qc.getQueryData<SearchAgentSessionsResponse>(searchKey)?.matches[0]?.session.title).toBe('新标题')

    removeSessionFromCaches(qc, scope, 'asess-search-1')
    expect(
      qc.getQueryData<SearchAgentSessionsResponse>(searchKey)?.matches.map(m => m.session.sessionId),
    ).toEqual(['asess-search-2'])
  })
})
