import type {
  AgentSessionDetail,
  AgentSessionMessage,
  ClinicalEntityMention,
} from '@clinmesh/contracts/agent-sessions'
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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
  mergeNewerSessionDetail,
  recallQueuedAgentInput,
  renameAgentSession,
  resetAgentSession,
  resolveAgentApproval,
  resolveAgentDevReflection,
  retryLatestAgentMessage,
  searchAgentSessions,
  sendAgentMessage,
  stopAgentSession,
  subscribeAgentSessionEvents,
  updateAgentSession,
} from '../agent-sessions-api.ts'
import { ApiClientError } from '../api-client.ts'
import { AssistantCapabilitiesMenu } from '../assistant/assistant-capabilities-menu.tsx'
import { AssistantComposer, type ComposerSendMode } from '../assistant/assistant-composer.tsx'
import { AssistantPreferencesMenu } from '../assistant/assistant-preferences-menu.tsx'
import { AssistantSideChat } from '../assistant/assistant-side-chat.tsx'
import { playAssistantSoundCue } from '../assistant/assistant-sound-cues.ts'
import {
  useActiveTurnId,
  useCompositorSmoothFollow,
  useDocumentSleepAttribute,
} from '../assistant/assistant-stream-motion.ts'
import {
  AssistantTurnNav,
  AssistantTurnView,
  ClinicianApprovalCard,
  DevReflectionCard,
  extractMessagePlainText,
  groupConversationMessages,
  PendingUiBridgeBanner,
  resolveBranchEditPoint,
  RetryCountdownBanner,
} from '../assistant/assistant-turn-components.tsx'
import { useAssistantUxPreferences } from '../assistant/assistant-ux-storage.ts'
import { ArtifactCard } from '../assistant/artifact-card.tsx'
import { ArtifactPanel } from '../assistant/artifact-panel.tsx'
import { ContextInspectorOverlay } from '../assistant/context-inspector-overlay.tsx'
import { GenerativeWidgetCard } from '../assistant/generative-widget.tsx'
import {
  dismissOpenArtifactWake,
  getOpenArtifactStatus,
  openOpenArtifact,
  subscribeOpenArtifactEvents,
} from '../assistant/open-artifact-api.ts'
import { OpenArtifactCard, type OpenArtifactCardTarget } from '../assistant/open-artifact-card.tsx'
import { OpenArtifactFrame } from '../assistant/open-artifact-frame.tsx'
import '../assistant/assistant-panel.css'
import { useLlmSettings } from '../llm-settings-storage.ts'
import {
  WorkspaceHeaderActions,
  WorkspaceHeaderLead,
  WorkspaceHeaderPatient,
} from '../workspace-card-layout.tsx'
import { getWorkspaceErrorMessage } from '../workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../workspace-i18n.ts'
import { useChatHandoffStore, type ChatHandoffScope } from './chat-handoff.ts'
import {
  ChatSessionList,
  resolveSessionCareSetting,
  resolveVisibleChatTabs,
  type ChatTabStats,
  type ChatThreadFilter,
} from './chat-session-list.tsx'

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

interface PendingBranchEdit {
  sourceSessionId: string
  sourceMessageId: string
  forkAtEntryId: number | null
  turnIndex: number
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
  const messages = getWorkspaceMessages(locale)
  const queryClient = useQueryClient()
  const consumeHandoff = useChatHandoffStore(s => s.consumeHandoff)
  const llmSettings = useLlmSettings()
  const assistantUx = useAssistantUxPreferences()

  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null)
  const [creatingFresh, setCreatingFresh] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [sidebarPeeking, setSidebarPeeking] = useState(false)
  const [mobileThreadsOpen, setMobileThreadsOpen] = useState(false)
  const [filter, setFilter] = useState<ThreadFilter>('all')
  const [searchText, setSearchText] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [draft, setDraft] = useState('')
  const [quotedText, setQuotedText] = useState<string | null>(null)
  const [selectedPassage, setSelectedPassage] = useState<string | null>(null)
  const [pendingBranchEdit, setPendingBranchEdit] = useState<PendingBranchEdit | null>(null)
  const [draftCustomInstructions, setDraftCustomInstructions] = useState<string | null>(null)
  const [draftAutoCompact, setDraftAutoCompact] = useState(true)
  const [draftPresentationEnabled, setDraftPresentationEnabled] = useState(true)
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
  const [attachedEntities, setAttachedEntities] = useState<readonly ClinicalEntityMention[]>([])
  const [liveDetail, setLiveDetail] = useState<AgentSessionDetail | null>(null)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)
  const [recentSentUserId, setRecentSentUserId] = useState<string | null>(null)

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const chatRootRef = useRef<HTMLDivElement | null>(null)
  const scrollerViewportRef = useRef<HTMLDivElement | null>(null)
  const scrollerContentRef = useRef<HTMLDivElement | null>(null)
  const prevRunningRef = useRef(false)
  const prevApprovalIdsRef = useRef<Set<string>>(new Set())
  const prevUserCountRef = useRef(0)
  const lastAutoOpenedArtifactCallIdRef = useRef<string | null>(null)
  const pendingHandoffSessionIdRef = useRef<string | null>(null)

  const focusComposer = useCallback(() => {
    window.requestAnimationFrame(() => textareaRef.current?.focus())
  }, [])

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

  // Include roleCode in query key to match backend role-scoped session filtering
  const sessionsQueryKey = useMemo(
    () => ['chat-space-sessions', session.actor.workspaceId, session.actor.epoch, session.actor.roleCode] as const,
    [session.actor.epoch, session.actor.roleCode, session.actor.workspaceId],
  )

  const sessionsQuery = useQuery({
    queryKey: sessionsQueryKey,
    queryFn: ({ signal }) => listAgentSessions(undefined, signal),
    refetchInterval: query => (
      query.state.data?.sessions.some(item => item.status === 'running') ? 3_500 : false
    ),
  })

  const searchQuery = useQuery({
    queryKey: ['chat-space-search', session.actor.workspaceId, session.actor.epoch, session.actor.roleCode, debouncedSearch],
    queryFn: ({ signal }) => searchAgentSessions(debouncedSearch, undefined, signal),
    enabled: debouncedSearch.length > 0,
  })

  const catalogQuery = useQuery({
    queryKey: ['llm-provider-catalog'],
    queryFn: ({ signal }) => getLlmProviderCatalog({ signal }),
  })

  const openArtifactStatusQuery = useQuery({
    queryKey: ['open-artifact-status'],
    queryFn: ({ signal }) => getOpenArtifactStatus(signal),
    staleTime: 30_000,
    retry: false,
  })
  const openArtifactEnabled = openArtifactStatusQuery.data?.config.enabled === true

  const handleOpenOpenArtifact = useCallback(async (target: OpenArtifactCardTarget) => {
    setActiveArtifact(null)
    try {
      const opened = await openOpenArtifact(target.artifactId)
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
      setStatusNotice(
        error instanceof Error
          ? error.message
          : (zh ? '无法打开协作画布编辑器，请检查本地编辑服务状态。' : 'Unable to open Canvas editor. Please check the local editing service.'),
      )
    }
  }, [openArtifactStatusQuery.data?.embedOrigins, zh])

  // Apply any cross-space handoff draft, scope, instructions, or focused artifact
  useEffect(() => {
    const handoff = consumeHandoff()
    if (handoff.sessionId) {
      pendingHandoffSessionIdRef.current = handoff.sessionId
      setSelectedSessionId(handoff.sessionId)
      setCreatingFresh(false)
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
        setDraft(handoff.draft)
        window.setTimeout(() => textareaRef.current?.focus(), 60)
      }
      if (handoff.presentationEnabled !== null) {
        void updateAgentSession(handoff.sessionId, {
          presentationEnabled: handoff.presentationEnabled,
        }).then(({ session: updated }) => {
          setLiveDetail(prev => (prev && prev.session.sessionId === updated.sessionId
            ? { ...prev, session: updated }
            : prev))
          void queryClient.invalidateQueries({ queryKey: ['chat-space-detail', updated.sessionId] })
        }).catch(() => undefined)
      }
    } else if (
      handoff.draft
      || handoff.focusedArtifact
      || handoff.openArtifactTarget
      || handoff.customInstructions
      || handoff.scope
    ) {
      setCreatingFresh(true)
      setSelectedSessionId(null)
      if (handoff.draft) setDraft(handoff.draft)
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
      window.setTimeout(() => textareaRef.current?.focus(), 60)
    }
  }, [consumeHandoff, handleOpenOpenArtifact, queryClient])

  const allSessions = useMemo(() => {
    const raw = sessionsQuery.data?.sessions ?? []
    if (liveDetail === null) return raw
    return raw.map(item => (
      item.sessionId === liveDetail.session.sessionId
        ? { ...item, status: liveDetail.session.status, title: liveDetail.session.title, updatedAt: liveDetail.session.updatedAt }
        : item
    ))
  }, [liveDetail, sessionsQuery.data?.sessions])

  const tabStats = useMemo<Readonly<Record<ChatThreadFilter, ChatTabStats>>>(() => {
    const stats: Record<ChatThreadFilter, ChatTabStats> = {
      all: { count: 0, runningCount: 0 },
      general: { count: 0, runningCount: 0 },
      outpatient: { count: 0, runningCount: 0 },
      inpatient: { count: 0, runningCount: 0 },
    }
    for (const item of allSessions) {
      const setting = resolveSessionCareSetting(item)
      stats.all.count += 1
      stats[setting].count += 1
      if (item.status === 'running') {
        stats.all.runningCount += 1
        stats[setting].runningCount += 1
      }
    }
    return stats
  }, [allSessions])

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
    }),
    [availableRoleCodes, session.actor.roleCode, tabStats.inpatient.count, tabStats.outpatient.count],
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

    return allSessions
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
  }, [allSessions, debouncedSearch, filter, searchQuery.data, searchText])

  // Auto-select latest session unless user explicitly started a fresh conversation
  useEffect(() => {
    if (creatingFresh) return
    if (selectedSessionId !== null) return
    const first = sessionRows[0]?.session
    if (first) setSelectedSessionId(first.sessionId)
  }, [creatingFresh, selectedSessionId, sessionRows])

  const detailQuery = useQuery({
    queryKey: ['chat-space-detail', selectedSessionId],
    queryFn: ({ signal }) => getAgentSession(selectedSessionId!, signal),
    enabled: selectedSessionId !== null,
  })

  const activeDetail =
    liveDetail !== null && liveDetail.session.sessionId === selectedSessionId
      ? liveDetail
      : (detailQuery.data ?? null)

  // If the user arrived via handoff into a specific clinical session, switch to its care-setting tab once loaded
  useEffect(() => {
    const pendingId = pendingHandoffSessionIdRef.current
    if (!pendingId || activeDetail?.session.sessionId !== pendingId) return
    pendingHandoffSessionIdRef.current = null
    setFilter(resolveSessionCareSetting(activeDetail.session))
  }, [activeDetail])

  // Clinical entity mentions when viewing a case-linked session
  const clinicalEntitiesQuery = useQuery({
    queryKey: ['chat-space-entities', selectedSessionId, activeDetail?.session.scope.encounterId ?? null],
    queryFn: ({ signal }) => listClinicalEntities(selectedSessionId!, signal),
    enabled: selectedSessionId !== null && Boolean(activeDetail?.session.scope.encounterId),
    retry: false,
  })

  // Live SSE updates for active session
  useEffect(() => {
    if (selectedSessionId === null) {
      setLiveDetail(null)
      return
    }
    const unsub = subscribeAgentSessionEvents(selectedSessionId, {
      onSnapshot: snapshot => {
        setLiveDetail(snapshot)
        queryClient.setQueryData(['chat-space-detail', snapshot.session.sessionId], snapshot)
        if (snapshot.session.status !== 'running') {
          void queryClient.invalidateQueries({ queryKey: sessionsQueryKey })
        }
      },
    })
    return unsub
  }, [queryClient, selectedSessionId, sessionsQueryKey])

  const composeOutgoingContent = useCallback((rawText: string): string => {
    const sections: string[] = []
    if (quotedText !== null && quotedText.trim().length > 0) {
      sections.push(`> ${quotedText.trim().replaceAll('\n', '\n> ')}`)
    }
    if (attachedEntities.length > 0) {
      const entityNotes = attachedEntities
        .map(entity => `[临床引用: ${entity.label}]\n${entity.detailText}`)
        .join('\n\n')
      sections.push(entityNotes)
    }
    if (rawText.trim().length > 0) {
      sections.push(rawText.trim())
    }
    return sections.join('\n\n')
  }, [attachedEntities, quotedText])

  const sendMutation = useMutation({
    mutationFn: async ({
      text,
      mode,
      branchOverride,
    }: {
      text: string
      mode?: ComposerSendMode | undefined
      branchOverride?: PendingBranchEdit | null | undefined
    }) => {
      const outgoing = branchOverride ? text.trim() : composeOutgoingContent(text)
      let sid = selectedSessionId
      const activeBranch = branchOverride ?? pendingBranchEdit

      if (activeBranch !== null) {
        if (activeBranch.forkAtEntryId !== null) {
          const forked = await forkAgentSession(activeBranch.sourceSessionId, {
            atEntryId: activeBranch.forkAtEntryId,
          })
          sid = forked.session.sessionId
          setSelectedSessionId(sid)
          setLiveDetail(forked)
        } else {
          const created = await createAgentSession({
            title: text.slice(0, 48) || undefined,
            encounterId: activeDetail?.session.scope.encounterId ?? draftScope?.encounterId ?? null,
            caseId: activeDetail?.session.scope.caseId ?? draftScope?.caseId ?? null,
            patientId: activeDetail?.session.scope.patientId ?? draftScope?.patientId ?? null,
            customInstructions: activeDetail?.session.customInstructions ?? draftCustomInstructions,
            autoCompact: activeDetail?.session.autoCompact ?? draftAutoCompact,
            presentationEnabled: activeDetail?.session.presentationEnabled ?? draftPresentationEnabled,
          })
          sid = created.session.sessionId
          setSelectedSessionId(sid)
          setLiveDetail(created)
        }
        setPendingBranchEdit(null)
      }

      if (sid === null) {
        const created = await createAgentSession({
          title: text.slice(0, 48),
          encounterId: draftScope?.encounterId ?? null,
          caseId: draftScope?.caseId ?? null,
          patientId: draftScope?.patientId ?? null,
          customInstructions: draftCustomInstructions,
          autoCompact: draftAutoCompact,
          presentationEnabled: draftPresentationEnabled,
        })
        sid = created.session.sessionId
        setSelectedSessionId(sid)
        setCreatingFresh(false)
        setDraftScope(null)
        setLiveDetail(created)
      }

      return sendAgentMessage(sid, {
        content: outgoing,
        ...(mode ? { whenBusy: mode } : {}),
        ...(focusedArtifact !== null ? { focusedArtifact } : {}),
      })
    },
    onSuccess: detail => {
      setDraft('')
      setQuotedText(null)
      setSelectedPassage(null)
      setAttachedEntities([])
      setLiveDetail(prev => mergeNewerSessionDetail(prev, detail))
      queryClient.setQueryData<AgentSessionDetail>(
        ['chat-space-detail', detail.session.sessionId],
        prev => mergeNewerSessionDetail(prev, detail),
      )
      void queryClient.invalidateQueries({ queryKey: sessionsQueryKey })
    },
  })

  const stopMutation = useMutation({
    mutationFn: () => {
      if (!selectedSessionId) throw new Error('No active session')
      return stopAgentSession(selectedSessionId)
    },
    onSuccess: detail => {
      setLiveDetail(detail)
      queryClient.setQueryData(['chat-space-detail', detail.session.sessionId], detail)
    },
  })

  const retryMutation = useMutation({
    mutationFn: () => {
      if (!selectedSessionId) throw new Error('No active session')
      return retryLatestAgentMessage(selectedSessionId)
    },
    onSuccess: detail => {
      setLiveDetail(detail)
      queryClient.setQueryData(['chat-space-detail', detail.session.sessionId], detail)
      void queryClient.invalidateQueries({ queryKey: sessionsQueryKey })
    },
  })

  const recallQueueMutation = useMutation({
    mutationFn: async (submissionId: number) => {
      if (!selectedSessionId) throw new Error('No active session')
      const queuedItem = activeDetail?.queuedInputs?.find(item => item.submissionId === submissionId)
      const res = await recallQueuedAgentInput(selectedSessionId, submissionId)
      return { ...res, recalledContent: queuedItem?.content ?? '' }
    },
    onSuccess: ({ recalled, recalledContent, detail }) => {
      setLiveDetail(detail)
      queryClient.setQueryData(['chat-space-detail', detail.session.sessionId], detail)
      if (recalled && recalledContent.trim().length > 0) {
        setDraft(prev => (prev.trim().length > 0 ? `${prev}\n${recalledContent}` : recalledContent))
        focusComposer()
      }
    },
  })

  const forkMutation = useMutation({
    mutationFn: ({ sourceSessionId, atEntryId }: { sourceSessionId: string; atEntryId?: number }) =>
      forkAgentSession(sourceSessionId, atEntryId !== undefined ? { atEntryId } : {}),
    onSuccess: detail => {
      setCreatingFresh(false)
      setSelectedSessionId(detail.session.sessionId)
      setLiveDetail(detail)
      queryClient.setQueryData(['chat-space-detail', detail.session.sessionId], detail)
      void queryClient.invalidateQueries({ queryKey: sessionsQueryKey })
      setStatusNotice(zh ? `已创建分支会话「${detail.session.title}」` : `Forked "${detail.session.title}"`)
    },
  })

  const updateSettingsMutation = useMutation({
    mutationFn: (input: {
      sessionId: string
      customInstructions?: string | null
      autoCompact?: boolean
      presentationEnabled?: boolean
    }) =>
      updateAgentSession(input.sessionId, {
        ...(input.customInstructions !== undefined ? { customInstructions: input.customInstructions } : {}),
        ...(input.autoCompact !== undefined ? { autoCompact: input.autoCompact } : {}),
        ...(input.presentationEnabled !== undefined ? { presentationEnabled: input.presentationEnabled } : {}),
      }),
    onSuccess: ({ session: updatedSession }) => {
      setLiveDetail(prev => (prev && prev.session.sessionId === updatedSession.sessionId
        ? { ...prev, session: updatedSession }
        : prev))
      void queryClient.invalidateQueries({ queryKey: ['chat-space-detail', updatedSession.sessionId] })
      void queryClient.invalidateQueries({ queryKey: sessionsQueryKey })
      setStatusNotice(zh ? '已保存会话配置' : 'Session preferences saved')
    },
  })

  const resolveApprovalMutation = useMutation({
    mutationFn: ({ approvalId, approved }: { approvalId: string; approved: boolean }) => {
      if (!selectedSessionId) throw new Error('No active session')
      return resolveAgentApproval(selectedSessionId, approvalId, { approved })
    },
    onSuccess: detail => {
      setLiveDetail(detail)
      queryClient.setQueryData(['chat-space-detail', detail.session.sessionId], detail)
      void queryClient.invalidateQueries({ queryKey: sessionsQueryKey })
    },
  })

  const resolveDevReflectionMutation = useMutation({
    mutationFn: ({ reflectionId, action }: { reflectionId: string; action: 'save' | 'dismiss' }) => {
      if (!selectedSessionId) throw new Error('No active session')
      return resolveAgentDevReflection(selectedSessionId, reflectionId, { action })
    },
    onSuccess: ({ detail, savedPath }) => {
      setLiveDetail(detail)
      queryClient.setQueryData(['chat-space-detail', detail.session.sessionId], detail)
      if (savedPath) {
        setStatusNotice(zh ? `已保存开发反思至 ${savedPath}` : `Saved dev reflection to ${savedPath}`)
      }
    },
  })

  const compactMutation = useMutation({
    mutationFn: () => {
      if (!selectedSessionId) throw new Error('No active session')
      return compactAgentSession(selectedSessionId)
    },
    onSuccess: detail => {
      setLiveDetail(detail)
      queryClient.setQueryData(['chat-space-detail', detail.session.sessionId], detail)
      void queryClient.invalidateQueries({ queryKey: ['agent-session-context', detail.session.sessionId] })
      void queryClient.invalidateQueries({ queryKey: sessionsQueryKey })
      setStatusNotice(zh ? '已完成上下文压缩 (/compact)' : 'Context compacted')
    },
  })

  const resetMutation = useMutation({
    mutationFn: () => {
      if (!selectedSessionId) throw new Error('No active session')
      return resetAgentSession(selectedSessionId)
    },
    onSuccess: detail => {
      setLiveDetail(detail)
      queryClient.setQueryData(['chat-space-detail', detail.session.sessionId], detail)
      void queryClient.invalidateQueries({ queryKey: ['agent-session-context', detail.session.sessionId] })
      void queryClient.invalidateQueries({ queryKey: sessionsQueryKey })
      setStatusNotice(zh ? '已重置当前上下文窗口 (/reset)' : 'Context window reset')
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (sessionId: string) => deleteAgentSession(sessionId),
    onSuccess: (_data, deletedId) => {
      if (selectedSessionId === deletedId) {
        setSelectedSessionId(null)
        setLiveDetail(null)
      }
      void queryClient.invalidateQueries({ queryKey: sessionsQueryKey })
    },
  })

  const renameMutation = useMutation({
    mutationFn: ({ sessionId, title }: { sessionId: string; title: string }) =>
      renameAgentSession(sessionId, title),
    onSuccess: ({ session: renamed }) => {
      setLiveDetail(prev => (prev && prev.session.sessionId === renamed.sessionId
        ? { ...prev, session: renamed }
        : prev))
      void queryClient.invalidateQueries({ queryKey: sessionsQueryKey })
    },
  })

  const isRunning = activeDetail?.session.status === 'running'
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
  const devReflections = (activeDetail?.devReflections ?? []).filter(item => item.status !== 'dismissed')
  const retryState = activeDetail?.retryState ?? null
  const clinicalEntities = clinicalEntitiesQuery.data?.entities ?? []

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

  useEffect(() => {
    const userMessages = groupedMessages.filter(m => m.role === 'user')
    if (userMessages.length > prevUserCountRef.current && prevUserCountRef.current > 0) {
      const latestUser = userMessages[userMessages.length - 1]
      if (latestUser) setRecentSentUserId(latestUser.id)
    }
    prevUserCountRef.current = userMessages.length
  }, [groupedMessages])

  const jumpToTurnAnchor = useCallback((turnId: string) => {
    claimJumpOwner()
    markActiveTurn(turnId)
    const target = chatRootRef.current?.querySelector<HTMLElement>(`[data-turn-anchor="${turnId}"]`)
    if (!target) return
    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
    target.classList.remove('cm-turn-landed')
    void target.offsetWidth
    target.classList.add('cm-turn-landed')
    window.setTimeout(() => target.classList.remove('cm-turn-landed'), 1_500)
  }, [claimJumpOwner, markActiveTurn])

  const handleEditAndBranch = useCallback((message: AgentSessionMessage) => {
    if (!selectedSessionId) return
    const point = resolveBranchEditPoint(groupedMessages, message.id)
    if (!point) return
    setPendingBranchEdit({
      sourceSessionId: selectedSessionId,
      sourceMessageId: message.id,
      forkAtEntryId: point.priorEntryId,
      turnIndex: point.turnIndex,
    })
    setDraft(extractMessagePlainText(message))
    focusComposer()
  }, [focusComposer, groupedMessages, selectedSessionId])

  const handleSubmitInlineEdit = useCallback((message: AgentSessionMessage, nextText: string) => {
    if (!selectedSessionId || isRunning || sendMutation.isPending) return
    const trimmed = nextText.trim()
    if (trimmed.length === 0) return
    const point = resolveBranchEditPoint(groupedMessages, message.id)
    if (!point) return
    sendMutation.mutate({
      text: trimmed,
      branchOverride: {
        sourceSessionId: selectedSessionId,
        sourceMessageId: message.id,
        forkAtEntryId: point.priorEntryId,
        turnIndex: point.turnIndex,
      },
    })
  }, [groupedMessages, isRunning, selectedSessionId, sendMutation])

  const handleSend = (mode?: ComposerSendMode) => {
    const trimmed = draft.trim()
    if (trimmed.length === 0 && attachedEntities.length === 0 && !quotedText) return
    sendMutation.mutate({ text: trimmed, mode })
  }

  const handleExportSession = async (targetSessionId: string | null) => {
    if (!targetSessionId) return
    const result = await exportAgentSession(targetSessionId)
    try {
      await navigator.clipboard.writeText(result.markdown)
      setStatusNotice(zh ? `已复制「${result.title}」Markdown 到剪贴板` : `Copied "${result.title}" markdown`)
    } catch {
      setStatusNotice(zh ? `已导出「${result.filename}」` : `Exported ${result.filename}`)
    }
  }

  const handleExport = () => handleExportSession(selectedSessionId)

  const autoCompactEnabled = activeDetail?.session.autoCompact ?? draftAutoCompact
  const effectiveCustomInstructions = activeDetail?.session.customInstructions ?? draftCustomInstructions
  const effectivePresentationEnabled = activeDetail?.session.presentationEnabled ?? draftPresentationEnabled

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
    mutationFn: ({ sessionId, wakeId }: { sessionId: string; wakeId: string }) =>
      dismissOpenArtifactWake(sessionId, wakeId),
    onSuccess: (detail) => {
      setLiveDetail(detail)
      queryClient.setQueryData(['chat-space-detail', detail.session.sessionId], detail)
    },
  })

  // Subscribe to Open Artifact host.open & artifact-changed events only when studio is enabled
  useEffect(() => {
    if (!openArtifactEnabled) return
    return subscribeOpenArtifactEvents({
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
  }, [effectivePresentationEnabled, openArtifactEnabled, queryClient, selectedSessionId])

  const handleTogglePresentation = useCallback((enabled: boolean) => {
    if (selectedSessionId !== null) {
      updateSettingsMutation.mutate({
        sessionId: selectedSessionId,
        presentationEnabled: enabled,
      })
    } else {
      setDraftPresentationEnabled(enabled)
    }
  }, [selectedSessionId, updateSettingsMutation])

  // Auto-open newly created/updated Artifact blocks in the split workspace panel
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
          if (lastAutoOpenedArtifactCallIdRef.current !== blk.callId) {
            lastAutoOpenedArtifactCallIdRef.current = blk.callId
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
            void queryClient.invalidateQueries({ queryKey: ['artifact-detail', blk.artifactId] })
            void queryClient.invalidateQueries({ queryKey: ['artifact-versions', blk.artifactId] })
            void queryClient.invalidateQueries({ queryKey: ['artifacts'] })
          }
          return
        }
      }
    }
  }, [effectivePresentationEnabled, groupedMessages, queryClient])

  const startFreshChat = useCallback(() => {
    setCreatingFresh(true)
    setFilter('general')
    setSelectedSessionId(null)
    setLiveDetail(null)
    setContextOpen(false)
    setPendingBranchEdit(null)
    setActiveArtifact(null)
    setActiveOpenArtifact(null)
    setLastOpenedArtifact(null)
    setArtifactPickerOpen(false)
    setFocusedArtifact(null)
    setDraftScope(null)
    setDraftPresentationEnabled(true)
    setSidebarPeeking(false)
    setMobileThreadsOpen(false)
    focusComposer()
  }, [focusComposer])

  const selectThread = useCallback((sessionId: string) => {
    setCreatingFresh(false)
    setPendingBranchEdit(null)
    setActiveArtifact(null)
    setActiveOpenArtifact(null)
    setLastOpenedArtifact(null)
    setArtifactPickerOpen(false)
    setFocusedArtifact(null)
    setSelectedSessionId(sessionId)
    setSidebarPeeking(false)
    setMobileThreadsOpen(false)
  }, [])

  const isHeroStage = groupedMessages.length === 0
    && pendingApprovals.length === 0
    && pendingUiRequests.length === 0
    && retryState === null
    && devReflections.length === 0
    && (activeDetail?.pendingOpenArtifactWakes?.length ?? 0) === 0

  const renderComposer = (composerVariant: 'inline' | 'hero') => (
    <AssistantComposer
      attachedEntities={attachedEntities}
      catalog={catalogQuery.data}
      catalogFetching={catalogQuery.isFetching}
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
      onCancelBranchEdit={() => {
        setPendingBranchEdit(null)
        setDraft('')
      }}
      onChange={setDraft}
      onClearFocusedArtifact={() => setFocusedArtifact(null)}
      onClearQuote={() => setQuotedText(null)}
      onCompact={() => { if (selectedSessionId) compactMutation.mutate() }}
      onExport={() => { void handleExport() }}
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
      onRefreshCatalog={() => { void catalogQuery.refetch() }}
      onRemoveEntity={id => setAttachedEntities(curr => curr.filter(e => e.id !== id))}
      onReset={() => { if (selectedSessionId) resetMutation.mutate() }}
      onSend={handleSend}
      onStop={() => { if (selectedSessionId) stopMutation.mutate() }}
      onTogglePresentation={handleTogglePresentation}
      pendingBranchEdit={pendingBranchEdit ? { turnIndex: pendingBranchEdit.turnIndex } : null}
      presentationEnabled={effectivePresentationEnabled}
      presentationToggleDisabled={updateSettingsMutation.isPending}
      queuedInputs={activeDetail?.queuedInputs ?? []}
      quotedText={quotedText}
      recallPending={recallQueueMutation.isPending}
      sendPending={sendMutation.isPending}
      stopPending={stopMutation.isPending}
      textareaRef={textareaRef}
      value={draft}
      variant={composerVariant}
      zh={zh}
    />
  )

  const sessionListNode = (
    <ChatSessionList
      deletePending={deleteMutation.isPending}
      filter={filter}
      onCreateNew={startFreshChat}
      onDeleteSession={sessionId => deleteMutation.mutate(sessionId)}
      onExportSession={sessionId => { void handleExportSession(sessionId) }}
      onFilterChange={setFilter}
      onRenameSession={(sessionId, title) => renameMutation.mutate({ sessionId, title })}
      onSearchTextChange={setSearchText}
      onSelectSession={selectThread}
      ongoingIndicator={assistantUx.ongoingIndicator}
      renamePending={renameMutation.isPending}
      rows={sessionRows}
      searchText={searchText}
      selectedSessionId={selectedSessionId}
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
        </div>
      </WorkspaceHeaderPatient>

      <WorkspaceHeaderActions>
        <div className="flex shrink-0 items-center gap-1.5">
          <div className="cm-header-aux-actions flex shrink-0 items-center gap-1">
            <AssistantCapabilitiesMenu zh={zh} />
            <AssistantPreferencesMenu
              autoCompact={autoCompactEnabled}
              customInstructions={effectiveCustomInstructions}
              onOpenOverrideChange={setPreferencesOpen}
              onSaveSessionSettings={(input) => {
                if (selectedSessionId !== null) {
                  updateSettingsMutation.mutate({
                    sessionId: selectedSessionId,
                    ...input,
                  })
                } else {
                  if (input.customInstructions !== undefined) setDraftCustomInstructions(input.customInstructions)
                  if (input.autoCompact !== undefined) setDraftAutoCompact(input.autoCompact)
                  if (input.presentationEnabled !== undefined) setDraftPresentationEnabled(input.presentationEnabled)
                  setStatusNotice(zh ? '已保存新会话默认配置' : 'Saved defaults for next session')
                }
              }}
              openOverride={preferencesOpen}
              presentationEnabled={effectivePresentationEnabled}
              savePending={updateSettingsMutation.isPending}
              sessionId={selectedSessionId}
              zh={zh}
            />
            {selectedSessionId ? (
              <>
                <Button
                  aria-label={zh ? '创建对话分支' : 'Fork conversation'}
                  disabled={groupedMessages.length === 0 || isRunning || forkMutation.isPending}
                  onClick={() => forkMutation.mutate({ sourceSessionId: selectedSessionId })}
                  size="icon-sm"
                  title={zh ? '创建对话分支' : 'Fork conversation'}
                  type="button"
                  variant="ghost"
                >
                  <GitForkIcon aria-hidden="true" className="size-3.5" />
                </Button>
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
            <Button
              onClick={() => {
                setSideChatNonce(n => n + 1)
                setSideChatOpen(open => !open)
              }}
              size="xs"
              type="button"
              variant="outline"
            >
              <span>/side</span>
            </Button>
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
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {statusNotice ? (
          <div className="flex items-center justify-between border-b bg-muted/40 px-4 py-1.5 text-xs text-muted-foreground" role="status">
            <span>{statusNotice}</span>
            <Button onClick={() => setStatusNotice(null)} size="xs" type="button" variant="ghost">
              {zh ? '关闭' : 'Dismiss'}
            </Button>
          </div>
        ) : null}

        {sendMutation.isError ? (
          <div className="px-4 pt-3">
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '发送失败' : 'Failed to send'}</AlertTitle>
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {sendMutation.error instanceof ApiClientError
                    ? getWorkspaceErrorMessage(sendMutation.error, messages)
                    : (sendMutation.error instanceof Error ? sendMutation.error.message : 'Error')}
                </span>
                <Button onClick={() => onNavigate('/settings/models')} size="xs" type="button" variant="outline">
                  {zh ? '前往模型与服务商设置' : 'Open Models Settings'}
                </Button>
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
                              setDraft(sample)
                              textareaRef.current?.focus()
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
                          canRetry={Boolean(activeDetail?.canRetryLatest && !isRunning)}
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
                                  onAskFix={(prompt) => {
                                    setDraft(prompt)
                                    focusComposer()
                                  }}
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
                                <OpenArtifactCard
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

              {devReflections.length > 0 ? (
                <div className="flex flex-col gap-2" data-testid="assistant-dev-reflections-stack">
                  {devReflections.slice(-2).map(reflection => (
                    <DevReflectionCard
                      key={reflection.reflectionId}
                      onAction={(reflectionId, action) => resolveDevReflectionMutation.mutate({ reflectionId, action })}
                      pending={resolveDevReflectionMutation.isPending}
                      reflection={reflection}
                      zh={zh}
                    />
                  ))}
                </div>
              ) : null}

              {retryState !== null ? (
                <RetryCountdownBanner
                  onRetryNow={() => retryMutation.mutate()}
                  retryPending={retryMutation.isPending}
                  retryState={retryState}
                  zh={zh}
                />
              ) : null}

              {(activeDetail?.pendingOpenArtifactWakes?.length ?? 0) > 0 && selectedSessionId !== null ? (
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
                        <Button
                          disabled={sendMutation.isPending || dismissWakeMutation.isPending}
                          onClick={() => {
                            const targetSessionId = selectedSessionId
                            sendMutation.mutate(
                              { text: wake.text, ...(isRunning ? { mode: 'followUp' } : {}) },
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

              {selectedPassage !== null ? (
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
        <ContextInspectorOverlay
          autoCompact={autoCompactEnabled}
          compactPending={compactMutation.isPending}
          initialSelectedCallId={inspectCallId}
          latestContextCall={activeDetail?.latestContextCall ?? null}
          onClose={() => setContextOpen(false)}
          onCompact={() => compactMutation.mutate()}
          onReset={() => resetMutation.mutate()}
          onToggleAutoCompact={(enabled) => {
            if (selectedSessionId !== null) {
              updateSettingsMutation.mutate({ sessionId: selectedSessionId, autoCompact: enabled })
            } else {
              setDraftAutoCompact(enabled)
            }
          }}
          open={contextOpen && selectedSessionId !== null}
          resetPending={resetMutation.isPending}
          sessionId={selectedSessionId}
          sessionTitle={activeDetail?.session.title}
          sidebarWidth={0}
          zh={zh}
        />

        {/* Side Chat Overlay */}
        <AssistantSideChat
          caseId={activeDetail?.session.scope.caseId ?? null}
          encounterId={activeDetail?.session.scope.encounterId ?? null}
          initialQuestion={sideChatInitialQ ?? null}
          initialQuote={sideChatQuote}
          onClose={() => setSideChatOpen(false)}
          onInsertToMain={text => {
            setDraft(curr => (curr.trim().length > 0 ? `${curr}\n${text}` : text))
            setSideChatOpen(false)
            focusComposer()
          }}
          open={sideChatOpen}
          openNonce={sideChatNonce}
          sessionId={selectedSessionId}
          sidebarWidth={0}
          zh={zh}
        />
      </div>

      {/* Right Split-Screen Claude-Style Artifact Panel or Open Artifact Studio Frame */}
      {activeArtifact !== null ? (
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
      ) : activeOpenArtifact !== null ? (
        <OpenArtifactFrame
          artifactId={activeOpenArtifact.artifactId}
          artifactType={activeOpenArtifact.artifactType}
          embedOrigins={activeOpenArtifact.embedOrigins}
          onClose={() => setActiveOpenArtifact(null)}
          onCommentSent={() => {
            setStatusNotice(zh ? '已收到来自协作画布的页面批注，正在转交助手处理。' : 'Received comment from Canvas editor.')
          }}
          onNewSession={(prompt) => {
            setCreatingFresh(true)
            setSelectedSessionId(null)
            setLiveDetail(null)
            setDraft(prompt)
            focusComposer()
          }}
          onOpenSession={(targetSessionId) => {
            setSelectedSessionId(targetSessionId)
            setCreatingFresh(false)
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
      ) : null}
    </div>
  )
}
