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
import { useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  BotIcon,
  CircleAlertIcon,
  GitForkIcon,
  LoaderCircleIcon,
  Maximize2Icon,
  MessageSquarePlusIcon,
  Minimize2Icon,
  PanelRightCloseIcon,
  SettingsIcon,
  SparklesIcon,
  Undo2Icon,
  XIcon,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useActiveEncounterStore } from '../../shell/active-encounter-context.tsx'
import { useAgentPresenceStore } from '../../shell/agent-presence-store.ts'
import { useLlmSettings } from '../../shell/llm-settings-storage.ts'
import { SectionErrorBoundary } from '../../shell/runtime-error-boundary.tsx'
import { applySafeDeepLinkQuery, useSpaceNavigationStore } from '../../shell/space-navigation-store.ts'
import { useChatHandoffStore } from '../../shell/spaces/chat-handoff.ts'
import { clearAgentDraftMarks, describeToolPresence, readElementRect } from '../../shell/ui-bridge-presence.ts'
import { useUiBridgeDispatcher } from '../../shell/ui-bridge-runner.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { isAgentSessionQueryKey } from './agent-query-keys.ts'
import { submitAgentUiBridgeResult } from './agent-sessions-api.ts'
import { ArtifactCard } from './artifact-card.tsx'
import { ArtifactPanel } from './artifact-panel.tsx'
import { AssistantCapabilitiesMenu } from './assistant-capabilities-menu.tsx'
import { AssistantComposer } from './assistant-composer.tsx'
import { AssistantHistoryMenu } from './assistant-history-menu.tsx'
import { AssistantPreferencesMenu } from './assistant-preferences-menu.tsx'
import { AssistantSideChat } from './assistant-side-chat.tsx'
import {
  AssistantTurnNav,
  AssistantTurnView,
  ClinicianApprovalCard,
  DevReflectionCard,
  RetryCountdownBanner,
} from './assistant-turn-components.tsx'
import { ContextInspectorOverlay } from './context-inspector-overlay.tsx'
import { GenerativeWidgetCard } from './generative-widget.tsx'
import { OpenArtifactCard } from './open-artifact-card.tsx'
import { useClinicianChatController } from './use-clinician-chat-controller.ts'
import './assistant-panel.css'

const WIDTH_STORAGE_KEY = 'clinmesh.assistant.sidebarWidth.v1'
const DEFAULT_SIDEBAR_WIDTH = 396
const MIN_SIDEBAR_WIDTH = 320
const MAX_SIDEBAR_WIDTH = 680

function clampSidebarWidth(width: number): number {
  const maxByViewport = typeof window !== 'undefined'
    ? Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.floor(window.innerWidth * 0.56)))
    : MAX_SIDEBAR_WIDTH
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(maxByViewport, Math.round(width)))
}

function readStoredSidebarWidth(): number {
  if (typeof window === 'undefined') return DEFAULT_SIDEBAR_WIDTH
  try {
    const raw = window.localStorage.getItem(WIDTH_STORAGE_KEY)
    const parsed = raw === null ? Number.NaN : Number(raw)
    if (Number.isFinite(parsed) && parsed >= MIN_SIDEBAR_WIDTH) {
      return clampSidebarWidth(parsed)
    }
  } catch {
    // Ignore storage failures.
  }
  return DEFAULT_SIDEBAR_WIDTH
}

const STARTER_PROMPTS = [
  {
    id: 'summary',
    zhLabel: '整理当前病例摘要与检验异常',
    enLabel: 'Summarize visible case & labs',
    zhPrompt: '请帮我整理当前病例摘要，并重点标出分诊体征、既往史与已发布检验异常项。',
    enPrompt: 'Please summarize the current visible case including vitals, history, and abnormal labs.',
  },
  {
    id: 'draft-chart',
    zhLabel: '自动起草并预填门诊病历草稿',
    enLabel: 'Auto-draft clinical document',
    zhPrompt: '请结合当前可见分诊体征、既往史和问诊信息，帮我自动起草并保存结构化病历草稿（若我当前表单已有手改内容请保留不覆写），准备好签名预览待我确认。',
    enPrompt: 'Draft and save the structured clinical document from visible clinical data without overwriting my manual edits, and prepare sign preview for my confirmation.',
  },
  {
    id: 'checklist',
    zhLabel: '核查完诊门禁与临床质控遗漏',
    enLabel: 'Audit completion gates & quality',
    zhPrompt: '请帮我核查当前完诊门禁、临床质控、专病评分及待补齐项目，并列出下一步处理建议。',
    enPrompt: 'Audit completion blockers, clinical quality checks, scores, and missing items.',
  },
] as const

export interface ClinicianAssistantSidebarProps {
  locale: WorkspaceLocale
  open: boolean
  onCollapse: () => void
  onExpand: () => void
  onRunningChange?: (running: boolean) => void
  session: SessionContext
}

export function ClinicianAssistantSidebar({
  locale,
  open,
  onCollapse,
  onExpand,
  onRunningChange,
  session,
}: ClinicianAssistantSidebarProps): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const activeEncounter = useActiveEncounterStore()
  const llmSettings = useLlmSettings()
  const navigate = useNavigate()

  const scopeKey = useMemo(
    () => [
      session.actor.workspaceId,
      session.actor.epoch,
      session.actor.roleCode,
      activeEncounter.encounterId ?? '__none__',
    ].join('::'),
    [
      session.actor.workspaceId,
      session.actor.epoch,
      session.actor.roleCode,
      activeEncounter.encounterId,
    ],
  )

  const newSessionScope = useMemo(
    () => ({
      encounterId: activeEncounter.encounterId,
      caseId: activeEncounter.caseId,
      patientId: activeEncounter.patientId,
      patientName: activeEncounter.patientName,
    }),
    [
      activeEncounter.caseId,
      activeEncounter.encounterId,
      activeEncounter.patientId,
      activeEncounter.patientName,
    ],
  )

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
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => readStoredSidebarWidth())
  const [wideMode, setWideMode] = useState(false)
  const [resizing, setResizing] = useState(false)
  const [contextOpen, setContextOpen] = useState(false)
  const [inspectCallId, setInspectCallId] = useState<string | null>(null)
  const [sideChatOpen, setSideChatOpen] = useState(false)
  const [sideChatNonce, setSideChatNonce] = useState(0)
  const [sideChatQuote, setSideChatQuote] = useState<string | null>(null)
  const [sideChatQuestion, setSideChatQuestion] = useState<string | null>(null)
  const [preferencesOpen, setPreferencesOpen] = useState(false)
  const [hasAgentUiEdits, setHasAgentUiEdits] = useState(false)

  const dragStartRef = useRef<{ x: number; width: number } | null>(null)
  const sidebarRef = useRef<HTMLElement | null>(null)
  const pinnedSessionId = useSpaceNavigationStore(s => s.assistantDrawer.pinnedSessionId)
  const pinnedFromSpace = useSpaceNavigationStore(s => s.assistantDrawer.pinnedFromSpace)
  const releasePinnedSession = useSpaceNavigationStore(s => s.releasePinnedSession)
  const lastMutationVersionRef = useRef<{ sessionId: string | null; version: number }>({
    sessionId: null,
    version: 0,
  })
  const onRunningChangeRef = useRef(onRunningChange)
  onRunningChangeRef.current = onRunningChange

  const controller = useClinicianChatController({
    locale,
    session,
    listEncounterId: activeEncounter.encounterId,
    open,
    defaultPresentationEnabled: false,
    clinicalEntitiesMode: 'workbench',
    newSessionScope,
    autoSelectMode: 'scope-list',
    scopeResetKey: scopeKey,
    pollBackgroundRunningSessions: false,
    focusedArtifact,
    anchorContainerRef: sidebarRef,
    pinnedSessionId,
    onReleasePinnedSession: releasePinnedSession,
    onApprovalResolved: (variables) => (
      variables.approved
        ? (zh ? '已确认执行高危临床操作，工作台将自动刷新。' : 'Approved action; workspace will refresh.')
        : (zh ? '已拒绝该高危操作。' : 'Action rejected.')
    ),
    onReadyArtifactBlock: (blk) => {
      const target = {
        artifactId: blk.artifactId,
        versionId: blk.versionId,
        title: blk.title,
      }
      setActiveArtifact(current => (current?.artifactId === blk.artifactId ? target : current))
      setFocusedArtifact(current => (current?.artifactId === blk.artifactId ? target : current))
    },
    onScopeReset: () => {
      setActiveArtifact(null)
      setFocusedArtifact(null)
      setContextOpen(false)
      setInspectCallId(null)
      setSideChatOpen(false)
      setSideChatQuote(null)
      setSideChatQuestion(null)
    },
    onStartNewDraft: () => {
      releasePinnedSession()
      setActiveArtifact(null)
      setFocusedArtifact(null)
      setContextOpen(false)
    },
    onSessionSelected: (nextId) => {
      if (pinnedSessionId !== null && nextId !== pinnedSessionId) {
        releasePinnedSession()
      }
      setActiveArtifact(null)
      setFocusedArtifact(null)
    },
    onSessionDeleted: (_deletedId, wasSelected) => {
      if (wasSelected) {
        setContextOpen(false)
        setSideChatOpen(false)
        setActiveArtifact(null)
        setFocusedArtifact(null)
      }
    },
  })

  const {
    activeDetail,
    activeTurnId,
    assistantUx,
    attachedEntities,
    autoCompactEnabled,
    catalogFetching,
    catalogQuery,
    clinicalEntities,
    compactionActive,
    composerText,
    composerTextareaRef,
    compactMutation,
    deleteMutation,
    devReflections,
    displayedError,
    effectiveCustomInstructions,
    effectiveGenUiMode,
    effectivePresentationEnabled,
    exportMutation,
    firstProseAnchored,
    flashNotice,
    focusComposer,
    forkMutation,
    groupedMessages,
    handleCancelBranchEdit,
    handleChangeGenUiMode,
    handleEditAndBranch,
    handleExportSession,
    handleSaveSessionSettings,
    handleSend,
    handleSubmitInlineEdit,
    handleToggleAutoCompact,
    handleTogglePresentation,
    hasMessages,
    isRunning,
    jumpToTurnAnchor,
    latestAssistantId,
    pendingApprovals,
    pendingBranchEdit,
    pendingUiRequests,
    queuedInputs,
    quotedText,
    recallQueueMutation,
    recentSentUserId,
    refreshCatalog,
    renameMutation,
    requestCompact,
    requestReset,
    resetMutation,
    resolveApprovalMutation,
    resolveDevReflectionMutation,
    retryMutation,
    retryState,
    scrollerContentRef,
    scrollerViewportRef,
    selectedPassage,
    selectedSessionId,
    selectExistingSession,
    sendDirect,
    sendMutation,
    sessions,
    setAttachedEntities,
    setComposerText,
    setQuotedText,
    setSelectedPassage,
    setStatusNotice,
    showSettingsLink,
    startNewDraftSession,
    statusNotice,
    stopMutation,
    updateSettingsMutation,
    userTurns,
  } = controller

  // Close overlays automatically if sidebar collapses.
  useEffect(() => {
    if (!open) {
      if (contextOpen) setContextOpen(false)
      if (sideChatOpen) setSideChatOpen(false)
      if (activeArtifact !== null) setActiveArtifact(null)
    }
  }, [open, contextOpen, sideChatOpen, activeArtifact])

  useEffect(() => {
    onRunningChangeRef.current?.(isRunning)
  }, [isRunning])

  const activeMutationVersion = activeDetail?.mutationVersion ?? 0

  // Automatically sync main clinical workspace caches whenever the assistant persists a HIS write/draft
  useEffect(() => {
    if (selectedSessionId === null) {
      lastMutationVersionRef.current = { sessionId: null, version: 0 }
      return
    }
    const prev = lastMutationVersionRef.current
    if (prev.sessionId !== selectedSessionId) {
      lastMutationVersionRef.current = { sessionId: selectedSessionId, version: activeMutationVersion }
      return
    }
    if (activeMutationVersion > prev.version) {
      lastMutationVersionRef.current = { sessionId: selectedSessionId, version: activeMutationVersion }
      void queryClient.invalidateQueries({
        predicate: query => !isAgentSessionQueryKey(query.queryKey),
      })
    }
  }, [activeMutationVersion, queryClient, selectedSessionId])

  // Execute parked frontend UI-SDK Park Bridge requests via module-level singleton runner (deduped across route transitions)
  useUiBridgeDispatcher({
    sessionId: selectedSessionId,
    requests: pendingUiRequests,
    surface: 'sidebar',
    submitResult: submitAgentUiBridgeResult,
    onAgentUiEditsChange: setHasAgentUiEdits,
  })

  const stopRunRef = useRef<() => void>(() => {})
  stopRunRef.current = () => {
    if (selectedSessionId !== null && !stopMutation.isPending) {
      stopMutation.mutate()
    }
  }

  // Drive ClinMesh Agent Presence Overlay directly from real live SSE session activity & approvals
  useEffect(() => {
    const store = useAgentPresenceStore.getState()
    if (pendingApprovals.length > 0) {
      const first = pendingApprovals[0]!
      const desc = describeToolPresence(first.toolName, zh)
      const bridge = typeof window !== 'undefined' ? window.__clinmeshAgent : undefined
      const sectionEl = desc.sectionHint && typeof bridge?.findTargetElement === 'function'
        ? bridge.findTargetElement(desc.sectionHint, desc.sectionHint)
        : null
      store.syncSessionPresence({
        active: true,
        phase: 'approval',
        headline: zh ? `等待医生一键确认：${first.title}` : `Approval required: ${first.title}`,
        sublabel: first.operationId,
        targetRect: readElementRect(sectionEl),
        highlightLabel: desc.sectionHint ?? first.title,
        onStop: () => stopRunRef.current(),
      })
      return
    }

    if (!isRunning) {
      store.syncSessionPresence({
        active: false,
        phase: 'idle',
        headline: '',
        onStop: null,
      })
      return
    }

    // Find latest active tool call block from live stream
    const latestMessages = activeDetail?.messages ?? []
    let activeToolName: string | null = null
    for (let i = latestMessages.length - 1; i >= 0; i -= 1) {
      const msg = latestMessages[i]!
      if (msg.role !== 'assistant') continue
      for (let j = msg.blocks.length - 1; j >= 0; j -= 1) {
        const blk = msg.blocks[j]!
        if (blk.type === 'tool-call' && (blk.status === 'running' || blk.status === 'pending')) {
          activeToolName = blk.name
          break
        }
      }
      if (activeToolName !== null) break
    }

    if (activeToolName !== null) {
      const desc = describeToolPresence(activeToolName, zh)
      const bridge = typeof window !== 'undefined' ? window.__clinmeshAgent : undefined
      const sectionEl = desc.sectionHint && typeof bridge?.findTargetElement === 'function'
        ? bridge.findTargetElement(desc.sectionHint, desc.sectionHint)
        : null
      store.syncSessionPresence({
        active: true,
        phase: desc.phase,
        headline: desc.headline,
        sublabel: activeToolName,
        scanning: Boolean(desc.scanning),
        targetRect: readElementRect(sectionEl),
        highlightLabel: desc.sectionHint ?? null,
        onStop: () => stopRunRef.current(),
      })
    } else {
      store.syncSessionPresence({
        active: true,
        phase: 'compute',
        headline: zh ? '临床助手正在分析当前病例并规划执行步骤' : 'Assistant is analyzing the case',
        onStop: () => stopRunRef.current(),
      })
    }
  }, [activeDetail?.messages, isRunning, pendingApprovals, zh])

  useEffect(() => () => {
    if (!useSpaceNavigationStore.getState().assistantDrawer.handoffInFlight) {
      useAgentPresenceStore.getState().clearPresence()
    }
  }, [])

  const openSideChatOverlay = useCallback((options?: { quote?: string | null; question?: string | null }) => {
    setContextOpen(false)
    setSelectedPassage(null)
    if (options?.quote !== undefined) {
      setSideChatQuote(options.quote)
    }
    if (options?.question !== undefined) {
      setSideChatQuestion(options.question)
    }
    setSideChatNonce(prev => prev + 1)
    setSideChatOpen(true)
  }, [setSelectedPassage])

  const openContextInspectorOverlay = useCallback((callId: string | null = null) => {
    setSideChatOpen(false)
    setInspectCallId(callId)
    setContextOpen(true)
  }, [])

  const commitWidth = useCallback((nextWidth: number) => {
    const clamped = clampSidebarWidth(nextWidth)
    setSidebarWidth(clamped)
    try {
      window.localStorage.setItem(WIDTH_STORAGE_KEY, String(clamped))
    } catch {
      // Ignore storage errors.
    }
  }, [])

  const effectiveWidth = wideMode
    ? clampSidebarWidth(typeof window !== 'undefined' ? Math.max(540, Math.round(window.innerWidth * 0.48)) : 600)
    : sidebarWidth

  const handleOpenArtifact = useCallback((target: { artifactId: string; versionId: string; title: string }) => {
    setActiveArtifact(target)
    setFocusedArtifact(target)
  }, [])

  const handleOpenInFullChat = useCallback((artifactTarget?: { artifactId: string; versionId: string; title: string }) => {
    useChatHandoffStore.getState().setHandoff({
      sessionId: selectedSessionId,
      presentationEnabled: true,
      focusedArtifact: artifactTarget ?? null,
    })
    setActiveArtifact(null)
    void navigate({ to: '/chat' })
  }, [navigate, selectedSessionId])

  if (!open) {
    if (!isRunning) return null
    return (
      <div className="fixed right-3 bottom-3 z-20">
        <Button
          aria-label={zh ? '临床助手正在生成，点击展开' : 'Clinician assistant is running, click to expand'}
          className="gap-2 rounded-full shadow-md"
          onClick={onExpand}
          size="sm"
          type="button"
          variant="secondary"
        >
          <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin" />
          <span>{zh ? '助手生成中…' : 'Assistant running…'}</span>
        </Button>
      </div>
    )
  }

  return (
    <>
      <SectionErrorBoundary
        agentHidden
        className="fixed right-4 bottom-4 z-50 my-0 w-80 max-w-[calc(100vw-2rem)] shadow-lg"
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
          onCompact={requestCompact}
          onReset={requestReset}
          onToggleAutoCompact={handleToggleAutoCompact}
          open={contextOpen}
          resetPending={resetMutation.isPending}
          sessionId={selectedSessionId}
          sessionTitle={activeDetail?.session.title}
          sidebarWidth={effectiveWidth}
          zh={zh}
        />
      </SectionErrorBoundary>

      <SectionErrorBoundary
        agentHidden
        className="fixed right-4 bottom-4 z-50 my-0 w-80 max-w-[calc(100vw-2rem)] shadow-lg"
        locale={locale}
        onDismiss={() => setSideChatOpen(false)}
        resetKey={`${sideChatOpen}:${selectedSessionId ?? ''}:${sideChatNonce}`}
        sectionLabel={zh ? '侧边追问面板' : 'Side chat'}
        variant="inline"
      >
        <AssistantSideChat
          caseId={activeEncounter.caseId}
          encounterId={activeEncounter.encounterId}
          initialQuestion={sideChatQuestion}
          initialQuote={sideChatQuote}
          onClose={() => setSideChatOpen(false)}
          onInsertToMain={(text) => {
            setComposerText(prev => (prev.trim().length > 0 ? `${prev.trim()}\n\n${text}` : text))
            setSideChatOpen(false)
            focusComposer()
          }}
          open={sideChatOpen}
          openNonce={sideChatNonce}
          sessionId={selectedSessionId}
          sidebarWidth={effectiveWidth}
          zh={zh}
        />
      </SectionErrorBoundary>

      <aside
        aria-label={zh ? '临床助手侧栏' : 'Clinician Assistant sidebar'}
        className="cm-assistant-sidebar"
        data-agent-hidden=""
        data-clinmesh-assistant-sidebar=""
        data-wide={wideMode ? 'true' : 'false'}
        ref={sidebarRef}
        style={{ width: `${effectiveWidth}px` }}
      >
        <div
          aria-label={zh ? '调整临床助手侧栏宽度' : 'Resize clinician assistant sidebar'}
          aria-orientation="vertical"
          aria-valuemax={MAX_SIDEBAR_WIDTH}
          aria-valuemin={MIN_SIDEBAR_WIDTH}
          aria-valuenow={effectiveWidth}
          className="cm-assistant-resizer"
          data-resizing={resizing ? 'true' : 'false'}
          onDoubleClick={() => {
            setWideMode(false)
            commitWidth(DEFAULT_SIDEBAR_WIDTH)
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft') {
              event.preventDefault()
              setWideMode(false)
              commitWidth(effectiveWidth + 24)
            } else if (event.key === 'ArrowRight') {
              event.preventDefault()
              setWideMode(false)
              commitWidth(effectiveWidth - 24)
            }
          }}
          onPointerDown={(event) => {
            event.preventDefault()
            event.currentTarget.setPointerCapture?.(event.pointerId)
            dragStartRef.current = { x: event.clientX, width: effectiveWidth }
            setWideMode(false)
            setResizing(true)
          }}
          onPointerMove={(event) => {
            if (dragStartRef.current === null) return
            const deltaX = dragStartRef.current.x - event.clientX
            setSidebarWidth(clampSidebarWidth(dragStartRef.current.width + deltaX))
          }}
          onPointerUp={(event) => {
            if (dragStartRef.current === null) return
            const deltaX = dragStartRef.current.x - event.clientX
            commitWidth(dragStartRef.current.width + deltaX)
            dragStartRef.current = null
            setResizing(false)
            if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
              event.currentTarget.releasePointerCapture(event.pointerId)
            }
          }}
          role="separator"
          tabIndex={0}
        />

        {/* Single calm 48px Claude Desktop-style header */}
        <header className="flex h-12 shrink-0 items-center justify-between gap-1.5 border-b border-border px-3">
          <div className="flex min-w-0 items-center gap-2">
            {isRunning ? (
              <span
                aria-hidden="true"
                className="cm-assistant-running-dot"
                data-indicator={assistantUx.ongoingIndicator}
              />
            ) : (
              <BotIcon aria-hidden="true" className="size-4 shrink-0 text-foreground/80" />
            )}
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span
                  className={isRunning && assistantUx.ongoingIndicator === 'shimmer'
                    ? 'cm-ongoing-title-shimmer truncate text-sm font-semibold'
                    : 'truncate text-sm font-semibold text-foreground'}
                  data-testid="assistant-session-title"
                >
                  {activeDetail?.session.title ?? (zh ? '临床助手' : 'Clinician Assistant')}
                </span>
                {activeDetail?.session.forkedFromSessionId ? (
                  <Badge className="shrink-0 px-1.5 py-0 text-[0.625rem]" variant="outline">
                    {zh ? '分支' : 'Branch'}
                  </Badge>
                ) : null}
              </div>
            </div>
            {activeEncounter.patientName ? (
              <Badge className="max-w-20 shrink-0 truncate text-[0.6875rem]" variant="secondary">
                {activeEncounter.patientName}
              </Badge>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <AssistantCapabilitiesMenu roleCode={session.actor.roleCode} zh={zh} />

            <AssistantPreferencesMenu
              autoCompact={autoCompactEnabled}
              customInstructions={effectiveCustomInstructions}
              genUiMode={effectiveGenUiMode}
              onOpenOverrideChange={setPreferencesOpen}
              onSaveSessionSettings={handleSaveSessionSettings}
              openOverride={preferencesOpen}
              presentationEnabled={effectivePresentationEnabled}
              roleCode={session.actor.roleCode}
              savePending={updateSettingsMutation.isPending}
              sessionId={selectedSessionId}
              workspaceId={session.actor.workspaceId}
              zh={zh}
            />

            <AssistantHistoryMenu
              createPending={false}
              deletePending={deleteMutation.isPending}
              encounterId={activeEncounter.encounterId}
              epoch={session.actor.epoch}
              exportPending={exportMutation.isPending}
              forkPending={forkMutation.isPending}
              onCreateSession={startNewDraftSession}
              onDeleteSession={sessionId => deleteMutation.mutate(sessionId)}
              onExportSession={sessionId => handleExportSession(sessionId)}
              onForkSession={sessionId => forkMutation.mutate({ sourceSessionId: sessionId })}
              onRenameSession={(sessionId, title) => renameMutation.mutate({ sessionId, title })}
              onSelectSession={selectExistingSession}
              renamePending={renameMutation.isPending}
              roleCode={session.actor.roleCode}
              selectedSessionId={selectedSessionId}
              sessions={sessions}
              workspaceId={session.actor.workspaceId}
              zh={zh}
            />

            <Button
              aria-label={zh ? '新建助手会话' : 'New assistant session'}
              onClick={startNewDraftSession}
              size="icon-sm"
              title={zh ? '新建对话' : 'New conversation'}
              type="button"
              variant="ghost"
            >
              <MessageSquarePlusIcon aria-hidden="true" className="size-4" />
            </Button>

            <Button
              aria-label={zh ? '从当前会话创建分支' : 'Fork current session'}
              disabled={activeDetail === null || !hasMessages || isRunning || forkMutation.isPending}
              onClick={() => {
                if (activeDetail !== null) {
                  forkMutation.mutate({ sourceSessionId: activeDetail.session.sessionId })
                }
              }}
              size="icon-sm"
              title={zh ? '创建对话分支' : 'Fork conversation'}
              type="button"
              variant="ghost"
            >
              <GitForkIcon aria-hidden="true" className="size-4" />
            </Button>

            <Button
              aria-label={wideMode ? (zh ? '恢复标准宽度' : 'Restore standard width') : (zh ? '宽屏阅读模式' : 'Wide reading mode')}
              aria-pressed={wideMode}
              onClick={() => setWideMode(prev => !prev)}
              size="icon-sm"
              title={wideMode ? (zh ? '标准宽度' : 'Standard width') : (zh ? '宽屏模式' : 'Wide mode')}
              type="button"
              variant="ghost"
            >
              {wideMode ? (
                <Minimize2Icon aria-hidden="true" className="size-3.5" />
              ) : (
                <Maximize2Icon aria-hidden="true" className="size-3.5" />
              )}
            </Button>

            <Button
              aria-label={zh ? '收起临床助手' : 'Collapse clinician assistant'}
              onClick={onCollapse}
              size="icon-sm"
              title={zh ? '收起助手' : 'Collapse assistant'}
              type="button"
              variant="ghost"
            >
              <PanelRightCloseIcon aria-hidden="true" className="size-4" />
            </Button>
          </div>
        </header>

        {pinnedSessionId !== null ? (
          <div
            className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-accent/35 px-3 py-1.5 text-[11px]"
            data-testid="assistant-pinned-handoff-banner"
          >
            <span className="truncate text-foreground">
              {zh
                ? `已跨空间承接${pinnedFromSpace === 'chat' ? '全屏聊天' : '原工作区'}会话，操作将在此连续同步`
                : `Continuing handoff session from ${pinnedFromSpace ?? 'previous space'}`}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              {pinnedFromSpace === 'chat' ? (
                <Button
                  className="h-6 px-2 text-[11px]"
                  onClick={() => handleOpenInFullChat()}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {zh ? '返回全屏' : 'Full Chat'}
                </Button>
              ) : null}
              <Button
                className="h-6 px-2 text-[11px]"
                data-testid="assistant-unpin-handoff-btn"
                onClick={releasePinnedSession}
                size="xs"
                type="button"
                variant="outline"
              >
                {zh ? '解除锁定' : 'Unpin'}
              </Button>
            </div>
          </div>
        ) : null}

        {/* Continuous Claude Desktop-style conversation stream */}
        <div className="relative flex min-h-0 flex-1 flex-col">
          <MessageScrollerProvider autoScroll={!firstProseAnchored}>
            <MessageScroller className="min-h-0 flex-1">
              <MessageScrollerViewport className="cm-assistant-scroll" ref={scrollerViewportRef}>
                <MessageScrollerContent className="cm-transcript-clearance gap-5 px-4 pt-4" data-cm="clinical-prose" ref={scrollerContentRef}>
                  {groupedMessages.length === 0 ? (
                    <MessageScrollerItem messageId="assistant-empty">
                      <div className="flex flex-col items-start gap-4 py-6">
                        <div className="flex size-10 items-center justify-center rounded-xl border border-border bg-muted/60 text-foreground">
                          <SparklesIcon aria-hidden="true" className="size-5" />
                        </div>
                        <div className="space-y-1.5">
                          <h2 className="text-base font-semibold text-foreground">
                            {zh ? '临床助手已就绪' : 'Clinician Assistant Ready'}
                          </h2>
                          <p className="text-xs leading-relaxed text-muted-foreground">
                            {activeEncounter.patientName
                              ? (zh
                                  ? `已绑定当前接诊（${activeEncounter.patientName}）。仅读取医生可见临床信息，不接触未公开的隐藏病例真值。`
                                  : `Bound to current encounter (${activeEncounter.patientName}). Reads clinician-visible data only.`)
                              : (zh
                                  ? '支持鉴别诊断思路、病历整理、检查与用药安全提醒；打开门诊或住院病例后会自动隔离绑定至当前接诊。'
                                  : 'Ask for differential diagnosis, charting help, or safety checklists. Opening a case isolates sessions per encounter.')}
                          </p>
                        </div>

                        <div className="flex w-full flex-col gap-1.5 pt-1">
                          {STARTER_PROMPTS.map(item => (
                            <Button
                              className="h-auto justify-start rounded-xl border border-border/80 bg-background px-3 py-2 text-left text-xs font-normal text-foreground hover:bg-accent/50"
                              data-testid={`assistant-starter-${item.id}`}
                              disabled={isRunning || sendMutation.isPending}
                              key={item.id}
                              onClick={() => sendDirect(zh ? item.zhPrompt : item.enPrompt)}
                              type="button"
                              variant="ghost"
                            >
                              <span className="truncate">{zh ? item.zhLabel : item.enLabel}</span>
                            </Button>
                          ))}
                        </div>
                      </div>
                    </MessageScrollerItem>
                  ) : groupedMessages.map(message => (
                    <MessageScrollerItem
                      key={message.id}
                      messageId={message.id}
                      scrollAnchor={message.role === 'user'}
                    >
                      <AssistantTurnView
                        canRetry={Boolean(activeDetail?.canRetryLatest && !isRunning)}
                        forkPending={forkMutation.isPending}
                        isEditingBranch={pendingBranchEdit?.sourceMessageId === message.id}
                        isLatestAssistant={message.id === latestAssistantId}
                        isNewlySentUser={message.id === recentSentUserId}
                        isRunning={isRunning}
                        message={message}
                        onEditAndBranch={handleEditAndBranch}
                        onSubmitInlineEdit={handleSubmitInlineEdit}
                        onForkAtEntry={(entryId) => {
                          if (selectedSessionId !== null) {
                            forkMutation.mutate({ sourceSessionId: selectedSessionId, atEntryId: entryId })
                          }
                        }}
                        onInspectCall={callId => openContextInspectorOverlay(callId)}
                        onQuoteText={(text) => {
                          setQuotedText(text)
                          setSelectedPassage(null)
                          focusComposer()
                        }}
                        onRetry={() => retryMutation.mutate()}
                        onSideChatQuote={text => openSideChatOverlay({ quote: text })}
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
                                onNavigate={path => {
                                  const clean = applySafeDeepLinkQuery(path)
                                  void navigate({ to: clean })
                                }}
                                onOpenArtifact={handleOpenArtifact}
                                onOpenInFullChat={() => handleOpenInFullChat()}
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
                                onOpenInFullChat={handleOpenInFullChat}
                                presentationEnabled={effectivePresentationEnabled}
                                zh={zh}
                              />
                            )
                          }
                          if (block.type === 'open-artifact') {
                            return (
                              <OpenArtifactCard
                                block={block}
                                onOpenInFullChat={(target) => {
                                  useChatHandoffStore.getState().setHandoff({
                                    sessionId: selectedSessionId,
                                    presentationEnabled: true,
                                    openArtifactTarget: {
                                      artifactId: target.artifactId,
                                      url: target.url,
                                      viewUrl: target.viewUrl,
                                      title: target.title,
                                      artifactType: target.artifactType,
                                    },
                                  })
                                  setActiveArtifact(null)
                                  void navigate({ to: '/chat' })
                                }}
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
                  ))}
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

        {/* Bottom Status Banners + Approval Cards + Selected-Text Quote Bar + Error Alert + Composer */}
        <div className="cm-composer-seat flex flex-col gap-2 px-3 pt-1.5 pb-3" data-surface="card">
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

          {devReflections.length > 0 ? (
            <div className="flex flex-col gap-2" data-testid="assistant-dev-reflections-stack">
              {devReflections.slice(-2).map(reflection => (
                <DevReflectionCard
                  key={reflection.reflectionId}
                  onAction={(reflectionId, action) => resolveDevReflectionMutation.mutate({ reflectionId, action })}
                  onCopy={(brief) => {
                    if (typeof navigator !== 'undefined' && navigator.clipboard) {
                      void navigator.clipboard.writeText(brief).then(() => {
                        flashNotice(zh ? '已复制开发反思工单，可直接发给研发 Agent 修复。' : 'Copied dev reflection brief.')
                      })
                    }
                  }}
                  pending={resolveDevReflectionMutation.isPending}
                  reflection={reflection}
                  zh={zh}
                />
              ))}
            </div>
          ) : null}

          {hasAgentUiEdits ? (
            <div
              className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/50 px-2.5 py-1.5 text-xs"
              data-testid="assistant-ui-undo-bar"
            >
              <span className="truncate text-muted-foreground">
                {zh ? '助手已预填当前表单草稿（手改字段已保护）' : 'Assistant staged form draft (manual edits protected)'}
              </span>
              <Button
                className="h-6 shrink-0 px-2 text-[0.6875rem]"
                data-testid="assistant-ui-undo-btn"
                onClick={() => {
                  void window.__clinmeshAgent?.undoAgent().then(() => {
                    clearAgentDraftMarks()
                    setHasAgentUiEdits(false)
                    flashNotice(zh ? '已撤销助手界面填写，医生手改内容保持不变。' : 'Reverted assistant UI edits; manual edits preserved.')
                  })
                }}
                size="xs"
                type="button"
                variant="outline"
              >
                <Undo2Icon aria-hidden="true" className="size-3" />
                {zh ? '撤销助手填写' : 'Undo agent edits'}
              </Button>
            </div>
          ) : null}

          {compactionActive ? (
            <div
              className="flex items-center gap-1.5 rounded-md border border-border bg-muted/50 px-2.5 py-1.5 text-xs text-muted-foreground"
              data-testid="assistant-compaction-banner"
              role="status"
            >
              <LoaderCircleIcon aria-hidden="true" className="size-3.5 animate-spin text-info" />
              <span>{zh ? '正在自动压缩早期上下文…' : 'Compacting earlier context…'}</span>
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

          {selectedPassage !== null ? (
            <div className="cm-selection-quote-bar" data-testid="assistant-selection-bar">
              <span className="truncate text-muted-foreground">
                {zh ? `已选中：${selectedPassage.slice(0, 40)}` : `Selected: ${selectedPassage.slice(0, 40)}`}
              </span>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  aria-label={zh ? '引用选中片段到输入框' : 'Quote selection into composer'}
                  className="h-6 px-1.5 text-[0.6875rem]"
                  data-testid="assistant-selection-quote"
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
                  aria-label={zh ? '针对选中片段侧边追问' : 'Side chat on selection'}
                  className="h-6 px-1.5 text-[0.6875rem]"
                  data-testid="assistant-selection-side"
                  onClick={() => openSideChatOverlay({ quote: selectedPassage })}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  {zh ? '侧边追问' : 'Side chat'}
                </Button>
                <Button
                  aria-label={zh ? '取消文本选中操作条' : 'Dismiss selection bar'}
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

          {statusNotice !== null ? (
            <div
              className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/50 px-2.5 py-1 text-xs text-foreground"
              data-testid="assistant-status-notice"
              role="status"
            >
              <span className="truncate">{statusNotice}</span>
              <Button
                aria-label={zh ? '关闭提示信息' : 'Dismiss status notice'}
                onClick={() => setStatusNotice(null)}
                size="icon-xs"
                type="button"
                variant="ghost"
              >
                <XIcon aria-hidden="true" />
              </Button>
            </div>
          ) : null}

          {displayedError !== null ? (
            <Alert variant="destructive">
              <CircleAlertIcon aria-hidden="true" />
              <AlertTitle>{zh ? '模型调用受阻' : 'Model Request Failed'}</AlertTitle>
              <AlertDescription className="space-y-2">
                <p>{displayedError.message}</p>
                {showSettingsLink ? (
                  <Button render={<Link to="/settings/models" />} size="sm" variant="outline">
                    <SettingsIcon aria-hidden="true" data-icon="inline-start" />
                    {zh ? '前往模型与服务商设置' : 'Open Models & Provider settings'}
                  </Button>
                ) : null}
              </AlertDescription>
            </Alert>
          ) : null}

          <AssistantComposer
            attachedEntities={attachedEntities}
            attachmentError={controller.attachmentError}
            attachments={controller.attachments}
            catalog={catalogQuery.data}
            catalogFetching={catalogFetching}
            clinicalEntities={clinicalEntities}
            contextInspectorOpen={contextOpen}
            focusedArtifact={focusedArtifact}
            genUiMode={effectiveGenUiMode}
            isRunning={isRunning}
            latestContextCall={activeDetail?.latestContextCall ?? null}
            onAddFiles={controller.addAttachmentFiles}
            onAttachEntity={(entity) => {
              setAttachedEntities(prev => (prev.some(item => item.id === entity.id) ? prev : [...prev, entity]))
            }}
            onCancelBranchEdit={handleCancelBranchEdit}
            onChange={setComposerText}
            onChangeGenUiMode={handleChangeGenUiMode}
            onClearAttachmentError={controller.clearAttachmentError}
            onClearFocusedArtifact={() => setFocusedArtifact(null)}
            onClearQuote={() => setQuotedText(null)}
            onCompact={requestCompact}
            onExport={() => {
              if (selectedSessionId !== null && hasMessages) {
                handleExportSession(selectedSessionId)
              } else {
                flashNotice(zh ? '当前会话尚无内容可导出。' : 'No active messages to export.')
              }
            }}
            onOpenContextInspector={() => {
              if (contextOpen) {
                setContextOpen(false)
              } else {
                openContextInspectorOverlay(null)
              }
            }}
            onOpenInstructions={() => setPreferencesOpen(true)}
            onOpenSideChat={(question) => openSideChatOverlay({ question: question ?? null })}
            onRecallQueuedInput={submissionId => recallQueueMutation.mutate(submissionId)}
            onRefreshCatalog={refreshCatalog}
            onRejectFiles={controller.rejectAttachmentFiles}
            onRemoveAttachment={controller.removeAttachment}
            onRemoveEntity={entityId => setAttachedEntities(prev => prev.filter(item => item.id !== entityId))}
            onReset={requestReset}
            onSend={handleSend}
            onStop={() => stopMutation.mutate()}
            onTogglePresentation={handleTogglePresentation}
            pendingBranchEdit={pendingBranchEdit ? { turnIndex: pendingBranchEdit.turnIndex } : null}
            presentationEnabled={effectivePresentationEnabled}
            presentationToggleDisabled={updateSettingsMutation.isPending}
            queuedInputs={queuedInputs}
            quotedText={quotedText}
            recallPending={recallQueueMutation.isPending}
            selectedModelSupportsImages={controller.selectedModelSupportsImages}
            sendPending={sendMutation.isPending}
            stopPending={stopMutation.isPending}
            textareaRef={composerTextareaRef}
            value={composerText}
            zh={zh}
          />
        </div>

        {activeArtifact !== null ? (
          <SectionErrorBoundary
            agentHidden
            className="fixed right-4 bottom-4 z-50 my-0 w-80 max-w-[calc(100vw-2rem)] shadow-lg"
            locale={locale}
            onDismiss={() => setActiveArtifact(null)}
            resetKey={`${activeArtifact.artifactId}:${activeArtifact.versionId}`}
            sectionLabel={zh ? '产物预览面板' : 'Artifact panel'}
            testId="sidebar-artifact-panel-error-boundary"
            variant="inline"
          >
            <ArtifactPanel
              artifactId={activeArtifact.artifactId}
              initialVersionId={activeArtifact.versionId}
              layout="overlay"
              onClose={() => setActiveArtifact(null)}
              onOpenInFullChat={handleOpenInFullChat}
              onVersionSelected={(target) => {
                setActiveArtifact(target)
                setFocusedArtifact(target)
              }}
              zh={zh}
            />
          </SectionErrorBoundary>
        ) : null}
      </aside>
    </>
  )
}
