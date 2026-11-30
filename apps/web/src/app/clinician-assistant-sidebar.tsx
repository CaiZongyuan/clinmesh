import type { AgentActivityEventCategory } from '@clinmesh/contracts/agent-capabilities'
import type {
  AgentSessionDetail,
  AgentSessionMessage,
  AgentSessionSummary,
  AgentUiBridgeRequest,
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
  PopoverTitle,
  PopoverTrigger,
} from '@clinmesh/ui/components/popover'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  BotIcon,
  CircleAlertIcon,
  GitForkIcon,
  ListTreeIcon,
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
import { useActiveEncounterStore } from './active-encounter-context.tsx'
import { useAgentPresenceStore, type AgentPresenceRect } from './agent-presence-store.ts'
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
  submitAgentUiBridgeResult,
  subscribeAgentSessionEvents,
  updateAgentSession,
} from './agent-sessions-api.ts'
import { ApiClientError } from './api-client.ts'
import { AssistantCapabilitiesMenu } from './assistant/assistant-capabilities-menu.tsx'
import { AssistantComposer, type ComposerSendMode } from './assistant/assistant-composer.tsx'
import { AssistantHistoryMenu } from './assistant/assistant-history-menu.tsx'
import { AssistantPreferencesMenu } from './assistant/assistant-preferences-menu.tsx'
import { AssistantSideChat } from './assistant/assistant-side-chat.tsx'
import { playAssistantSoundCue } from './assistant/assistant-sound-cues.ts'
import { useCompositorSmoothFollow } from './assistant/assistant-stream-motion.ts'
import {
  AssistantTurnNav,
  AssistantTurnView,
  ClinicianApprovalCard,
  DevReflectionCard,
  extractMessagePlainText,
  groupConversationMessages,
  RetryCountdownBanner,
} from './assistant/assistant-turn-components.tsx'
import { useAssistantUxPreferences } from './assistant/assistant-ux-storage.ts'
import { ArtifactCard } from './assistant/artifact-card.tsx'
import { ArtifactPanel } from './assistant/artifact-panel.tsx'
import { ContextInspectorOverlay } from './assistant/context-inspector-overlay.tsx'
import { GenerativeWidgetCard } from './assistant/generative-widget.tsx'
import { OpenArtifactCard } from './assistant/open-artifact-card.tsx'
import './assistant/assistant-panel.css'
import { useLlmSettings } from './llm-settings-storage.ts'
import { useChatHandoffStore } from './spaces/chat-handoff.ts'
import { getWorkspaceErrorMessage } from './workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from './workspace-i18n.ts'

const PROVIDER_CONFIG_ERROR_CODES = new Set([
  'LLM_PROVIDER_UNCONFIGURED',
  'LLM_AUTH_FAILED',
  'LLM_RATE_LIMITED',
  'LLM_TIMEOUT',
  'LLM_REQUEST_FAILED',
  'AI_AUTH_FAILED',
])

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

function readElementRect(el: HTMLElement | null | undefined): AgentPresenceRect | null {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return null
  return { top: r.top, left: r.left, width: r.width, height: r.height }
}

function shouldDelayVisualBeat(): boolean {
  if (typeof window === 'undefined') return false
  if (useAgentPresenceStore.getState().effectsPaused) return false
  if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    return false
  }
  // Skip visual pacing delay in synthetic jsdom environments (no real layout rect)
  const mainRect = document.querySelector('main')?.getBoundingClientRect()
  return Boolean(mainRect && mainRect.width > 0 && mainRect.height > 0)
}

function waitVisualBeat(ms: number): Promise<void> {
  if (!shouldDelayVisualBeat()) return Promise.resolve()
  return new Promise(resolve => window.setTimeout(resolve, ms))
}

function serializeSnapshotEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ref: entry.ref,
    component: entry.component,
    label: entry.label,
  }
  if ('actions' in entry && Array.isArray(entry.actions)) out.actions = entry.actions
  if ('value' in entry) out.value = entry.value
  if ('checked' in entry) out.checked = entry.checked
  if ('open' in entry) out.open = entry.open
  if ('disabled' in entry && entry.disabled) out.disabled = entry.disabled
  if ('confirm' in entry && entry.confirm) out.confirm = entry.confirm
  if ('items' in entry && Array.isArray(entry.items)) out.items = entry.items.slice(0, 30)
  if ('more' in entry && typeof entry.more === 'number' && entry.more > 0) out.more = entry.more
  return out
}

function clearAgentDraftMarks(): void {
  if (typeof document === 'undefined') return
  for (const el of document.querySelectorAll('[data-agent-draft="true"]')) {
    el.removeAttribute('data-agent-draft')
  }
}

async function executeBrowserUiBridgeRequest(request: AgentUiBridgeRequest): Promise<{
  ok: boolean
  resultJson?: string
  error?: string
}> {
  const bridge = typeof window !== 'undefined' ? window.__clinmeshAgent : undefined
  if (bridge === undefined) {
    return { ok: false, error: 'ClinMesh UI-SDK bridge is not mounted in this window.' }
  }
  let payload: Record<string, unknown> = {}
  try {
    payload = request.payloadJson ? JSON.parse(request.payloadJson) as Record<string, unknown> : {}
  } catch {
    return { ok: false, error: 'Invalid UI bridge payload JSON.' }
  }

  const presence = useAgentPresenceStore.getState()

  try {
    if (request.action === 'scopedSnapshot') {
      const selector = typeof payload.selector === 'string' && payload.selector.trim().length > 0
        ? payload.selector.trim()
        : 'main, form, section[aria-labelledby]'
      presence.beginUiAction({
        category: 'perceive',
        headline: '正在感知当前工作区控件与未保存表单',
        badge: '感知工作区',
        scan: true,
      })
      const entries = bridge.scopedSnapshot(selector).map(entry =>
        serializeSnapshotEntry(entry as unknown as Record<string, unknown>),
      )
      presence.finishUiAction(900)
      return {
        ok: true,
        resultJson: JSON.stringify({
          entries,
          humanEditedLabels: bridge.getHumanEditedLabels(),
          recentHumanChanges: bridge.drainHumanChanges().map(c => ({
            label: c.label,
            ref: c.ref,
            value: c.value,
            source: c.source,
          })),
        }),
      }
    }

    if (request.action === 'navigate') {
      const target = typeof payload.target === 'string' ? payload.target.trim() : ''
      const container = typeof payload.container === 'string' && payload.container.trim().length > 0
        ? payload.container.trim()
        : undefined
      if (!target) {
        return { ok: false, error: 'Missing required target parameter for ui_navigate_workspace.' }
      }
      const previewEl = typeof bridge.findTargetElement === 'function'
        ? bridge.findTargetElement(target, target)
        : null
      if (previewEl && typeof previewEl.scrollIntoView === 'function') {
        previewEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      }
      presence.beginUiAction({
        category: 'navigate',
        headline: `正在切换至「${target}」`,
        badge: `切换 · ${target}`,
        targetRect: readElementRect(previewEl),
        triggerClickRipple: true,
      })
      await waitVisualBeat(180)
      const navRes = await bridge.navigate(target, container)
      if (navRes.ok && navRes.targetElement) {
        presence.beginUiAction({
          category: 'navigate',
          headline: `已切换至「${navRes.matchedLabel ?? target}」`,
          badge: `已切换 · ${navRes.matchedLabel ?? target}`,
          targetRect: readElementRect(navRes.targetElement),
          triggerClickRipple: true,
        })
      }
      presence.finishUiAction(1_200)
      return {
        ok: navRes.ok,
        resultJson: JSON.stringify({
          ok: navRes.ok,
          matchedLabel: navRes.matchedLabel,
          matchedValue: navRes.matchedValue,
          previousValue: navRes.previousValue,
          tabsRef: navRes.tabsRef,
          tabsLabel: navRes.tabsLabel,
          availableTargets: navRes.availableTargets,
        }),
        ...(navRes.ok ? {} : { error: navRes.error ?? `无法切换到「${target}」` }),
      }
    }

    if (request.action === 'query') {
      const queried = await bridge.query(payload as never)
      return {
        ok: !('error' in queried),
        resultJson: JSON.stringify(queried),
        ...('error' in queried ? { error: String(queried.error) } : {}),
      }
    }

    if (request.action === 'stage') {
      const changes = Array.isArray(payload.changes)
        ? payload.changes as Array<{ ref: string; key?: string; value: unknown }>
        : []
      const firstRef = changes[0]?.ref ?? '表单草稿'
      const firstEl = typeof bridge.findTargetElement === 'function'
        ? bridge.findTargetElement(firstRef)
        : null
      if (firstEl && typeof firstEl.scrollIntoView === 'function') {
        firstEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      }
      presence.beginUiAction({
        category: 'draft',
        headline: changes.length > 1
          ? `正在预填 ${changes.length} 项表单草稿（${firstRef} 等）`
          : `正在预填「${firstRef}」`,
        badge: `预填 · ${firstRef}`,
        targetRect: readElementRect(firstEl),
      })
      await waitVisualBeat(160)
      const staged = await bridge.stage(changes, { protectHumanEdits: true })
      if (typeof bridge.findTargetElement === 'function') {
        for (const applied of staged.applied) {
          const el = bridge.findTargetElement(applied.ref)
          el?.setAttribute('data-agent-draft', 'true')
        }
      }
      presence.finishUiAction(1_250)
      return {
        ok: true,
        resultJson: JSON.stringify({
          appliedCount: staged.applied.length,
          appliedRefs: staged.applied.map(a => a.ref),
          skippedHumanEdited: staged.skippedHumanEdited,
        }),
      }
    }

    if (request.action === 'act') {
      const steps = Array.isArray(payload.steps)
        ? payload.steps as Array<{ ref: string; action: string; args?: unknown[] }>
        : []
      const firstStep = steps[0]
      const targetHint = firstStep
        ? (typeof firstStep.args?.[0] === 'string' && firstStep.action === 'setValue' ? firstStep.args[0] : firstStep.ref)
        : '页面控件'
      const targetEl = firstStep && typeof bridge.findTargetElement === 'function'
        ? bridge.findTargetElement(firstStep.ref, typeof firstStep.args?.[0] === 'string' ? firstStep.args[0] : undefined)
        : null
      if (targetEl && typeof targetEl.scrollIntoView === 'function') {
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      }
      const isNavigation = firstStep?.action === 'setValue' || firstStep?.action === 'press' || firstStep?.action === 'setOpen'
      presence.beginUiAction({
        category: isNavigation ? 'navigate' : 'draft',
        headline: `正在操作界面控件「${targetHint}」`,
        badge: `操作 · ${targetHint}`,
        targetRect: readElementRect(targetEl),
        triggerClickRipple: firstStep?.action === 'press' || firstStep?.action === 'setValue' || firstStep?.action === 'toggle',
      })
      await waitVisualBeat(160)
      bridge.setConfirmPolicy('deny')
      const res = await bridge.act({ steps: steps as never }, { protectHumanEdits: true })
      presence.finishUiAction(1_150)
      if (!res.result.ok && res.needsClinicianConfirm) {
        return {
          ok: false,
          resultJson: JSON.stringify(res),
          error: `该控件命中高危医生确认红线（${res.needsClinicianConfirm.confirmMessage}），前端禁止直接静默点击；请改用对应的后端高危 HIS 工具以弹出【医生确认卡片】，或请医生本人确认。`,
        }
      }
      return {
        ok: res.result.ok,
        resultJson: JSON.stringify(res),
        ...(res.result.ok ? {} : { error: res.result.error?.message ?? 'UI action failed' }),
      }
    }

    if (request.action === 'undoAgent') {
      presence.beginUiAction({
        category: 'revert',
        headline: '正在撤销助手填写的表单草稿',
        badge: '撤销助手修改',
      })
      await bridge.undoAgent()
      clearAgentDraftMarks()
      presence.finishUiAction(900)
      return { ok: true, resultJson: JSON.stringify({ ok: true, undone: true }) }
    }

    return { ok: false, error: `Unsupported UI bridge action: ${String(request.action)}` }
  } catch (error) {
    presence.finishUiAction(600)
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function describeToolPresence(toolName: string, zh: boolean): {
  phase: AgentActivityEventCategory
  headline: string
  sectionHint?: string
  scanning?: boolean
} {
  if (toolName === 'macro_consultation_ask' || toolName.includes('consultation')) {
    return {
      phase: 'draft',
      headline: zh ? '正在向患者发起补充问诊' : 'Asking patient follow-up question',
      sectionHint: '问诊记录',
    }
  }
  if (toolName === 'batch_confirm_clinical_orders') {
    return {
      phase: 'approval',
      headline: zh ? '正在整理批量临床确认清单' : 'Preparing batch clinical confirmation',
    }
  }
  if (toolName === 'macro_search_clinical_catalog') {
    return {
      phase: 'compute',
      headline: zh ? '正在并行检索临床目录项目' : 'Searching clinical service catalog',
    }
  }
  if (toolName === 'ui_read_workspace') {
    return { phase: 'perceive', headline: zh ? '正在扫描当前工作区控件与表单' : 'Scanning workspace controls', scanning: true }
  }
  if (toolName === 'ui_navigate_workspace') {
    return { phase: 'navigate', headline: zh ? '正在切换工作区栏位' : 'Switching workspace tab' }
  }
  if (toolName === 'ui_stage_form_draft') {
    return { phase: 'draft', headline: zh ? '正在实时预填页面表单草稿' : 'Staging live form draft' }
  }
  if (toolName === 'ui_act_workspace') {
    return { phase: 'navigate', headline: zh ? '正在协同操作工作台控件' : 'Operating workspace control' }
  }
  if (toolName === 'ui_undo_agent_edits') {
    return { phase: 'revert', headline: zh ? '正在撤销助手填写内容' : 'Reverting assistant edits' }
  }
  if (toolName.includes('clinical_document')) {
    return {
      phase: toolName.includes('preview') ? 'verify' : toolName.endsWith('_sign') ? 'approval' : 'draft',
      headline: toolName.includes('preview')
        ? (zh ? '正在执行病历签署预检' : 'Running sign preview')
        : toolName.endsWith('_sign')
          ? (zh ? '准备签署病历（等待医生确认）' : 'Awaiting clinician signature')
          : (zh ? '正在起草结构化病历' : 'Drafting structured medical record'),
      sectionHint: '病历记录',
    }
  }
  if (toolName.includes('diagnosis')) {
    return {
      phase: toolName.includes('confirm') ? 'approval' : 'draft',
      headline: toolName.includes('confirm')
        ? (zh ? '准备确认临床诊断（等待医生确认）' : 'Awaiting diagnosis confirmation')
        : (zh ? '正在起草临床诊断' : 'Drafting clinical diagnosis'),
      sectionHint: '诊断',
    }
  }
  if (toolName.includes('prescription') || toolName.includes('medication')) {
    return {
      phase: toolName.includes('issue') || toolName.includes('confirm') ? 'approval' : 'draft',
      headline: toolName.includes('issue') || toolName.includes('confirm')
        ? (zh ? '准备签发处方/用药结论（等待医生确认）' : 'Awaiting prescription approval')
        : (zh ? '正在起草用药与处方方案' : 'Drafting prescription'),
      sectionHint: '处方',
    }
  }
  if (toolName.includes('laboratory') || toolName.includes('imaging') || toolName.includes('pathology') || toolName.includes('examination')) {
    return {
      phase: toolName.includes('read') || toolName.includes('get') ? 'perceive' : 'draft',
      headline: toolName.includes('read') || toolName.includes('get')
        ? (zh ? '正在核对检验检查报告' : 'Reviewing lab & imaging reports')
        : (zh ? '正在起草检验检查申请' : 'Drafting investigation request'),
      sectionHint: '检验检查',
      scanning: toolName.includes('read') || toolName.includes('get'),
    }
  }
  if (toolName.includes('audit') || toolName.includes('preview') || toolName.includes('quality')) {
    return { phase: 'verify', headline: zh ? '正在执行临床安全与完诊质控核验' : 'Running clinical safety audit', scanning: true }
  }
  if (toolName === 'codemode' || toolName === 'tool_search' || toolName === 'read_clinical_playbook' || toolName === 'list_agent_capabilities') {
    return { phase: 'compute', headline: zh ? '正在沙箱并行检索与编排临床操作' : 'Running parallel HIS orchestration' }
  }
  return { phase: 'perceive', headline: zh ? '正在读取当前病例临床资料' : 'Reading visible clinical case', scanning: true }
}

interface PendingBranchEdit {
  sourceSessionId: string
  sourceMessageId: string
  atEntryId: number | null
  turnIndex: number
  previousDraft: string
  customInstructions: string | null
  autoCompact: boolean
}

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
  const messages = getWorkspaceMessages(locale)
  const queryClient = useQueryClient()
  const activeEncounter = useActiveEncounterStore()
  const llmSettings = useLlmSettings()
  const assistantUx = useAssistantUxPreferences()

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

  const sessionsQueryKey = useMemo(
    () => ['agent-sessions', scopeKey] as const,
    [scopeKey],
  )

  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null)
  const [composingNewSession, setComposingNewSession] = useState(false)
  const [draftCustomInstructions, setDraftCustomInstructions] = useState<string | null>(null)
  const [draftAutoCompact, setDraftAutoCompact] = useState(true)
  // Outpatient clinical drawer defaults to fast text/tool mode (zero GenUI prompt/tool overhead)
  const [draftPresentationEnabled, setDraftPresentationEnabled] = useState(false)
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
  const navigate = useNavigate()
  const [pendingBranchEdit, setPendingBranchEdit] = useState<PendingBranchEdit | null>(null)
  const [liveDetail, setLiveDetail] = useState<AgentSessionDetail | null>(null)
  const [composerText, setComposerText] = useState('')
  const [quotedText, setQuotedText] = useState<string | null>(null)
  const [attachedEntities, setAttachedEntities] = useState<ClinicalEntityMention[]>([])
  const [selectedPassage, setSelectedPassage] = useState<string | null>(null)
  const [actionError, setActionError] = useState<{ code: string; message: string } | null>(null)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)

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
  const [minimapOpen, setMinimapOpen] = useState(false)
  const [hasAgentUiEdits, setHasAgentUiEdits] = useState(false)

  const dragStartRef = useRef<{ x: number; width: number } | null>(null)
  const sidebarRef = useRef<HTMLElement | null>(null)
  const scrollerViewportRef = useRef<HTMLDivElement | null>(null)
  const scrollerContentRef = useRef<HTMLDivElement | null>(null)
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const prevRunningRef = useRef(false)
  const prevApprovalIdsRef = useRef<Set<string>>(new Set())
  const [recentSentUserId, setRecentSentUserId] = useState<string | null>(null)
  const handledUiBridgeIdsRef = useRef(new Set<string>())
  const lastMutationVersionRef = useRef<{ sessionId: string | null; version: number }>({
    sessionId: null,
    version: 0,
  })
  const onRunningChangeRef = useRef(onRunningChange)
  onRunningChangeRef.current = onRunningChange

  const focusComposer = useCallback(() => {
    window.requestAnimationFrame(() => composerTextareaRef.current?.focus())
  }, [])

  // Reset active session state cleanly whenever Workspace / Epoch / Role / Encounter changes.
  useEffect(() => {
    setSelectedSessionId(null)
    setComposingNewSession(false)
    setDraftCustomInstructions(null)
    setDraftAutoCompact(true)
    setDraftPresentationEnabled(false)
    setActiveArtifact(null)
    setFocusedArtifact(null)
    setPendingBranchEdit(null)
    setLiveDetail(null)
    setActionError(null)
    setStatusNotice(null)
    setContextOpen(false)
    setInspectCallId(null)
    setSideChatOpen(false)
    setSideChatQuote(null)
    setSideChatQuestion(null)
    setQuotedText(null)
    setAttachedEntities([])
    setSelectedPassage(null)
  }, [scopeKey])

  // Close overlays automatically if sidebar collapses.
  useEffect(() => {
    if (!open) {
      if (contextOpen) setContextOpen(false)
      if (sideChatOpen) setSideChatOpen(false)
      if (activeArtifact !== null) setActiveArtifact(null)
    }
  }, [open, contextOpen, sideChatOpen, activeArtifact])

  const sessionsQuery = useQuery({
    queryKey: sessionsQueryKey,
    queryFn: ({ signal }) => listAgentSessions(activeEncounter.encounterId, signal),
    enabled: open || selectedSessionId !== null,
  })

  const catalogQuery = useQuery({
    queryKey: ['llm-provider-catalog'],
    queryFn: ({ signal }) => getLlmProviderCatalog({ signal }),
    enabled: open,
    staleTime: 30_000,
    retry: false,
  })

  const refreshCatalog = useCallback(() => {
    void getLlmProviderCatalog({ refresh: true })
      .then((fresh) => {
        queryClient.setQueryData(['llm-provider-catalog'], fresh)
      })
      .catch(() => {
        // Keep last known catalog snapshot on transient refresh failure.
      })
  }, [queryClient])

  const sessions = sessionsQuery.data?.sessions ?? []

  // Automatically pick the most recent session for the current scope unless user explicitly started a fresh draft.
  useEffect(() => {
    if (sessions.length === 0) {
      if (selectedSessionId !== null && !sessionsQuery.isFetching) {
        setSelectedSessionId(null)
        setLiveDetail(null)
      }
      return
    }
    if (composingNewSession) return
    if (selectedSessionId === null || !sessions.some(item => item.sessionId === selectedSessionId)) {
      setSelectedSessionId(sessions[0]!.sessionId)
    }
  }, [composingNewSession, selectedSessionId, sessions, sessionsQuery.isFetching])

  const detailQuery = useQuery({
    queryKey: ['agent-session-detail', selectedSessionId],
    queryFn: ({ signal }) => getAgentSession(selectedSessionId!, signal),
    enabled: selectedSessionId !== null,
  })

  const clinicalEntitiesQuery = useQuery({
    queryKey: [
      'agent-clinical-entities',
      selectedSessionId ?? '__draft__',
      activeEncounter.encounterId ?? '__none__',
      activeEncounter.caseId ?? '__none__',
    ],
    queryFn: ({ signal }) => selectedSessionId !== null
      ? listClinicalEntities(selectedSessionId, signal)
      : listScopeClinicalEntities({
          encounterId: activeEncounter.encounterId,
          caseId: activeEncounter.caseId,
        }, signal),
    enabled: open && (selectedSessionId !== null || activeEncounter.caseId !== null),
    staleTime: 15_000,
    retry: false,
  })

  const activeDetail = liveDetail?.session.sessionId === selectedSessionId
    ? liveDetail
    : (detailQuery.data ?? null)

  // Keep SSE subscription active for the selected session so refresh/collapse/rejoin stays live.
  useEffect(() => {
    if (selectedSessionId === null) return
    const unsubscribe = subscribeAgentSessionEvents(selectedSessionId, {
      onSnapshot: (snapshot) => {
        setLiveDetail(snapshot)
        queryClient.setQueryData(['agent-session-detail', selectedSessionId], snapshot)
        queryClient.setQueryData(
          sessionsQueryKey,
          (previous: { sessions: AgentSessionSummary[] } | undefined) => {
            if (previous === undefined) return previous
            const exists = previous.sessions.some(item => item.sessionId === snapshot.session.sessionId)
            const nextList = exists
              ? previous.sessions.map(item =>
                  item.sessionId === snapshot.session.sessionId ? snapshot.session : item,
                )
              : [snapshot.session, ...previous.sessions]
            return { sessions: nextList }
          },
        )
      },
    })
    return unsubscribe
  }, [queryClient, selectedSessionId, sessionsQueryKey])

  const isRunning = activeDetail?.session.status === 'running'
  useEffect(() => {
    onRunningChangeRef.current?.(isRunning)
  }, [isRunning])

  const pendingApprovals = activeDetail?.pendingApprovals ?? []
  const pendingUiRequests = activeDetail?.pendingUiRequests ?? []
  const devReflections = activeDetail?.devReflections ?? []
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
        predicate: (query) => {
          const head = query.queryKey[0]
          return typeof head !== 'string' || !head.startsWith('agent-session')
        },
      })
    }
  }, [activeMutationVersion, queryClient, selectedSessionId])

  // Execute parked frontend UI-SDK Park Bridge requests live in the open browser window
  useEffect(() => {
    if (selectedSessionId === null || pendingUiRequests.length === 0) return
    for (const req of pendingUiRequests) {
      if (handledUiBridgeIdsRef.current.has(req.requestId)) continue
      handledUiBridgeIdsRef.current.add(req.requestId)
      const targetSessionId = selectedSessionId
      void executeBrowserUiBridgeRequest(req)
        .then(async (result) => {
          if (result.ok && (req.action === 'stage' || req.action === 'act')) {
            setHasAgentUiEdits(true)
          } else if (result.ok && req.action === 'undoAgent') {
            setHasAgentUiEdits(false)
          }
          await submitAgentUiBridgeResult(targetSessionId, req.requestId, result)
        })
        .catch(() => {
          // Ignore transient network errors; server park deadline handles fallback cleanly.
        })
    }
  }, [pendingUiRequests, selectedSessionId])

  const resolveApprovalMutation = useMutation({
    mutationFn: ({ approvalId, approved }: { approvalId: string; approved: boolean }) =>
      resolveAgentApproval(selectedSessionId!, approvalId, { approved }),
    onSuccess: (updated, variables) => {
      setActionError(null)
      setLiveDetail(updated)
      queryClient.setQueryData(['agent-session-detail', updated.session.sessionId], updated)
      flashNotice(
        variables.approved
          ? (zh ? '已确认执行高危临床操作，工作台将自动刷新。' : 'Approved action; workspace will refresh.')
          : (zh ? '已拒绝该高危操作。' : 'Action rejected.'),
      )
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const resolveDevReflectionMutation = useMutation({
    mutationFn: ({ reflectionId, action }: { reflectionId: string; action: 'save' | 'dismiss' }) =>
      resolveAgentDevReflection(selectedSessionId!, reflectionId, { action }),
    onSuccess: (res, variables) => {
      setActionError(null)
      setLiveDetail(res.detail)
      queryClient.setQueryData(['agent-session-detail', res.detail.session.sessionId], res.detail)
      if (variables.action === 'save' && res.savedPath) {
        flashNotice(zh ? `已记录开发反思至 ${res.savedPath}` : `Saved dev reflection to ${res.savedPath}`)
      }
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const refreshSessions = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: sessionsQueryKey })
  }, [queryClient, sessionsQueryKey])

  const flashNotice = useCallback((text: string) => {
    setStatusNotice(text)
    window.setTimeout(() => {
      setStatusNotice(current => (current === text ? null : current))
    }, 3_200)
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

  const upsertSessionSummary = useCallback((summary: AgentSessionSummary) => {
    queryClient.setQueryData(
      sessionsQueryKey,
      (previous: { sessions: AgentSessionSummary[] } | undefined) => {
        const list = previous?.sessions ?? []
        const exists = list.some(item => item.sessionId === summary.sessionId)
        return {
          sessions: exists
            ? list.map(item => (item.sessionId === summary.sessionId ? summary : item))
            : [summary, ...list],
        }
      },
    )
  }, [queryClient, sessionsQueryKey])

  const startNewDraftSession = useCallback(() => {
    setComposingNewSession(true)
    setSelectedSessionId(null)
    setLiveDetail(null)
    setPendingBranchEdit(null)
    setDraftCustomInstructions(null)
    setDraftAutoCompact(true)
    setDraftPresentationEnabled(false)
    setActiveArtifact(null)
    setFocusedArtifact(null)
    setQuotedText(null)
    setAttachedEntities([])
    setSelectedPassage(null)
    setActionError(null)
    setStatusNotice(null)
    setContextOpen(false)
    focusComposer()
  }, [focusComposer])

  const selectExistingSession = useCallback((sessionId: string) => {
    setComposingNewSession(false)
    setSelectedSessionId(sessionId)
    setPendingBranchEdit(null)
    setActiveArtifact(null)
    setFocusedArtifact(null)
    setQuotedText(null)
    setAttachedEntities([])
    setSelectedPassage(null)
    setActionError(null)
    setStatusNotice(null)
  }, [])

  const sendMutation = useMutation({
    mutationFn: async ({
      content,
      whenBusy,
      branchEdit,
    }: {
      content: string
      whenBusy: ComposerSendMode
      branchEdit: PendingBranchEdit | null
    }) => {
      let targetSessionId = selectedSessionId
      let createdFreshSessionId: string | null = null

      if (branchEdit !== null) {
        if (branchEdit.atEntryId !== null) {
          const forked = await forkAgentSession(branchEdit.sourceSessionId, {
            atEntryId: branchEdit.atEntryId,
          })
          targetSessionId = forked.session.sessionId
          createdFreshSessionId = forked.session.sessionId
        } else {
          const created = await createAgentSession({
            encounterId: activeEncounter.encounterId,
            caseId: activeEncounter.caseId,
            patientId: activeEncounter.patientId,
            ...(branchEdit.customInstructions ? { customInstructions: branchEdit.customInstructions } : {}),
            autoCompact: branchEdit.autoCompact,
            presentationEnabled: activeDetail?.session.presentationEnabled ?? draftPresentationEnabled,
          })
          targetSessionId = created.session.sessionId
          createdFreshSessionId = created.session.sessionId
        }
      } else if (targetSessionId === null) {
        const created = await createAgentSession({
          encounterId: activeEncounter.encounterId,
          caseId: activeEncounter.caseId,
          patientId: activeEncounter.patientId,
          ...(draftCustomInstructions ? { customInstructions: draftCustomInstructions } : {}),
          autoCompact: draftAutoCompact,
          presentationEnabled: draftPresentationEnabled,
        })
        targetSessionId = created.session.sessionId
        createdFreshSessionId = created.session.sessionId
      }

      try {
        return await sendAgentMessage(targetSessionId, {
          content,
          whenBusy,
          ...(focusedArtifact !== null ? { focusedArtifact } : {}),
        })
      } catch (error) {
        // Avoid leaving behind ghost empty/unused sessions if the first send fails immediately.
        if (createdFreshSessionId !== null) {
          await deleteAgentSession(createdFreshSessionId).catch(() => undefined)
        }
        throw error
      }
    },
    onSuccess: (updated) => {
      setActionError(null)
      setComposingNewSession(false)
      setPendingBranchEdit(null)
      setDraftCustomInstructions(null)
      setDraftAutoCompact(true)
      upsertSessionSummary(updated.session)
      setSelectedSessionId(updated.session.sessionId)
      setLiveDetail(updated)
      queryClient.setQueryData(['agent-session-detail', updated.session.sessionId], updated)
      refreshSessions()
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const recallQueueMutation = useMutation({
    mutationFn: (submissionId: number) => recallQueuedAgentInput(selectedSessionId!, submissionId),
    onSuccess: ({ content, detail }) => {
      setActionError(null)
      setLiveDetail(detail)
      queryClient.setQueryData(['agent-session-detail', detail.session.sessionId], detail)
      if (content.trim().length > 0) {
        setComposerText(prev => (prev.trim().length > 0 ? `${content}\n${prev}` : content))
        focusComposer()
      }
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const stopMutation = useMutation({
    mutationFn: () => stopAgentSession(selectedSessionId!),
    onSuccess: (updated) => {
      setLiveDetail(updated)
      queryClient.setQueryData(['agent-session-detail', updated.session.sessionId], updated)
      refreshSessions()
    },
    onError: (error) => setActionError(mapError(error)),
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
    useAgentPresenceStore.getState().clearPresence()
  }, [])

  const retryMutation = useMutation({
    mutationFn: () => retryLatestAgentMessage(selectedSessionId!),
    onSuccess: (updated) => {
      setActionError(null)
      setLiveDetail(updated)
      queryClient.setQueryData(['agent-session-detail', updated.session.sessionId], updated)
      refreshSessions()
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const updateSettingsMutation = useMutation({
    mutationFn: ({
      sessionId,
      customInstructions,
      autoCompact,
      presentationEnabled,
    }: {
      sessionId: string
      customInstructions?: string | null
      autoCompact?: boolean
      presentationEnabled?: boolean
    }) => updateAgentSession(sessionId, {
      ...(customInstructions === undefined ? {} : { customInstructions }),
      ...(autoCompact === undefined ? {} : { autoCompact }),
      ...(presentationEnabled === undefined ? {} : { presentationEnabled }),
    }),
    onSuccess: ({ session: updated }) => {
      setActionError(null)
      upsertSessionSummary(updated)
      setLiveDetail(current =>
        current !== null && current.session.sessionId === updated.sessionId
          ? { ...current, session: updated }
          : current,
      )
      queryClient.setQueryData(
        ['agent-session-detail', updated.sessionId],
        (current: AgentSessionDetail | undefined) =>
          current === undefined ? current : { ...current, session: updated },
      )
      flashNotice(zh ? '已保存会话配置。' : 'Session settings saved.')
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const compactMutation = useMutation({
    mutationFn: () => compactAgentSession(selectedSessionId!, {}),
    onSuccess: (updated) => {
      setActionError(null)
      setLiveDetail(updated)
      queryClient.setQueryData(['agent-session-detail', updated.session.sessionId], updated)
      void queryClient.invalidateQueries({ queryKey: ['agent-session-context', updated.session.sessionId] })
      flashNotice(zh ? '上下文压缩完成。' : 'Context compacted.')
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const resetMutation = useMutation({
    mutationFn: () => resetAgentSession(selectedSessionId!, {}),
    onSuccess: (updated) => {
      setActionError(null)
      setLiveDetail(updated)
      queryClient.setQueryData(['agent-session-detail', updated.session.sessionId], updated)
      void queryClient.invalidateQueries({ queryKey: ['agent-session-context', updated.session.sessionId] })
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
      upsertSessionSummary(renamed)
      setLiveDetail(current =>
        current !== null && current.session.sessionId === renamed.sessionId
          ? { ...current, session: renamed }
          : current,
      )
      refreshSessions()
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
      upsertSessionSummary(forked.session)
      setSelectedSessionId(forked.session.sessionId)
      setLiveDetail(forked)
      queryClient.setQueryData(['agent-session-detail', forked.session.sessionId], forked)
      refreshSessions()
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const deleteMutation = useMutation({
    mutationFn: (sessionId: string) => deleteAgentSession(sessionId),
    onSuccess: (_data, deletedId) => {
      setActionError(null)
      if (selectedSessionId === deletedId) {
        setComposingNewSession(false)
        setSelectedSessionId(null)
        setLiveDetail(null)
        setPendingBranchEdit(null)
        setContextOpen(false)
        setSideChatOpen(false)
      }
      refreshSessions()
    },
    onError: (error) => setActionError(mapError(error)),
  })

  const composeOutgoingMessage = useCallback((rawText: string): string => {
    const sections: string[] = []
    if (attachedEntities.length > 0) {
      sections.push(
        attachedEntities
          .map(entity => `[临床引用: ${entity.label}]\n${entity.detailText}`)
          .join('\n\n'),
      )
    }
    if (quotedText !== null && quotedText.trim().length > 0) {
      const quotedLines = quotedText
        .trim()
        .split('\n')
        .map(line => `> ${line}`)
        .join('\n')
      sections.push(quotedLines)
    }
    const trimmed = rawText.trim()
    if (trimmed.length > 0) {
      sections.push(trimmed)
    }
    return sections.join('\n\n').trim()
  }, [attachedEntities, quotedText])

  const sendPrompt = useCallback((text: string, mode: ComposerSendMode = 'reject') => {
    const trimmed = text.trim()
    if (trimmed.length === 0 || sendMutation.isPending) return
    if (isRunning && mode === 'reject') return
    const activeBranchEdit = pendingBranchEdit
    setComposerText('')
    setQuotedText(null)
    setAttachedEntities([])
    setSelectedPassage(null)
    sendMutation.mutate({ content: trimmed, whenBusy: mode, branchEdit: activeBranchEdit })
  }, [isRunning, pendingBranchEdit, sendMutation])

  const handleSend = useCallback((mode?: ComposerSendMode) => {
    const composed = composeOutgoingMessage(composerText)
    if (composed.length === 0) return
    sendPrompt(composed, mode ?? (isRunning ? 'followUp' : 'reject'))
  }, [composeOutgoingMessage, composerText, isRunning, sendPrompt])

  const handleEditAndBranch = useCallback((userMessage: AgentSessionMessage) => {
    if (selectedSessionId === null) return
    const promptText = extractMessagePlainText(userMessage)
    const rawMessages = activeDetail?.messages ?? []
    const idx = rawMessages.findIndex(item => item.id === userMessage.id)
    let prevEntryId: number | null = null
    let turnIndex = 0
    for (let i = 0; i <= idx; i += 1) {
      if (rawMessages[i]?.role === 'user') turnIndex += 1
    }
    for (let i = idx - 1; i >= 0; i -= 1) {
      const candidate = rawMessages[i]?.entryId
      if (candidate !== null && candidate !== undefined) {
        prevEntryId = candidate
        break
      }
    }
    setPendingBranchEdit({
      sourceSessionId: selectedSessionId,
      sourceMessageId: userMessage.id,
      atEntryId: prevEntryId,
      turnIndex: Math.max(1, turnIndex),
      previousDraft: pendingBranchEdit ? pendingBranchEdit.previousDraft : composerText,
      customInstructions: activeDetail?.session.customInstructions ?? null,
      autoCompact: activeDetail?.session.autoCompact ?? true,
    })
    setComposerText(promptText)
    setActionError(null)
    focusComposer()
  }, [activeDetail?.messages, activeDetail?.session.autoCompact, activeDetail?.session.customInstructions, composerText, focusComposer, pendingBranchEdit, selectedSessionId])

  const handleCancelBranchEdit = useCallback(() => {
    if (pendingBranchEdit === null) return
    setComposerText(pendingBranchEdit.previousDraft)
    setPendingBranchEdit(null)
    focusComposer()
  }, [focusComposer, pendingBranchEdit])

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
  }, [])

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

  const displayedError = actionError ?? activeDetail?.session.lastError ?? null
  const showSettingsLink = displayedError !== null && PROVIDER_CONFIG_ERROR_CODES.has(displayedError.code)
  const groupedMessages = useMemo(
    () => groupConversationMessages(activeDetail?.messages ?? []),
    [activeDetail?.messages],
  )
  const userTurns = useMemo(
    () => groupedMessages
      .filter(msg => msg.role === 'user')
      .map((msg, index) => ({
        id: msg.id,
        index: index + 1,
        preview: extractMessagePlainText(msg).replace(/\s+/g, ' ').slice(0, 64),
      })),
    [groupedMessages],
  )
  const latestAssistantId = useMemo(() => {
    for (let i = groupedMessages.length - 1; i >= 0; i -= 1) {
      if (groupedMessages[i]?.role === 'assistant') return groupedMessages[i]!.id
    }
    return null
  }, [groupedMessages])

  const autoCompactEnabled = selectedSessionId !== null
    ? (activeDetail?.session.autoCompact ?? true)
    : draftAutoCompact
  const effectiveCustomInstructions = selectedSessionId !== null
    ? (activeDetail?.session.customInstructions ?? null)
    : draftCustomInstructions
  const hasMessages = (activeDetail?.messages.length ?? 0) > 0
  const queuedInputs = activeDetail?.queuedInputs ?? []
  const retryState = activeDetail?.retryState ?? null
  const compactionActive = Boolean(activeDetail?.compactionState?.active)
  const clinicalEntities = clinicalEntitiesQuery.data?.entities ?? []

  useCompositorSmoothFollow({
    viewportRef: scrollerViewportRef,
    contentRef: scrollerContentRef,
    streaming: isRunning,
    enabled: assistantUx.smoothFollow,
  })

  // Trigger optional subtle local Web Audio chimes on turn completion / approval wait / error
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

  const jumpToTurnAnchor = useCallback((turnId: string) => {
    const target = sidebarRef.current?.querySelector<HTMLElement>(`[data-turn-anchor="${turnId}"]`)
    if (!target) return
    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
    target.classList.remove('cm-turn-landed')
    void target.offsetWidth
    target.classList.add('cm-turn-landed')
    window.setTimeout(() => target.classList.remove('cm-turn-landed'), 1_500)
  }, [])

  // Track latest user message id briefly so sent-message enter animation plays only once
  const prevUserCountRef = useRef(0)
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

  const effectivePresentationEnabled = activeDetail?.session.presentationEnabled ?? draftPresentationEnabled

  const handleOpenArtifact = useCallback((target: { artifactId: string; versionId: string; title: string }) => {
    setActiveArtifact(target)
    setFocusedArtifact(target)
  }, [])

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

  const lastSyncedArtifactCallIdRef = useRef<string | null>(null)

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
            const target = {
              artifactId: blk.artifactId,
              versionId: blk.versionId,
              title: blk.title,
            }
            setActiveArtifact(current => (current?.artifactId === blk.artifactId ? target : current))
            setFocusedArtifact(current => (current?.artifactId === blk.artifactId ? target : current))
            void queryClient.invalidateQueries({ queryKey: ['artifact-detail', blk.artifactId] })
            void queryClient.invalidateQueries({ queryKey: ['artifact-versions', blk.artifactId] })
            void queryClient.invalidateQueries({ queryKey: ['artifacts'] })
          }
          return
        }
      }
    }
  }, [effectivePresentationEnabled, groupedMessages, queryClient])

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
      <ContextInspectorOverlay
        autoCompact={autoCompactEnabled}
        compactPending={compactMutation.isPending}
        initialSelectedCallId={inspectCallId}
        latestContextCall={activeDetail?.latestContextCall ?? null}
        onClose={() => setContextOpen(false)}
        onCompact={() => {
          if (selectedSessionId !== null && hasMessages && !isRunning) {
            compactMutation.mutate()
          } else {
            flashNotice(zh ? '当前会话尚无对话内容或正在生成，暂不可压缩。' : 'No completed turns to compact yet.')
          }
        }}
        onReset={() => {
          if (selectedSessionId !== null && hasMessages && !isRunning) {
            resetMutation.mutate()
          } else {
            flashNotice(zh ? '当前会话尚无对话内容或正在生成，暂无需重置。' : 'No active turns to reset yet.')
          }
        }}
        onToggleAutoCompact={(enabled) => {
          if (selectedSessionId !== null) {
            updateSettingsMutation.mutate({ sessionId: selectedSessionId, autoCompact: enabled })
          } else {
            setDraftAutoCompact(enabled)
          }
        }}
        open={contextOpen}
        resetPending={resetMutation.isPending}
        sessionId={selectedSessionId}
        sessionTitle={activeDetail?.session.title}
        sidebarWidth={effectiveWidth}
        zh={zh}
      />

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
            {userTurns.length >= 2 ? (
              <Popover onOpenChange={setMinimapOpen} open={minimapOpen}>
                <PopoverTrigger
                  render={(
                    <Button
                      aria-label={zh ? '轮次快速跳转目录' : 'Turn navigation minimap'}
                      data-testid="assistant-minimap-trigger"
                      size="icon-sm"
                      title={zh ? '轮次目录' : 'Turn outline'}
                      type="button"
                      variant="ghost"
                    />
                  )}
                >
                  <ListTreeIcon aria-hidden="true" className="size-4" />
                </PopoverTrigger>
                <PopoverContent align="end" className="w-72 p-2" data-testid="assistant-minimap-popover">
                  <PopoverTitle className="mb-1.5 px-1.5 text-xs font-semibold">
                    {zh ? `对话轮次导航（${userTurns.length}）` : `Turns (${userTurns.length})`}
                  </PopoverTitle>
                  <div className="cm-assistant-scroll flex max-h-60 flex-col gap-0.5 overflow-y-auto">
                    {userTurns.map(turn => (
                      <Button
                        aria-label={zh ? `跳转到第 ${turn.index} 轮：${turn.preview}` : `Jump to turn ${turn.index}: ${turn.preview}`}
                        className="h-auto w-full justify-start gap-2 px-2 py-1.5 text-left text-xs font-normal"
                        data-testid={`assistant-minimap-turn-${turn.index}`}
                        key={turn.id}
                        onClick={() => {
                          const target = sidebarRef.current?.querySelector(`[data-turn-anchor="${turn.id}"]`)
                          if (target && typeof target.scrollIntoView === 'function') {
                            target.scrollIntoView({ behavior: 'smooth', block: 'start' })
                          }
                          setMinimapOpen(false)
                        }}
                        size="xs"
                        type="button"
                        variant="ghost"
                      >
                        <span className="shrink-0 font-mono text-[0.6875rem] text-muted-foreground tabular-nums">
                          {turn.index}.
                        </span>
                        <span className="truncate text-foreground">{turn.preview}</span>
                      </Button>
                    ))}
                  </div>
                </PopoverContent>
              </Popover>
            ) : null}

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
                  if (input.customInstructions !== undefined) {
                    setDraftCustomInstructions(input.customInstructions)
                  }
                  if (input.autoCompact !== undefined) {
                    setDraftAutoCompact(input.autoCompact)
                  }
                  if (input.presentationEnabled !== undefined) {
                    setDraftPresentationEnabled(input.presentationEnabled)
                  }
                  flashNotice(zh ? '已保存新会话默认配置，将在发送首条消息时生效。' : 'Saved for your next new conversation.')
                }
              }}
              openOverride={preferencesOpen}
              presentationEnabled={effectivePresentationEnabled}
              savePending={updateSettingsMutation.isPending}
              sessionId={selectedSessionId}
              zh={zh}
            />

            <AssistantHistoryMenu
              createPending={false}
              deletePending={deleteMutation.isPending}
              encounterId={activeEncounter.encounterId}
              exportPending={exportMutation.isPending}
              forkPending={forkMutation.isPending}
              onCreateSession={startNewDraftSession}
              onDeleteSession={sessionId => deleteMutation.mutate(sessionId)}
              onExportSession={sessionId => exportMutation.mutate(sessionId)}
              onForkSession={sessionId => forkMutation.mutate({ sourceSessionId: sessionId })}
              onRenameSession={(sessionId, title) => renameMutation.mutate({ sessionId, title })}
              onSelectSession={selectExistingSession}
              renamePending={renameMutation.isPending}
              selectedSessionId={selectedSessionId}
              sessions={sessions}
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

        {/* Continuous Claude Desktop-style conversation stream */}
        <div className="relative flex min-h-0 flex-1 flex-col">
          <AssistantTurnNav
            onJumpToTurn={jumpToTurnAnchor}
            turns={userTurns}
            zh={zh}
          />
          <MessageScrollerProvider autoScroll>
            <MessageScroller className="min-h-0 flex-1">
              <MessageScrollerViewport className="cm-assistant-scroll" ref={scrollerViewportRef}>
                <MessageScrollerContent className="gap-5 px-4 py-4" ref={scrollerContentRef}>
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
                              onClick={() => sendPrompt(zh ? item.zhPrompt : item.enPrompt)}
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
                                onAskFix={(prompt) => {
                                  setComposerText(prompt)
                                  focusComposer()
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
        </div>

        {/* Bottom Status Banners + Approval Cards + Selected-Text Quote Bar + Error Alert + Composer */}
        <div className="flex shrink-0 flex-col gap-2 border-t border-border/70 bg-card px-3 pt-2.5 pb-3">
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
            catalog={catalogQuery.data}
            catalogFetching={catalogQuery.isFetching}
            clinicalEntities={clinicalEntities}
            contextInspectorOpen={contextOpen}
            focusedArtifact={focusedArtifact}
            isRunning={isRunning}
            latestContextCall={activeDetail?.latestContextCall ?? null}
            onAttachEntity={(entity) => {
              setAttachedEntities(prev => (prev.some(item => item.id === entity.id) ? prev : [...prev, entity]))
            }}
            onCancelBranchEdit={handleCancelBranchEdit}
            onChange={setComposerText}
            onClearFocusedArtifact={() => setFocusedArtifact(null)}
            onClearQuote={() => setQuotedText(null)}
            onCompact={() => {
              if (selectedSessionId !== null && hasMessages && !isRunning) {
                compactMutation.mutate()
              } else {
                flashNotice(zh ? '当前会话尚无对话内容或正在生成，暂不可压缩。' : 'No completed turns to compact yet.')
              }
            }}
            onExport={() => {
              if (selectedSessionId !== null && hasMessages) {
                exportMutation.mutate(selectedSessionId)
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
            onRemoveEntity={entityId => setAttachedEntities(prev => prev.filter(item => item.id !== entityId))}
            onReset={() => {
              if (selectedSessionId !== null && hasMessages && !isRunning) {
                resetMutation.mutate()
              } else {
                flashNotice(zh ? '当前会话尚无对话内容或正在生成，暂无需重置。' : 'No active turns to reset yet.')
              }
            }}
            onSend={handleSend}
            onStop={() => stopMutation.mutate()}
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
            zh={zh}
          />
        </div>

        {activeArtifact !== null ? (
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
        ) : null}
      </aside>
    </>
  )
}
