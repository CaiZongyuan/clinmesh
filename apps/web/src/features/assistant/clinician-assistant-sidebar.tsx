import type { AgentActivityEventCategory } from '@clinmesh/contracts/agent-capabilities'
import type {
  AgentUiBridgeRequest,
  AmbientFieldProvenance,
  AmbientSuggestedAction,
  ClinicalSuggestionItem,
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
import { Tabs, TabsList, TabsTrigger } from '@clinmesh/ui/components/tabs'
import { useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  BotIcon,
  CircleAlertIcon,
  GitForkIcon,
  LoaderCircleIcon,
  Maximize2Icon,
  MessageSquareIcon,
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
import {
  AGENT_PRESENCE_SCAN_DURATION_MS,
  useAgentPresenceStore,
  type AgentPresenceRect,
} from '../../shell/agent-presence-store.ts'
import {
  readCachedDoctorCaseDetail,
  resolveConsultationAmbientEnabled,
  useConsultationAmbientStore,
} from '../../shell/consultation-ambient-store.ts'
import { useClinicalSuggestionsBridgeStore } from '../../shell/clinical-suggestions-bridge.ts'
import { useInpatientCopilotBridgeStore } from '../../shell/inpatient-copilot-bridge.ts'
import { useLlmSettings } from '../../shell/llm-settings-storage.ts'
import { SectionErrorBoundary } from '../../shell/runtime-error-boundary.tsx'
import { useSpaceNavigationStore } from '../../shell/space-navigation-store.ts'
import { useChatHandoffStore } from '../../shell/spaces/chat-handoff.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { isAgentSessionQueryKey } from './agent-query-keys.ts'
import {
  resolveAmbientFieldProvenance,
  resolveClinicalSuggestion,
  submitAgentUiBridgeResult,
} from './agent-sessions-api.ts'
import { ArtifactCard } from './artifact-card.tsx'
import { ArtifactPanel } from './artifact-panel.tsx'
import { AssistantCapabilitiesMenu } from './assistant-capabilities-menu.tsx'
import { AssistantComposer } from './assistant-composer.tsx'
import { AssistantHistoryMenu } from './assistant-history-menu.tsx'
import { AssistantPreferencesMenu } from './assistant-preferences-menu.tsx'
import { AssistantSideChat } from './assistant-side-chat.tsx'
import {
  AssistantSpecialtyDock,
  useAssistantSpecialtyContext,
} from './assistant-specialty-dock.tsx'
import {
  AssistantTurnNav,
  AssistantTurnView,
  ClinicianApprovalCard,
  DevReflectionCard,
  extractMessagePlainText,
  RetryCountdownBanner,
} from './assistant-turn-components.tsx'
import { ContextInspectorOverlay } from './context-inspector-overlay.tsx'
import {
  ClinicalSuggestionsPane,
  selectAutoAcceptableSuggestions,
  useUnifiedClinicalSuggestions,
} from './clinical-suggestions-pane.tsx'
import { useInpatientCopilotData } from './inpatient-copilot-data.ts'
import { InpatientSuggestionsPane, type InpatientAiBriefView } from './inpatient-suggestions-pane.tsx'
import {
  deriveInpatientRedlines,
  deriveInpatientSuggestions,
  INPATIENT_STARTER_PROMPTS,
} from './inpatient-suggestions-model.ts'
import { GenerativeWidgetCard } from './generative-widget.tsx'
import { OpenArtifactCard } from './open-artifact-card.tsx'
import { useClinicianChatController } from './use-clinician-chat-controller.ts'
import { useConsultationAmbientBridge } from './use-consultation-ambient-bridge.ts'
import './assistant-panel.css'

const WIDTH_STORAGE_KEY = 'clinmesh.assistant.sidebarWidth.v1'
const DEFAULT_SIDEBAR_WIDTH = 396
const MIN_SIDEBAR_WIDTH = 320
const MAX_SIDEBAR_WIDTH = 680
const EMPTY_CLINICAL_SUGGESTIONS: readonly ClinicalSuggestionItem[] = []
const EMPTY_AMBIENT_FIELD_PROVENANCE: Readonly<Record<string, AmbientFieldProvenance>> = {}
const EMPTY_INPATIENT_FLAG_MAP: Readonly<Record<string, boolean>> = {}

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

async function executeBrowserUiBridgeRequest(
  request: AgentUiBridgeRequest,
  isStale?: () => boolean,
): Promise<{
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
      presence.finishUiAction(AGENT_PRESENCE_SCAN_DURATION_MS)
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
      if (isStale?.()) {
        presence.finishUiAction(0)
        return { ok: false, error: '当前病例或工作区作用域已切换，已取消过期的表单预填操作。' }
      }
      const staged = await bridge.stage(changes, { protectHumanEdits: true })
      if (isStale?.()) {
        clearAgentDraftMarks()
        presence.finishUiAction(0)
        return { ok: false, error: '当前病例或工作区作用域已切换，已忽略过期表单预填结果。' }
      }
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
      if (isStale?.()) {
        presence.finishUiAction(0)
        return { ok: false, error: '当前病例或工作区作用域已切换，已取消过期的界面操作。' }
      }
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
  if (toolName === 'macro_clinical_document_patch_draft') {
    return {
      phase: 'draft',
      headline: zh ? '正在随问诊增量更新病历草稿' : 'Updating medical record draft from consultation',
      sectionHint: '病历记录',
    }
  }
  if (toolName === 'emit_clinical_suggestions') {
    return {
      phase: 'compute',
      headline: zh ? '正在整理下一步临床推荐动作' : 'Preparing clinical next-step suggestions',
    }
  }
  if (toolName === 'propose_clinical_suggestions') {
    return {
      phase: 'compute',
      headline: zh ? '正在整理病历/诊断/检查/处方智能建议卡片' : 'Preparing structured clinical suggestion cards',
    }
  }
  if (toolName === 'update_clinical_overview') {
    return {
      phase: 'compute',
      headline: zh ? '正在刷新患者总体情况实时总览' : 'Refreshing live patient clinical overview',
    }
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
      session.user.id,
      session.actor.workspaceId,
      session.actor.epoch,
      session.actor.actorId,
      session.actor.practitionerRoleId ?? session.actor.roleCode,
      activeEncounter.encounterId ?? '__none__',
      activeEncounter.caseId ?? '__none__',
    ].join('::'),
    [
      session.user.id,
      session.actor.workspaceId,
      session.actor.epoch,
      session.actor.actorId,
      session.actor.practitionerRoleId,
      session.actor.roleCode,
      activeEncounter.encounterId,
      activeEncounter.caseId,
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
  const handledUiBridgeIdsRef = useRef(new Set<string>())
  const scopeGenerationRef = useRef(0)
  const lastMutationVersionRef = useRef<{ sessionId: string | null; version: number }>({
    sessionId: null,
    version: 0,
  })
  const onRunningChangeRef = useRef(onRunningChange)
  onRunningChangeRef.current = onRunningChange

  const isOutpatientDoctor = session.actor.roleCode === 'outpatient-doctor'
  const isInpatientDoctor = session.actor.roleCode === 'inpatient-doctor'

  const specialtyContext = useAssistantSpecialtyContext({
    activeEncounter,
    fallbackStarters: isInpatientDoctor ? INPATIENT_STARTER_PROMPTS : STARTER_PROMPTS,
    open,
    session,
  })

  const ambientOverride = useConsultationAmbientStore(state => state.ambientOverride)
  const ambientPreferenceEnabled = session.actor.roleCode === 'outpatient-doctor'
    && resolveConsultationAmbientEnabled(ambientOverride, session.previewMode)

  const controller = useClinicianChatController({
    locale,
    session,
    listEncounterId: activeEncounter.encounterId,
    open,
    keepSessionListEnabled: ambientPreferenceEnabled
      && activeEncounter.targetKind !== 'inpatient'
      && activeEncounter.encounterId !== null,
    defaultPresentationEnabled: false,
    clinicalEntitiesMode: 'workbench',
    newSessionScope,
    autoSelectMode: 'scope-list',
    scopeResetKey: scopeKey,
    pollBackgroundRunningSessions: false,
    focusedArtifact,
    anchorContainerRef: sidebarRef,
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
      scopeGenerationRef.current += 1
      setActiveArtifact(null)
      setFocusedArtifact(null)
      setContextOpen(false)
      setInspectCallId(null)
      setSideChatOpen(false)
      setSideChatQuote(null)
      setSideChatQuestion(null)
      setHasAgentUiEdits(false)
      clearAgentDraftMarks()
      activeInpatientBriefScopeRef.current = null
      setInpatientBriefsByScope((prev) => {
        let changed = false
        const next: typeof prev = {}
        for (const [key, entry] of Object.entries(prev)) {
          if (entry.pending) {
            changed = true
            if (entry.content.length > 0) {
              next[key] = { ...entry, pending: false }
            }
          } else {
            next[key] = entry
          }
        }
        return changed ? next : prev
      })
    },
    onStartNewDraft: () => {
      setActiveArtifact(null)
      setFocusedArtifact(null)
      setContextOpen(false)
    },
    onSessionSelected: () => {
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
    applySessionDetailSnapshot,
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
    effectivePresentationEnabled,
    exportMutation,
    firstProseAnchored,
    flashNotice,
    focusComposer,
    forkMutation,
    groupedMessages,
    handleCancelBranchEdit,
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
    sessionsQuery,
    setAttachedEntities,
    setComposerText,
    setComposingNewSession,
    setQuotedText,
    setSelectedPassage,
    setSelectedSessionId,
    setStatusNotice,
    showSettingsLink,
    startNewDraftSession,
    statusNotice,
    stopMutation,
    updateSettingsMutation,
    userTurns,
  } = controller

  const [guidelineDrawerNonce, setGuidelineDrawerNonce] = useState(0)
  const setAmbientEnabled = useConsultationAmbientStore(state => state.setAmbientEnabled)
  const rightSidebarTabPref = useSpaceNavigationStore(state => state.rightSidebarTab)
  const setRightSidebarTabPref = useSpaceNavigationStore(state => state.setRightSidebarTab)
  const showSuggestionsTab = isOutpatientDoctor || isInpatientDoctor
  const activeOutpatientCaseId = activeEncounter.targetKind === 'outpatient' ? activeEncounter.caseId : null
  const ambientLocalSyncing = useConsultationAmbientStore(
    state => (activeOutpatientCaseId !== null ? Boolean(state.localSyncingByCaseId[activeOutpatientCaseId]) : false),
  )

  const inpatientActiveAdmissionId = useInpatientCopilotBridgeStore(state => state.activeAdmissionId)
  const { snapshot: inpatientSnapshot, wardOverview: inpatientWardOverview } = useInpatientCopilotData(
    session,
    isInpatientDoctor,
    inpatientActiveAdmissionId,
  )
  const inpatientScopeKey = inpatientSnapshot?.admissionId ?? '__ward__'
  const inpatientAdoptedMap = useInpatientCopilotBridgeStore(
    state => state.adoptedIdsByAdmission[inpatientScopeKey] ?? EMPTY_INPATIENT_FLAG_MAP,
  )
  const inpatientDismissedMap = useInpatientCopilotBridgeStore(
    state => state.dismissedIdsByAdmission[inpatientScopeKey] ?? EMPTY_INPATIENT_FLAG_MAP,
  )
  const inpatientPendingOpenRequest = useInpatientCopilotBridgeStore(state => state.pendingOpenRequest)
  const [inpatientBriefsByScope, setInpatientBriefsByScope] = useState<
    Record<
      string,
      {
        readonly baselineAssistantCount: number
        readonly content: string
        readonly errorText: string | null
        readonly generatedAt: string | null
        readonly kind: 'ward' | 'bedside'
        readonly observedRun: boolean
        readonly pending: boolean
        readonly prevSubmittedAt: number
        readonly sessionId: string | null
      }
    >
  >({})
  const activeInpatientBriefScopeRef = useRef<string | null>(null)
  const inpatientBriefActorScopeKey = `${session.actor.workspaceId}:${session.actor.epoch}:${session.actor.practitionerRoleId ?? session.actor.roleCode}`
  const prevInpatientBriefActorScopeRef = useRef(inpatientBriefActorScopeKey)

  useEffect(() => {
    if (prevInpatientBriefActorScopeRef.current === inpatientBriefActorScopeKey) return
    prevInpatientBriefActorScopeRef.current = inpatientBriefActorScopeKey
    activeInpatientBriefScopeRef.current = null
    setInpatientBriefsByScope({})
  }, [inpatientBriefActorScopeKey])

  const handleGenerateInpatientBrief = useCallback((prompt: string, kind: 'ward' | 'bedside') => {
    setRightSidebarTabPref('suggestions')
    if (sendMutation.isPending) return
    const baselineAssistantCount = (activeDetail?.messages ?? []).filter(m => m.role === 'assistant').length
    activeInpatientBriefScopeRef.current = inpatientScopeKey
    setInpatientBriefsByScope(prev => ({
      ...prev,
      [inpatientScopeKey]: {
        baselineAssistantCount,
        content: '',
        errorText: null,
        generatedAt: null,
        kind,
        observedRun: false,
        pending: true,
        prevSubmittedAt: sendMutation.submittedAt,
        sessionId: selectedSessionId,
      },
    }))
    sendDirect(prompt)
  }, [activeDetail?.messages, inpatientScopeKey, selectedSessionId, sendDirect, sendMutation.isPending, sendMutation.submittedAt, setRightSidebarTabPref])

  useEffect(() => {
    const scope = activeInpatientBriefScopeRef.current
    if (!scope) return
    const req = inpatientBriefsByScope[scope]
    if (!req || !req.pending) return

    const mutationStarted = sendMutation.isPending || sendMutation.submittedAt !== req.prevSubmittedAt
    const runningNow = isRunning || sendMutation.isPending
    const observedRun = req.observedRun || runningNow || mutationStarted

    const detailSessionId = activeDetail?.session.sessionId ?? null
    const resolvedSessionId = req.sessionId ?? (
      mutationStarted && !sendMutation.isPending
        ? (sendMutation.data?.session.sessionId ?? detailSessionId)
        : null
    )
    const canReadDetail = resolvedSessionId !== null && detailSessionId === resolvedSessionId

    const assistantMessages = canReadDetail
      ? (activeDetail?.messages ?? []).filter(m => m.role === 'assistant')
      : []
    const sliceStart = req.sessionId === null && resolvedSessionId !== null ? 0 : req.baselineAssistantCount
    const extracted = canReadDetail && assistantMessages.length > sliceStart
      ? assistantMessages
          .slice(sliceStart)
          .map(extractMessagePlainText)
          .filter(Boolean)
          .join('\n\n')
          .trim()
      : req.content
    const nextContent = extracted.length > 0 ? extracted : req.content
    const mutationFailed = sendMutation.isError && sendMutation.submittedAt !== req.prevSubmittedAt
    const waitingForSessionDetail = !mutationFailed && resolvedSessionId !== null && !canReadDetail
    const finished = mutationFailed || (!runningNow && observedRun && !waitingForSessionDetail)
    const nextErrorText = finished && nextContent.length === 0
      ? (displayedError?.message ?? (zh ? '暂未能生成查房简报，请检查 AI 配置或重试。' : 'Unable to generate rounding brief. Check AI settings or retry.'))
      : null

    if (
      observedRun === req.observedRun
      && nextContent === req.content
      && resolvedSessionId === req.sessionId
      && !finished
    ) {
      return
    }

    setInpatientBriefsByScope((prev) => {
      const current = prev[scope]
      if (!current || !current.pending) return prev
      return {
        ...prev,
        [scope]: {
          ...current,
          content: nextContent,
          errorText: nextErrorText,
          generatedAt: finished ? new Date().toISOString() : current.generatedAt,
          observedRun,
          pending: !finished,
          sessionId: resolvedSessionId,
        },
      }
    })
    if (finished) {
      activeInpatientBriefScopeRef.current = null
    }
  }, [
    activeDetail?.messages,
    activeDetail?.session.sessionId,
    displayedError?.message,
    inpatientBriefsByScope,
    isRunning,
    sendMutation.data?.session.sessionId,
    sendMutation.isError,
    sendMutation.isPending,
    sendMutation.submittedAt,
    zh,
  ])

  useEffect(() => {
    if (!isInpatientDoctor) return
    useInpatientCopilotBridgeStore.getState().syncScopeSignature(
      `${session.actor.workspaceId}:${session.actor.epoch}:${session.actor.practitionerRoleId}`,
    )
  }, [isInpatientDoctor, session.actor.epoch, session.actor.practitionerRoleId, session.actor.workspaceId])

  const {
    rows: unifiedSuggestionRows,
    pendingCount: outpatientPendingSuggestionCount,
    serverPendingCount,
    postReportNextActions,
    canAutoAccept,
    existingPrescriptionTrack,
    caseDetail: activeOutpatientCaseDetail,
    workflowStage: activeOutpatientWorkflowStage,
  } = useUnifiedClinicalSuggestions({
    activeCaseId: activeOutpatientCaseId,
    session,
    serverSuggestions: activeDetail?.clinicalSuggestions ?? EMPTY_CLINICAL_SUGGESTIONS,
    ambientFieldProvenance: activeDetail?.ambientState?.fieldProvenance ?? EMPTY_AMBIENT_FIELD_PROVENANCE,
    specialtyContext,
    zh,
  })

  const inpatientPendingSuggestionCount = useMemo(() => {
    if (!isInpatientDoctor) return 0
    const redlines = deriveInpatientRedlines(inpatientSnapshot, zh)
    const cards = deriveInpatientSuggestions({
      adoptedMap: inpatientAdoptedMap,
      dismissedMap: inpatientDismissedMap,
      snapshot: inpatientSnapshot,
      wardOverview: inpatientWardOverview,
      zh,
    })
    return redlines.length + cards.filter(c => c.status === 'pending').length
  }, [inpatientAdoptedMap, inpatientDismissedMap, inpatientSnapshot, inpatientWardOverview, isInpatientDoctor, zh])

  const pendingSuggestionCount = isInpatientDoctor
    ? inpatientPendingSuggestionCount
    : outpatientPendingSuggestionCount

  const effectiveRightTab: 'suggestions' | 'chat' = !showSuggestionsTab
    ? 'chat'
    : rightSidebarTabPref !== null
      ? rightSidebarTabPref
      : isInpatientDoctor
        ? (inpatientPendingSuggestionCount > 0 && !hasMessages ? 'suggestions' : 'chat')
        : (serverPendingCount > 0 && !hasMessages ? 'suggestions' : 'chat')

  useEffect(() => {
    if (!open || !isInpatientDoctor || inpatientPendingOpenRequest === null) return
    const req = inpatientPendingOpenRequest
    // Wait until the active encounter matches the target admission so the prompt runs in the patient's isolated session
    if (req.admissionId !== null && activeEncounter.encounterId !== req.admissionId) return
    useInpatientCopilotBridgeStore.getState().consumeOpenRequest(req.nonce)
    if (req.inPlaceBrief && req.prompt && req.prompt.trim().length > 0) {
      handleGenerateInpatientBrief(req.prompt, req.admissionId === null ? 'ward' : 'bedside')
      return
    }
    setRightSidebarTabPref(req.openTab)
    if (req.prompt && req.prompt.trim().length > 0) {
      sendDirect(req.prompt)
    }
  }, [activeEncounter.encounterId, handleGenerateInpatientBrief, inpatientPendingOpenRequest, isInpatientDoctor, open, sendDirect, setRightSidebarTabPref])

  useEffect(() => {
    useClinicalSuggestionsBridgeStore.getState().setHeaderStatus({
      pendingSuggestionCount: showSuggestionsTab ? pendingSuggestionCount : 0,
      pendingApprovalCount: pendingApprovals.length,
    })
  }, [pendingApprovals.length, pendingSuggestionCount, showSuggestionsTab])

  useEffect(() => () => {
    useClinicalSuggestionsBridgeStore.getState().setHeaderStatus({
      pendingSuggestionCount: 0,
      pendingApprovalCount: 0,
    })
  }, [])

  const handleServerResolveSuggestion = useCallback((
    suggestionId: string,
    action: 'accept' | 'undo' | 'dismiss' | 'restore',
  ) => {
    const caseId = activeOutpatientCaseId
    const targetSessionId = (caseId !== null
      ? useConsultationAmbientStore.getState().activeSessionIdByCaseId[caseId]
      : null) ?? selectedSessionId
    if (targetSessionId === null) return
    void resolveClinicalSuggestion(targetSessionId, suggestionId, { action })
      .then((res) => {
        applySessionDetailSnapshot(res.detail, { insertIfMissing: true, mergeNewer: true })
        if (caseId !== null) {
          useClinicalSuggestionsBridgeStore.getState().setOptimisticStatus(caseId, suggestionId, null)
        }
      })
      .catch(() => {
        // Keep optimistic UI state on transient failure; next snapshot aligns cleanly.
      })
  }, [activeOutpatientCaseId, applySessionDetailSnapshot, selectedSessionId])

  const pendingServerResolveQueue = useClinicalSuggestionsBridgeStore(s => s.pendingServerResolveQueue)
  useEffect(() => {
    if (pendingServerResolveQueue.length === 0) return
    const next = pendingServerResolveQueue[0]!
    useClinicalSuggestionsBridgeStore.getState().consumeServerResolve(next.nonce)
    handleServerResolveSuggestion(next.suggestionId, next.action)
  }, [handleServerResolveSuggestion, pendingServerResolveQueue])

  const pendingCenterRemovalQueue = useClinicalSuggestionsBridgeStore(s => s.pendingCenterRemovalQueue)
  useEffect(() => {
    if (pendingCenterRemovalQueue.length === 0 || activeOutpatientCaseId === null) return
    const next = pendingCenterRemovalQueue.find(event => event.caseId === activeOutpatientCaseId)
    if (next === undefined) return
    const bridge = useClinicalSuggestionsBridgeStore.getState()
    bridge.consumeCenterRemoval(next.nonce)
    const matchingRows = unifiedSuggestionRows.filter((row) => {
      const { item, reconciled } = row
      if (item.domain === 'record' || item.domain !== next.domain) return false
      if (item.catalogItemId !== next.catalogItemId) return false
      return reconciled.status === 'accepted'
        || reconciled.status === 'modified'
        || item.status === 'accepted'
        || item.autoApplied === true
    })
    if (matchingRows.length === 0) return
    bridge.markAutoAccepted(activeOutpatientCaseId, matchingRows.map(row => row.item.id))
    for (const row of matchingRows) {
      const { item } = row
      bridge.setUndoSnapshot(activeOutpatientCaseId, item.id, null)
      bridge.setReverted(activeOutpatientCaseId, item.id, true)
      bridge.setOptimisticStatus(activeOutpatientCaseId, item.id, 'pending')
      const isClientProjected = item.id.startsWith('ambient-prov:')
        || item.id.startsWith('cds:')
        || item.id.startsWith('post-report:')
        || item.id.startsWith('dx-lifecycle:')
      if (!isClientProjected) {
        handleServerResolveSuggestion(item.id, 'undo')
      }
    }
  }, [
    activeOutpatientCaseId,
    handleServerResolveSuggestion,
    pendingCenterRemovalQueue,
    unifiedSuggestionRows,
  ])

  useEffect(() => {
    if (!isOutpatientDoctor || !ambientPreferenceEnabled || !canAutoAccept || activeOutpatientCaseId === null) return
    const bridge = useClinicalSuggestionsBridgeStore.getState()
    const alreadyAutoAccepted = bridge.autoAcceptedIdsByCaseId[activeOutpatientCaseId]
    const targets = selectAutoAcceptableSuggestions(
      unifiedSuggestionRows,
      alreadyAutoAccepted,
      existingPrescriptionTrack,
    )
    if (targets.length === 0) return

    bridge.markAutoAccepted(activeOutpatientCaseId, targets.map(row => row.item.id))
    for (const row of targets) {
      const { item } = row
      bridge.setReverted(activeOutpatientCaseId, item.id, false)
      bridge.setOptimisticStatus(activeOutpatientCaseId, item.id, 'accepted')
      bridge.requestApplySuggestion(activeOutpatientCaseId, item, { silentToast: true, autoApply: true })
      const isClientProjected = item.id.startsWith('ambient-prov:')
        || item.id.startsWith('cds:')
        || item.id.startsWith('post-report:')
        || item.id.startsWith('dx-lifecycle:')
      if (!isClientProjected && (item.status !== 'accepted' || item.autoApplied === false)) {
        handleServerResolveSuggestion(item.id, 'accept')
      }
    }
  }, [
    activeOutpatientCaseId,
    ambientPreferenceEnabled,
    canAutoAccept,
    existingPrescriptionTrack,
    handleServerResolveSuggestion,
    showSuggestionsTab,
    unifiedSuggestionRows,
  ])

  const handleAskAssistantForSuggestions = useCallback(() => {
    sendDirect(
      zh
        ? '请先检查当前病例所处的门诊诊疗阶段（问诊记录病历 → 签署首版病历 → 录入初步诊断 → 开具检查 → 结合报告确证主诊断 → 更新并签署第二版病历 → 开具处方/评估收治住院 → 完诊）。严禁调用 `codemode`，请在 2 轮工具调用内完成：第 1 轮仅针对当前阶段并行调用 `macro_search_clinical_catalog` 获取真实目录 ID（处方优先本院药房 `hospitalMatches`、整包装数量；需要安全审计时同轮并行调用 `macro_safety_completion_audit`）；第 2 轮并行调用 `update_clinical_overview`（刷新顶部「患者总体情况」4 张子卡，严禁标注中西医，如实标明缺失信息与缺乏证据）与 `propose_clinical_suggestions` 推送当前阶段所需建议，不要越级提前推送后续阶段卡片（严禁编造体格检查，不直接发起高危正式签发）。'
        : 'Check the current outpatient workflow stage first. Never use `codemode` and finish within 2 parallel tool rounds: round 1 calls `macro_search_clinical_catalog` (and `macro_safety_completion_audit` if prescribing) for the current stage only; round 2 calls `update_clinical_overview` and `propose_clinical_suggestions` in parallel without jumping ahead or fabricating physical exam.',
    )
  }, [sendDirect, zh])

  const activeToolActivityLabel = useMemo(() => {
    if (!isRunning) return null
    const latestMessages = activeDetail?.messages ?? []
    for (let i = latestMessages.length - 1; i >= 0; i -= 1) {
      const msg = latestMessages[i]!
      if (msg.role !== 'assistant') continue
      for (let j = msg.blocks.length - 1; j >= 0; j -= 1) {
        const blk = msg.blocks[j]!
        if (blk.type === 'tool-call' && (blk.status === 'running' || blk.status === 'pending')) {
          switch (blk.name) {
            case 'macro_search_clinical_catalog':
              return zh ? '正在检索本院可开立诊疗目录…' : 'Searching hospital catalog…'
            case 'macro_safety_completion_audit':
              return zh ? '正在核验过敏史与临床安全红线…' : 'Auditing allergies & safety gates…'
            case 'update_clinical_overview':
              return zh ? '正在刷新患者总体情况总览…' : 'Refreshing patient overview…'
            case 'propose_clinical_suggestions':
              return zh ? '正在将临床建议写入中间草稿…' : 'Staging suggestions into center drafts…'
            case 'macro_clinical_document_patch_draft':
              return zh ? '正在增量整理病历草稿…' : 'Updating medical record draft…'
            case 'record_consultation_clues':
              return zh ? '正在提取专病关键临床线索…' : 'Extracting specialty clinical clues…'
            default: {
              const headline = describeToolPresence(blk.name, zh).headline.trim()
              return headline.endsWith('…') ? headline : `${headline}…`
            }
          }
        }
      }
      break
    }
    return null
  }, [activeDetail?.messages, isRunning, zh])

  const { ambientEnabled, ambientActive, activeMilestone } = useConsultationAmbientBridge({
    session,
    activeCaseId: activeEncounter.targetKind === 'inpatient' ? null : activeEncounter.caseId,
    activeDetail,
    selectedSessionId,
    sessions,
    sessionsLoaded: !sessionsQuery.isPending,
    onSessionReady: (detail) => {
      applySessionDetailSnapshot(detail, { insertIfMissing: true, mergeNewer: true })
      setComposingNewSession(false)
      setSelectedSessionId(detail.session.sessionId)
    },
    onAmbientNotice: (message) => flashNotice(message),
  })

  const handleAmbientAction = useCallback((action: AmbientSuggestedAction) => {
    const targetCaseId = activeEncounter.caseId
    if (action.kind === 'ask-patient') {
      if (targetCaseId !== null) {
        const cachedCase = readCachedDoctorCaseDetail(queryClient, session.actor, targetCaseId)
        const lastTextTurn = cachedCase?.consultation?.turns.findLast(turn => turn.kind === 'text')
        const willFillDraftOnly = lastTextTurn?.speaker === 'doctor'
        useConsultationAmbientStore.getState().requestAskPatient(targetCaseId, action.question)
        flashNotice(
          willFillDraftOnly
            ? (zh ? `当前患者回复中，已将推荐追问填入草稿：${action.label}` : `Patient reply pending — filled consultation draft: ${action.label}`)
            : (zh ? `已发送推荐追问：${action.label}` : `Sent follow-up question: ${action.label}`),
        )
      }
      return
    }
    if (action.kind === 'assistant-action') {
      sendDirect(action.prompt)
      return
    }
    if (action.kind === 'inspect-record') {
      if (action.target === 'guidelines') {
        setGuidelineDrawerNonce(current => current + 1)
        return
      }
      if (targetCaseId !== null) {
        useConsultationAmbientStore.getState().requestLocateTarget(
          targetCaseId,
          action.target,
          action.field,
          { highlightConfirm: true },
        )
      }
    }
  }, [activeEncounter.caseId, flashNotice, queryClient, sendDirect, session.actor, zh])

  // Process inline EMR provenance accept / revert requests emitted from the outpatient workspace
  // without importing assistant HTTP modules from features/outpatient.
  const pendingProvenanceAction = useConsultationAmbientStore(state => state.pendingProvenanceAction)
  useEffect(() => {
    if (pendingProvenanceAction === null) return
    const action = pendingProvenanceAction
    useConsultationAmbientStore.getState().consumeResolveProvenance(action.nonce)
    const targetSessionId = useConsultationAmbientStore.getState().activeSessionIdByCaseId[action.caseId]
      ?? selectedSessionId
    if (targetSessionId === null) return
    void resolveAmbientFieldProvenance(targetSessionId, {
      field: action.field,
      action: action.action,
    })
      .then((res) => {
        applySessionDetailSnapshot(res.detail, { insertIfMissing: true, mergeNewer: true })
        useConsultationAmbientStore.getState().clearOptimisticProvenanceOverride(action.caseId, action.field)
        if (action.action === 'revert' || action.action === 'restore') {
          void queryClient.invalidateQueries({
            predicate: query => !isAgentSessionQueryKey(query.queryKey),
          })
          flashNotice(
            action.action === 'restore'
              ? (zh ? '已复原该字段自动病历写入' : 'Restored auto-recorded clinical field')
              : (zh ? '已撤回该字段自动病历写入' : 'Reverted auto-recorded clinical field'),
          )
        }
      })
      .catch(() => {
        useConsultationAmbientStore.getState().clearOptimisticProvenanceOverride(action.caseId, action.field)
        if (action.action === 'revert' || action.action === 'restore') {
          void queryClient.invalidateQueries({
            predicate: query => !isAgentSessionQueryKey(query.queryKey),
          })
          flashNotice(
            action.action === 'restore'
              ? (zh ? '复原自动病历失败，请检查当前病历状态' : 'Failed to restore auto-recorded field')
              : (zh ? '撤回自动病历失败，请检查当前病历状态' : 'Failed to revert auto-recorded field'),
          )
        }
      })
  }, [applySessionDetailSnapshot, flashNotice, pendingProvenanceAction, queryClient, selectedSessionId, zh])

  // Close overlays automatically if sidebar collapses or active patient changes.
  useEffect(() => {
    if (!open) {
      if (contextOpen) setContextOpen(false)
      if (sideChatOpen) setSideChatOpen(false)
      if (activeArtifact !== null) setActiveArtifact(null)
      if (guidelineDrawerNonce !== 0) setGuidelineDrawerNonce(0)
    }
  }, [open, contextOpen, sideChatOpen, activeArtifact, guidelineDrawerNonce])

  useEffect(() => {
    setGuidelineDrawerNonce(0)
  }, [activeEncounter.caseId])

  useEffect(() => {
    onRunningChangeRef.current?.(isRunning || ambientActive)
  }, [ambientActive, isRunning])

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

  // Execute parked frontend UI-SDK Park Bridge requests live in the open browser window
  useEffect(() => {
    if (selectedSessionId === null || pendingUiRequests.length === 0) return
    for (const req of pendingUiRequests) {
      if (handledUiBridgeIdsRef.current.has(req.requestId)) continue
      handledUiBridgeIdsRef.current.add(req.requestId)
      const targetSessionId = selectedSessionId
      const startGeneration = scopeGenerationRef.current
      const isStale = () => scopeGenerationRef.current !== startGeneration
      void executeBrowserUiBridgeRequest(req, isStale)
        .then(async (result) => {
          if (!isStale()) {
            if (result.ok && (req.action === 'stage' || req.action === 'act')) {
              setHasAgentUiEdits(true)
            } else if (result.ok && req.action === 'undoAgent') {
              setHasAgentUiEdits(false)
            }
          } else {
            clearAgentDraftMarks()
          }
          await submitAgentUiBridgeResult(targetSessionId, req.requestId, result)
        })
        .catch(() => {
          // Ignore transient network errors; server park deadline handles fallback cleanly.
        })
    }
  }, [pendingUiRequests, selectedSessionId])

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
        className="cm-assistant-sidebar @container/assistant-sidebar max-w-full"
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

        {/* Top 48px Header: Dual-Tab Switcher for outpatient doctor, classic header for other roles */}
        {showSuggestionsTab ? (
          <header className="flex h-12 shrink-0 items-center justify-between gap-1.5 border-b border-border px-2.5">
            <Tabs
              className="min-w-0 flex-1"
              onValueChange={(value) => {
                if (value === 'suggestions' || value === 'chat') {
                  setRightSidebarTabPref(value)
                }
              }}
              value={effectiveRightTab}
            >
              <TabsList
                aria-label={zh ? '右侧栏模式切换' : 'Right sidebar mode'}
                className="grid h-8 w-full grid-cols-2"
                data-testid="assistant-right-tabs"
              >
                <TabsTrigger
                  className="gap-1.5 px-2 text-xs"
                  data-testid="assistant-tab-suggestions"
                  value="suggestions"
                >
                  <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
                  <span className="truncate">{zh ? '智能建议' : 'Suggestions'}</span>
                  {pendingSuggestionCount > 0 ? (
                    <Badge
                      className="h-4 min-w-4 justify-center rounded-full px-1 text-[10px] tabular-nums"
                      data-testid="assistant-tab-suggestions-count"
                      variant="info"
                    >
                      {pendingSuggestionCount}
                    </Badge>
                  ) : null}
                  {pendingApprovals.length > 0 ? (
                    <Badge
                      className="h-4 min-w-4 justify-center rounded-full px-1 text-[10px] tabular-nums"
                      data-testid="assistant-tab-suggestions-approval-count"
                      variant="warning"
                    >
                      {pendingApprovals.length}
                    </Badge>
                  ) : null}
                </TabsTrigger>
                <TabsTrigger
                  className="gap-1.5 px-2 text-xs"
                  data-testid="assistant-tab-chat"
                  value="chat"
                >
                  {isRunning ? (
                    <span
                      aria-hidden="true"
                      className="cm-assistant-running-dot"
                      data-indicator={assistantUx.ongoingIndicator}
                    />
                  ) : (
                    <MessageSquareIcon aria-hidden="true" className="size-3.5 shrink-0" />
                  )}
                  <span className="truncate">{zh ? 'AI 助手' : 'Assistant'}</span>
                  {pendingApprovals.length > 0 ? (
                    <Badge
                      className="h-4 min-w-4 justify-center rounded-full px-1 text-[10px] tabular-nums"
                      variant="warning"
                    >
                      {pendingApprovals.length}
                    </Badge>
                  ) : null}
                </TabsTrigger>
              </TabsList>
            </Tabs>

            <div className="flex shrink-0 items-center gap-0.5">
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
                title={zh ? '收起侧栏' : 'Collapse sidebar'}
                type="button"
                variant="ghost"
              >
                <PanelRightCloseIcon aria-hidden="true" className="size-4" />
              </Button>
            </div>
          </header>
        ) : (
          <header className="flex h-12 shrink-0 items-center justify-between gap-1.5 border-b border-border px-3">
            <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
              {isRunning ? (
                <span
                  aria-hidden="true"
                  className="cm-assistant-running-dot"
                  data-indicator={assistantUx.ongoingIndicator}
                />
              ) : (
                <BotIcon aria-hidden="true" className="size-4 shrink-0 text-foreground/80" />
              )}
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5">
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
                <Badge
                  className="hidden max-w-20 shrink-0 truncate text-[0.6875rem] @[390px]/assistant-sidebar:inline-flex"
                  variant="secondary"
                >
                  {activeEncounter.patientName}
                </Badge>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center gap-0.5" data-testid="assistant-header-actions">
              <AssistantCapabilitiesMenu roleCode={session.actor.roleCode} zh={zh} />

              <AssistantPreferencesMenu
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
        )}

        {/* Shared Specialty Companion Dock (single row above both Smart Suggestions and AI Chat tabs) */}
        <AssistantSpecialtyDock
          context={specialtyContext}
          openGuidelineNonce={guidelineDrawerNonce}
          zh={zh}
        />

        {/* Light Paused Notice (ONLY rendered for outpatient doctor when master auto-suggestion switch is OFF; zero height when ON) */}
        {isOutpatientDoctor && !ambientEnabled ? (
          <div
            className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-3 py-1.5 text-xs"
            data-testid="assistant-ambient-paused-bar"
          >
            <span className="min-w-0 truncate text-muted-foreground">
              {zh ? '自动建议已暂停 · 不自动写入草稿' : 'Auto-suggestions paused · drafts untouched'}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                className="h-6 px-2 text-xs"
                data-testid="assistant-ambient-manual-run"
                disabled={isRunning || ambientLocalSyncing || activeOutpatientCaseId === null}
                onClick={() => {
                  setRightSidebarTabPref('suggestions')
                  handleAskAssistantForSuggestions()
                }}
                size="xs"
                type="button"
                variant="outline"
              >
                {zh ? '手动生成' : 'Run once'}
              </Button>
              <Button
                className="h-6 border-info/40 bg-info/10 px-2 text-xs text-info hover:bg-info/15 hover:text-info"
                data-testid="assistant-ambient-resume"
                onClick={() => setAmbientEnabled(true)}
                size="xs"
                type="button"
                variant="outline"
              >
                {zh ? '开启' : 'Resume'}
              </Button>
            </div>
          </div>
        ) : null}

        {/* Phase 1 Tab 1: Unified Clinical Suggestions Hub (includes inline high-risk approval cards) */}
        {showSuggestionsTab && effectiveRightTab === 'suggestions' ? (
          isInpatientDoctor ? (
            <InpatientSuggestionsPane
              approvalPending={resolveApprovalMutation.isPending}
              brief={(() => {
                const entry = inpatientBriefsByScope[inpatientScopeKey]
                if (!entry) return null
                const view: InpatientAiBriefView = {
                  activityLabel: entry.pending ? activeToolActivityLabel : null,
                  content: entry.content,
                  errorText: entry.errorText,
                  generatedAt: entry.generatedAt,
                  isRunning: entry.pending,
                  kind: entry.kind,
                }
                return view
              })()}
              onAskAi={(prompt) => {
                setRightSidebarTabPref('chat')
                sendDirect(prompt)
              }}
              onClearBrief={() => {
                if (activeInpatientBriefScopeRef.current === inpatientScopeKey) {
                  activeInpatientBriefScopeRef.current = null
                }
                setInpatientBriefsByScope((prev) => {
                  const next = { ...prev }
                  delete next[inpatientScopeKey]
                  return next
                })
              }}
              onGenerateBrief={handleGenerateInpatientBrief}
              onOpenChat={() => setRightSidebarTabPref('chat')}
              onResolveApproval={(approvalId, approved) => resolveApprovalMutation.mutate({ approvalId, approved })}
              pendingApprovals={pendingApprovals}
              snapshot={inpatientSnapshot}
              wardOverview={inpatientWardOverview}
              zh={zh}
            />
          ) : (
            <ClinicalSuggestionsPane
              activeActivityLabel={activeToolActivityLabel}
              activeCaseId={activeOutpatientCaseId}
              activeMilestone={activeMilestone}
              ambientSuggestedActions={activeDetail?.ambientState?.latestSuggestedActions ?? []}
              approvalPending={resolveApprovalMutation.isPending}
              caseDetail={activeOutpatientCaseDetail}
              clinicalOverview={activeDetail?.clinicalOverview ?? null}
              isRunning={isRunning || ambientLocalSyncing}
              onAmbientAction={handleAmbientAction}
              onAskAssistantForSuggestions={handleAskAssistantForSuggestions}
              onResolveApproval={(approvalId, approved) => resolveApprovalMutation.mutate({ approvalId, approved })}
              onRestoreAmbientField={(field, appliedValue, updatedAt) => {
                if (activeOutpatientCaseId === null) return
                useConsultationAmbientStore.getState().requestResolveProvenance(
                  activeOutpatientCaseId,
                  field,
                  'restore',
                  appliedValue,
                  updatedAt,
                )
              }}
              onRevertAmbientField={(field, previousValue, updatedAt) => {
                if (activeOutpatientCaseId === null) return
                useConsultationAmbientStore.getState().requestResolveProvenance(
                  activeOutpatientCaseId,
                  field,
                  'revert',
                  previousValue,
                  updatedAt,
                )
              }}
              onServerResolve={handleServerResolveSuggestion}
              pendingApprovals={pendingApprovals}
              postReportNextActions={postReportNextActions}
              rows={unifiedSuggestionRows}
              specialtyContext={specialtyContext}
              workflowStage={activeOutpatientWorkflowStage}
              zh={zh}
            />
          )
        ) : null}

        {/* Phase 1 Tab 2: AI Assistant Chat Pane (kept mounted so composer/scroll/guideline sheet stay alive) */}
        <div
          className={effectiveRightTab === 'chat' ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'hidden'}
          data-testid="assistant-chat-pane"
        >
          {showSuggestionsTab ? (
            <div className="flex h-9 shrink-0 items-center justify-between gap-1.5 border-b border-border bg-muted/15 px-3">
              <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
                <BotIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                <span
                  className={isRunning && assistantUx.ongoingIndicator === 'shimmer'
                    ? 'cm-ongoing-title-shimmer truncate text-xs font-medium'
                    : 'truncate text-xs font-medium text-foreground'}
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

              <div className="flex shrink-0 items-center gap-0.5" data-testid="assistant-header-actions">
                <AssistantCapabilitiesMenu roleCode={session.actor.roleCode} zh={zh} />
                <AssistantPreferencesMenu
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
                  <MessageSquarePlusIcon aria-hidden="true" className="size-3.5" />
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
                  <GitForkIcon aria-hidden="true" className="size-3.5" />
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
                          {specialtyContext.starterPrompts.map(item => (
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
                        onAmbientAction={handleAmbientAction}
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
            catalog={catalogQuery.data}
            catalogFetching={catalogFetching}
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
            sendPending={sendMutation.isPending}
            stopPending={stopMutation.isPending}
            textareaRef={composerTextareaRef}
            value={composerText}
            zh={zh}
          />
        </div>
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
