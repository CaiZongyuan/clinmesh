import type {
  AgentSessionDetail,
  AgentSessionMessage,
  ClinicalEntityMention,
} from '@clinmesh/contracts/agent-sessions'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
import { Badge } from '@clinmesh/ui/components/badge'
import { Button } from '@clinmesh/ui/components/button'
import { Input } from '@clinmesh/ui/components/input'
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '@clinmesh/ui/components/message-scroller'
import { ToggleGroup, ToggleGroupItem } from '@clinmesh/ui/components/toggle-group'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CircleAlertIcon,
  GitForkIcon,
  LayersIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  SearchIcon,
  SparklesIcon,
  Trash2Icon,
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
  recallQueuedAgentInput,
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
import { useCompositorSmoothFollow } from '../assistant/assistant-stream-motion.ts'
import {
  AssistantTurnNav,
  AssistantTurnView,
  ClinicianApprovalCard,
  DevReflectionCard,
  extractMessagePlainText,
  groupConversationMessages,
  PendingUiBridgeBanner,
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
import { getWorkspaceErrorMessage } from '../workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../workspace-i18n.ts'
import { useChatHandoffStore, type ChatHandoffScope } from './chat-handoff.ts'

type ThreadFilter = 'all' | 'general' | 'case'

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
          : (zh ? '无法打开 Open Artifact 编辑器，请检查守护进程状态。' : 'Unable to open Open Artifact editor.'),
      )
    }
  }, [openArtifactStatusQuery.data?.embedOrigins, zh])

  // Apply any cross-space handoff draft, scope, instructions, or focused artifact
  useEffect(() => {
    const handoff = consumeHandoff()
    if (handoff.sessionId) {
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

  const sessionRows = useMemo(() => {
    const scopeFilter = (encounterId: string | null) => {
      if (filter === 'general' && encounterId !== null) return false
      if (filter === 'case' && encounterId === null) return false
      return true
    }

    if (debouncedSearch.length > 0 && searchQuery.data !== undefined) {
      return searchQuery.data.matches
        .filter(match => scopeFilter(match.session.scope.encounterId))
        .map(match => ({
          session: match.session,
          snippet: match.snippet,
        }))
    }

    const q = searchText.trim().toLowerCase()
    return (sessionsQuery.data?.sessions ?? [])
      .filter(item => {
        if (!scopeFilter(item.scope.encounterId)) return false
        if (q.length > 0 && !item.title.toLowerCase().includes(q)) return false
        return true
      })
      .map(item => ({ session: item, snippet: null as string | null }))
  }, [debouncedSearch, filter, searchQuery.data, searchText, sessionsQuery.data?.sessions])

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
    mutationFn: async ({ text, mode }: { text: string; mode?: ComposerSendMode | undefined }) => {
      const outgoing = composeOutgoingContent(text)
      let sid = selectedSessionId

      if (pendingBranchEdit !== null) {
        if (pendingBranchEdit.forkAtEntryId !== null) {
          const forked = await forkAgentSession(pendingBranchEdit.sourceSessionId, {
            atEntryId: pendingBranchEdit.forkAtEntryId,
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
      setLiveDetail(detail)
      queryClient.setQueryData(['chat-space-detail', detail.session.sessionId], detail)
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

  useCompositorSmoothFollow({
    viewportRef: scrollerViewportRef,
    contentRef: scrollerContentRef,
    streaming: isRunning,
    enabled: assistantUx.smoothFollow,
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
    const target = chatRootRef.current?.querySelector<HTMLElement>(`[data-turn-anchor="${turnId}"]`)
    if (!target) return
    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
    target.classList.remove('cm-turn-landed')
    void target.offsetWidth
    target.classList.add('cm-turn-landed')
    window.setTimeout(() => target.classList.remove('cm-turn-landed'), 1_500)
  }, [])

  const handleEditAndBranch = useCallback((message: AgentSessionMessage) => {
    if (!selectedSessionId) return
    const idx = groupedMessages.findIndex(m => m.id === message.id)
    if (idx < 0) return
    let priorEntryId: number | null = null
    for (let i = idx - 1; i >= 0; i -= 1) {
      const candidate = groupedMessages[i]
      if (candidate && candidate.entryId !== null) {
        priorEntryId = candidate.entryId
        break
      }
    }
    const turnNumber = userTurns.find(t => t.id === message.id)?.index ?? 1
    setPendingBranchEdit({
      sourceSessionId: selectedSessionId,
      sourceMessageId: message.id,
      forkAtEntryId: priorEntryId,
      turnIndex: turnNumber,
    })
    setDraft(extractMessagePlainText(message))
    focusComposer()
  }, [focusComposer, groupedMessages, selectedSessionId, userTurns])

  const handleSend = (mode?: ComposerSendMode) => {
    const trimmed = draft.trim()
    if (trimmed.length === 0 && attachedEntities.length === 0 && !quotedText) return
    sendMutation.mutate({ text: trimmed, mode })
  }

  const handleExport = async () => {
    if (!selectedSessionId) return
    const result = await exportAgentSession(selectedSessionId)
    try {
      await navigator.clipboard.writeText(result.markdown)
      setStatusNotice(zh ? `已复制「${result.title}」Markdown 到剪贴板` : `Copied "${result.title}" markdown`)
    } catch {
      setStatusNotice(zh ? `已导出「${result.filename}」` : `Exported ${result.filename}`)
    }
  }

  const autoCompactEnabled = activeDetail?.session.autoCompact ?? draftAutoCompact
  const effectiveCustomInstructions = activeDetail?.session.customInstructions ?? draftCustomInstructions
  const effectivePresentationEnabled = activeDetail?.session.presentationEnabled ?? draftPresentationEnabled

  const handleOpenArtifact = useCallback((target: { artifactId: string; versionId: string; title: string }) => {
    setActiveOpenArtifact(null)
    setActiveArtifact(target)
    setFocusedArtifact(target)
  }, [])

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
            void queryClient.invalidateQueries({ queryKey: ['artifact-detail', blk.artifactId] })
            void queryClient.invalidateQueries({ queryKey: ['artifact-versions', blk.artifactId] })
            void queryClient.invalidateQueries({ queryKey: ['artifacts'] })
          }
          return
        }
      }
    }
  }, [effectivePresentationEnabled, groupedMessages, queryClient])

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden bg-background" ref={chatRootRef}>
      {/* Left Conversation History Sidebar */}
      <aside
        aria-label={zh ? '聊天会话列表' : 'Chat sessions'}
        className="hidden w-64 shrink-0 flex-col gap-2.5 border-r bg-sidebar p-2.5 md:flex"
      >
        <Button
          className="w-full justify-center gap-1.5"
          onClick={() => {
            setCreatingFresh(true)
            setSelectedSessionId(null)
            setLiveDetail(null)
            setContextOpen(false)
            setPendingBranchEdit(null)
            setActiveArtifact(null)
            setActiveOpenArtifact(null)
            setFocusedArtifact(null)
            setDraftScope(null)
            setDraftPresentationEnabled(true)
            textareaRef.current?.focus()
          }}
          size="sm"
          type="button"
        >
          <MessageSquarePlusIcon aria-hidden="true" className="size-3.5" />
          <span>{zh ? '新建对话' : 'New chat'}</span>
        </Button>

        <div className="relative">
          <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label={zh ? '全文搜索历史会话' : 'Search chat history'}
            className="h-8 pl-8 text-xs"
            onChange={event => setSearchText(event.currentTarget.value)}
            placeholder={zh ? '搜索标题或对话正文…' : 'Search titles & messages…'}
            value={searchText}
          />
        </div>

        <ToggleGroup
          aria-label={zh ? '筛选会话范围' : 'Filter thread scope'}
          className="w-full"
          onValueChange={values => {
            const next = (values as ThreadFilter[])[0]
            if (next) setFilter(next)
          }}
          size="sm"
          spacing={0}
          value={[filter]}
          variant="outline"
        >
          <ToggleGroupItem className="flex-1" value="all">{zh ? '全部' : 'All'}</ToggleGroupItem>
          <ToggleGroupItem className="flex-1" value="general">{zh ? '通用' : 'General'}</ToggleGroupItem>
          <ToggleGroupItem className="flex-1" value="case">{zh ? '病例' : 'Cases'}</ToggleGroupItem>
        </ToggleGroup>

        <div className="cm-assistant-scroll flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto pr-0.5">
          {sessionRows.length === 0 ? (
            <div className="px-2 py-6 text-center text-xs text-muted-foreground">
              {zh ? '暂无匹配对话，发消息即可创建持久化会话。' : 'No threads yet. Send a message to start.'}
            </div>
          ) : (
            sessionRows.map(({ session: item, snippet }) => {
              const active = item.sessionId === selectedSessionId
              const itemRunning = item.status === 'running'
              return (
                <div
                  className={active
                    ? 'group flex items-start gap-1 rounded-md border bg-card px-2.5 py-2 text-xs shadow-2xs'
                    : 'group flex items-start gap-1 rounded-md border border-transparent px-2.5 py-2 text-xs hover:bg-muted'}
                  key={item.sessionId}
                >
                  <Button
                    className="h-auto min-w-0 flex-1 flex-col items-start gap-1 p-0 text-left font-normal hover:bg-transparent"
                    onClick={() => {
                      setCreatingFresh(false)
                      setPendingBranchEdit(null)
                      setActiveArtifact(null)
                      setFocusedArtifact(null)
                      setSelectedSessionId(item.sessionId)
                    }}
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    <span className="flex w-full items-center gap-1.5">
                      {itemRunning ? (
                        <span
                          aria-hidden="true"
                          className="cm-assistant-running-dot"
                          data-indicator={assistantUx.ongoingIndicator}
                        />
                      ) : null}
                      <span
                        className={itemRunning && assistantUx.ongoingIndicator === 'shimmer'
                          ? 'cm-ongoing-title-shimmer truncate font-medium'
                          : 'truncate font-medium text-foreground'}
                      >
                        {item.title}
                      </span>
                    </span>
                    {snippet ? (
                      <span className="line-clamp-1 w-full text-[11px] text-muted-foreground">
                        {snippet}
                      </span>
                    ) : null}
                    <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      <Badge variant="outline">
                        {item.scope.encounterId ? (zh ? '关联病例' : 'Case') : (zh ? '通用对话' : 'General')}
                      </Badge>
                      <span>{item.messageCount} {zh ? '轮' : 'msgs'}</span>
                    </span>
                  </Button>
                  <Button
                    aria-label={zh ? `删除会话 ${item.title}` : `Delete ${item.title}`}
                    className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                    onClick={() => deleteMutation.mutate(item.sessionId)}
                    size="icon-xs"
                    type="button"
                    variant="ghost"
                  >
                    <Trash2Icon aria-hidden="true" className="size-3" />
                  </Button>
                </div>
              )
            })
          )}
        </div>
      </aside>

      {/* Main Full-Width Chat Canvas */}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {/* Session Sub-Header */}
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b bg-card px-4">
          <div className="flex min-w-0 items-center gap-2">
            {isRunning ? (
              <span
                aria-hidden="true"
                className="cm-assistant-running-dot"
                data-indicator={assistantUx.ongoingIndicator}
              />
            ) : (
              <MessageSquareIcon aria-hidden="true" className="size-4 shrink-0 text-info" />
            )}
            <span
              className={isRunning && assistantUx.ongoingIndicator === 'shimmer'
                ? 'cm-ongoing-title-shimmer truncate text-sm font-medium'
                : 'truncate text-sm font-medium text-foreground'}
            >
              {activeDetail?.session.title ?? (zh ? '新持久化对话（pi-durable）' : 'New pi-durable conversation')}
            </span>
            {activeDetail?.session.forkedFromSessionId ? (
              <Badge className="shrink-0 px-1.5 py-0 text-[0.625rem]" variant="outline">
                {zh ? '分支' : 'Branch'}
              </Badge>
            ) : null}
            {activeDetail?.session.scope.encounterId ? (
              <Badge variant="secondary">{zh ? '病例上下文已绑定' : 'Encounter linked'}</Badge>
            ) : (
              <Badge variant="outline">{zh ? '自由临床对话' : 'General clinical chat'}</Badge>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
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
                  onClick={() => {
                    setInspectCallId(null)
                    setContextOpen(open => !open)
                  }}
                  size="xs"
                  type="button"
                  variant={contextOpen ? 'secondary' : 'outline'}
                >
                  <LayersIcon aria-hidden="true" className="size-3.5" />
                  <span>/context</span>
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
        </div>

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

        {/* Conversation Stream */}
        <div className="relative flex min-h-0 flex-1 flex-col">
          <AssistantTurnNav
            onJumpToTurn={jumpToTurnAnchor}
            turns={userTurns}
            zh={zh}
          />
          <MessageScrollerProvider autoScroll>
            <MessageScroller className="min-h-0 flex-1">
              <MessageScrollerViewport className="cm-assistant-scroll h-full overflow-y-auto px-4 py-6 sm:px-8" ref={scrollerViewportRef}>
                <MessageScrollerContent className="mx-auto flex max-w-3xl flex-col gap-5" data-cm="clinical-prose" ref={scrollerContentRef}>
                  {groupedMessages.length === 0 ? (
                    <div className="mx-auto my-12 flex max-w-lg flex-col items-center gap-3 text-center">
                      <span className="flex size-11 items-center justify-center rounded-xl border bg-card text-info shadow-2xs">
                        <SparklesIcon aria-hidden="true" className="size-5" />
                      </span>
                      <h2 className="text-base font-semibold text-foreground">
                        {zh ? 'ClinMesh 全屏对话空间' : 'ClinMesh Fullscreen Chat'}
                      </h2>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {zh
                          ? '直连 pi-durable 持久化会话运行时，支持深度临床分析、可视化交互视图与多版本分析产物、/context 上下文检查与断线续传。'
                          : 'Powered by pi-durable for deep clinical analysis, interactive visualizations, versioned artifacts, /context inspection, and resumable sessions.'}
                      </p>
                      <div className="flex flex-wrap justify-center gap-2 pt-2">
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
        </div>

        {/* Bottom Approvals / UI Bridge Jump Banner / Retry / Selection / Full-Width Composer */}
        <div className="shrink-0 border-t bg-card/80 px-4 py-3 sm:px-8">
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
                            ? (zh ? '来自产物批注' : 'Artifact comment')
                            : (zh ? `外部协作 (${wake.fromKind})` : `External (${wake.fromKind})`)}
                        </Badge>
                        <span className="truncate font-medium text-foreground">
                          {wake.artifactTitle ?? 'Open Artifact'}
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
                          sendMutation.mutate({ text: wake.text })
                          dismissWakeMutation.mutate({ sessionId: selectedSessionId, wakeId: wake.wakeId })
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

            <AssistantComposer
              attachedEntities={attachedEntities}
              catalog={catalogQuery.data}
              catalogFetching={catalogQuery.isFetching}
              clinicalEntities={clinicalEntities}
              contextInspectorOpen={contextOpen}
              focusedArtifact={focusedArtifact}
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
              zh={zh}
            />
          </div>
        </div>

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
            setStatusNotice(zh ? '已收到来自 Open Artifact 编辑器的页面批注，正在转交助手处理。' : 'Received comment from Open Artifact editor.')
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
