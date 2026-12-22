import { previsitMonitorSessionListResponseSchema } from '@clinmesh/contracts/previsit-monitor'
import type { AgentSessionMessage } from '@clinmesh/contracts/agent-sessions'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '@clinmesh/ui/components/message-scroller'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@clinmesh/ui/components/popover'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@clinmesh/ui/components/sheet'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  BedDoubleIcon,
  CheckIcon,
  CircleAlertIcon,
  FileCode2Icon,
  GitForkIcon,
  LayersIcon,
  MessageSquareIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  SparklesIcon,
  StethoscopeIcon,
  XIcon,
} from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  agentQueryKeys,
  ArtifactCard,
  ArtifactPanel,
  AssistantCapabilitiesMenu,
  AssistantComposer,
  AssistantPreferencesMenu,
  AssistantSideChat,
  AssistantTurnNav,
  AssistantTurnView,
  ClinicianApprovalCard,
  ContextInspectorOverlay,
  GenerativeWidgetCard,
  loadDevReflectionCard,
  PendingUiBridgeBanner,
  RetryCountdownBanner,
  SessionRecoveryNotice,
  searchAgentSessions,
  updateAgentSession,
  useClinicianChatController,
} from '../../features/assistant/index.ts'
import { apiGet } from '../api-client.ts'
import { useLlmSettings } from '../llm-settings-storage.ts'
import {
  CollaborationCanvasCardSlot,
  CollaborationCanvasFrameSlot,
  useIsPluginEnabled,
  usePluginRegistry,
  type OpenArtifactCardTarget,
} from '../plugin-registry.tsx'
import { SectionErrorBoundary } from '../runtime-error-boundary.tsx'
import {
  WorkspaceHeaderActions,
  WorkspaceHeaderLead,
  WorkspaceHeaderPatient,
} from '../workspace-card-layout.tsx'
import type { WorkspaceLocale } from '../workspace-i18n.ts'
import { useChatHandoffStore, type ChatHandoffScope } from './chat-handoff.ts'

const LazyDevReflectionCard = import.meta.env.DEV && loadDevReflectionCard !== null
  ? lazy(loadDevReflectionCard)
  : null
import {
  ChatSessionList,
  formatPrevisitMonitorStatus,
  resolveSessionCareSetting,
  resolveVisibleChatTabs,
  type ChatTabStats,
  type ChatThreadFilter,
} from './chat-session-list.tsx'
import { PrevisitChat } from './previsit-chat.tsx'

type ThreadFilter = ChatThreadFilter

export type SessionArtifactEntry =
  | {
      kind: 'builtin'
      key: string
      artifactId: string
      versionId: string
      revision: number
      artifactType: string
      title: string
    }
  | {
      kind: 'open-artifact'
      key: string
      artifactId: string
      url: string
      viewUrl: string | null
      artifactType: string
      title: string
    }

/**
 * Collects all ready built-in Artifacts and Open Artifact canvases in a chat session
 * (deduplicated by kind + artifactId, keeping the latest revision, newest first) so
 * closed right-side artifact panes can always be reopened or switched from the header.
 */
export function collectSessionArtifacts(
  messages: readonly AgentSessionMessage[],
  extras: readonly SessionArtifactEntry[] = [],
): readonly SessionArtifactEntry[] {
  const ordered = new Map<string, SessionArtifactEntry>()
  const upsert = (entry: SessionArtifactEntry) => {
    if (ordered.has(entry.key)) {
      ordered.delete(entry.key)
    }
    ordered.set(entry.key, entry)
  }

  for (const msg of messages) {
    for (const blk of msg.blocks) {
      if (blk.type === 'artifact' && blk.status === 'ready') {
        upsert({
          kind: 'builtin',
          key: `builtin:${blk.artifactId}`,
          artifactId: blk.artifactId,
          versionId: blk.versionId,
          revision: blk.revision,
          artifactType: blk.artifactType,
          title: blk.title,
        })
      } else if (blk.type === 'open-artifact' && blk.status === 'ready') {
        upsert({
          kind: 'open-artifact',
          key: `open:${blk.artifactId}`,
          artifactId: blk.artifactId,
          url: blk.url,
          viewUrl: blk.viewUrl ?? null,
          artifactType: blk.artifactType,
          title: blk.title,
        })
      }
    }
  }

  for (const extra of extras) {
    if (!ordered.has(extra.key)) {
      ordered.set(extra.key, extra)
    }
  }

  return Array.from(ordered.values()).reverse()
}

export function ChatSpace({
  locale,
  session,
  onNavigate,
}: {
  locale: WorkspaceLocale
  session: SessionContext
  onNavigate: (path: string) => void
}): React.JSX.Element {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const pluginRegistry = usePluginRegistry()
  const canvasPluginEnabled = useIsPluginEnabled('collaboration-canvas')
  const consumeHandoff = useChatHandoffStore(s => s.consumeHandoff)
  const llmSettings = useLlmSettings()

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [sidebarPeeking, setSidebarPeeking] = useState(false)
  const [mobileThreadsOpen, setMobileThreadsOpen] = useState(false)
  const [filter, setFilter] = useState<ThreadFilter>('all')
  const [selectedPrevisitSessionId, setSelectedPrevisitSessionId] = useState<string | null>(null)
  const [searchText, setSearchText] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [draftScope, setDraftScope] = useState<ChatHandoffScope | null>(null)
  const [activeArtifact, setActiveArtifact] = useState<{
    artifactId: string
    versionId: string
    title: string
  } | null>(null)
  const [focusedArtifact, setFocusedArtifact] = useState<{
    artifactId: string
    versionId: string
    title: string
  } | null>(null)
  const [activeOpenArtifact, setActiveOpenArtifact] = useState<{
    artifactId: string
    url: string
    viewUrl: string
    title: string
    artifactType: string
    embedOrigins: string[]
  } | null>(null)
  const [lastOpenedArtifact, setLastOpenedArtifact] = useState<SessionArtifactEntry | null>(null)
  const [artifactPickerOpen, setArtifactPickerOpen] = useState(false)
  const [contextOpen, setContextOpen] = useState(false)
  const [inspectCallId, setInspectCallId] = useState<string | null>(null)
  const [preferencesOpen, setPreferencesOpen] = useState(false)
  const [sideChatOpen, setSideChatOpen] = useState(false)
  const [sideChatNonce, setSideChatNonce] = useState(0)
  const [sideChatInitialQ, setSideChatInitialQ] = useState<string | undefined>(undefined)
  const [sideChatQuote, setSideChatQuote] = useState<string | null>(null)

  const chatRootRef = useRef<HTMLDivElement | null>(null)
  const pendingHandoffSessionIdRef = useRef<string | null>(null)

  const newSessionScope = useMemo(
    () => ({
      encounterId: draftScope?.encounterId ?? null,
      caseId: draftScope?.caseId ?? null,
      patientId: draftScope?.patientId ?? null,
    }),
    [draftScope?.caseId, draftScope?.encounterId, draftScope?.patientId],
  )

  const controller = useClinicianChatController({
    locale,
    session,
    listEncounterId: undefined,
    open: true,
    defaultPresentationEnabled: true,
    clinicalEntitiesMode: 'session-bound',
    newSessionScope,
    autoSelectMode: 'manual',
    pollBackgroundRunningSessions: true,
    focusedArtifact,
    anchorContainerRef: chatRootRef,
    onSendSuccess: () => {
      setDraftScope(null)
    },
    onReadyArtifactBlock: (blk) => {
      const target = {
        artifactId: blk.artifactId,
        versionId: blk.versionId,
        title: blk.title,
      }
      setActiveArtifact(target)
      setFocusedArtifact(target)
      setLastOpenedArtifact({
        kind: 'builtin',
        key: `builtin:${blk.artifactId}`,
        artifactId: blk.artifactId,
        versionId: blk.versionId,
        revision: blk.revision,
        artifactType: blk.artifactType,
        title: blk.title,
      })
    },
    onStartNewDraft: () => {
      setSelectedPrevisitSessionId(null)
      setFilter('general')
      setContextOpen(false)
      setActiveArtifact(null)
      setActiveOpenArtifact(null)
      setLastOpenedArtifact(null)
      setArtifactPickerOpen(false)
      setFocusedArtifact(null)
      setDraftScope(null)
      setSidebarPeeking(false)
      setMobileThreadsOpen(false)
    },
    onSessionSelected: () => {
      setSelectedPrevisitSessionId(null)
      setActiveArtifact(null)
      setActiveOpenArtifact(null)
      setLastOpenedArtifact(null)
      setArtifactPickerOpen(false)
      setFocusedArtifact(null)
      setSidebarPeeking(false)
      setMobileThreadsOpen(false)
    },
    onSessionDeleted: (_deletedId, wasSelected) => {
      if (!wasSelected) return
      setContextOpen(false)
      setActiveArtifact(null)
      setActiveOpenArtifact(null)
      setLastOpenedArtifact(null)
      setArtifactPickerOpen(false)
      setFocusedArtifact(null)
    },
  })

  const {
    actorScope,
    assistantUx,
    sessions,
    activeDetail,
    clinicalEntities,
    catalogQuery,
    catalogFetching,
    refreshCatalog,
    selectedSessionId,
    setSelectedSessionId,
    composingNewSession,
    setComposingNewSession,
    setDraftCustomInstructions,
    setDraftPresentationEnabled,
    pendingBranchEdit,
    setPendingBranchEdit,
    composerText,
    setComposerText,
    quotedText,
    setQuotedText,
    attachedEntities,
    setAttachedEntities,
    selectedPassage,
    setSelectedPassage,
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
    isRunning,
    autoCompactEnabled,
    effectiveCustomInstructions,
    effectivePresentationEnabled,
    scrollerViewportRef,
    scrollerContentRef,
    composerTextareaRef,
    focusComposer,
    activeTurnId,
    firstProseAnchored,
    recentSentUserId,
    jumpToTurnAnchor,
    invalidateSessionLists,
    syncSessionSummary,
    applySessionDetailSnapshot,
    startNewDraftSession,
    isSessionReadOnly,
    sessionRecovery,
    selectExistingSession,
    handleSend,
    handleEditAndBranch,
    handleCancelBranchEdit,
    handleSubmitInlineEdit,
    requestCompact,
    requestReset,
    handleToggleAutoCompact,
    handleTogglePresentation,
    handleSaveSessionSettings,
    handleExportSession,
    sendMutation,
    recallQueueMutation,
    stopMutation,
    retryMutation,
    resolveApprovalMutation,
    resolveDevReflectionMutation,
    updateSettingsMutation,
    compactMutation,
    resetMutation,
    renameMutation,
    forkMutation,
    deleteMutation,
  } = controller

  // Debounce server-backed full-text session search
  useEffect(() => {
    const trimmed = searchText.trim()
    if (trimmed.length === 0) {
      setDebouncedSearch('')
      return
    }
    const timer = window.setTimeout(() => setDebouncedSearch(trimmed), 220)
    return () => window.clearTimeout(timer)
  }, [searchText])

  const searchQuery = useQuery({
    queryKey: agentQueryKeys.sessionSearch(actorScope, undefined, debouncedSearch),
    queryFn: ({ signal }) => searchAgentSessions(debouncedSearch, undefined, signal),
    enabled: debouncedSearch.length > 0,
  })

  useEffect(() => {
    if (isSessionReadOnly) setSideChatOpen(false)
  }, [isSessionReadOnly])

  const openArtifactStatusQuery = useQuery({
    queryKey: ['open-artifact-status'],
    enabled: canvasPluginEnabled,
    queryFn: async ({ signal }) => {
      const plugin = await pluginRegistry.loadPlugin('collaboration-canvas')
      if (plugin === null) return null
      return await plugin.getOpenArtifactStatus(signal)
    },
    staleTime: 30_000,
    retry: false,
  })
  const openArtifactEnabled = canvasPluginEnabled && openArtifactStatusQuery.data?.config.enabled === true

  const handleOpenOpenArtifact = useCallback(async (target: OpenArtifactCardTarget) => {
    if (!canvasPluginEnabled) return
    setActiveArtifact(null)
    try {
      const plugin = await pluginRegistry.loadPlugin('collaboration-canvas')
      if (plugin === null) return
      const opened = await plugin.openOpenArtifact(target.artifactId)
      setActiveOpenArtifact({
        artifactId: opened.artifact.id,
        url: opened.artifact.url,
        viewUrl: opened.viewUrl,
        title: opened.artifact.title,
        artifactType: opened.artifact.type,
        embedOrigins: opened.embedOrigins,
      })
    } catch (error) {
      if (target.viewUrl && (openArtifactStatusQuery.data?.embedOrigins.length ?? 0) > 0) {
        setActiveOpenArtifact({
          artifactId: target.artifactId,
          url: target.url,
          viewUrl: target.viewUrl,
          title: target.title,
          artifactType: target.artifactType,
          embedOrigins: openArtifactStatusQuery.data?.embedOrigins ?? [],
        })
        return
      }
      flashNotice(
        error instanceof Error
          ? error.message
          : (zh ? '无法打开协作画布编辑器，请检查本地编辑服务状态。' : 'Unable to open Canvas editor. Please check the local editing service.'),
      )
    }
  }, [canvasPluginEnabled, flashNotice, openArtifactStatusQuery.data?.embedOrigins, pluginRegistry, zh])

  // Apply any cross-space handoff draft, scope, instructions, or focused artifact
  useEffect(() => {
    const handoff = consumeHandoff()
    if (handoff.sessionId) {
      pendingHandoffSessionIdRef.current = handoff.sessionId
      setSelectedPrevisitSessionId(null)
      setSelectedSessionId(handoff.sessionId)
      setComposingNewSession(false)
      if (handoff.focusedArtifact) {
        setActiveOpenArtifact(null)
        setActiveArtifact(handoff.focusedArtifact)
        setFocusedArtifact(handoff.focusedArtifact)
      }
      if (handoff.openArtifactTarget) {
        void handleOpenOpenArtifact({
          artifactId: handoff.openArtifactTarget.artifactId,
          url: handoff.openArtifactTarget.url,
          viewUrl: handoff.openArtifactTarget.viewUrl ?? null,
          title: handoff.openArtifactTarget.title,
          artifactType: handoff.openArtifactTarget.artifactType,
        })
      }
      if (handoff.draft) {
        setComposerText(handoff.draft)
        window.setTimeout(() => composerTextareaRef.current?.focus(), 60)
      }
      if (handoff.presentationEnabled !== null) {
        void updateAgentSession(handoff.sessionId, {
          presentationEnabled: handoff.presentationEnabled,
        }).then(({ session: updated }) => {
          syncSessionSummary(updated)
          invalidateSessionLists()
        }).catch(() => undefined)
      }
    } else if (
      handoff.draft
      || handoff.focusedArtifact
      || handoff.openArtifactTarget
      || handoff.customInstructions
      || handoff.scope
    ) {
      setComposingNewSession(true)
      setSelectedSessionId(null)
      if (handoff.draft) setComposerText(handoff.draft)
      if (handoff.presentationEnabled !== null) setDraftPresentationEnabled(handoff.presentationEnabled)
      if (handoff.customInstructions !== null) setDraftCustomInstructions(handoff.customInstructions)
      if (handoff.scope !== null) setDraftScope(handoff.scope)
      if (handoff.focusedArtifact !== null) {
        setActiveOpenArtifact(null)
        setActiveArtifact(handoff.focusedArtifact)
        setFocusedArtifact(handoff.focusedArtifact)
      }
      if (handoff.openArtifactTarget !== null) {
        void handleOpenOpenArtifact({
          artifactId: handoff.openArtifactTarget.artifactId,
          url: handoff.openArtifactTarget.url,
          viewUrl: handoff.openArtifactTarget.viewUrl ?? null,
          title: handoff.openArtifactTarget.title,
          artifactType: handoff.openArtifactTarget.artifactType,
        })
      }
      window.setTimeout(() => composerTextareaRef.current?.focus(), 60)
    }
  }, [
    composerTextareaRef,
    consumeHandoff,
    handleOpenOpenArtifact,
    invalidateSessionLists,
    setComposerText,
    setComposingNewSession,
    setDraftCustomInstructions,
    setDraftPresentationEnabled,
    setSelectedSessionId,
    syncSessionSummary,
  ])

  const canMonitorPrevisit = session.actor.roleCode === 'administrator'
    || session.actor.roleCode === 'outpatient-doctor'
  const showPrevisitQuery = canMonitorPrevisit && (filter === 'all' || filter === 'previsit')
  const previsitScopeKey = `${actorScope}:${session.actor.actorId}:${session.actor.practitionerRoleId ?? ''}`
  const previsitListQuery = useQuery({
    queryKey: ['previsit-monitor-list', previsitScopeKey, debouncedSearch],
    queryFn: ({ signal }) => apiGet(
      '/api/his/v1/previsit/monitor/sessions'
        + (debouncedSearch.length > 0 ? `?q=${encodeURIComponent(debouncedSearch)}` : ''),
      previsitMonitorSessionListResponseSchema,
      signal,
    ),
    enabled: showPrevisitQuery,
    refetchInterval: 5000,
    retry: false,
    gcTime: 0,
  })
  const visiblePrevisitRows = useMemo(
    () => (showPrevisitQuery && !previsitListQuery.isError ? (previsitListQuery.data?.sessions ?? []) : []),
    [previsitListQuery.data?.sessions, previsitListQuery.isError, showPrevisitQuery],
  )
  const selectedPrevisitSummary = useMemo(
    () => visiblePrevisitRows.find(item => item.sessionId === selectedPrevisitSessionId)
      ?? (filter === 'previsit' ? visiblePrevisitRows[0] : undefined),
    [filter, selectedPrevisitSessionId, visiblePrevisitRows],
  )
  useEffect(() => {
    if (filter === 'previsit' && selectedPrevisitSummary && selectedPrevisitSummary.sessionId !== selectedPrevisitSessionId) {
      setSelectedPrevisitSessionId(selectedPrevisitSummary.sessionId)
    }
    if (filter !== 'all' && filter !== 'previsit' && selectedPrevisitSessionId !== null) {
      setSelectedPrevisitSessionId(null)
    }
  }, [filter, selectedPrevisitSessionId, selectedPrevisitSummary])
  const isViewingPrevisit = Boolean(selectedPrevisitSummary) || (canMonitorPrevisit && filter === 'previsit')

  const tabStats = useMemo<Readonly<Record<ChatThreadFilter, ChatTabStats>>>(() => {
    const stats: Record<ChatThreadFilter, ChatTabStats> = {
      all: { count: 0, runningCount: 0 },
      general: { count: 0, runningCount: 0 },
      outpatient: { count: 0, runningCount: 0 },
      inpatient: { count: 0, runningCount: 0 },
      previsit: { count: visiblePrevisitRows.length, runningCount: 0 },
    }
    for (const item of sessions) {
      const setting = resolveSessionCareSetting(item)
      stats.all.count += 1
      stats[setting].count += 1
      if (item.status === 'running') {
        stats.all.runningCount += 1
        stats[setting].runningCount += 1
      }
    }
    for (const visit of visiblePrevisitRows) {
      stats.all.count += 1
      if (visit.status === 'active' || visit.status === 'trial-active') {
        stats.all.runningCount += 1
        stats.previsit.runningCount += 1
      }
    }
    return stats
  }, [sessions, visiblePrevisitRows])

  const availableRoleCodes = useMemo(
    () => session.availableRoles.map(role => role.code),
    [session.availableRoles],
  )

  const visibleTabs = useMemo(
    () => resolveVisibleChatTabs({
      actorRoleCode: session.actor.roleCode,
      availableRoleCodes,
      hasOutpatientSessions: tabStats.outpatient.count > 0,
      hasInpatientSessions: tabStats.inpatient.count > 0,
      canMonitorPrevisit,
      hasPrevisitSessions: visiblePrevisitRows.length > 0,
    }),
    [availableRoleCodes, canMonitorPrevisit, session.actor.roleCode, tabStats.inpatient.count, tabStats.outpatient.count, visiblePrevisitRows.length],
  )

  // Keep filter valid if the active role switches and hides a previously selected tab
  useEffect(() => {
    if (!visibleTabs.includes(filter)) {
      setFilter('all')
    }
  }, [filter, visibleTabs])

  const sessionRows = useMemo(() => {
    const q = searchText.trim().toLowerCase()
    const searching = q.length > 0

    if (debouncedSearch.length > 0 && searchQuery.data !== undefined) {
      return searchQuery.data.matches
        .filter(match => filter === 'all' || resolveSessionCareSetting(match.session) === filter)
        .map(match => ({
          session: match.session,
          snippet: match.snippet,
        }))
    }

    return sessions
      .filter(item => {
        if (filter !== 'all' && resolveSessionCareSetting(item) !== filter) return false
        if (searching) {
          const titleHit = item.title.toLowerCase().includes(q)
          const patientHit = (item.patientName ?? '').toLowerCase().includes(q)
          if (!titleHit && !patientHit) return false
        }
        return true
      })
      .map(item => ({ session: item, snippet: null as string | null }))
  }, [debouncedSearch, filter, searchQuery.data, searchText, sessions])

  // Auto-select latest session unless user explicitly started a fresh conversation
  useEffect(() => {
    if (composingNewSession) return
    if (selectedSessionId !== null) return
    const first = sessionRows[0]?.session
    if (first) setSelectedSessionId(first.sessionId)
  }, [composingNewSession, selectedSessionId, sessionRows, setSelectedSessionId])

  // If the user arrived via handoff into a specific clinical session, switch to its care-setting tab once loaded
  useEffect(() => {
    const pendingId = pendingHandoffSessionIdRef.current
    if (!pendingId || activeDetail?.session.sessionId !== pendingId) return
    pendingHandoffSessionIdRef.current = null
    setFilter(resolveSessionCareSetting(activeDetail.session))
  }, [activeDetail])

  const handleOpenArtifact = useCallback((target: { artifactId: string; versionId: string; title: string }) => {
    setActiveOpenArtifact(null)
    setActiveArtifact(target)
    setFocusedArtifact(target)
    setLastOpenedArtifact(prev => (
      prev?.kind === 'builtin' && prev.artifactId === target.artifactId
        ? { ...prev, versionId: target.versionId, title: target.title }
        : {
            kind: 'builtin',
            key: `builtin:${target.artifactId}`,
            artifactId: target.artifactId,
            versionId: target.versionId,
            revision: 1,
            artifactType: 'artifact',
            title: target.title,
          }
    ))
  }, [])

  // Keep lastOpenedArtifact synced whenever an Open Artifact canvas opens
  useEffect(() => {
    if (activeOpenArtifact === null) return
    setLastOpenedArtifact({
      kind: 'open-artifact',
      key: `open:${activeOpenArtifact.artifactId}`,
      artifactId: activeOpenArtifact.artifactId,
      url: activeOpenArtifact.url,
      viewUrl: activeOpenArtifact.viewUrl,
      artifactType: activeOpenArtifact.artifactType,
      title: activeOpenArtifact.title,
    })
  }, [activeOpenArtifact])

  const sessionArtifacts = useMemo(() => {
    const extras: SessionArtifactEntry[] = []
    if (lastOpenedArtifact !== null) extras.push(lastOpenedArtifact)
    if (activeArtifact !== null) {
      extras.push({
        kind: 'builtin',
        key: `builtin:${activeArtifact.artifactId}`,
        artifactId: activeArtifact.artifactId,
        versionId: activeArtifact.versionId,
        revision: 1,
        artifactType: 'artifact',
        title: activeArtifact.title,
      })
    }
    if (activeOpenArtifact !== null) {
      extras.push({
        kind: 'open-artifact',
        key: `open:${activeOpenArtifact.artifactId}`,
        artifactId: activeOpenArtifact.artifactId,
        url: activeOpenArtifact.url,
        viewUrl: activeOpenArtifact.viewUrl,
        artifactType: activeOpenArtifact.artifactType,
        title: activeOpenArtifact.title,
      })
    }
    return collectSessionArtifacts(groupedMessages, extras)
  }, [activeArtifact, activeOpenArtifact, groupedMessages, lastOpenedArtifact])

  const isArtifactPanelOpen = activeArtifact !== null || activeOpenArtifact !== null
  const activeArtifactKey = activeArtifact !== null
    ? `builtin:${activeArtifact.artifactId}`
    : activeOpenArtifact !== null
      ? `open:${activeOpenArtifact.artifactId}`
      : null

  const openSessionArtifactEntry = useCallback((entry: SessionArtifactEntry) => {
    setArtifactPickerOpen(false)
    if (entry.kind === 'builtin') {
      handleOpenArtifact({
        artifactId: entry.artifactId,
        versionId: entry.versionId,
        title: entry.title,
      })
      return
    }
    void handleOpenOpenArtifact({
      artifactId: entry.artifactId,
      url: entry.url,
      viewUrl: entry.viewUrl,
      title: entry.title,
      artifactType: entry.artifactType,
    })
  }, [handleOpenArtifact, handleOpenOpenArtifact])

  const toggleArtifactPanel = useCallback(() => {
    if (isArtifactPanelOpen) {
      setActiveArtifact(null)
      setActiveOpenArtifact(null)
      setArtifactPickerOpen(false)
      return
    }
    const preferred = (lastOpenedArtifact && sessionArtifacts.find(item => item.key === lastOpenedArtifact.key))
      ?? sessionArtifacts[0]
    if (preferred) {
      openSessionArtifactEntry(preferred)
    }
  }, [isArtifactPanelOpen, lastOpenedArtifact, openSessionArtifactEntry, sessionArtifacts])

  // Global Alt+. shortcut toggles the right-side Artifact split panel whenever this chat has artifacts
  useEffect(() => {
    if (sessionArtifacts.length === 0 || typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === '.') {
        event.preventDefault()
        toggleArtifactPanel()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [sessionArtifacts.length, toggleArtifactPanel])

  const dismissWakeMutation = useMutation({
    mutationFn: async ({ sessionId, wakeId }: { sessionId: string; wakeId: string }) => {
      const plugin = await pluginRegistry.loadPlugin('collaboration-canvas')
      if (plugin === null) {
        throw new Error(zh ? '协作画布插件未启用' : 'Collaboration canvas plugin is disabled')
      }
      return await plugin.dismissOpenArtifactWake(sessionId, wakeId)
    },
    onSuccess: (detail) => {
      applySessionDetailSnapshot(detail)
    },
    onError: (error) => reportError(error),
  })

  // Subscribe to Open Artifact host.open & artifact-changed events only when studio is enabled
  useEffect(() => {
    if (!openArtifactEnabled) return
    let disposed = false
    let unsubscribe: (() => void) | undefined
    void pluginRegistry.loadPlugin('collaboration-canvas').then((plugin) => {
      if (disposed || plugin === null) return
      unsubscribe = plugin.subscribeOpenArtifactEvents({
        onEvent: (event) => {
          if (event.type === 'host-open') {
            if (effectivePresentationEnabled && (event.sessionId === null || event.sessionId === selectedSessionId)) {
              setActiveArtifact(null)
              setActiveOpenArtifact({
                artifactId: event.artifactId,
                url: event.url,
                viewUrl: event.viewUrl,
                title: event.title,
                artifactType: event.artifactType ?? 'artifact',
                embedOrigins: event.embedOrigins,
              })
            }
          } else if (event.type === 'artifact-changed') {
            void queryClient.invalidateQueries({ queryKey: ['open-artifact-status'] })
            void queryClient.invalidateQueries({ queryKey: ['open-artifact-list'] })
          }
        },
      })
    })
    return () => {
      disposed = true
      unsubscribe?.()
    }
  }, [effectivePresentationEnabled, openArtifactEnabled, pluginRegistry, queryClient, selectedSessionId])

  const isHeroStage = groupedMessages.length === 0
    && pendingApprovals.length === 0
    && pendingUiRequests.length === 0
    && retryState === null
    && devReflections.length === 0
    && (activeDetail?.pendingOpenArtifactWakes?.length ?? 0) === 0

  const renderComposer = (composerVariant: 'inline' | 'hero') => isSessionReadOnly ? (
    <SessionRecoveryNotice status={sessionRecovery?.status === 'pending' ? 'pending' : 'unrecoverable'} zh={zh} onNewConversation={startNewDraftSession} />
  ) : (
    <AssistantComposer
      voiceScopeKey={JSON.stringify([session.user.id, session.actor, selectedSessionId, newSessionScope])}
      attachedEntities={attachedEntities}
      catalog={catalogQuery.data}
      catalogFetching={catalogFetching}
      clinicalEntities={clinicalEntities}
      contextInspectorOpen={contextOpen}
      focusedArtifact={focusedArtifact}
      heroFooter={composerVariant === 'hero' ? (
        <>
          <span className="truncate">
            {draftScope?.encounterId
              ? (zh ? '已绑定病例上下文 · 仅读取医生可见临床视图' : 'Encounter context bound · clinician-visible views only')
              : (zh ? 'pi-durable 持久化会话 · 支持 GFM 表格、可视化视图与多版本分析产物' : 'pi-durable session · GFM tables, interactive visuals & versioned artifacts')}
          </span>
          <span className="shrink-0 font-mono text-[0.6875rem]">Enter ↵</span>
        </>
      ) : undefined}
      isRunning={isRunning}
      latestContextCall={activeDetail?.latestContextCall ?? null}
      onAttachEntity={entity => setAttachedEntities(curr => [...curr.filter(e => e.id !== entity.id), entity])}
      onCancelBranchEdit={handleCancelBranchEdit}
      onChange={setComposerText}
      onClearFocusedArtifact={() => setFocusedArtifact(null)}
      onClearQuote={() => setQuotedText(null)}
      onCompact={requestCompact}
      onExport={() => handleExportSession()}
      onOpenContextInspector={() => {
        setInspectCallId(null)
        setContextOpen(open => !open)
      }}
      onOpenInstructions={() => setPreferencesOpen(true)}
      onOpenSideChat={q => {
        setSideChatQuote(null)
        setSideChatInitialQ(q)
        setSideChatNonce(n => n + 1)
        setSideChatOpen(true)
      }}
      onRecallQueuedInput={submissionId => recallQueueMutation.mutate(submissionId)}
      onRefreshCatalog={refreshCatalog}
      onRemoveEntity={id => setAttachedEntities(curr => curr.filter(e => e.id !== id))}
      onReset={requestReset}
      onSend={handleSend}
      onStop={() => { if (selectedSessionId) stopMutation.mutate() }}
      onTogglePresentation={handleTogglePresentation}
      pendingBranchEdit={pendingBranchEdit ? { turnIndex: pendingBranchEdit.turnIndex } : null}
      presentationEnabled={effectivePresentationEnabled}
      presentationToggleDisabled={updateSettingsMutation.isPending}
      queuedInputs={queuedInputs}
      quotedText={quotedText}
      recallPending={recallQueueMutation.isPending}
      sendPending={sendMutation.isPending}
      stopPending={stopMutation.isPending}
      textareaRef={composerTextareaRef}
      value={composerText}
      variant={composerVariant}
      zh={zh}
    />
  )

  const sessionListNode = (
    <ChatSessionList
      deletePending={deleteMutation.isPending}
      filter={filter}
      onCreateNew={startNewDraftSession}
      onDeleteSession={sessionId => deleteMutation.mutate(sessionId)}
      onExportSession={sessionId => handleExportSession(sessionId)}
      onFilterChange={(nextFilter) => {
        setFilter(nextFilter)
        if (nextFilter !== 'all' && nextFilter !== 'previsit') {
          setSelectedPrevisitSessionId(null)
        }
      }}
      onRenameSession={(sessionId, title) => renameMutation.mutate({ sessionId, title })}
      onSearchTextChange={setSearchText}
      onSelectPrevisitSession={(sessionId) => {
        setSelectedPrevisitSessionId(sessionId)
        setContextOpen(false)
        setSideChatOpen(false)
        setActiveArtifact(null)
        setActiveOpenArtifact(null)
        setSidebarPeeking(false)
        setMobileThreadsOpen(false)
      }}
      onSelectSession={(sessionId) => {
        setSelectedPrevisitSessionId(null)
        selectExistingSession(sessionId)
      }}
      ongoingIndicator={assistantUx.ongoingIndicator}
      previsitError={previsitListQuery.isError}
      previsitRows={visiblePrevisitRows}
      renamePending={renameMutation.isPending}
      rows={sessionRows}
      searchText={searchText}
      selectedPrevisitSessionId={selectedPrevisitSummary?.sessionId ?? null}
      selectedSessionId={isViewingPrevisit ? null : selectedSessionId}
      tabStats={tabStats}
      visibleTabs={visibleTabs}
      zh={zh}
    />
  )

  const activeCareSetting = activeDetail ? resolveSessionCareSetting(activeDetail.session) : 'general'
  const activeCareBadgeText = activeCareSetting === 'general'
    ? null
    : activeDetail?.session.patientName
      ? `${activeCareSetting === 'inpatient' ? (zh ? '住院' : 'Inpatient') : (zh ? '门诊' : 'Outpatient')} · ${activeDetail.session.patientName}`
      : (activeCareSetting === 'inpatient' ? (zh ? '住院病例' : 'Inpatient case') : (zh ? '门诊病例' : 'Outpatient case'))

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden bg-background" ref={chatRootRef}>
      {/* Unified Single 48px Header Portals (eliminates stacked 92px double bar) */}
      <WorkspaceHeaderLead>
        <Button
          aria-expanded={!sidebarCollapsed}
          aria-label={sidebarCollapsed
            ? (zh ? '展开历史会话栏' : 'Expand chat sessions')
            : (zh ? '收起历史会话栏' : 'Collapse chat sessions')}
          className="hidden md:inline-flex"
          data-testid="chat-sidebar-toggle"
          onClick={() => {
            setSidebarCollapsed(prev => !prev)
            setSidebarPeeking(false)
          }}
          onMouseEnter={() => {
            if (sidebarCollapsed) setSidebarPeeking(true)
          }}
          size="icon-sm"
          title={sidebarCollapsed ? (zh ? '展开会话列表' : 'Show sessions') : (zh ? '收起会话列表' : 'Hide sessions')}
          type="button"
          variant="ghost"
        >
          {sidebarCollapsed ? (
            <PanelLeftOpenIcon aria-hidden="true" className="size-4" />
          ) : (
            <PanelLeftCloseIcon aria-hidden="true" className="size-4" />
          )}
        </Button>
        <Button
          aria-label={zh ? '打开历史会话列表' : 'Open chat sessions drawer'}
          className="md:hidden"
          data-testid="chat-mobile-sidebar-toggle"
          onClick={() => setMobileThreadsOpen(true)}
          size="icon-sm"
          type="button"
          variant="ghost"
        >
          <PanelLeftOpenIcon aria-hidden="true" className="size-4" />
        </Button>
      </WorkspaceHeaderLead>

      <WorkspaceHeaderPatient>
        <div className="flex min-w-0 items-center gap-2">
          {isViewingPrevisit ? (
            <>
              <MessageSquareIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
              <span className="truncate text-xs font-medium text-foreground">
                {selectedPrevisitSummary?.title ?? (zh ? '预问诊只读监控' : 'Previsit monitor')}
              </span>
              {selectedPrevisitSummary ? (
                <Badge className="shrink-0 px-1.5 py-0 text-[0.625rem]" variant="secondary">
                  {formatPrevisitMonitorStatus(selectedPrevisitSummary.status, zh)}
                </Badge>
              ) : null}
              <Badge className="shrink-0 px-1.5 py-0 text-[0.625rem]" variant="outline">
                {zh ? '只读' : 'Read only'}
              </Badge>
            </>
          ) : (
            <>
              {isRunning ? (
                <span
                  aria-hidden="true"
                  className="cm-assistant-running-dot"
                  data-indicator={assistantUx.ongoingIndicator}
                />
              ) : (
                <MessageSquareIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
              )}
              <span
                className={isRunning && assistantUx.ongoingIndicator === 'shimmer'
                  ? 'cm-ongoing-title-shimmer truncate text-xs font-medium'
                  : 'truncate text-xs font-medium text-foreground'}
              >
                {activeDetail?.session.title ?? (zh ? '新对话' : 'New conversation')}
              </span>
              {activeDetail?.session.forkedFromSessionId ? (
                <Badge className="shrink-0 px-1.5 py-0 text-[0.625rem]" variant="outline">
                  {zh ? '分支' : 'Branch'}
                </Badge>
              ) : null}
              {activeCareBadgeText ? (
                <Badge className="hidden shrink-0 gap-1 sm:inline-flex" variant="secondary">
                  {activeCareSetting === 'inpatient' ? (
                    <BedDoubleIcon aria-hidden="true" className="size-3 text-warning" />
                  ) : (
                    <StethoscopeIcon aria-hidden="true" className="size-3 text-info" />
                  )}
                  <span>{activeCareBadgeText}</span>
                </Badge>
              ) : null}
            </>
          )}
        </div>
      </WorkspaceHeaderPatient>

      <WorkspaceHeaderActions>
        {isViewingPrevisit ? null : (
        <div className="flex shrink-0 items-center gap-1.5">
          <div className="cm-header-aux-actions flex shrink-0 items-center gap-1">
            <AssistantCapabilitiesMenu roleCode={session.actor.roleCode} zh={zh} />
            {!isSessionReadOnly ? <AssistantPreferencesMenu
              autoCompact={autoCompactEnabled}
              customInstructions={effectiveCustomInstructions}
              onOpenOverrideChange={setPreferencesOpen}
              onSaveSessionSettings={handleSaveSessionSettings}
              openOverride={preferencesOpen}
              presentationEnabled={effectivePresentationEnabled}
              roleCode={session.actor.roleCode}
              savePending={updateSettingsMutation.isPending}
              sessionId={selectedSessionId}
              workspaceId={session.actor.workspaceId}
              zh={zh}
            /> : null}
            {selectedSessionId ? (
              <>
                {!isSessionReadOnly ? <Button
                  agentResponsibility
                  aria-label={zh ? '创建对话分支' : 'Fork conversation'}
                  disabled={groupedMessages.length === 0 || isRunning || forkMutation.isPending}
                  onClick={() => forkMutation.mutate({ sourceSessionId: selectedSessionId })}
                  size="icon-sm"
                  title={zh ? '创建对话分支' : 'Fork conversation'}
                  type="button"
                  variant="ghost"
                >
                  <GitForkIcon aria-hidden="true" className="size-3.5" />
                </Button> : null}
                <Button
                  aria-label={zh ? '查看上下文窗口 (/context)' : 'Inspect context window (/context)'}
                  onClick={() => {
                    setInspectCallId(null)
                    setContextOpen(open => !open)
                  }}
                  size="xs"
                  type="button"
                  variant={contextOpen ? 'secondary' : 'outline'}
                >
                  <LayersIcon aria-hidden="true" className="size-3.5" />
                  <span className="hidden sm:inline">/context</span>
                </Button>
              </>
            ) : null}
            {!isSessionReadOnly ? <Button
              onClick={() => {
                setSideChatNonce(n => n + 1)
                setSideChatOpen(open => !open)
              }}
              size="xs"
              type="button"
              variant="outline"
            >
              <span>/side</span>
            </Button> : null}
          </div>

          {/* Persistent right-pane Artifacts toggle / switcher (never fades out at rest) */}
          {sessionArtifacts.length === 1 ? (
            <Button
              aria-label={isArtifactPanelOpen
                ? (zh ? '收起右侧产物窗口' : 'Close artifacts panel')
                : (zh ? `打开右侧产物窗口：${sessionArtifacts[0]!.title}` : `Open artifact: ${sessionArtifacts[0]!.title}`)}
              aria-pressed={isArtifactPanelOpen}
              className="gap-1.5"
              data-testid="chat-artifact-panel-toggle"
              onClick={toggleArtifactPanel}
              size="xs"
              title={isArtifactPanelOpen
                ? (zh ? '收起产物窗口 (Alt+.)' : 'Close artifact panel (Alt+.)')
                : (zh ? '打开产物窗口 (Alt+.)' : 'Open artifact panel (Alt+.)')}
              type="button"
              variant={isArtifactPanelOpen ? 'secondary' : 'outline'}
            >
              {isArtifactPanelOpen ? (
                <PanelRightCloseIcon aria-hidden="true" className="size-3.5" />
              ) : (
                <PanelRightOpenIcon aria-hidden="true" className="size-3.5" />
              )}
              <span className="hidden sm:inline">{zh ? '产物' : 'Artifact'}</span>
            </Button>
          ) : sessionArtifacts.length >= 2 ? (
            <Popover onOpenChange={setArtifactPickerOpen} open={artifactPickerOpen}>
              <PopoverTrigger
                render={(
                  <Button
                    aria-label={zh
                      ? `本会话产物列表（共 ${sessionArtifacts.length} 个，Alt+. 快速开合）`
                      : `Session artifacts (${sessionArtifacts.length}, Alt+. to toggle)`}
                    className="gap-1.5"
                    data-testid="chat-artifact-panel-toggle"
                    size="xs"
                    title={zh ? '切换或重开右侧产物窗口 (Alt+.)' : 'Switch or reopen artifacts (Alt+.)'}
                    type="button"
                    variant={isArtifactPanelOpen ? 'secondary' : 'outline'}
                  />
                )}
              >
                {isArtifactPanelOpen ? (
                  <PanelRightCloseIcon aria-hidden="true" className="size-3.5" />
                ) : (
                  <PanelRightOpenIcon aria-hidden="true" className="size-3.5" />
                )}
                <span className="hidden sm:inline">{zh ? '产物' : 'Artifacts'}</span>
                <span className="font-mono text-[0.6875rem] tabular-nums">{sessionArtifacts.length}</span>
              </PopoverTrigger>
              <PopoverContent
                align="end"
                className="w-72 p-1.5"
                data-testid="chat-artifact-picker-popover"
              >
                <div className="mb-1 flex items-center justify-between border-b border-border/60 px-2 pb-1.5 text-[0.6875rem] text-muted-foreground">
                  <span className="font-medium text-foreground">
                    {zh ? `本会话产物（${sessionArtifacts.length}）` : `Session artifacts (${sessionArtifacts.length})`}
                  </span>
                  {isArtifactPanelOpen ? (
                    <Button
                      className="h-5 px-1.5 text-[0.6875rem]"
                      data-testid="chat-artifact-panel-close"
                      onClick={() => {
                        setActiveArtifact(null)
                        setActiveOpenArtifact(null)
                        setArtifactPickerOpen(false)
                      }}
                      size="xs"
                      type="button"
                      variant="ghost"
                    >
                      {zh ? '收起右侧栏' : 'Close panel'}
                    </Button>
                  ) : (
                    <span className="font-mono text-[0.625rem]">Alt+.</span>
                  )}
                </div>
                <div className="cm-assistant-scroll flex max-h-72 flex-col gap-0.5 overflow-y-auto">
                  {sessionArtifacts.map(entry => {
                    const isCurrent = entry.key === activeArtifactKey
                    return (
                      <Button
                        className={isCurrent
                          ? 'h-auto w-full items-center justify-between gap-2 rounded-md bg-accent/70 px-2 py-1.5 text-left font-normal'
                          : 'h-auto w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left font-normal hover:bg-muted/70'}
                        data-testid={`chat-artifact-picker-item-${entry.artifactId}`}
                        key={entry.key}
                        onClick={() => openSessionArtifactEntry(entry)}
                        size="sm"
                        type="button"
                        variant="ghost"
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-2">
                          {entry.kind === 'open-artifact' ? (
                            <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                          ) : (
                            <FileCode2Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                          )}
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-xs font-medium text-foreground">
                              {entry.title}
                            </span>
                            <span className="block truncate text-[0.6875rem] text-muted-foreground">
                              {entry.kind === 'open-artifact'
                                ? (zh ? `协作画布 · ${entry.artifactType}` : `Canvas · ${entry.artifactType}`)
                                : `v${entry.revision} · ${entry.artifactType}`}
                            </span>
                          </span>
                        </span>
                        {isCurrent ? (
                          <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                        ) : null}
                      </Button>
                    )
                  })}
                </div>
              </PopoverContent>
            </Popover>
          ) : null}
        </div>
        )}
      </WorkspaceHeaderActions>

      {/* Mobile Session Drawer (< 768px) */}
      <Sheet onOpenChange={setMobileThreadsOpen} open={mobileThreadsOpen}>
        <SheetContent className="flex w-72 flex-col p-3" side="left">
          <SheetHeader className="px-1 pb-2">
            <SheetTitle className="text-sm">{zh ? '历史对话' : 'Chat history'}</SheetTitle>
            <SheetDescription className="sr-only">
              {zh ? '切换、搜索或新建持久化临床对话' : 'Switch, search, or start durable conversations'}
            </SheetDescription>
          </SheetHeader>
          {sessionListNode}
        </SheetContent>
      </Sheet>

      {/* Desktop Left Conversation History Sidebar (Collapsible + Hover Peek) */}
      {!sidebarCollapsed ? (
        <aside
          aria-label={zh ? '聊天会话列表' : 'Chat sessions'}
          className="hidden w-64 shrink-0 flex-col border-r bg-sidebar p-2.5 md:flex"
          data-testid="chat-session-sidebar"
        >
          {sessionListNode}
        </aside>
      ) : (
        <>
          <div
            aria-hidden="true"
            className="cm-chat-sidebar-peek-hotspot hidden md:block"
            onMouseEnter={() => setSidebarPeeking(true)}
          />
          {sidebarPeeking ? (
            <aside
              aria-label={zh ? '轻窥历史会话列表' : 'Peek chat sessions'}
              className="cm-chat-sidebar-peek hidden flex-col bg-sidebar p-2.5 md:flex"
              data-testid="chat-session-sidebar-peek"
              onMouseLeave={() => setSidebarPeeking(false)}
            >
              {sessionListNode}
            </aside>
          ) : null}
        </>
      )}

      {/* Main Full-Width Chat Canvas */}
      {isViewingPrevisit ? (
        selectedPrevisitSummary ? (
          <PrevisitChat
            id={selectedPrevisitSummary.sessionId}
            scope={previsitScopeKey}
            zh={zh}
          />
        ) : (
          <div className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
            {zh ? '暂无可查看的预问诊只读会话' : 'No readable previsit sessions available'}
          </div>
        )
      ) : (
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {statusNotice ? (
          <div className="flex items-center justify-between border-b bg-muted/40 px-4 py-1.5 text-xs text-muted-foreground" role="status">
            <span>{statusNotice}</span>
            <Button onClick={() => setStatusNotice(null)} size="xs" type="button" variant="ghost">
              {zh ? '关闭' : 'Dismiss'}
            </Button>
          </div>
        ) : null}

        {displayedError !== null ? (
          <div className="px-4 pt-3">
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>
                {showSettingsLink
                  ? (zh ? '模型调用受阻' : 'Model Request Failed')
                  : (zh ? '操作失败' : 'Request Failed')}
              </AlertTitle>
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{displayedError.message}</span>
                <div className="flex shrink-0 items-center gap-1.5">
                  {showSettingsLink ? (
                    <Button onClick={() => onNavigate('/settings/models')} size="xs" type="button" variant="outline">
                      {zh ? '前往模型与服务商设置' : 'Open Models Settings'}
                    </Button>
                  ) : null}
                  {actionError !== null ? (
                    <Button onClick={() => setActionError(null)} size="xs" type="button" variant="ghost">
                      {zh ? '关闭' : 'Dismiss'}
                    </Button>
                  ) : null}
                </div>
              </AlertDescription>
            </Alert>
          </div>
        ) : null}

        {/* Conversation Stream or Classic Hero Stage */}
        <div className="relative flex min-h-0 flex-1 flex-col">
          <MessageScrollerProvider autoScroll={!firstProseAnchored}>
            <MessageScroller className="min-h-0 flex-1">
              <MessageScrollerViewport className="cm-assistant-scroll h-full overflow-y-auto px-4 pt-5 sm:px-8" ref={scrollerViewportRef}>
                <MessageScrollerContent
                  className={isHeroStage
                    ? 'mx-auto flex min-h-full max-w-2xl flex-col items-center justify-center gap-5 py-8'
                    : 'cm-transcript-clearance mx-auto flex max-w-3xl flex-col gap-5'}
                  data-cm="clinical-prose"
                  ref={scrollerContentRef}
                >
                  {isHeroStage ? (
                    <div className="flex w-full flex-col items-center gap-5">
                      <div className="flex max-w-lg flex-col items-center gap-2.5 text-center">
                        <span className="flex size-10 items-center justify-center rounded-xl border bg-card text-info shadow-2xs">
                          <SparklesIcon aria-hidden="true" className="size-4.5" />
                        </span>
                        <h2 className="text-lg font-semibold text-foreground">
                          {zh ? '今天想分析什么临床问题？' : 'What would you like to explore?'}
                        </h2>
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {zh
                            ? '支持深度临床鉴别分析、GFM 对比矩阵、交互式可视化视图与多版本分析产物。'
                            : 'Deep clinical reasoning, GFM comparison tables, interactive visuals, and versioned artifacts.'}
                        </p>
                      </div>
                      <div className="w-full">{renderComposer('hero')}</div>
                      <div className="flex flex-wrap justify-center gap-2">
                        {[
                          zh ? '总结青霉素过敏患者的成人社区获得性肺炎经验用药原则' : 'Summarize empiric CAP regimens for penicillin-allergic adults',
                          zh ? '解读高敏肌钙蛋白轻度升高时的胸痛鉴别思路' : 'Differential diagnosis for mildly elevated hs-cTnI',
                        ].map(sample => (
                          <Button
                            key={sample}
                            onClick={() => {
                              setComposerText(sample)
                              focusComposer()
                            }}
                            size="xs"
                            type="button"
                            variant="outline"
                          >
                            {sample}
                          </Button>
                        ))}
                      </div>
                    </div>
                  ) : (
                    groupedMessages.map(msg => (
                      <MessageScrollerItem
                        key={msg.id}
                        messageId={msg.id}
                        scrollAnchor={msg.role === 'user'}
                      >
                        <AssistantTurnView
                          canRetry={Boolean(activeDetail?.canRetryLatest && !isRunning && !isSessionReadOnly)}
                          readOnly={isSessionReadOnly}
                          forkPending={forkMutation.isPending}
                          isEditingBranch={pendingBranchEdit?.sourceMessageId === msg.id}
                          isLatestAssistant={msg.id === latestAssistantId}
                          isNewlySentUser={msg.id === recentSentUserId}
                          isRunning={isRunning}
                          message={msg}
                          onEditAndBranch={handleEditAndBranch}
                          onSubmitInlineEdit={handleSubmitInlineEdit}
                          onForkAtEntry={(entryId) => {
                            if (selectedSessionId !== null) {
                              forkMutation.mutate({ sourceSessionId: selectedSessionId, atEntryId: entryId })
                            }
                          }}
                          onInspectCall={(callId) => {
                            setInspectCallId(callId)
                            setContextOpen(true)
                          }}
                          onQuoteText={(text) => {
                            setQuotedText(text)
                            setSelectedPassage(null)
                            focusComposer()
                          }}
                          onRetry={() => retryMutation.mutate()}
                          onSideChatQuote={(text) => {
                            setSideChatQuote(text)
                            setSideChatInitialQ(undefined)
                            setSideChatNonce(n => n + 1)
                            setSideChatOpen(true)
                          }}
                          onTextSelection={selected => setSelectedPassage(selected)}
                          renderExtensionBlock={(block) => {
                            if (block.type === 'widget' && selectedSessionId !== null) {
                              return (
                                <GenerativeWidgetCard
                                  block={block}
                                  onAskAssistant={(prompt) => {
                                    setComposerText(prompt)
                                    focusComposer()
                                  }}
                                  onAskFix={(prompt) => {
                                    setComposerText(prompt)
                                    focusComposer()
                                  }}
                                  onNavigate={onNavigate}
                                  onOpenArtifact={handleOpenArtifact}
                                  presentationEnabled={effectivePresentationEnabled}
                                  sessionId={selectedSessionId}
                                  zh={zh}
                                />
                              )
                            }
                            if (block.type === 'artifact') {
                              return (
                                <ArtifactCard
                                  active={activeArtifact?.artifactId === block.artifactId}
                                  block={block}
                                  onOpen={handleOpenArtifact}
                                  presentationEnabled={effectivePresentationEnabled}
                                  zh={zh}
                                />
                              )
                            }
                            if (block.type === 'open-artifact') {
                              return (
                                <CollaborationCanvasCardSlot
                                  active={activeOpenArtifact?.artifactId === block.artifactId}
                                  block={block}
                                  onOpen={target => { void handleOpenOpenArtifact(target) }}
                                  presentationEnabled={effectivePresentationEnabled}
                                  zh={zh}
                                />
                              )
                            }
                            return null
                          }}
                          retryPending={retryMutation.isPending}
                          showLiveThinking={llmSettings.showLiveThinking}
                          zh={zh}
                        />
                      </MessageScrollerItem>
                    ))
                  )}
                </MessageScrollerContent>
              </MessageScrollerViewport>
              <MessageScrollerButton />
            </MessageScroller>
          </MessageScrollerProvider>
          <AssistantTurnNav
            activeTurnId={activeTurnId}
            onJumpToTurn={jumpToTurnAnchor}
            turns={userTurns}
            zh={zh}
          />
        </div>

        {/* Bottom Approvals / UI Bridge Jump Banner / Retry / Selection / Fade-Seat Composer */}
        {!isHeroStage ? (
          <div className="cm-composer-seat px-4 pt-1.5 pb-3.5 sm:px-8">
            <div className="mx-auto flex max-w-3xl flex-col gap-2">
              {pendingApprovals.length > 0 ? (
                <div className="flex flex-col gap-2" data-testid="assistant-approvals-stack">
                  {pendingApprovals.map(approval => (
                    <ClinicianApprovalCard
                      approval={approval}
                      key={approval.approvalId}
                      onDecision={(approvalId, approved) => resolveApprovalMutation.mutate({ approvalId, approved })}
                      pending={resolveApprovalMutation.isPending}
                      zh={zh}
                    />
                  ))}
                </div>
              ) : null}

              <PendingUiBridgeBanner
                onJumpToWorkbench={() => onNavigate('/')}
                requests={pendingUiRequests}
                zh={zh}
              />

              {import.meta.env.DEV && LazyDevReflectionCard !== null && devReflections.length > 0 ? (
                <Suspense fallback={null}>
                  <div className="flex flex-col gap-2" data-testid="assistant-dev-reflections-stack">
                    {devReflections.slice(-2).map(reflection => (
                      <LazyDevReflectionCard
                        key={reflection.reflectionId}
                        onAction={(reflectionId, action) => resolveDevReflectionMutation.mutate({ reflectionId, action })}
                        pending={resolveDevReflectionMutation.isPending}
                        reflection={reflection}
                        zh={zh}
                      />
                    ))}
                  </div>
                </Suspense>
              ) : null}

              {retryState !== null ? (
                <RetryCountdownBanner
                  onRetryNow={() => retryMutation.mutate()}
                  retryPending={retryMutation.isPending}
                  retryState={retryState}
                  zh={zh}
                />
              ) : null}

              {!isSessionReadOnly && (activeDetail?.pendingOpenArtifactWakes?.length ?? 0) > 0 && selectedSessionId !== null ? (
                <div className="flex flex-col gap-1.5" data-testid="open-artifact-pending-wakes">
                  {activeDetail!.pendingOpenArtifactWakes!.map(wake => (
                    <div
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-info/30 bg-info/5 px-3 py-2 text-xs"
                      key={wake.wakeId}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <Badge className="h-4 px-1.5 text-[10px]" variant="secondary">
                            {wake.fromKind === 'owner'
                              ? (zh ? '来自画布批注' : 'Canvas comment')
                              : (zh ? `外部协作 (${wake.fromKind})` : `External (${wake.fromKind})`)}
                          </Badge>
                          <span className="truncate font-medium text-foreground">
                            {wake.artifactTitle ?? (zh ? '协作画布文档' : 'Canvas document')}
                          </span>
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                          {wake.text}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button data-agent-responsibility=""
                          disabled={sendMutation.isPending || dismissWakeMutation.isPending}
                          onClick={() => {
                            const targetSessionId = selectedSessionId
                            const trimmed = wake.text.trim()
                            if (trimmed.length === 0) return
                            sendMutation.mutate(
                              {
                                content: trimmed,
                                titleCandidate: trimmed,
                                whenBusy: isRunning ? 'followUp' : 'reject',
                                branchEdit: null,
                                clearDraftOnSuccess: false,
                              },
                              {
                                onSuccess: () => {
                                  dismissWakeMutation.mutate({ sessionId: targetSessionId, wakeId: wake.wakeId })
                                },
                              },
                            )
                          }}
                          size="xs"
                          type="button"
                        >
                          {zh ? '发送到对话' : 'Send to chat'}
                        </Button>
                        <Button
                          agentResponsibility
                          disabled={dismissWakeMutation.isPending}
                          onClick={() => dismissWakeMutation.mutate({ sessionId: selectedSessionId, wakeId: wake.wakeId })}
                          size="xs"
                          type="button"
                          variant="ghost"
                        >
                          {zh ? '忽略' : 'Dismiss'}
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}

              {selectedPassage !== null && !isSessionReadOnly ? (
                <div className="cm-selection-quote-bar" data-testid="assistant-selection-bar">
                  <span className="truncate text-muted-foreground">
                    {zh ? `已选中：${selectedPassage.slice(0, 48)}` : `Selected: ${selectedPassage.slice(0, 48)}`}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      className="h-6 px-1.5 text-[0.6875rem]"
                      onClick={() => {
                        setQuotedText(selectedPassage)
                        setSelectedPassage(null)
                        focusComposer()
                      }}
                      size="xs"
                      type="button"
                      variant="secondary"
                    >
                      {zh ? '引用' : 'Quote'}
                    </Button>
                    <Button
                      className="h-6 px-1.5 text-[0.6875rem]"
                      onClick={() => {
                        setSideChatQuote(selectedPassage)
                        setSideChatInitialQ(undefined)
                        setSideChatNonce(n => n + 1)
                        setSideChatOpen(true)
                        setSelectedPassage(null)
                      }}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      {zh ? '侧边追问' : 'Side chat'}
                    </Button>
                    <Button
                      aria-label={zh ? '取消选中操作条' : 'Dismiss selection bar'}
                      onClick={() => setSelectedPassage(null)}
                      size="icon-xs"
                      type="button"
                      variant="ghost"
                    >
                      <XIcon aria-hidden="true" />
                    </Button>
                  </div>
                </div>
              ) : null}

              {renderComposer('inline')}
            </div>
          </div>
        ) : null}

        {/* Context Inspector Overlay */}
        <SectionErrorBoundary
          className="absolute right-4 bottom-4 z-40 my-0 w-80 max-w-[calc(100%-2rem)] shadow-lg"
          locale={locale}
          onDismiss={() => setContextOpen(false)}
          resetKey={`${contextOpen}:${selectedSessionId ?? ''}:${inspectCallId ?? ''}`}
          sectionLabel={zh ? '上下文检查器' : 'Context Inspector'}
          variant="inline"
        >
          <ContextInspectorOverlay
            autoCompact={autoCompactEnabled}
            compactPending={compactMutation.isPending}
            initialSelectedCallId={inspectCallId}
            latestContextCall={activeDetail?.latestContextCall ?? null}
            onClose={() => setContextOpen(false)}
            {...(isSessionReadOnly ? {} : { onCompact: requestCompact, onReset: requestReset, onToggleAutoCompact: handleToggleAutoCompact })}
            open={contextOpen && selectedSessionId !== null}
            resetPending={resetMutation.isPending}
            sessionId={selectedSessionId}
            sessionTitle={activeDetail?.session.title}
            sidebarWidth={0}
            zh={zh}
          />
        </SectionErrorBoundary>

        {/* Side Chat Overlay */}
        <SectionErrorBoundary
          className="absolute right-4 bottom-4 z-40 my-0 w-80 max-w-[calc(100%-2rem)] shadow-lg"
          locale={locale}
          onDismiss={() => setSideChatOpen(false)}
          resetKey={`${sideChatOpen}:${selectedSessionId ?? ''}:${sideChatNonce}`}
          sectionLabel={zh ? '侧边追问面板' : 'Side chat'}
          variant="inline"
        >
          <AssistantSideChat
            caseId={activeDetail?.session.scope.caseId ?? null}
            encounterId={activeDetail?.session.scope.encounterId ?? null}
            initialQuestion={sideChatInitialQ ?? null}
            initialQuote={sideChatQuote}
            onClose={() => setSideChatOpen(false)}
            onInsertToMain={text => {
              setComposerText(curr => (curr.trim().length > 0 ? `${curr}\n${text}` : text))
              setSideChatOpen(false)
              focusComposer()
            }}
            open={sideChatOpen && !isSessionReadOnly}
            openNonce={sideChatNonce}
            sessionId={selectedSessionId}
            sidebarWidth={0}
            zh={zh}
          />
        </SectionErrorBoundary>
      </div>
      )}

      {/* Right Split-Screen Claude-Style Artifact Panel or Open Artifact Studio Frame */}
      {activeArtifact !== null ? (
        <SectionErrorBoundary
          className="w-96 shrink-0 border-l bg-card"
          locale={locale}
          onDismiss={() => setActiveArtifact(null)}
          resetKey={`${activeArtifact.artifactId}:${activeArtifact.versionId}`}
          sectionLabel={zh ? '产物预览面板' : 'Artifact panel'}
          testId="artifact-panel-error-boundary"
          variant="panel"
        >
          <ArtifactPanel
            artifactId={activeArtifact.artifactId}
            initialVersionId={activeArtifact.versionId}
            layout="split"
            onClose={() => setActiveArtifact(null)}
            onVersionSelected={(target) => {
              setActiveArtifact(target)
              setFocusedArtifact(target)
              setLastOpenedArtifact(prev => (
                prev?.kind === 'builtin' && prev.artifactId === target.artifactId
                  ? { ...prev, versionId: target.versionId, title: target.title }
                  : prev
              ))
            }}
            zh={zh}
          />
        </SectionErrorBoundary>
      ) : activeOpenArtifact !== null ? (
        <SectionErrorBoundary
          className="w-96 shrink-0 border-l bg-card"
          locale={locale}
          onDismiss={() => setActiveOpenArtifact(null)}
          resetKey={`${activeOpenArtifact.artifactId}:${activeOpenArtifact.viewUrl}`}
          sectionLabel={zh ? '协作画布面板' : 'Canvas editor'}
          testId="open-artifact-error-boundary"
          variant="panel"
        >
          <CollaborationCanvasFrameSlot
            artifactId={activeOpenArtifact.artifactId}
            artifactType={activeOpenArtifact.artifactType}
            embedOrigins={activeOpenArtifact.embedOrigins}
            onClose={() => setActiveOpenArtifact(null)}
            onCommentSent={() => {
              flashNotice(zh ? '已收到来自协作画布的页面批注，正在转交助手处理。' : 'Received comment from Canvas editor.')
            }}
            onNewSession={(prompt) => {
              setComposingNewSession(true)
              setSelectedSessionId(null)
              setPendingBranchEdit(null)
              setComposerText(prompt)
              focusComposer()
            }}
            onOpenSession={(targetSessionId) => {
              setSelectedSessionId(targetSessionId)
              setComposingNewSession(false)
              setPendingBranchEdit(null)
            }}
            onRefreshUrl={() => {
              void handleOpenOpenArtifact({
                artifactId: activeOpenArtifact.artifactId,
                url: activeOpenArtifact.url,
                viewUrl: activeOpenArtifact.viewUrl,
                title: activeOpenArtifact.title,
                artifactType: activeOpenArtifact.artifactType,
              })
            }}
            title={activeOpenArtifact.title}
            url={activeOpenArtifact.url}
            viewUrl={activeOpenArtifact.viewUrl}
            zh={zh}
          />
        </SectionErrorBoundary>
      ) : null}
    </div>
  )
}
