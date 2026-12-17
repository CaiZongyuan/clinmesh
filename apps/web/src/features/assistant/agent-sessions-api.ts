import {
  agentCapabilitiesManifestSchema,
} from '@clinmesh/contracts/agent-capabilities'
import {
  agentDevReflectionSettingsSchema,
  agentSessionDetailSchema,
  agentSessionSseEventSchema,
  agentSessionSummarySchema,
  clinicalEntitiesResponseSchema,
  exportAgentSessionResponseSchema,
  listAgentDevReflectionsResponseSchema,
  listAgentSessionsResponseSchema,
  listClinicianMemoryResponseSchema,
  LLM_RUNTIME_HEADERS,
  llmProviderCatalogResponseSchema,
  llmProviderStatusResponseSchema,
  modelCallDetailResponseSchema,
  resolveAgentDevReflectionResponseSchema,
  resolveAmbientFieldProvenanceResponseSchema,
  searchAgentSessionsResponseSchema,
  sessionContextResponseSchema,
  sideChatResponseSchema,
  syncActiveLlmProviderResponseSchema,
  testLlmProviderResponseSchema,
  triggerAmbientConsultationResponseSchema,
  type AgentSessionDetail,
  type AgentSessionSseEvent,
  type CompactAgentSessionRequest,
  type CreateAgentSessionRequest,
  type CreateClinicianMemoryRequest,
  type ForkAgentSessionRequest,
  type RenameAgentSessionRequest,
  type ResetAgentSessionRequest,
  type ResolveAgentApprovalRequest,
  type ResolveAgentDevReflectionRequest,
  type ResolveAmbientFieldProvenanceRequest,
  type SendAgentMessageRequest,
  type SideChatRequest,
  type SubmitAgentUiBridgeResultRequest,
  type SyncActiveLlmProviderResponse,
  type TestLlmProviderRequest,
  type TriggerAmbientConsultationRequest,
  type UpdateAgentDevReflectionSettingsRequest,
  type UpdateClinicianMemoryRequest,
} from '@clinmesh/contracts/agent-sessions'
import { z } from 'zod'
import { apiGet, apiMutation, resolveApiPath } from '../../shell/api-client.ts'
import { buildLlmRequestHeaders, readRestorableModelSettings, type StoredLlmSettings } from '../../shell/llm-settings-storage.ts'

const renameResponseSchema = z.object({ session: agentSessionSummarySchema }).strict()
const deleteResponseSchema = z.object({ deleted: z.literal(true) }).strict()
const recallQueueResponseSchema = z.object({
  recalled: z.boolean(),
  content: z.string(),
  detail: agentSessionDetailSchema,
}).strict()

export function getAgentCapabilities(signal?: AbortSignal) {
  return apiGet('/api/agents/capabilities', agentCapabilitiesManifestSchema, signal)
}

export function getLlmProviderStatus(signal?: AbortSignal) {
  return apiGet('/api/agents/providers/status', llmProviderStatusResponseSchema, signal)
}

export function getLlmProviderCatalog(
  options: { refresh?: boolean; signal?: AbortSignal } = {},
) {
  const suffix = options.refresh ? '?refresh=1' : ''
  return apiGet(`/api/agents/providers/catalog${suffix}`, llmProviderCatalogResponseSchema, options.signal)
}

export function testLlmProvider(
  request: TestLlmProviderRequest,
  apiKey: string,
  signal?: AbortSignal,
) {
  const trimmedKey = apiKey.trim()
  return apiMutation(
    '/api/agents/providers/test',
    testLlmProviderResponseSchema,
    request,
    {
      extraHeaders: trimmedKey.length > 0 ? { [LLM_RUNTIME_HEADERS.apiKey]: trimmedKey } : {},
      ...(signal === undefined ? {} : { signal }),
    },
  )
}

export function syncActiveLlmProvider(
  settings?: StoredLlmSettings,
  signal?: AbortSignal,
): Promise<SyncActiveLlmProviderResponse> {
  return apiMutation(
    '/api/agents/providers/active',
    syncActiveLlmProviderResponseSchema,
    {},
    {
      extraHeaders: buildLlmRequestHeaders('assistant', settings),
      ...(signal === undefined ? {} : { signal }),
    },
  )
}

export async function restoreWorkspaceModel(userId: string, workspaceId: string): Promise<void> {
  const settings = readRestorableModelSettings(userId, workspaceId)
  if (!settings) return
  const headers = buildLlmRequestHeaders('assistant', settings)
  if (Object.keys(headers).length === 0) return
  await apiMutation('/api/agents/providers/active', syncActiveLlmProviderResponseSchema, {}, {
    extraHeaders: { ...headers, 'x-clinmesh-restore-workspace': workspaceId, 'x-clinmesh-restore-user': userId },
  }).catch(() => undefined)
}

export function syncActiveLlmProviderBestEffort(settings?: StoredLlmSettings): Promise<void> {
  return syncActiveLlmProvider(settings)
    .then(() => undefined)
    .catch(() => undefined)
}

export function listAgentSessions(encounterId?: string | null, signal?: AbortSignal) {
  const query = encounterId === undefined
    ? ''
    : `?encounterId=${encodeURIComponent(encounterId ?? '__none__')}`
  return apiGet(`/api/agents/sessions${query}`, listAgentSessionsResponseSchema, signal)
}

export function searchAgentSessions(
  q: string,
  encounterId?: string | null,
  signal?: AbortSignal,
) {
  const params = new URLSearchParams({ q })
  if (encounterId !== undefined) {
    params.set('encounterId', encounterId ?? '__none__')
  }
  return apiGet(`/api/agents/sessions/search?${params.toString()}`, searchAgentSessionsResponseSchema, signal)
}

export function createAgentSession(input: CreateAgentSessionRequest) {
  return apiMutation('/api/agents/sessions', agentSessionDetailSchema, input)
}

export function getAgentSession(sessionId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}`,
    agentSessionDetailSchema,
    signal,
  )
}

export function getAgentSessionContext(sessionId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/context`,
    sessionContextResponseSchema,
    signal,
  )
}

export function getAgentModelCallDetail(
  sessionId: string,
  callId: string,
  signal?: AbortSignal,
) {
  return apiGet(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/model-calls/${encodeURIComponent(callId)}`,
    modelCallDetailResponseSchema,
    signal,
  )
}

export function updateAgentSession(sessionId: string, input: RenameAgentSessionRequest) {
  return apiMutation(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}`,
    renameResponseSchema,
    input,
    { method: 'PATCH' },
  )
}

export function renameAgentSession(sessionId: string, title: string) {
  return updateAgentSession(sessionId, { title })
}

export function deleteAgentSession(sessionId: string) {
  return apiMutation(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}`,
    deleteResponseSchema,
    undefined,
    { method: 'DELETE' },
  )
}

export function forkAgentSession(sessionId: string, input: ForkAgentSessionRequest = {}) {
  return apiMutation(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/fork`,
    agentSessionDetailSchema,
    input,
  )
}

export function sendAgentMessage(sessionId: string, input: SendAgentMessageRequest) {
  return apiMutation(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/messages`,
    agentSessionDetailSchema,
    input,
    {
      extraHeaders: buildLlmRequestHeaders('assistant'),
    },
  )
}

export function triggerAmbientConsultationEvent(
  sessionId: string,
  input: TriggerAmbientConsultationRequest,
) {
  return apiMutation(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/ambient-events`,
    triggerAmbientConsultationResponseSchema,
    input,
    {
      extraHeaders: buildLlmRequestHeaders('assistant'),
    },
  )
}

export function resolveAmbientFieldProvenance(
  sessionId: string,
  input: ResolveAmbientFieldProvenanceRequest,
) {
  return apiMutation(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/ambient-provenance`,
    resolveAmbientFieldProvenanceResponseSchema,
    input,
  )
}

export function recallQueuedAgentInput(sessionId: string, submissionId: number) {
  return apiMutation(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/queue/${submissionId}`,
    recallQueueResponseSchema,
    undefined,
    { method: 'DELETE' },
  )
}

export function compactAgentSession(sessionId: string, input: CompactAgentSessionRequest = {}) {
  return apiMutation(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/compact`,
    agentSessionDetailSchema,
    input,
    {
      extraHeaders: buildLlmRequestHeaders('assistant'),
    },
  )
}

export function resetAgentSession(sessionId: string, input: ResetAgentSessionRequest = {}) {
  return apiMutation(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/reset`,
    agentSessionDetailSchema,
    input,
  )
}

export function askSideChatQuestion(sessionId: string, input: SideChatRequest) {
  return apiMutation(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/side-question`,
    sideChatResponseSchema,
    input,
    {
      extraHeaders: buildLlmRequestHeaders('assistant'),
    },
  )
}

export function askStandaloneSideChatQuestion(input: SideChatRequest) {
  return apiMutation(
    '/api/agents/side-question',
    sideChatResponseSchema,
    input,
    {
      extraHeaders: buildLlmRequestHeaders('assistant'),
    },
  )
}

export function listClinicalEntities(sessionId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/clinical-entities`,
    clinicalEntitiesResponseSchema,
    signal,
  )
}

export function listScopeClinicalEntities(
  scope: { encounterId: string | null; caseId: string | null },
  signal?: AbortSignal,
) {
  const params = new URLSearchParams()
  if (scope.encounterId !== null) params.set('encounterId', scope.encounterId)
  if (scope.caseId !== null) params.set('caseId', scope.caseId)
  const suffix = params.toString()
  return apiGet(
    `/api/agents/clinical-entities${suffix.length > 0 ? `?${suffix}` : ''}`,
    clinicalEntitiesResponseSchema,
    signal,
  )
}

export function exportAgentSession(sessionId: string, signal?: AbortSignal) {
  return apiGet(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/export`,
    exportAgentSessionResponseSchema,
    signal,
  )
}

export function listClinicianMemories(signal?: AbortSignal) {
  return apiGet('/api/agents/memory', listClinicianMemoryResponseSchema, signal)
}

export function createClinicianMemory(input: CreateClinicianMemoryRequest) {
  return apiMutation('/api/agents/memory', listClinicianMemoryResponseSchema, input)
}

export function updateClinicianMemory(memoryId: string, input: UpdateClinicianMemoryRequest) {
  return apiMutation(
    `/api/agents/memory/${encodeURIComponent(memoryId)}`,
    listClinicianMemoryResponseSchema,
    input,
    { method: 'PATCH' },
  )
}

export function deleteClinicianMemory(memoryId: string) {
  return apiMutation(
    `/api/agents/memory/${encodeURIComponent(memoryId)}`,
    listClinicianMemoryResponseSchema,
    undefined,
    { method: 'DELETE' },
  )
}

const uiBridgeResultResponseSchema = z.object({ delivered: z.boolean() }).strict()

export function resolveAgentApproval(
  sessionId: string,
  approvalId: string,
  input: ResolveAgentApprovalRequest,
) {
  return apiMutation(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
    agentSessionDetailSchema,
    input,
    {
      extraHeaders: buildLlmRequestHeaders('assistant'),
    },
  )
}

export function submitAgentUiBridgeResult(
  sessionId: string,
  requestId: string,
  input: SubmitAgentUiBridgeResultRequest,
) {
  return apiMutation(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/ui-bridge/${encodeURIComponent(requestId)}`,
    uiBridgeResultResponseSchema,
    input,
    {
      extraHeaders: buildLlmRequestHeaders('assistant'),
    },
  )
}

const devReflectionSettingsEnvelopeSchema = z.object({
  settings: agentDevReflectionSettingsSchema,
}).strict()

export function listAgentDevReflections(
  status: 'all' | 'pending' | 'saved' | 'dismissed' = 'all',
  signal?: AbortSignal,
) {
  const suffix = status === 'all' ? '' : `?status=${encodeURIComponent(status)}`
  return apiGet(`/api/agents/dev-reflections${suffix}`, listAgentDevReflectionsResponseSchema, signal)
}

export function updateAgentDevReflectionSettings(input: UpdateAgentDevReflectionSettingsRequest) {
  return apiMutation(
    '/api/agents/dev-reflections/settings',
    devReflectionSettingsEnvelopeSchema,
    input,
    { method: 'PATCH' },
  )
}

export function resetAgentDevReflectionSettings() {
  return apiMutation(
    '/api/agents/dev-reflections/settings/reset',
    devReflectionSettingsEnvelopeSchema,
    {},
  )
}

export function resolveAgentDevReflection(
  sessionId: string,
  reflectionId: string,
  input: ResolveAgentDevReflectionRequest,
) {
  return apiMutation(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/dev-reflections/${encodeURIComponent(reflectionId)}`,
    resolveAgentDevReflectionResponseSchema,
    input,
  )
}

export function stopAgentSession(sessionId: string) {
  return apiMutation(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/stop`,
    agentSessionDetailSchema,
    {},
  )
}

export function retryLatestAgentMessage(sessionId: string) {
  return apiMutation(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/retry`,
    agentSessionDetailSchema,
    {},
    {
      extraHeaders: buildLlmRequestHeaders('assistant'),
    },
  )
}

export function applyAgentSessionSseEvent(
  current: AgentSessionDetail | null,
  event: AgentSessionSseEvent,
): AgentSessionDetail | null {
  switch (event.type) {
    case 'snapshot':
      return event.detail
    case 'live-delta': {
      if (current === null || current.session.sessionId !== event.sessionId) {
        return null
      }
      const nextMessages = current.messages.filter(msg => !msg.streaming)
      if (event.patchedMessages !== undefined && event.patchedMessages.length > 0) {
        const patchedById = new Map(event.patchedMessages.map(msg => [msg.id, msg]))
        for (let i = 0; i < nextMessages.length; i += 1) {
          const existing = nextMessages[i]
          if (existing === undefined) continue
          const replacement = patchedById.get(existing.id)
          if (replacement !== undefined) {
            nextMessages[i] = replacement
          }
        }
      }
      if (event.liveMessage !== null) {
        nextMessages.push(event.liveMessage)
      }
      return {
        ...current,
        session: {
          ...current.session,
          status: event.status,
          lastError: event.lastError,
          updatedAt: event.updatedAt,
          messageCount: event.messageCount,
        },
        messages: nextMessages,
        canRetryLatest: event.canRetryLatest,
        ...(event.queuedInputs !== undefined ? { queuedInputs: event.queuedInputs } : {}),
        ...(event.retryState !== undefined ? { retryState: event.retryState } : {}),
        ...(event.compactionState !== undefined ? { compactionState: event.compactionState } : {}),
      }
    }
    case 'status-patch': {
      if (current === null || current.session.sessionId !== event.sessionId) {
        return null
      }
      return {
        ...current,
        ...(event.session !== undefined ? { session: event.session } : {}),
        ...(event.canRetryLatest !== undefined ? { canRetryLatest: event.canRetryLatest } : {}),
        ...(event.latestContextCall !== undefined ? { latestContextCall: event.latestContextCall } : {}),
        ...(event.queuedInputs !== undefined ? { queuedInputs: event.queuedInputs } : {}),
        ...(event.retryState !== undefined ? { retryState: event.retryState } : {}),
        ...(event.compactionState !== undefined ? { compactionState: event.compactionState } : {}),
        ...(event.pendingApprovals !== undefined ? { pendingApprovals: event.pendingApprovals } : {}),
        ...(event.pendingUiRequests !== undefined ? { pendingUiRequests: event.pendingUiRequests } : {}),
        ...(event.devReflections !== undefined ? { devReflections: event.devReflections } : {}),
        ...(event.pendingOpenArtifactWakes !== undefined
          ? { pendingOpenArtifactWakes: event.pendingOpenArtifactWakes }
          : {}),
        ...(event.ambientState !== undefined ? { ambientState: event.ambientState } : {}),
        ...(event.mutationVersion !== undefined ? { mutationVersion: event.mutationVersion } : {}),
      }
    }
    case 'heartbeat':
    case 'error':
      return current
  }
}

export function subscribeAgentSessionEvents(
  sessionId: string,
  handlers: {
    onSnapshot: (detail: AgentSessionDetail) => void
    onError?: () => void
    onOpen?: () => void
    resyncSnapshot?: (sessionId: string, signal: AbortSignal) => Promise<AgentSessionDetail>
    resyncRetryBaseMs?: number
    resyncCooldownMs?: number
  },
): () => void {
  if (typeof EventSource === 'undefined') return () => {}
  const url = resolveApiPath(`/api/agents/sessions/${encodeURIComponent(sessionId)}/events`, 'GET')
  const source = new EventSource(url, { withCredentials: true })
  const fetchSnapshot = handlers.resyncSnapshot ?? getAgentSession
  const retryBaseMs = Math.max(5, handlers.resyncRetryBaseMs ?? 250)
  const cooldownMs = Math.max(retryBaseMs, handlers.resyncCooldownMs ?? 1_000)
  const MAX_AUTO_RESYNC_RETRIES = 5

  let closed = false
  let hasOpenedOnce = false
  let lastSeq: number | null = null
  let lastObservedSeq: number | null = null
  let latestDetail: AgentSessionDetail | null = null
  let awaitingResync = false
  let resyncInFlight = false
  let resyncPending = false
  let resyncRetryAttempt = 0
  let resyncRetryTimer: ReturnType<typeof setTimeout> | null = null
  let resyncController: AbortController | null = null

  const clearRetryTimer = () => {
    if (resyncRetryTimer !== null) {
      clearTimeout(resyncRetryTimer)
      resyncRetryTimer = null
    }
  }

  const cancelPendingResync = () => {
    clearRetryTimer()
    resyncPending = false
    resyncRetryAttempt = 0
    if (resyncController !== null) {
      resyncController.abort()
      resyncController = null
    }
    resyncInFlight = false
  }

  const scheduleDelayedResync = (delayMs: number) => {
    if (closed || !awaitingResync || resyncRetryTimer !== null) return
    resyncRetryTimer = setTimeout(() => {
      resyncRetryTimer = null
      if (!closed && awaitingResync) {
        triggerResync()
      }
    }, delayMs)
  }

  const scheduleErrorRetry = () => {
    if (closed || !awaitingResync || resyncRetryTimer !== null) return
    resyncRetryAttempt += 1
    if (resyncRetryAttempt <= MAX_AUTO_RESYNC_RETRIES) {
      const delayMs = Math.min(5_000, retryBaseMs * (2 ** (resyncRetryAttempt - 1)))
      scheduleDelayedResync(delayMs)
    }
  }

  const triggerResync = () => {
    if (closed) return
    awaitingResync = true
    clearRetryTimer()
    if (resyncInFlight) {
      resyncPending = true
      return
    }
    resyncInFlight = true
    resyncPending = false
    const anchorSeq = lastObservedSeq
    resyncController = new AbortController()
    const { signal } = resyncController
    void fetchSnapshot(sessionId, signal)
      .then((fresh) => {
        if (closed || signal.aborted) return
        resyncRetryAttempt = 0
        // Never replay unversioned pre-GET deltas over an authoritative GET response.
        latestDetail = fresh
        handlers.onSnapshot(fresh)

        if (!resyncPending && lastObservedSeq === anchorSeq) {
          lastSeq = anchorSeq
          awaitingResync = false
        } else if (!resyncPending) {
          // Active stream advanced during GET: coalesce at a bounded cooldown instead of
          // replaying unversioned deltas or tightly looping full GETs.
          scheduleDelayedResync(cooldownMs)
        }
      })
      .catch(() => {
        if (closed || signal.aborted) return
        handlers.onError?.()
        scheduleErrorRetry()
      })
      .finally(() => {
        if (resyncController?.signal === signal) {
          resyncController = null
          resyncInFlight = false
        }
        if (resyncPending && !closed) {
          resyncPending = false
          triggerResync()
        }
      })
  }

  const handlePayload = (event: MessageEvent<string>) => {
    if (closed) return
    let raw: unknown
    try {
      raw = JSON.parse(event.data)
    } catch {
      triggerResync()
      return
    }
    const parsed = agentSessionSseEventSchema.safeParse(raw)
    if (!parsed.success) {
      triggerResync()
      return
    }

    const payload = parsed.data
    if (payload.type === 'heartbeat') return
    if (payload.type === 'error') {
      handlers.onError?.()
      return
    }

    if (payload.type === 'snapshot') {
      cancelPendingResync()
      awaitingResync = false
      lastSeq = payload.seq
      lastObservedSeq = payload.seq
      latestDetail = payload.detail
      handlers.onSnapshot(payload.detail)
      return
    }

    // Incremental event (`live-delta` or `status-patch`): enforce strict contiguous `seq` ordering.
    if (lastObservedSeq === null || payload.seq > lastObservedSeq) {
      lastObservedSeq = payload.seq
    }
    if (lastSeq !== null && payload.seq <= lastSeq) {
      return
    }
    if (awaitingResync) {
      if (!resyncInFlight && resyncRetryTimer === null) {
        resyncRetryAttempt = 0
        triggerResync()
      }
      return
    }
    if (latestDetail === null || lastSeq === null || payload.seq !== lastSeq + 1) {
      triggerResync()
      return
    }

    const merged = applyAgentSessionSseEvent(latestDetail, payload)
    if (merged === null) {
      triggerResync()
      return
    }
    lastSeq = payload.seq
    latestDetail = merged
    handlers.onSnapshot(merged)
  }

  const handleOpen = () => {
    if (closed) return
    if (hasOpenedOnce) {
      lastSeq = null
      lastObservedSeq = null
      triggerResync()
    } else {
      hasOpenedOnce = true
    }
    handlers.onOpen?.()
  }

  const handleError = (event: Event) => {
    if (closed) return
    if ('data' in event && typeof (event as MessageEvent<unknown>).data === 'string') {
      handlePayload(event as MessageEvent<string>)
      return
    }
    handlers.onError?.()
  }

  const payloadListener = handlePayload as EventListener
  source.addEventListener('snapshot', payloadListener)
  source.addEventListener('live-delta', payloadListener)
  source.addEventListener('status-patch', payloadListener)
  source.addEventListener('heartbeat', payloadListener)
  source.addEventListener('open', handleOpen)
  source.addEventListener('error', handleError)

  return () => {
    closed = true
    cancelPendingResync()
    source.removeEventListener('snapshot', payloadListener)
    source.removeEventListener('live-delta', payloadListener)
    source.removeEventListener('status-patch', payloadListener)
    source.removeEventListener('heartbeat', payloadListener)
    source.removeEventListener('open', handleOpen)
    source.removeEventListener('error', handleError)
    source.close()
  }
}

function measureSessionContentProgress(detail: AgentSessionDetail): number {
  let total = 0
  for (const msg of detail.messages) {
    for (const block of msg.blocks) {
      switch (block.type) {
        case 'text':
          total += block.text.length
          break
        case 'thinking':
          total += block.thinking.length
          break
        case 'tool-call':
          total += block.argumentsJson.length
            + (block.output?.length ?? 0)
            + (block.status === 'done' || block.status === 'error' ? 2 : block.status === 'running' ? 1 : 0)
          break
        case 'widget':
          total += (block.previewHtml?.length ?? 0)
            + (block.contentBytes ?? 0)
            + block.revision
            + (block.status === 'ready' || block.status === 'error' ? 2 : 0)
          break
        case 'artifact':
          total += block.revision + block.title.length + (block.status === 'ready' ? 1 : 0)
          break
        case 'open-artifact':
          total += block.title.length + (block.status === 'ready' ? 1 : 0)
          break
      }
    }
  }
  return total
}

/**
 * Prevents an older HTTP mutation response (such as `POST /messages` taken right after
 * `submit()` while a fast turn is still running) from rolling back a newer live SSE
 * snapshot that has already arrived for the same session.
 */
export function mergeNewerSessionDetail(
  current: AgentSessionDetail | null | undefined,
  incoming: AgentSessionDetail,
): AgentSessionDetail {
  if (current == null || current.session.sessionId !== incoming.session.sessionId) {
    return incoming
  }
  if (current.messages.length > incoming.messages.length) {
    return current
  }
  if (current.messages.length < incoming.messages.length) {
    return incoming
  }
  if (current.messages.at(-1)?.id === incoming.messages.at(-1)?.id) {
    const currentBlocks = current.messages.reduce((sum, msg) => sum + msg.blocks.length, 0)
    const incomingBlocks = incoming.messages.reduce((sum, msg) => sum + msg.blocks.length, 0)
    if (currentBlocks > incomingBlocks) {
      return current
    }
    if (currentBlocks < incomingBlocks) {
      return incoming
    }
    const currentProgress = measureSessionContentProgress(current)
    const incomingProgress = measureSessionContentProgress(incoming)
    if (currentProgress > incomingProgress) {
      return current
    }
    if (currentProgress < incomingProgress) {
      return incoming
    }
    if (
      current.session.status !== 'running'
      && incoming.session.status === 'running'
      && current.session.updatedAt >= incoming.session.updatedAt
    ) {
      return current
    }
    if (
      current.session.updatedAt > incoming.session.updatedAt
      && (current.queuedInputs?.length ?? 0) >= (incoming.queuedInputs?.length ?? 0)
      && (current.pendingApprovals?.length ?? 0) === (incoming.pendingApprovals?.length ?? 0)
      && (current.pendingOpenArtifactWakes?.length ?? 0) === (incoming.pendingOpenArtifactWakes?.length ?? 0)
    ) {
      return current
    }
  }
  return incoming
}
