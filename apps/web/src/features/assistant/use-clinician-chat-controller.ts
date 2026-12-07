import type {
  AgentContentBlock,
  AgentSessionDetail,
  AgentSessionMessage,
  AgentSessionSummary,
  ClinicalEntityMention,
  ListAgentSessionsResponse,
} from '@clinmesh/contracts/agent-sessions'
import type { SessionContext } from '@clinmesh/contracts/his'
import type { GenUiMode } from '@clinmesh/contracts/openui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  compactAgentSession,
  createAgentSession,
  deleteAgentSession,
  exportAgentSession,
  forkAgentSession,
  getAgentSession,
  getLlmProviderCatalog,
  listAgentSessions,
  listClinicalEntities,
  listScopeClinicalEntities,
  recallQueuedAgentInput,
  renameAgentSession,
  resetAgentSession,
  resolveAgentApproval,
  resolveAgentDevReflection,
  retryLatestAgentMessage,
  sendAgentMessage,
  stopAgentSession,
  subscribeAgentSessionEvents,
  updateAgentSession,
} from './agent-sessions-api.ts'
import { ApiClientError } from '../../shell/api-client.ts'
import { useLlmSettings } from '../../shell/llm-settings-storage.ts'
import { useSpaceNavigationStore } from '../../shell/space-navigation-store.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import {
  agentQueryKeys,
  patchSessionSummaryInDetailCache,
  patchSessionSummaryInLists,
  removeSessionFromCaches,
  writeSessionDetailCache,
  type AgentActorScope,
} from './agent-query-keys.ts'
import type { ComposerSendMode } from './assistant-composer.tsx'
import { playAssistantSoundCue } from './assistant-sound-cues.ts'
import {
  useActiveTurnId,
  useCompositorSmoothFollow,
  useDocumentSleepAttribute,
} from './assistant-stream-motion.ts'
import {
  extractMessagePlainText,
  groupConversationMessages,
  resolveBranchEditPoint,
} from './assistant-turn-components.tsx'
import { useAssistantUxPreferences } from './assistant-ux-storage.ts'
import { useChatAttachments } from './use-chat-attachments.ts'

export const PROVIDER_CONFIG_ERROR_CODES = new Set([
  'LLM_PROVIDER_UNCONFIGURED',
  'LLM_AUTH_FAILED',
  'LLM_RATE_LIMITED',
  'LLM_TIMEOUT',
  'LLM_REQUEST_FAILED',
  'AI_AUTH_FAILED',
])

/**
 * 503 error codes guaranteed to be rejected before turn submission in ClinMesh server.
 * Unstructured gateway/reverse-proxy 503 responses are NOT in this set and must reconcile
 * via `getAgentSession` before cleaning up a freshly created or forked session.
 */
const CONFIRMED_PRE_SUBMISSION_503_CODES = new Set([
  'LLM_PROVIDER_UNCONFIGURED',
])

export interface ClinicianChatNewSessionScope {
  readonly encounterId: string | null
  readonly caseId: string | null
  readonly patientId: string | null
  readonly patientName?: string | null | undefined
}

export interface PendingBranchEdit {
  readonly sourceSessionId: string
  readonly sourceMessageId: string
  readonly atEntryId: number | null
  readonly turnIndex: number
  readonly previousDraft: string
  readonly customInstructions: string | null
  readonly autoCompact: boolean
}

export interface FocusedArtifactContext {
  readonly artifactId: string
  readonly versionId: string
  readonly title: string
}

export type ReadyArtifactBlock = Extract<AgentContentBlock, { type: 'artifact' }>

export interface UseClinicianChatControllerOptions {
  readonly locale: WorkspaceLocale
  readonly session: SessionContext
  /**
   * Session list scoping mode:
   * - `undefined` -> full cross-encounter list (`/chat`, key `'__all__'`)
   * - `string | null` -> encounter-scoped list (workbench sidebar, key `encounterId ?? '__none__'`)
   */
  readonly listEncounterId?: string | null | undefined
  /** Whether the surface is currently open/visible (sidebar passes `open`, `/chat` passes `true`). */
  readonly open: boolean
  /** Default `presentationEnabled` for brand-new draft sessions (`false` in sidebar, `true` in `/chat`). */
  readonly defaultPresentationEnabled: boolean
  /**
   * Clinical entity query mode:
   * - `'workbench'`: sidebar — supports draft scope via `listScopeClinicalEntities`
   * - `'session-bound'`: `/chat` — `listClinicalEntities(selectedSessionId)` only when encounter-linked
   */
  readonly clinicalEntitiesMode: 'workbench' | 'session-bound'
  /** Scope used when creating a new session (and for workbench draft clinical-entities lookup). */
  readonly newSessionScope: ClinicianChatNewSessionScope
  /**
   * Session auto-selection strategy:
   * - `'scope-list'` (sidebar): auto-select `sessions[0]` unless composing new; clear when list empties
   * - `'manual'` (`/chat`): shell controls selection from filtered rows
   */
  readonly autoSelectMode: 'scope-list' | 'manual'
  /** When defined and changed (never on initial mount), resets active session/draft/error/notice state. */
  readonly scopeResetKey?: string | undefined
  /** Poll session list every 3.5s strictly when a NON-selected session is running (`/chat`). */
  readonly pollBackgroundRunningSessions?: boolean | undefined
  /** Focused artifact context forwarded with outgoing messages. */
  readonly focusedArtifact: FocusedArtifactContext | null
  /** Container ref queried by `jumpToTurnAnchor` for `[data-turn-anchor="..."]`. */
  readonly anchorContainerRef: RefObject<HTMLElement | null>
  /** Optional cross-space handoff session pinned so encounter scope changes never evict it. */
  readonly pinnedSessionId?: string | null | undefined
  /** Called when the user explicitly starts a new draft or selects a different session. */
  readonly onReleasePinnedSession?: (() => void) | undefined
  /** Optional shell extension hooks. */
  readonly onApprovalResolved?: ((variables: { approvalId: string; approved: boolean }) => string | null | void) | undefined
  readonly onReadyArtifactBlock?: ((block: ReadyArtifactBlock) => void) | undefined
  readonly onScopeReset?: (() => void) | undefined
  readonly onSendSuccess?: ((detail: AgentSessionDetail) => void) | undefined
  readonly onSessionDeleted?: ((deletedSessionId: string, wasSelected: boolean) => void) | undefined
  readonly onSessionSelected?: ((sessionId: string | null) => void) | undefined
  readonly onStartNewDraft?: (() => void) | undefined
}

/**
 * Canonical outgoing message composer shared by workbench sidebar and full-screen `/chat`:
 * attached clinical entities -> quoted excerpt -> raw prompt text.
 */
export function composeOutgoingAgentMessage(input: {
  readonly rawText: string
  readonly quotedText: string | null
  readonly attachedEntities: readonly ClinicalEntityMention[]
}): string {
  const sections: string[] = []
  if (input.attachedEntities.length > 0) {
    sections.push(
      input.attachedEntities
        .map(entity => `[临床引用: ${entity.label}]\n${entity.detailText}`)
        .join('\n\n'),
    )
  }
  if (input.quotedText !== null && input.quotedText.trim().length > 0) {
    const quotedLines = input.quotedText
      .trim()
      .split('\n')
      .map(line => `> ${line}`)
      .join('\n')
    sections.push(quotedLines)
  }
  const trimmed = input.rawText.trim()
  if (trimmed.length > 0) {
    sections.push(trimmed)
  }
  return sections.join('\n\n').trim()
}

interface SendMutationVariables {
  readonly content: string
  readonly attachmentIds?: readonly string[] | undefined
  readonly titleCandidate?: string | undefined
  readonly whenBusy?: ComposerSendMode | undefined
  readonly branchEdit: PendingBranchEdit | null
  readonly clearDraftOnSuccess: boolean
}

export function useClinicianChatController(options: UseClinicianChatControllerOptions) {
  const {
    locale,
    session,
    listEncounterId,
    open,
    defaultPresentationEnabled,
    clinicalEntitiesMode,
    newSessionScope,
    autoSelectMode,
    scopeResetKey,
    pollBackgroundRunningSessions = false,
    focusedArtifact,
    anchorContainerRef,
    pinnedSessionId = null,
    onReleasePinnedSession,
    onApprovalResolved,
    onReadyArtifactBlock,
    onScopeReset,
    onSendSuccess,
    onSessionDeleted,
    onSessionSelected,
    onStartNewDraft,
  } = options

  const zh = locale === 'zh-CN'
  const messages = getWorkspaceMessages(locale)
  const queryClient = useQueryClient()
  const assistantUx = useAssistantUxPreferences()

  const actorScope = useMemo<AgentActorScope>(
    () => ({
      workspaceId: session.actor.workspaceId,
      epoch: session.actor.epoch,
      roleCode: session.actor.roleCode,
    }),
    [session.actor.epoch, session.actor.roleCode, session.actor.workspaceId],
  )

  const sessionsQueryKey = useMemo(
    () => (
      listEncounterId === undefined
        ? agentQueryKeys.sessionListAll(actorScope)
        : agentQueryKeys.sessionList(actorScope, listEncounterId)
    ),
    [actorScope, listEncounterId],
  )

  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null)
  const [composingNewSession, setComposingNewSession] = useState(false)
  const [draftCustomInstructions, setDraftCustomInstructions] = useState<string | null>(null)
  const [draftAutoCompact, setDraftAutoCompact] = useState(true)
  const [draftPresentationEnabled, setDraftPresentationEnabled] = useState(defaultPresentationEnabled)
  const [draftGenUiMode, setDraftGenUiMode] = useState<GenUiMode>(assistantUx.defaultGenUiMode)
  const [pendingBranchEdit, setPendingBranchEdit] = useState<PendingBranchEdit | null>(null)
  const [composerText, setComposerText] = useState('')
  const [quotedText, setQuotedText] = useState<string | null>(null)
  const [attachedEntities, setAttachedEntities] = useState<ClinicalEntityMention[]>([])
  const [selectedPassage, setSelectedPassage] = useState<string | null>(null)
  const chatAttachments = useChatAttachments({ zh })
  const llmSettings = useLlmSettings()
  const [actionError, setActionError] = useState<{ code: string; message: string } | null>(null)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)
  const [recentSentUserId, setRecentSentUserId] = useState<string | null>(null)

  const scrollerViewportRef = useRef<HTMLDivElement | null>(null)
  const scrollerContentRef = useRef<HTMLDivElement | null>(null)
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const noticeTimerRef = useRef<number | null>(null)
  const turnHighlightTimerRef = useRef<number | null>(null)
  const prevRunningRef = useRef(false)
  const prevApprovalIdsRef = useRef<Set<string>>(new Set())
  const prevUserCountRef = useRef(0)
  const lastSyncedArtifactCallIdRef = useRef<string | null>(null)
  const prevScopeResetKeyRef = useRef<string | undefined>(scopeResetKey)
  const pinnedSessionIdRef = useRef<string | null>(pinnedSessionId)
  pinnedSessionIdRef.current = pinnedSessionId

  // Latest callbacks in refs to avoid re-subscribing effects on inline closures.
  const onReleasePinnedSessionRef = useRef(onReleasePinnedSession)
  onReleasePinnedSessionRef.current = onReleasePinnedSession
  const onScopeResetRef = useRef(onScopeReset)
  onScopeResetRef.current = onScopeReset
  const onReadyArtifactBlockRef = useRef(onReadyArtifactBlock)
  onReadyArtifactBlockRef.current = onReadyArtifactBlock
  const onApprovalResolvedRef = useRef(onApprovalResolved)
  onApprovalResolvedRef.current = onApprovalResolved
  const onSendSuccessRef = useRef(onSendSuccess)
  onSendSuccessRef.current = onSendSuccess
  const onSessionDeletedRef = useRef(onSessionDeleted)
  onSessionDeletedRef.current = onSessionDeleted
  const onSessionSelectedRef = useRef(onSessionSelected)
  onSessionSelectedRef.current = onSessionSelected
  const onStartNewDraftRef = useRef(onStartNewDraft)
  onStartNewDraftRef.current = onStartNewDraft

  const focusComposer = useCallback(() => {
    window.requestAnimationFrame(() => composerTextareaRef.current?.focus())
  }, [])

  const flashNotice = useCallback((text: string) => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current)
      noticeTimerRef.current = null
    }
    setStatusNotice(text)
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null
      setStatusNotice(current => (current === text ? null : current))
    }, 3_200)
  }, [])

  useEffect(() => () => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current)
      noticeTimerRef.current = null
    }
    if (turnHighlightTimerRef.current !== null) {
      window.clearTimeout(turnHighlightTimerRef.current)
      turnHighlightTimerRef.current = null
    }
  }, [])

  const mapError = useCallback((error: unknown): { code: string; message: string } => {
    if (error instanceof ApiClientError) {
      return {
        code: error.code,
        message: getWorkspaceErrorMessage(error, messages, error.message),
      }
    }
    return {
      code: 'LLM_REQUEST_FAILED',
      message: error instanceof Error ? error.message : messages.serviceErrorDescription,
    }
  }, [messages])

  const reportError = useCallback((error: unknown) => {
    setActionError(mapError(error))
  }, [mapError])

  const invalidateSessionLists = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: agentQueryKeys.sessionListScope(actorScope),
    })
    void queryClient.invalidateQueries({
      queryKey: agentQueryKeys.sessionSearchScope(actorScope),
    })
  }, [actorScope, queryClient])

  const syncSessionSummary = useCallback((summary: AgentSessionSummary) => {
    patchSessionSummaryInDetailCache(queryClient, summary)
    patchSessionSummaryInLists(queryClient, actorScope, summary)
  }, [actorScope, queryClient])

  const applySessionDetailSnapshot = useCallback((
    detail: AgentSessionDetail,
    opts?: { readonly insertIfMissing?: boolean; readonly mergeNewer?: boolean },
  ) => {
    const committed = writeSessionDetailCache(queryClient, detail, { mergeNewer: opts?.mergeNewer })
    patchSessionSummaryInLists(queryClient, actorScope, committed.session, {
      insertIfMissing: opts?.insertIfMissing,
    })
  }, [actorScope, queryClient])

  // Honor cross-space handoff pinned session immediately on mount or update
  useEffect(() => {
    if (pinnedSessionId !== null) {
      setSelectedSessionId(pinnedSessionId)
      setComposingNewSession(false)
    }
  }, [pinnedSessionId])

  // Reset active state ONLY when scopeResetKey actually changes (never on initial mount, never while pinned).
  useEffect(() => {
    if (prevScopeResetKeyRef.current === scopeResetKey) return
    prevScopeResetKeyRef.current = scopeResetKey
    if (pinnedSessionIdRef.current !== null) return
    setSelectedSessionId(null)
    setComposingNewSession(false)
    setDraftCustomInstructions(null)
    setDraftAutoCompact(true)
    setDraftPresentationEnabled(defaultPresentationEnabled)
    setDraftGenUiMode(assistantUx.defaultGenUiMode)
    setPendingBranchEdit(null)
    setActionError(null)
    setStatusNotice(null)
    setQuotedText(null)
    setAttachedEntities([])
    chatAttachments.clearAttachments()
    setSelectedPassage(null)
    onScopeResetRef.current?.()
  }, [assistantUx.defaultGenUiMode, chatAttachments.clearAttachments, defaultPresentationEnabled, scopeResetKey])

  // Poll session list every 3.5s ONLY when a non-selected background session is running.
  const backgroundPollInterval = useCallback(
    (query: { state: { data?: ListAgentSessionsResponse | undefined } }): number | false => {
      if (!pollBackgroundRunningSessions) return false
      const hasOtherRunning = query.state.data?.sessions.some(
        item => item.status === 'running' && item.sessionId !== selectedSessionId,
      )
      return hasOtherRunning ? 3_500 : false
    },
    [pollBackgroundRunningSessions, selectedSessionId],
  )

  const sessionsQuery = useQuery({
    queryKey: sessionsQueryKey,
    queryFn: ({ signal }) => listAgentSessions(listEncounterId, signal),
    enabled: open || selectedSessionId !== null,
    refetchInterval: pollBackgroundRunningSessions ? backgroundPollInterval : false,
  })

  const catalogQuery = useQuery({
    queryKey: agentQueryKeys.llmProviderCatalog(),
    queryFn: ({ signal }) => getLlmProviderCatalog({ signal }),
    enabled: open,
    staleTime: 30_000,
    retry: false,
  })

  const refreshCatalogMutation = useMutation({
    mutationFn: () => getLlmProviderCatalog({ refresh: true }),
    onSuccess: (fresh) => {
      queryClient.setQueryData(agentQueryKeys.llmProviderCatalog(), fresh)
    },
    onError: () => {
      // Keep last known catalog snapshot on transient refresh failure.
    },
  })

  const refreshCatalog = useCallback(() => {
    if (!refreshCatalogMutation.isPending) {
      refreshCatalogMutation.mutate()
    }
  }, [refreshCatalogMutation])

  const sessions = sessionsQuery.data?.sessions ?? []

  const selectedModelSupportsImages = useMemo(() => {
    if (llmSettings.mockMode) return true
    const modelId = llmSettings.assistant.modelId.trim()
    const localProviderId = llmSettings.assistant.localProviderId
    if (localProviderId && catalogQuery.data?.localProviders) {
      const provider = catalogQuery.data.localProviders.find(p => p.id === localProviderId)
      const matched = provider?.models.find(m => m.id === modelId)
      if (matched?.supportsImageInput !== undefined) {
        return matched.supportsImageInput
      }
    }
    if (
      /deepseek-(?:chat|reasoner|coder|r1)|^o1-mini|^gpt-3\.5|text-embedding|whisper|tts-|dall-e|qwen-?(?:coder|math)|codellama|starcoder/i.test(modelId)
    ) {
      return false
    }
    return true
  }, [catalogQuery.data?.localProviders, llmSettings.assistant.localProviderId, llmSettings.assistant.modelId, llmSettings.mockMode])

  // Sidebar scope-list auto-selection
  useEffect(() => {
    if (autoSelectMode !== 'scope-list') return
    if (pinnedSessionId !== null && selectedSessionId === pinnedSessionId) return
    if (sessions.length === 0) {
      if (selectedSessionId !== null && !sessionsQuery.isFetching) {
        setSelectedSessionId(null)
      }
      return
    }
    if (composingNewSession) return
    if (selectedSessionId === null || !sessions.some(item => item.sessionId === selectedSessionId)) {
      setSelectedSessionId(sessions[0]!.sessionId)
    }
  }, [autoSelectMode, composingNewSession, pinnedSessionId, selectedSessionId, sessions, sessionsQuery.isFetching])

  const detailQuery = useQuery({
    queryKey: agentQueryKeys.sessionDetail(selectedSessionId),
    queryFn: ({ signal }) => getAgentSession(selectedSessionId!, signal),
    enabled: selectedSessionId !== null,
  })

  // Sole source of truth: TanStack Query cache (zero liveDetail dual-write)
  const activeDetail = selectedSessionId !== null ? (detailQuery.data ?? null) : null

  const entitiesEncounterId = clinicalEntitiesMode === 'workbench'
    ? newSessionScope.encounterId
    : (activeDetail?.session.scope.encounterId ?? null)
  const entitiesCaseId = clinicalEntitiesMode === 'workbench'
    ? newSessionScope.caseId
    : (activeDetail?.session.scope.caseId ?? null)

  const clinicalEntitiesQuery = useQuery({
    queryKey: agentQueryKeys.clinicalEntities({
      sessionId: selectedSessionId,
      encounterId: entitiesEncounterId,
      caseId: entitiesCaseId,
    }),
    queryFn: ({ signal }) => {
      if (selectedSessionId !== null) {
        return listClinicalEntities(selectedSessionId, signal)
      }
      return listScopeClinicalEntities({
        encounterId: newSessionScope.encounterId,
        caseId: newSessionScope.caseId,
      }, signal)
    },
    enabled: clinicalEntitiesMode === 'workbench'
      ? (open && (selectedSessionId !== null || newSessionScope.caseId !== null))
      : (selectedSessionId !== null && Boolean(activeDetail?.session.scope.encounterId)),
    staleTime: 15_000,
    retry: false,
  })

  // Keep SSE subscription active for the selected session and write directly into TanStack Query cache.
  const ssePrevStatusRef = useRef<{ sessionId: string | null; status: string | null }>({
    sessionId: null,
    status: null,
  })
  useEffect(() => {
    if (selectedSessionId === null) {
      ssePrevStatusRef.current = { sessionId: null, status: null }
      return
    }
    ssePrevStatusRef.current = { sessionId: selectedSessionId, status: null }
    const unsubscribe = subscribeAgentSessionEvents(selectedSessionId, {
      onSnapshot: (snapshot) => {
        const prev = ssePrevStatusRef.current
        const prevCachedStatus = queryClient.getQueryData<AgentSessionDetail>(
          agentQueryKeys.sessionDetail(snapshot.session.sessionId),
        )?.session.status ?? null
        const wasRunning =
          (prev.sessionId === snapshot.session.sessionId && prev.status === 'running')
          || prevCachedStatus === 'running'
        const transitionedOutOfRunning = wasRunning && snapshot.session.status !== 'running'
        ssePrevStatusRef.current = {
          sessionId: snapshot.session.sessionId,
          status: snapshot.session.status,
        }
        writeSessionDetailCache(queryClient, snapshot)
        patchSessionSummaryInLists(queryClient, actorScope, snapshot.session, {
          insertIfMissing: true,
        })
        if (transitionedOutOfRunning) {
          void queryClient.invalidateQueries({
            queryKey: agentQueryKeys.sessionListScope(actorScope),
          })
          void queryClient.invalidateQueries({
            queryKey: agentQueryKeys.sessionSearchScope(actorScope),
          })
        }
      },
    })
    return unsubscribe
  }, [actorScope, queryClient, selectedSessionId])

  const startNewDraftSession = useCallback(() => {
    setComposingNewSession(true)
    setSelectedSessionId(null)
    setPendingBranchEdit(null)
    setDraftCustomInstructions(null)
    setDraftAutoCompact(true)
    setDraftPresentationEnabled(defaultPresentationEnabled)
    setDraftGenUiMode(assistantUx.defaultGenUiMode)
    setQuotedText(null)
    setAttachedEntities([])
    chatAttachments.clearAttachments()
    setSelectedPassage(null)
    setActionError(null)
    setStatusNotice(null)
    onStartNewDraftRef.current?.()
    focusComposer()
  }, [assistantUx.defaultGenUiMode, chatAttachments.clearAttachments, defaultPresentationEnabled, focusComposer])

  const selectExistingSession = useCallback((sessionId: string) => {
    setComposingNewSession(false)
    setSelectedSessionId(sessionId)
    setPendingBranchEdit(null)
    setQuotedText(null)
    setAttachedEntities([])
    chatAttachments.clearAttachments()
    setSelectedPassage(null)
    setActionError(null)
    setStatusNotice(null)
    onSessionSelectedRef.current?.(sessionId)
  }, [chatAttachments.clearAttachments])

  // ── Shared Mutations (zero setState inside mutationFn; all errors surfaced via setActionError) ──

  const sendMutation = useMutation({
    mutationFn: async ({
      content,
      attachmentIds,
      titleCandidate,
      whenBusy,
      branchEdit,
    }: SendMutationVariables) => {
      let targetSessionId = selectedSessionId
      let createdFreshBaseline: {
        sessionId: string
        messageCount: number
        lastMessageId: string | null
      } | null = null
      const toFreshBaseline = (detail: AgentSessionDetail) => ({
        sessionId: detail.session.sessionId,
        messageCount: detail.messages.length,
        lastMessageId: detail.messages.at(-1)?.id ?? null,
      })
      const trimmedTitle = titleCandidate?.trim().slice(0, 48)
      const optionalTitle = trimmedTitle && trimmedTitle.length > 0 ? { title: trimmedTitle } : {}

      if (branchEdit !== null) {
        if (branchEdit.atEntryId !== null) {
          const forked = await forkAgentSession(branchEdit.sourceSessionId, {
            atEntryId: branchEdit.atEntryId,
          })
          createdFreshBaseline = toFreshBaseline(forked)
          targetSessionId = createdFreshBaseline.sessionId
        } else {
          const created = await createAgentSession({
            ...optionalTitle,
            encounterId: activeDetail?.session.scope.encounterId ?? newSessionScope.encounterId,
            caseId: activeDetail?.session.scope.caseId ?? newSessionScope.caseId,
            patientId: activeDetail?.session.scope.patientId ?? newSessionScope.patientId,
            ...(newSessionScope.patientName ? { patientName: newSessionScope.patientName } : {}),
            ...(branchEdit.customInstructions ? { customInstructions: branchEdit.customInstructions } : {}),
            autoCompact: branchEdit.autoCompact,
            presentationEnabled: activeDetail?.session.presentationEnabled ?? draftPresentationEnabled,
            genUiMode: activeDetail?.session.genUiMode ?? draftGenUiMode,
          })
          createdFreshBaseline = toFreshBaseline(created)
          targetSessionId = createdFreshBaseline.sessionId
        }
      } else if (targetSessionId === null) {
        const created = await createAgentSession({
          ...optionalTitle,
          encounterId: newSessionScope.encounterId,
          caseId: newSessionScope.caseId,
          patientId: newSessionScope.patientId,
          ...(newSessionScope.patientName ? { patientName: newSessionScope.patientName } : {}),
          ...(draftCustomInstructions ? { customInstructions: draftCustomInstructions } : {}),
          autoCompact: draftAutoCompact,
          presentationEnabled: draftPresentationEnabled,
          genUiMode: draftGenUiMode,
        })
        createdFreshBaseline = toFreshBaseline(created)
        targetSessionId = createdFreshBaseline.sessionId
      }

      const platformView = useSpaceNavigationStore.getState().getPlatformViewSnapshot()
      try {
        return await sendAgentMessage(targetSessionId, {
          content,
          ...(attachmentIds && attachmentIds.length > 0 ? { attachmentIds: [...attachmentIds] } : {}),
          ...(whenBusy ? { whenBusy } : {}),
          ...(focusedArtifact !== null ? { focusedArtifact } : {}),
          platformView,
        })
      } catch (error) {
        if (createdFreshBaseline !== null) {
          const baseline = createdFreshBaseline
          const isConfirmedPreSubmissionRejection =
            error instanceof ApiClientError
            && (
              (error.status >= 400 && error.status < 500)
              || (error.status === 503 && CONFIRMED_PRE_SUBMISSION_503_CODES.has(error.code))
            )
          if (isConfirmedPreSubmissionRejection) {
            await deleteAgentSession(baseline.sessionId).catch(() => undefined)
          } else {
            // Ambiguous transport/timeout/5xx failure (including unstructured proxy 503): reconcile
            // before deleting so an accepted turn is never discarded, including full-window forks.
            // Do NOT rely on `session.updatedAt`: the server commits metadata timestamps before
            // `conversation.submit`, so a pre-submit failure can advance `updatedAt` without accepting input.
            const inspected = await getAgentSession(baseline.sessionId).catch(() => null)
            if (inspected !== null) {
              const inspectedLastMessageId = inspected.messages.at(-1)?.id ?? null
              const turnAccepted =
                inspected.messages.length > baseline.messageCount
                || inspectedLastMessageId !== baseline.lastMessageId
                || inspected.session.status === 'running'
                || (inspected.queuedInputs?.length ?? 0) > 0
              if (turnAccepted) {
                return inspected
              }
              await deleteAgentSession(baseline.sessionId).catch(() => undefined)
            }
          }
        }
        throw error
      }
    },
    onSuccess: (updated, variables) => {
      setActionError(null)
      setComposingNewSession(false)
      setPendingBranchEdit(null)
      setDraftCustomInstructions(null)
      setDraftAutoCompact(true)
      if (variables.clearDraftOnSuccess) {
        setComposerText('')
        setQuotedText(null)
        setAttachedEntities([])
        chatAttachments.clearAttachments()
        setSelectedPassage(null)
      }
      setSelectedSessionId(updated.session.sessionId)
      const committed = writeSessionDetailCache(queryClient, updated, { mergeNewer: true })
      patchSessionSummaryInLists(queryClient, actorScope, committed.session, {
        insertIfMissing: true,
      })
      invalidateSessionLists()
      onSendSuccessRef.current?.(committed)
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const recallQueueMutation = useMutation({
    mutationFn: (submissionId: number) => {
      if (selectedSessionId === null) throw new Error('No active session')
      return recallQueuedAgentInput(selectedSessionId, submissionId)
    },
    onSuccess: ({ recalled, content, detail }) => {
      setActionError(null)
      writeSessionDetailCache(queryClient, detail)
      patchSessionSummaryInLists(queryClient, actorScope, detail.session)
      if (recalled && content.trim().length > 0) {
        setComposerText(prev => (prev.trim().length > 0 ? `${content}\n${prev}` : content))
        focusComposer()
      }
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const stopMutation = useMutation({
    mutationFn: () => {
      if (selectedSessionId === null) throw new Error('No active session')
      return stopAgentSession(selectedSessionId)
    },
    onSuccess: (updated) => {
      setActionError(null)
      writeSessionDetailCache(queryClient, updated)
      patchSessionSummaryInLists(queryClient, actorScope, updated.session)
      invalidateSessionLists()
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const retryMutation = useMutation({
    mutationFn: () => {
      if (selectedSessionId === null) throw new Error('No active session')
      return retryLatestAgentMessage(selectedSessionId)
    },
    onSuccess: (updated) => {
      setActionError(null)
      writeSessionDetailCache(queryClient, updated)
      patchSessionSummaryInLists(queryClient, actorScope, updated.session)
      invalidateSessionLists()
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const resolveApprovalMutation = useMutation({
    mutationFn: ({ approvalId, approved }: { approvalId: string; approved: boolean }) => {
      if (selectedSessionId === null) throw new Error('No active session')
      return resolveAgentApproval(selectedSessionId, approvalId, { approved })
    },
    onSuccess: (updated, variables) => {
      setActionError(null)
      writeSessionDetailCache(queryClient, updated)
      patchSessionSummaryInLists(queryClient, actorScope, updated.session)
      invalidateSessionLists()
      const notice = onApprovalResolvedRef.current?.(variables)
      if (typeof notice === 'string' && notice.length > 0) {
        flashNotice(notice)
      }
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const resolveDevReflectionMutation = useMutation({
    mutationFn: ({ reflectionId, action }: { reflectionId: string; action: 'save' | 'dismiss' }) => {
      if (selectedSessionId === null) throw new Error('No active session')
      return resolveAgentDevReflection(selectedSessionId, reflectionId, { action })
    },
    onSuccess: (res, variables) => {
      setActionError(null)
      writeSessionDetailCache(queryClient, res.detail)
      patchSessionSummaryInLists(queryClient, actorScope, res.detail.session)
      if (variables.action === 'save' && res.savedPath) {
        flashNotice(zh ? `已记录开发反思至 ${res.savedPath}` : `Saved dev reflection to ${res.savedPath}`)
      }
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const updateSettingsMutation = useMutation({
    mutationFn: ({
      sessionId,
      customInstructions,
      autoCompact,
      presentationEnabled,
      genUiMode,
    }: {
      sessionId: string
      customInstructions?: string | null
      autoCompact?: boolean
      presentationEnabled?: boolean
      genUiMode?: GenUiMode
    }) => updateAgentSession(sessionId, {
      ...(customInstructions === undefined ? {} : { customInstructions }),
      ...(autoCompact === undefined ? {} : { autoCompact }),
      ...(presentationEnabled === undefined ? {} : { presentationEnabled }),
      ...(genUiMode === undefined ? {} : { genUiMode }),
    }),
    onSuccess: ({ session: updated }) => {
      setActionError(null)
      patchSessionSummaryInDetailCache(queryClient, updated)
      patchSessionSummaryInLists(queryClient, actorScope, updated)
      invalidateSessionLists()
      flashNotice(zh ? '已保存会话配置。' : 'Session settings saved.')
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const compactMutation = useMutation({
    mutationFn: () => {
      if (selectedSessionId === null) throw new Error('No active session')
      return compactAgentSession(selectedSessionId, {})
    },
    onSuccess: (updated) => {
      setActionError(null)
      writeSessionDetailCache(queryClient, updated)
      patchSessionSummaryInLists(queryClient, actorScope, updated.session)
      void queryClient.invalidateQueries({
        queryKey: agentQueryKeys.sessionContextPrefix(updated.session.sessionId),
      })
      invalidateSessionLists()
      flashNotice(zh ? '上下文压缩完成。' : 'Context compacted.')
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const resetMutation = useMutation({
    mutationFn: () => {
      if (selectedSessionId === null) throw new Error('No active session')
      return resetAgentSession(selectedSessionId, {})
    },
    onSuccess: (updated) => {
      setActionError(null)
      writeSessionDetailCache(queryClient, updated)
      patchSessionSummaryInLists(queryClient, actorScope, updated.session)
      void queryClient.invalidateQueries({
        queryKey: agentQueryKeys.sessionContextPrefix(updated.session.sessionId),
      })
      invalidateSessionLists()
      flashNotice(zh ? '上下文窗口已重置。' : 'Context window reset.')
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const exportMutation = useMutation({
    mutationFn: (sessionId: string) => exportAgentSession(sessionId),
    onSuccess: async (result) => {
      setActionError(null)
      try {
        await navigator.clipboard?.writeText(result.markdown)
      } catch {
        // Ignore clipboard errors in headless environments.
      }
      try {
        if (typeof Blob !== 'undefined' && typeof URL.createObjectURL === 'function') {
          const blob = new Blob([result.markdown], { type: 'text/markdown;charset=utf-8' })
          const objectUrl = URL.createObjectURL(blob)
          const link = document.createElement('a')
          link.href = objectUrl
          link.download = result.filename
          link.style.display = 'none'
          document.body.appendChild(link)
          link.click()
          link.remove()
          window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1_000)
        }
      } catch {
        // Ignore file download issues in JSDOM/restricted contexts.
      }
      flashNotice(zh ? `已复制并导出 ${result.filename}` : `Copied & exported ${result.filename}`)
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const renameMutation = useMutation({
    mutationFn: ({ sessionId, title }: { sessionId: string; title: string }) =>
      renameAgentSession(sessionId, title),
    onSuccess: ({ session: renamed }) => {
      setActionError(null)
      patchSessionSummaryInDetailCache(queryClient, renamed)
      patchSessionSummaryInLists(queryClient, actorScope, renamed)
      invalidateSessionLists()
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const forkMutation = useMutation({
    mutationFn: ({
      sourceSessionId,
      atEntryId,
    }: {
      sourceSessionId: string
      atEntryId?: number
    }) => forkAgentSession(sourceSessionId, atEntryId === undefined ? {} : { atEntryId }),
    onSuccess: (forked) => {
      setActionError(null)
      setComposingNewSession(false)
      setPendingBranchEdit(null)
      setSelectedSessionId(forked.session.sessionId)
      writeSessionDetailCache(queryClient, forked)
      patchSessionSummaryInLists(queryClient, actorScope, forked.session, {
        insertIfMissing: true,
      })
      invalidateSessionLists()
      flashNotice(zh ? `已创建分支会话「${forked.session.title}」` : `Forked "${forked.session.title}"`)
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const deleteMutation = useMutation({
    mutationFn: (sessionId: string) => deleteAgentSession(sessionId),
    onSuccess: (_data, deletedId) => {
      setActionError(null)
      const wasSelected = selectedSessionId === deletedId
      removeSessionFromCaches(queryClient, actorScope, deletedId)
      if (wasSelected) {
        setComposingNewSession(false)
        setSelectedSessionId(null)
        setPendingBranchEdit(null)
      }
      onSessionDeletedRef.current?.(deletedId, wasSelected)
      invalidateSessionLists()
    },
    onError: (error) => setActionError(mapError(error)),
  })

  // ── Derived View Model & Stream Motion ──

  const isRunning = activeDetail?.session.status === 'running'
  const displayedError = actionError ?? activeDetail?.session.lastError ?? null
  const showSettingsLink = displayedError !== null && PROVIDER_CONFIG_ERROR_CODES.has(displayedError.code)

  const groupedMessages = useMemo(
    () => groupConversationMessages(activeDetail?.messages ?? []),
    [activeDetail?.messages],
  )

  const latestAssistantId = useMemo(() => {
    for (let i = groupedMessages.length - 1; i >= 0; i -= 1) {
      if (groupedMessages[i]?.role === 'assistant') return groupedMessages[i]!.id
    }
    return null
  }, [groupedMessages])

  const userTurns = useMemo(() => {
    const list: Array<{ id: string; index: number; preview: string }> = []
    let index = 0
    for (const msg of groupedMessages) {
      if (msg.role !== 'user') continue
      index += 1
      const plain = extractMessagePlainText(msg).replaceAll(/\s+/g, ' ').trim()
      list.push({
        id: msg.id,
        index,
        preview: plain.length > 64 ? `${plain.slice(0, 63)}…` : (plain || `#${index}`),
      })
    }
    return list
  }, [groupedMessages])

  const pendingApprovals = activeDetail?.pendingApprovals ?? []
  const pendingUiRequests = activeDetail?.pendingUiRequests ?? []
  const devReflections = useMemo(
    () => (activeDetail?.devReflections ?? []).filter(item => item.status !== 'dismissed'),
    [activeDetail?.devReflections],
  )
  const queuedInputs = activeDetail?.queuedInputs ?? []
  const retryState = activeDetail?.retryState ?? null
  const compactionActive = Boolean(activeDetail?.compactionState?.active)
  const hasMessages = (activeDetail?.messages.length ?? 0) > 0
  const clinicalEntities = clinicalEntitiesQuery.data?.entities ?? []

  const autoCompactEnabled = selectedSessionId !== null
    ? (activeDetail?.session.autoCompact ?? true)
    : draftAutoCompact
  const effectiveCustomInstructions = selectedSessionId !== null
    ? (activeDetail?.session.customInstructions ?? null)
    : draftCustomInstructions
  const effectivePresentationEnabled = selectedSessionId !== null
    ? (activeDetail?.session.presentationEnabled ?? defaultPresentationEnabled)
    : draftPresentationEnabled
  const effectiveGenUiMode: GenUiMode = selectedSessionId !== null
    ? (activeDetail?.session.genUiMode ?? 'auto')
    : draftGenUiMode

  useDocumentSleepAttribute()
  const { activeTurnId, markActiveTurn } = useActiveTurnId(scrollerViewportRef, userTurns)

  const { firstProseAnchored, claimJumpOwner } = useCompositorSmoothFollow({
    viewportRef: scrollerViewportRef,
    contentRef: scrollerContentRef,
    streaming: isRunning,
    enabled: assistantUx.smoothFollow,
    anchorFirstProse: true,
    turnKey: latestAssistantId,
  })

  // Optional subtle local Web Audio chimes on turn completion / error / approval
  useEffect(() => {
    const wasRunning = prevRunningRef.current
    prevRunningRef.current = isRunning
    if (wasRunning && !isRunning) {
      if (activeDetail?.session.status === 'error') {
        playAssistantSoundCue('error', assistantUx.soundCueMode)
      } else {
        playAssistantSoundCue('complete', assistantUx.soundCueMode)
      }
    }
  }, [activeDetail?.session.status, assistantUx.soundCueMode, isRunning])

  useEffect(() => {
    const prevIds = prevApprovalIdsRef.current
    const currentIds = new Set(pendingApprovals.map(item => item.approvalId))
    let hasNewApproval = false
    for (const id of currentIds) {
      if (!prevIds.has(id)) {
        hasNewApproval = true
        break
      }
    }
    prevApprovalIdsRef.current = currentIds
    if (hasNewApproval) {
      playAssistantSoundCue('approval', assistantUx.soundCueMode)
    }
  }, [assistantUx.soundCueMode, pendingApprovals])

  // Track latest user message id briefly so sent-message enter animation plays only once
  useEffect(() => {
    prevUserCountRef.current = 0
    setRecentSentUserId(null)
  }, [selectedSessionId])

  useEffect(() => {
    const userMessages = groupedMessages.filter(m => m.role === 'user')
    if (userMessages.length > prevUserCountRef.current && prevUserCountRef.current > 0) {
      const latestUser = userMessages[userMessages.length - 1]
      if (latestUser) {
        setRecentSentUserId(latestUser.id)
      }
    }
    prevUserCountRef.current = userMessages.length
  }, [groupedMessages])

  // Sync newly ready Artifact blocks across TanStack Query + notify shell
  useEffect(() => {
    if (!effectivePresentationEnabled) return
    for (let i = groupedMessages.length - 1; i >= 0; i -= 1) {
      const msg = groupedMessages[i]
      if (!msg) continue
      if (msg.role === 'user') break
      if (msg.role !== 'assistant') continue
      for (let j = msg.blocks.length - 1; j >= 0; j -= 1) {
        const blk = msg.blocks[j]
        if (blk && blk.type === 'artifact' && blk.status === 'ready') {
          if (lastSyncedArtifactCallIdRef.current !== blk.callId) {
            lastSyncedArtifactCallIdRef.current = blk.callId
            onReadyArtifactBlockRef.current?.(blk)
            void queryClient.invalidateQueries({ queryKey: ['artifact-detail', blk.artifactId] })
            void queryClient.invalidateQueries({ queryKey: ['artifact-versions', blk.artifactId] })
            void queryClient.invalidateQueries({ queryKey: ['artifacts'] })
          }
          return
        }
      }
    }
  }, [effectivePresentationEnabled, groupedMessages, queryClient])

  const jumpToTurnAnchor = useCallback((turnId: string) => {
    claimJumpOwner()
    markActiveTurn(turnId)
    const target = anchorContainerRef.current?.querySelector<HTMLElement>(`[data-turn-anchor="${turnId}"]`)
    if (!target) return
    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
    if (turnHighlightTimerRef.current !== null) {
      window.clearTimeout(turnHighlightTimerRef.current)
      turnHighlightTimerRef.current = null
    }
    target.classList.remove('cm-turn-landed')
    void target.offsetWidth
    target.classList.add('cm-turn-landed')
    turnHighlightTimerRef.current = window.setTimeout(() => {
      turnHighlightTimerRef.current = null
      target.classList.remove('cm-turn-landed')
    }, 1_500)
  }, [anchorContainerRef, claimJumpOwner, markActiveTurn])

  // ── Shared User Action Handlers ──

  const sendDirect = useCallback((text: string, mode?: ComposerSendMode) => {
    const trimmed = text.trim()
    if (trimmed.length === 0 || sendMutation.isPending) return
    const effectiveMode = mode ?? (isRunning ? 'followUp' : 'reject')
    if (isRunning && effectiveMode === 'reject') return
    sendMutation.mutate({
      content: trimmed,
      titleCandidate: trimmed,
      whenBusy: effectiveMode,
      branchEdit: null,
      clearDraftOnSuccess: false,
    })
  }, [isRunning, sendMutation])

  const handleSend = useCallback((mode?: ComposerSendMode) => {
    if (chatAttachments.hasUploading || sendMutation.isPending) return
    const composed = composeOutgoingAgentMessage({
      rawText: composerText,
      quotedText,
      attachedEntities,
    })
    const attachmentIds = chatAttachments.readyAttachmentIds
    if (composed.length === 0 && attachmentIds.length === 0) return
    const effectiveMode = mode ?? (isRunning ? 'followUp' : 'reject')
    if (isRunning && effectiveMode === 'reject') return
    const fallbackTitle = composerText.trim().length > 0
      ? composerText
      : chatAttachments.readyAttachments[0]?.name
    sendMutation.mutate({
      content: composed,
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      ...(fallbackTitle ? { titleCandidate: fallbackTitle } : {}),
      whenBusy: effectiveMode,
      branchEdit: pendingBranchEdit,
      clearDraftOnSuccess: true,
    })
  }, [
    attachedEntities,
    chatAttachments.hasUploading,
    chatAttachments.readyAttachmentIds,
    chatAttachments.readyAttachments,
    composerText,
    isRunning,
    pendingBranchEdit,
    quotedText,
    sendMutation,
  ])

  const handleEditAndBranch = useCallback((userMessage: AgentSessionMessage) => {
    if (selectedSessionId === null) return
    const promptText = extractMessagePlainText(userMessage)
    const point = resolveBranchEditPoint(activeDetail?.messages ?? [], userMessage.id)
    setPendingBranchEdit({
      sourceSessionId: selectedSessionId,
      sourceMessageId: userMessage.id,
      atEntryId: point?.priorEntryId ?? null,
      turnIndex: point?.turnIndex ?? 1,
      previousDraft: pendingBranchEdit ? pendingBranchEdit.previousDraft : composerText,
      customInstructions: activeDetail?.session.customInstructions ?? null,
      autoCompact: activeDetail?.session.autoCompact ?? true,
    })
    setComposerText(promptText)
    setActionError(null)
    focusComposer()
  }, [
    activeDetail?.messages,
    activeDetail?.session.autoCompact,
    activeDetail?.session.customInstructions,
    composerText,
    focusComposer,
    pendingBranchEdit,
    selectedSessionId,
  ])

  const handleCancelBranchEdit = useCallback(() => {
    if (pendingBranchEdit === null) return
    setComposerText(pendingBranchEdit.previousDraft)
    setPendingBranchEdit(null)
    focusComposer()
  }, [focusComposer, pendingBranchEdit])

  const handleSubmitInlineEdit = useCallback((userMessage: AgentSessionMessage, nextText: string) => {
    if (selectedSessionId === null || sendMutation.isPending || isRunning) return
    const trimmed = nextText.trim()
    if (trimmed.length === 0) return
    const point = resolveBranchEditPoint(activeDetail?.messages ?? [], userMessage.id)
    setActionError(null)
    sendMutation.mutate({
      content: trimmed,
      titleCandidate: trimmed,
      whenBusy: 'reject',
      branchEdit: {
        sourceSessionId: selectedSessionId,
        sourceMessageId: userMessage.id,
        atEntryId: point?.priorEntryId ?? null,
        turnIndex: point?.turnIndex ?? 1,
        previousDraft: composerText,
        customInstructions: activeDetail?.session.customInstructions ?? null,
        autoCompact: activeDetail?.session.autoCompact ?? true,
      },
      clearDraftOnSuccess: false,
    })
  }, [
    activeDetail?.messages,
    activeDetail?.session.autoCompact,
    activeDetail?.session.customInstructions,
    composerText,
    isRunning,
    selectedSessionId,
    sendMutation,
  ])

  const requestCompact = useCallback(() => {
    if (selectedSessionId !== null && hasMessages && !isRunning) {
      compactMutation.mutate()
    } else {
      flashNotice(zh ? '当前会话尚无对话内容或正在生成，暂不可压缩。' : 'No completed turns to compact yet.')
    }
  }, [compactMutation, flashNotice, hasMessages, isRunning, selectedSessionId, zh])

  const requestReset = useCallback(() => {
    if (selectedSessionId !== null && hasMessages && !isRunning) {
      resetMutation.mutate()
    } else {
      flashNotice(zh ? '当前会话尚无对话内容或正在生成，暂无需重置。' : 'No active turns to reset yet.')
    }
  }, [flashNotice, hasMessages, isRunning, resetMutation, selectedSessionId, zh])

  const handleToggleAutoCompact = useCallback((enabled: boolean) => {
    if (selectedSessionId !== null) {
      updateSettingsMutation.mutate({ sessionId: selectedSessionId, autoCompact: enabled })
    } else {
      setDraftAutoCompact(enabled)
      flashNotice(
        enabled
          ? (zh ? '新会话将默认开启自动上下文压缩。' : 'Auto-compaction enabled for next session.')
          : (zh ? '新会话将默认关闭自动上下文压缩。' : 'Auto-compaction disabled for next session.'),
      )
    }
  }, [flashNotice, selectedSessionId, updateSettingsMutation, zh])

  const handleTogglePresentation = useCallback((enabled: boolean) => {
    if (selectedSessionId !== null) {
      updateSettingsMutation.mutate({
        sessionId: selectedSessionId,
        presentationEnabled: enabled,
      })
    } else {
      setDraftPresentationEnabled(enabled)
      flashNotice(
        enabled
          ? (zh ? '已为新会话开启交互图表与产物工作区。' : 'Enabled interactive widgets & artifacts for next session.')
          : (zh ? '已切换回快速门诊文本模式（零额外工具开销）。' : 'Switched back to fast outpatient mode.'),
      )
    }
  }, [flashNotice, selectedSessionId, updateSettingsMutation, zh])

  const handleChangeGenUiMode = useCallback((mode: GenUiMode) => {
    if (selectedSessionId !== null) {
      updateSettingsMutation.mutate({
        sessionId: selectedSessionId,
        genUiMode: mode,
      })
    } else {
      setDraftGenUiMode(mode)
      flashNotice(
        mode === 'auto'
          ? (zh ? '已为新会话设为自动智能可视化（按内容自动选用智能视图或交互画布）。' : 'Set auto visual routing for next session.')
          : mode === 'openui'
            ? (zh ? '已为新会话设为优先使用智能视图（Intelligence UI）。' : 'Enabled Intelligence UI preference for next session.')
            : (zh ? '已为新会话切换为交互画布（HTML 沙箱）模式。' : 'Switched next session to Interactive Canvas mode.'),
      )
    }
  }, [flashNotice, selectedSessionId, updateSettingsMutation, zh])

  const handleSaveSessionSettings = useCallback((input: {
    customInstructions?: string | null
    autoCompact?: boolean
    presentationEnabled?: boolean
    genUiMode?: GenUiMode
  }) => {
    if (selectedSessionId !== null) {
      updateSettingsMutation.mutate({
        sessionId: selectedSessionId,
        ...input,
      })
    } else {
      if (input.customInstructions !== undefined) setDraftCustomInstructions(input.customInstructions)
      if (input.autoCompact !== undefined) setDraftAutoCompact(input.autoCompact)
      if (input.presentationEnabled !== undefined) setDraftPresentationEnabled(input.presentationEnabled)
      if (input.genUiMode !== undefined) setDraftGenUiMode(input.genUiMode)
      flashNotice(zh ? '已为新会话保存默认配置。' : 'Saved defaults for next session.')
    }
  }, [flashNotice, selectedSessionId, updateSettingsMutation, zh])

  const handleExportSession = useCallback((targetSessionId: string | null = selectedSessionId) => {
    if (targetSessionId === null) return
    exportMutation.mutate(targetSessionId)
  }, [exportMutation, selectedSessionId])

  return {
    actorScope,
    assistantUx,
    sessionsQueryKey,
    sessionsQuery,
    sessions,
    detailQuery,
    activeDetail,
    clinicalEntitiesQuery,
    clinicalEntities,
    catalogQuery,
    catalogFetching: catalogQuery.isFetching || refreshCatalogMutation.isPending,
    refreshCatalog,
    // Selection & draft state
    selectedSessionId,
    setSelectedSessionId,
    composingNewSession,
    setComposingNewSession,
    draftCustomInstructions,
    setDraftCustomInstructions,
    draftAutoCompact,
    setDraftAutoCompact,
    draftPresentationEnabled,
    setDraftPresentationEnabled,
    draftGenUiMode,
    setDraftGenUiMode,
    pendingBranchEdit,
    setPendingBranchEdit,
    composerText,
    setComposerText,
    quotedText,
    setQuotedText,
    attachedEntities,
    setAttachedEntities,
    attachments: chatAttachments.attachments,
    attachmentError: chatAttachments.attachmentError,
    clearAttachmentError: chatAttachments.clearAttachmentError,
    addAttachmentFiles: chatAttachments.addFiles,
    rejectAttachmentFiles: chatAttachments.handleRejections,
    removeAttachment: chatAttachments.removeAttachment,
    clearAttachments: chatAttachments.clearAttachments,
    selectedModelSupportsImages,
    selectedPassage,
    setSelectedPassage,
    // Feedback & derived view model
    actionError,
    setActionError,
    displayedError,
    showSettingsLink,
    statusNotice,
    setStatusNotice,
    flashNotice,
    reportError,
    groupedMessages,
    latestAssistantId,
    userTurns,
    pendingApprovals,
    pendingUiRequests,
    devReflections,
    queuedInputs,
    retryState,
    compactionActive,
    hasMessages,
    isRunning,
    autoCompactEnabled,
    effectiveCustomInstructions,
    effectivePresentationEnabled,
    effectiveGenUiMode,
    // Stream motion & refs
    scrollerViewportRef,
    scrollerContentRef,
    composerTextareaRef,
    focusComposer,
    activeTurnId,
    firstProseAnchored,
    recentSentUserId,
    jumpToTurnAnchor,
    // Cache helpers for shell-specific operations
    invalidateSessionLists,
    syncSessionSummary,
    applySessionDetailSnapshot,
    // Lifecycle actions
    startNewDraftSession,
    selectExistingSession,
    sendDirect,
    handleSend,
    handleEditAndBranch,
    handleCancelBranchEdit,
    handleSubmitInlineEdit,
    requestCompact,
    requestReset,
    handleToggleAutoCompact,
    handleTogglePresentation,
    handleChangeGenUiMode,
    handleSaveSessionSettings,
    handleExportSession,
    // Mutations
    sendMutation,
    recallQueueMutation,
    stopMutation,
    retryMutation,
    resolveApprovalMutation,
    resolveDevReflectionMutation,
    updateSettingsMutation,
    compactMutation,
    resetMutation,
    exportMutation,
    renameMutation,
    forkMutation,
    deleteMutation,
  }
}

export type ClinicianChatController = ReturnType<typeof useClinicianChatController>
