import type {
  AgentSessionDetail,
  AgentSessionSummary,
  ListAgentSessionsResponse,
  SearchAgentSessionsResponse,
} from '@clinmesh/contracts/agent-sessions'
import type { QueryClient } from '@tanstack/react-query'
import { mergeNewerSessionDetail } from './agent-sessions-api.ts'

export const AGENT_SESSIONS_QUERY_ROOT = 'agent-sessions' as const
export const AGENT_SESSION_SCOPE_ALL = '__all__' as const
export const AGENT_SESSION_SCOPE_NONE = '__none__' as const

export interface AgentActorScope {
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
}

export interface AgentMemoryScope {
  readonly workspaceId?: string | null | undefined
  readonly roleCode?: string | null | undefined
}

export interface AgentClinicalEntitiesKeyInput {
  readonly sessionId: string | null
  readonly encounterId?: string | null | undefined
  readonly caseId?: string | null | undefined
}

/**
 * Normalizes encounter scoping segment matching `listAgentSessions` / `searchAgentSessions`:
 * - `undefined` or `'__all__'` -> `'__all__'` (all sessions across encounters)
 * - `null` -> `'__none__'` (general / non-encounter sessions)
 * - `string` -> exact encounter ID
 */
export function normalizeAgentEncounterScope(
  encounterId: string | null | undefined,
): string {
  if (encounterId === undefined || encounterId === AGENT_SESSION_SCOPE_ALL) {
    return AGENT_SESSION_SCOPE_ALL
  }
  return encounterId ?? AGENT_SESSION_SCOPE_NONE
}

export const agentQueryKeys = {
  sessionsRoot: () => [AGENT_SESSIONS_QUERY_ROOT] as const,

  /** Shared invalidation prefix for all session lists belonging to the same actor scope. */
  sessionListScope: (scope: AgentActorScope) =>
    [AGENT_SESSIONS_QUERY_ROOT, 'list', scope.workspaceId, scope.epoch, scope.roleCode] as const,

  /** Full cross-encounter session list (`/chat` and `/agents`). */
  sessionListAll: (scope: AgentActorScope) =>
    [
      AGENT_SESSIONS_QUERY_ROOT,
      'list',
      scope.workspaceId,
      scope.epoch,
      scope.roleCode,
      AGENT_SESSION_SCOPE_ALL,
    ] as const,

  /** Encounter-scoped session list (workbench sidebar; `null` maps to `'__none__'`). */
  sessionList: (scope: AgentActorScope, encounterId: string | null) =>
    [
      AGENT_SESSIONS_QUERY_ROOT,
      'list',
      scope.workspaceId,
      scope.epoch,
      scope.roleCode,
      encounterId ?? AGENT_SESSION_SCOPE_NONE,
    ] as const,

  sessionDetailsRoot: () => [AGENT_SESSIONS_QUERY_ROOT, 'detail'] as const,

  sessionDetail: (sessionId: string | null) =>
    [AGENT_SESSIONS_QUERY_ROOT, 'detail', sessionId] as const,

  sessionContextPrefix: (sessionId: string | null) =>
    [AGENT_SESSIONS_QUERY_ROOT, 'context', sessionId] as const,

  sessionContext: (sessionId: string | null, latestCallId?: string | null) =>
    [AGENT_SESSIONS_QUERY_ROOT, 'context', sessionId, latestCallId ?? 'none'] as const,

  modelCallDetail: (sessionId: string | null, callId?: string | null) =>
    [AGENT_SESSIONS_QUERY_ROOT, 'model-call', sessionId, callId ?? 'none'] as const,

  sessionSearchRoot: () => [AGENT_SESSIONS_QUERY_ROOT, 'search'] as const,

  sessionSearchScope: (scope: AgentActorScope) =>
    [
      AGENT_SESSIONS_QUERY_ROOT,
      'search',
      scope.workspaceId,
      scope.epoch,
      scope.roleCode,
    ] as const,

  sessionSearch: (
    scope: {
      readonly workspaceId?: string | undefined
      readonly epoch?: string | undefined
      readonly roleCode?: string | undefined
    } | undefined,
    encounterId: string | null | undefined,
    query: string,
  ) =>
    [
      AGENT_SESSIONS_QUERY_ROOT,
      'search',
      scope?.workspaceId ?? '__default__',
      scope?.epoch ?? '__default__',
      scope?.roleCode ?? '__default__',
      normalizeAgentEncounterScope(encounterId),
      query,
    ] as const,

  /**
   * Intentionally outside `AGENT_SESSIONS_QUERY_ROOT` so `activeMutationVersion`
   * workspace invalidations continue refreshing clinical `@` entity mentions after HIS writes.
   */
  clinicalEntities: ({ sessionId, encounterId, caseId }: AgentClinicalEntitiesKeyInput) =>
    [
      'agent-clinical-entities',
      sessionId ?? '__draft__',
      encounterId ?? AGENT_SESSION_SCOPE_NONE,
      caseId ?? AGENT_SESSION_SCOPE_NONE,
    ] as const,

  capabilitiesRoot: () => ['agent-capabilities'] as const,

  capabilities: (roleCode?: string | null) =>
    ['agent-capabilities', roleCode ?? '__current__'] as const,

  executionPolicy: (workspaceId?: string | null) =>
    ['agent-execution-policy', workspaceId ?? '__current__'] as const,

  clinicianMemories: (scope?: AgentMemoryScope) =>
    [
      'clinician-memories',
      scope?.workspaceId ?? '__current__',
      scope?.roleCode ?? '__current__',
    ] as const,

  llmProviderStatus: () => ['llm-provider-status'] as const,
  llmProviderCatalog: () => ['llm-provider-catalog'] as const,
  devReflectionsRoot: () => ['dev-reflections'] as const,
  devReflections: (statusFilter: 'all' | 'pending' | 'saved' | 'dismissed') =>
    ['dev-reflections', statusFilter] as const,
} as const

/**
 * Returns true for Agent session list / detail / context / model-call / search queries.
 * Returns false for `agent-clinical-entities` and all HIS workspace queries so workbench
 * mutation invalidation refreshes clinical entities & HIS views without clobbering live sessions.
 */
export function isAgentSessionQueryKey(queryKey: readonly unknown[]): boolean {
  return queryKey[0] === AGENT_SESSIONS_QUERY_ROOT
}

/**
 * Authoritatively writes an `AgentSessionDetail` into the unified TanStack Query cache.
 * Cancels any in-flight `GET` for the same session synchronously first so stale network
 * responses cannot overwrite newer SSE snapshots or mutation responses.
 * Returns the committed `AgentSessionDetail` (which may preserve a newer SSE snapshot when `mergeNewer` is true).
 */
export function writeSessionDetailCache(
  queryClient: QueryClient,
  detail: AgentSessionDetail,
  options?: { readonly mergeNewer?: boolean | undefined },
): AgentSessionDetail {
  const detailKey = agentQueryKeys.sessionDetail(detail.session.sessionId)
  void queryClient.cancelQueries({ queryKey: detailKey, exact: true })
  if (options?.mergeNewer) {
    const committed = queryClient.setQueryData<AgentSessionDetail>(
      detailKey,
      current => mergeNewerSessionDetail(current, detail),
    )
    return committed ?? detail
  }
  queryClient.setQueryData<AgentSessionDetail>(detailKey, detail)
  return detail
}

/**
 * Patches only the `session` summary inside a cached `AgentSessionDetail` (e.g. after rename
 * or settings update), cancelling any in-flight detail `GET` first. When the cache is still cold
 * (`undefined`), cancels any pre-PATCH in-flight `GET` and invalidates the query so mounted
 * observers immediately fetch the post-PATCH detail instead of stranding in `pending/idle`.
 */
export function patchSessionSummaryInDetailCache(
  queryClient: QueryClient,
  summary: AgentSessionSummary,
): void {
  const detailKey = agentQueryKeys.sessionDetail(summary.sessionId)
  const existing = queryClient.getQueryData<AgentSessionDetail>(detailKey)
  if (existing === undefined) {
    void queryClient.cancelQueries({ queryKey: detailKey, exact: true }).then(() => {
      void queryClient.invalidateQueries({ queryKey: detailKey, exact: true })
    })
    return
  }
  void queryClient.cancelQueries({ queryKey: detailKey, exact: true })
  queryClient.setQueryData<AgentSessionDetail>(
    detailKey,
    current => (current === undefined ? current : { ...current, session: summary }),
  )
}

/**
 * Patches matching cached session lists in place (`'__all__'` plus the encounter scope that
 * owns `summary`) without leaking cross-encounter sessions into unrelated sidebar caches.
 */
export function patchSessionSummaryInLists(
  queryClient: QueryClient,
  actorScope: AgentActorScope,
  summary: AgentSessionSummary,
  options?: { readonly insertIfMissing?: boolean | undefined },
): void {
  const targetEncounterScope = summary.scope.encounterId ?? AGENT_SESSION_SCOPE_NONE
  const insertIfMissing = options?.insertIfMissing ?? false
  queryClient.setQueriesData<ListAgentSessionsResponse>(
    {
      queryKey: agentQueryKeys.sessionListScope(actorScope),
      predicate: (query) => {
        const listScope = query.queryKey[5]
        return listScope === AGENT_SESSION_SCOPE_ALL || listScope === targetEncounterScope
      },
    },
    (current) => {
      if (current === undefined) return current
      let matched = false
      const nextSessions = current.sessions.map((item) => {
        if (item.sessionId !== summary.sessionId) return item
        matched = true
        return summary
      })
      if (matched) {
        return { ...current, sessions: nextSessions }
      }
      if (!insertIfMissing) return current
      return { ...current, sessions: [summary, ...current.sessions] }
    },
  )
  queryClient.setQueriesData<SearchAgentSessionsResponse>(
    { queryKey: agentQueryKeys.sessionSearchRoot() },
    (current) => {
      if (current === undefined) return current
      let matched = false
      const nextMatches = current.matches.map((match) => {
        if (match.session.sessionId !== summary.sessionId) return match
        matched = true
        return { ...match, session: summary }
      })
      return matched ? { ...current, matches: nextMatches } : current
    },
  )
}

/**
 * Removes a deleted session from its detail cache, cached session lists, and search caches for the actor.
 */
export function removeSessionFromCaches(
  queryClient: QueryClient,
  actorScope: AgentActorScope,
  sessionId: string,
): void {
  queryClient.removeQueries({
    queryKey: agentQueryKeys.sessionDetail(sessionId),
    exact: true,
  })
  queryClient.setQueriesData<ListAgentSessionsResponse>(
    { queryKey: agentQueryKeys.sessionListScope(actorScope) },
    (current) => (current === undefined
      ? current
      : { ...current, sessions: current.sessions.filter(item => item.sessionId !== sessionId) }),
  )
  queryClient.setQueriesData<SearchAgentSessionsResponse>(
    { queryKey: agentQueryKeys.sessionSearchRoot() },
    (current) => (current === undefined
      ? current
      : {
          ...current,
          matches: current.matches.filter(match => match.session.sessionId !== sessionId),
        }),
  )
}
