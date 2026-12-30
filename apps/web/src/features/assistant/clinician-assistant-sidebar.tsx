import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@clinmesh/ui/components/dropdown-menu'
import { highlightAgentTarget } from '@clinmesh/ui/lib/agent-responsibility'
import { isNonClinicalApproval, type AgentActivityEventCategory } from '@clinmesh/contracts/agent-capabilities'
import type { AgentUiBridgeRequest } from '@clinmesh/contracts/agent-sessions'
import type { SessionContext } from '@clinmesh/contracts/his'
import { Alert, AlertDescription, AlertTitle } from '@clinmesh/ui/components/alert'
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
  MoreHorizontalIcon,
  MessageSquarePlusIcon,
  PanelRightCloseIcon,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useActiveEncounterStore } from '../../shell/active-encounter-context.tsx'
import { useAgentPresenceStore, type AgentPresenceRect } from '../../shell/agent-presence-store.ts'
import { useInpatientCopilotBridgeStore } from '../../shell/inpatient-copilot-bridge.ts'
import { useLlmSettings } from '../../shell/llm-settings-storage.ts'
import { useChatHandoffStore, type ChatHandoffArtifact, type ChatHandoffOpenArtifact } from '../../shell/spaces/chat-handoff.ts'
import { receiveAmbientQuote } from './ambient-quote.ts'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { clinicalProposalQueryKeys } from '../clinical-proposal/index.ts'
import { submitAgentUiBridgeResult } from './agent-sessions-api.ts'
import { ArtifactCard } from './artifact-card.tsx'
import { ArtifactPanel } from './artifact-panel.tsx'
import { AssistantComposer } from './assistant-composer.tsx'
import { AssistantHistoryMenu } from './assistant-history-menu.tsx'
import {
  AssistantTurnView,
  ClinicianApprovalCard,
  RetryCountdownBanner,
} from './assistant-turn-components.tsx'
import { GenerativeWidgetCard } from './generative-widget.tsx'
import { CollaborationCanvasCardSlot } from '../../shell/plugin-registry.tsx'
import { SessionRecoveryNotice } from './session-recovery-notice.tsx'
import { useClinicianChatController } from './use-clinician-chat-controller.ts'
import { useRightRailWidth } from '../../shell/use-right-rail-width.ts'
import './assistant-panel.css'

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
    zhLabel: '起草门诊病历建议',
    enLabel: 'Auto-draft clinical document',
    zhPrompt: '请结合当前可见分诊体征、既往史和问诊信息，通过待签批变更提出病历草稿，保留我的修改，供我在中栏采纳与签批。',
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

const INPATIENT_STARTER_PROMPTS = [
  {
    id: 'inpatient-sbar',
    zhLabel: '生成当前患者查房 SBAR 摘要与处置要点',
    enLabel: 'Draft SBAR rounding summary & plan',
    zhPrompt: '请结合当前在床患者的实时生命体征、MEWS 评分、24h 出入量、检验检查与护理交班，生成结构化 SBAR 查房摘要及今日重点处置建议（不直接发起高危正式签发）。',
    enPrompt: 'Generate a structured SBAR rounding summary and clinical action plan from live inpatient vitals, MEWS, 24h fluid balance, labs, and nursing handovers without auto-committing high-risk writes.',
  },
  {
    id: 'inpatient-ward-radar',
    zhLabel: '汇总全病区高危床位与今日查房优先级',
    enLabel: 'Prioritize ward beds for morning rounds',
    zhPrompt: '请读取本病区床位全景监护数据（inpatient.ward-monitoring.read），按高危预警 → 围术期/待决策 → 平稳出院评估排序，逐床列出核心风险与首要动作。',
    enPrompt: 'Read the ward monitoring overview and prioritize beds by high risk, perioperative decisions, and discharge readiness.',
  },
  {
    id: 'inpatient-safety',
    zhLabel: '核查在院医嘱安全红线与出院门禁',
    enLabel: 'Audit inpatient safety redlines & discharge gates',
    zhPrompt: '请对照当前患者的心率、血压、血氧、肾功能（肌酐/eGFR）、血钾及 24h 出入量，核查在院医嘱是否存在安全红线冲突，并盘点出院/DRG 编码前待补齐项目。',
    enPrompt: 'Audit active inpatient orders against heart rate, BP, SpO2, renal function, potassium, and fluid balance redlines, plus pending discharge/DRG gates.',
  },
] as const

function readElementRect(el: HTMLElement | null | undefined): AgentPresenceRect | null {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null
  highlightAgentTarget(el)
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

export async function executeBrowserUiBridgeRequest(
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
      const unmatchedRefs = staged.unmatchedRefs ?? []
      const stagePayload = {
        appliedCount: staged.applied.length,
        appliedRefs: staged.applied.map(a => a.ref),
        skippedHumanEdited: staged.skippedHumanEdited,
        ...(staged.blockedBoundary && staged.blockedBoundary.length > 0
          ? { blockedBoundary: staged.blockedBoundary }
          : {}),
        ...(unmatchedRefs.length > 0 ? { unmatchedRefs } : {}),
      }
      if (staged.applied.length === 0) {
        presence.finishUiAction(900)
        const error = staged.blockedBoundary?.[0]?.message
          ?? (staged.skippedHumanEdited.length > 0
            ? `未应用任何预填：${staged.skippedHumanEdited.map(item => item.label || item.ref).join('、')} 已被医生人工修改并受保护。`
            : unmatchedRefs.length > 0
              ? `未找到匹配的表单字段：${unmatchedRefs.join('、')}，未应用任何预填。`
              : '未提供可应用的表单字段修改。')
        return {
          ok: false,
          resultJson: JSON.stringify(stagePayload),
          error,
        }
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
        resultJson: JSON.stringify(stagePayload),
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
          error: `该控件需要本人操作（${res.needsClinicianConfirm.confirmMessage}），前端禁止直接静默点击；请由医生本人核对并操作，助手只能高亮定位与说明。`,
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
      const undoRes = await bridge.undoAgent()
      if (undoRes.remainingCount === 0) {
        clearAgentDraftMarks()
      }
      presence.finishUiAction(900)
      return {
        ok: undoRes.ok,
        resultJson: JSON.stringify(undoRes),
        ...(undoRes.ok ? {} : { error: undoRes.message ?? '部分或全部助手填写未能撤销。' }),
      }
    }

    return { ok: false, error: `Unsupported UI bridge action: ${String(request.action)}` }
  } catch (error) {
    presence.finishUiAction(600)
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export function describeToolPresence(toolName: string, zh: boolean): {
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
  if (toolName === 'codemode') {
    return { phase: 'compute', headline: zh ? '正在执行只读查询编排' : 'Running read-only query script' }
  }
  if (toolName === 'tool_search' || toolName === 'read_clinical_playbook' || toolName === 'list_agent_capabilities') {
    return { phase: 'compute', headline: zh ? '正在按需检索临床工具与指引' : 'Discovering clinical tools & playbooks' }
  }
  return { phase: 'perceive', headline: zh ? '正在读取当前病例临床资料' : 'Reading visible clinical case', scanning: true }
}

export interface ClinicianAssistantSidebarProps {
  embedded?: boolean | undefined
  locale: WorkspaceLocale
  open: boolean
  onAdvice?: (() => void) | undefined
  onActivityChange?: ((activity: { readonly running: boolean; readonly label: string | null }) => void) | undefined
  onCollapse: () => void
  onExpand: () => void
  onRunningChange?: (running: boolean) => void
  session: SessionContext
}

export function ClinicianAssistantSidebar({
  embedded = false, locale, open, onAdvice, onActivityChange, onCollapse, onExpand, onRunningChange, session,
}: ClinicianAssistantSidebarProps): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const queryClient = useQueryClient()
  const activeEncounter = useActiveEncounterStore()
  const llmSettings = useLlmSettings()
  const navigate = useNavigate()
  const sidebarRef = useRef<HTMLDivElement | null>(null)
  const handledUiBridgeIdsRef = useRef(new Set<string>())
  const scopeGenerationRef = useRef(0)
  const railWidth = useRightRailWidth()
  const [hasAgentUiEdits, setHasAgentUiEdits] = useState(false)
  const [activeArtifact, setActiveArtifact] = useState<{ artifactId: string; versionId: string; title: string } | null>(null)
  const scopeKey = JSON.stringify([session.user.id, session.actor.workspaceId, session.actor.epoch,
    session.actor.practitionerRoleId, activeEncounter.encounterId, activeEncounter.caseId, activeEncounter.patientId])
  const controller = useClinicianChatController({
    locale, session, open, listEncounterId: activeEncounter.encounterId,
    defaultPresentationEnabled: activeEncounter.encounterId !== null,
    defaultGenUiMode: 'auto',
    clinicalEntitiesMode: 'workbench',
    newSessionScope: activeEncounter, autoSelectMode: 'scope-list', scopeResetKey: scopeKey,
    pollBackgroundRunningSessions: false, focusedArtifact: activeArtifact, anchorContainerRef: sidebarRef,
    onApprovalResolved: variables => variables.approved ? (zh ? '已确认。' : 'Confirmed.') : (zh ? '已拒绝。' : 'Rejected.'),
    onScopeReset: () => {
      scopeGenerationRef.current += 1
      setHasAgentUiEdits(false)
      setActiveArtifact(null)
      clearAgentDraftMarks()
    },
    onStartNewDraft: () => setActiveArtifact(null),
    onSessionSelected: () => setActiveArtifact(null),
  })
  const {
    activeDetail, attachedEntities, catalogFetching, catalogQuery, clinicalEntities,
    composerText, composerTextareaRef, deleteMutation, displayedError, effectivePresentationEnabled,
    exportMutation, firstProseAnchored, flashNotice, focusComposer, groupedMessages, handleExportSession,
    handleSend, hasMessages, isRunning, latestAssistantId, pendingApprovals, pendingUiRequests, queuedInputs,
    quotedText, recallQueueMutation, recentSentUserId, refreshCatalog, renameMutation, resolveApprovalMutation,
    retryMutation, retryState, scrollerContentRef, scrollerViewportRef, selectedSessionId, selectExistingSession,
    sendDirect, sendMutation, sessions, setAttachedEntities, setComposerText, setQuotedText, setStatusNotice,
    showSettingsLink, startNewDraftSession, isSessionReadOnly, sessionRecovery, statusNotice, stopMutation,
  } = controller
  useEffect(() => { onRunningChange?.(isRunning) }, [isRunning, onRunningChange])
  const liveActivityLabel = (() => {
    if (!isRunning) return null
    const messages = activeDetail?.messages ?? []
    let fallbackTool: string | null = null
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i]!
      if (msg.role !== 'assistant') continue
      for (let j = msg.blocks.length - 1; j >= 0; j -= 1) {
        const block = msg.blocks[j]!
        if (block.type !== 'tool-call') continue
        if (block.status === 'running') {
          return describeToolPresence(block.name, zh).headline
        }
        if (fallbackTool === null) fallbackTool = block.name
      }
      break
    }
    return fallbackTool !== null ? describeToolPresence(fallbackTool, zh).headline : null
  })()
  useEffect(() => {
    onActivityChange?.({ running: isRunning, label: liveActivityLabel })
  }, [isRunning, liveActivityLabel, onActivityChange])
  const quoteReady = open && controller.sessionsQuery.isSuccess
    && (selectedSessionId === null ? sessions.length === 0 || controller.composingNewSession : activeDetail != null)
  const loadingQuoteTarget = open && (controller.sessionsQuery.isPending
    || (selectedSessionId === null && sessions.length > 0 && !controller.composingNewSession)
    || (selectedSessionId !== null && controller.detailQuery.isPending))
  useEffect(() => loadingQuoteTarget ? undefined : receiveAmbientQuote((caseId, prompt, direct) => {
    if (activeEncounter.caseId !== caseId || isSessionReadOnly || sendMutation.isPending
      || (selectedSessionId !== null && (activeDetail?.session.scope.caseId !== caseId
        || activeDetail.session.scope.encounterId !== activeEncounter.encounterId))) return false
    if (direct === true) {
      if (!quoteReady || isRunning) return false
      sendDirect(prompt, 'reject')
      return true
    }
    setComposerText(previous => previous ? `${previous}\n${prompt}` : prompt)
    onExpand()
    return true
  }, quoteReady), [scopeKey, loadingQuoteTarget, quoteReady, isRunning, sendDirect, activeEncounter.caseId, activeEncounter.encounterId, activeDetail, isSessionReadOnly, onExpand, selectedSessionId, sendMutation.isPending, setComposerText])
  const pendingInpatientOpenRequest = useInpatientCopilotBridgeStore(state => state.pendingOpenRequest)
  useEffect(() => {
    if (session.actor.roleCode !== 'inpatient-doctor') return
    const req = pendingInpatientOpenRequest
    if (!req || req.openTab !== 'chat' || !req.prompt) return
    if (!open || loadingQuoteTarget) return
    const encounterMatches = req.admissionId === null
      ? activeEncounter.encounterId === null
      : activeEncounter.encounterId === req.admissionId
    if (!encounterMatches) return
    if (selectedSessionId !== null && activeDetail?.session.scope.encounterId !== activeEncounter.encounterId) return
    useInpatientCopilotBridgeStore.getState().consumeOpenRequest(req.nonce)
    if (quoteReady && !isRunning && !sendMutation.isPending && !isSessionReadOnly) {
      sendDirect(req.prompt, 'reject')
    } else {
      setComposerText(previous => previous ? `${previous}\n${req.prompt}` : req.prompt!)
      focusComposer()
    }
  }, [
    activeDetail?.session.scope.encounterId,
    activeEncounter.encounterId,
    focusComposer,
    isRunning,
    isSessionReadOnly,
    loadingQuoteTarget,
    open,
    pendingInpatientOpenRequest,
    quoteReady,
    selectedSessionId,
    sendDirect,
    sendMutation.isPending,
    session.actor.roleCode,
    setComposerText,
  ])
  useEffect(() => {
    if (selectedSessionId === null || pendingUiRequests.length === 0) return
    for (const request of pendingUiRequests) {
      if (handledUiBridgeIdsRef.current.has(request.requestId)) continue
      handledUiBridgeIdsRef.current.add(request.requestId)
      const generation = scopeGenerationRef.current
      const isStale = () => generation !== scopeGenerationRef.current
      void executeBrowserUiBridgeRequest(request, isStale).then(async result => {
        if (!isStale() && result.ok) {
          if (request.action === 'stage') setHasAgentUiEdits(true)
          if (request.action === 'undoAgent') setHasAgentUiEdits(false)
        }
        await submitAgentUiBridgeResult(selectedSessionId, request.requestId, result)
      }).catch(() => undefined)
    }
  }, [pendingUiRequests, selectedSessionId])
  const completedProposalCalls = useRef(new Set<string>())
  useEffect(() => {
    for (const message of activeDetail?.messages ?? []) {
      for (const block of message.blocks) {
        if (block.type === 'tool-call' && block.name === 'ask_patient'
          && (block.status === 'done' || block.status === 'error')) {
          const key = `${selectedSessionId}:${block.callId}`
          if (!completedProposalCalls.current.has(key)) {
            completedProposalCalls.current.add(key)
            void queryClient.invalidateQueries({ queryKey: ['doctor-case'] })
          }
        }
        if (block.type !== 'tool-call' || (block.status !== 'done' && block.status !== 'error')
          || !['clinical_changeset_propose', 'agent_action_propose'].includes(block.name)) continue
        const failed = block.status === 'error' || block.isError
        if (failed && block.name !== 'agent_action_propose') continue
        const key = `${selectedSessionId}:${block.callId}`
        if (completedProposalCalls.current.has(key)) continue
        completedProposalCalls.current.add(key)
        // 免审批提议执行失败时回执为错误，但提议已落库，仍须刷新提议列表。
        if (block.name === 'agent_action_propose') void queryClient.invalidateQueries({ queryKey: ['data-governance', 'agent-action-proposals'] })
        if (failed) continue
        void queryClient.invalidateQueries({ queryKey: clinicalProposalQueryKeys.all })
        if (block.name === 'agent_action_propose') void queryClient.invalidateQueries({ queryKey: ['doctor-case'] })
      }
    }
  }, [activeDetail?.messages, selectedSessionId, queryClient])
  const openFullChat = useCallback((target?: ChatHandoffArtifact | ChatHandoffOpenArtifact) => {
    useChatHandoffStore.getState().setHandoff({ sessionId: selectedSessionId, presentationEnabled: true,
      focusedArtifact: target && 'versionId' in target ? target : target ? null : activeArtifact,
      openArtifactTarget: target && 'url' in target ? target : null })
    void navigate({ to: '/chat' })
  }, [selectedSessionId, activeArtifact, navigate])
  if (!open) {
    if (embedded) return null
    return isRunning ? <Button className="fixed right-3 bottom-3 z-20" onClick={onExpand}>{zh ? '助手生成中…' : 'Assistant running…'}</Button> : null
  }
  const latestReply = activeDetail?.messages.findLast(message => message.role === 'assistant')
  const chatStatus = isRunning ? (zh ? '进行中' : 'Running')
    : latestReply?.errorMessage || sendMutation.isError ? (zh ? '失败' : 'Failed')
      : latestReply?.stopReason === 'stop' ? (zh ? '已完成' : 'Completed') : null
  const inner = <>
    {!embedded && onAdvice && <div className="mx-3 mt-3 flex shrink-0 gap-1 rounded-xl bg-muted p-1" role="group" aria-label={zh ? '助手模式' : 'Assistant mode'}>
      <Button className="flex-1 text-muted-foreground" aria-pressed={false} variant="ghost" onClick={onAdvice}>{zh ? '诊疗建议' : 'Clinical advice'}</Button>
      <Button className="flex-1 bg-card font-semibold text-info shadow-xs" variant="ghost" aria-pressed>{zh ? '助手对话' : 'Assistant chat'}</Button>
    </div>}
    <header className={embedded
      ? 'flex h-10 shrink-0 items-center justify-between gap-1.5 border-b border-border/70 px-3'
      : 'flex h-12 shrink-0 items-center justify-between gap-1.5 border-b border-border px-3'}>
      <span className="truncate text-xs font-semibold text-muted-foreground" data-testid="assistant-session-title">{activeDetail?.session.title ?? (zh ? '临床助手' : 'Clinician Assistant')}</span>
      {chatStatus && <span role="status" aria-label={zh ? '助手对话' : 'Assistant chat'}
        className="shrink-0 text-xs text-muted-foreground">{chatStatus}</span>}
      <div className="flex items-center gap-0.5">
        <Button aria-label={zh ? '新建助手会话' : 'New assistant session'} onClick={startNewDraftSession} size="icon-sm" variant="ghost"><MessageSquarePlusIcon aria-hidden="true" /></Button>
        <AssistantHistoryMenu createPending={false} deletePending={deleteMutation.isPending} encounterId={activeEncounter.encounterId}
          epoch={session.actor.epoch} exportPending={exportMutation.isPending} forkPending={false}
          onCreateSession={startNewDraftSession} onDeleteSession={id => deleteMutation.mutate(id)}
          onExportSession={handleExportSession} onRenameSession={(sessionId, title) => renameMutation.mutate({ sessionId, title })}
          onSelectSession={selectExistingSession} renamePending={renameMutation.isPending} roleCode={session.actor.roleCode}
          selectedSessionId={selectedSessionId} sessions={sessions} workspaceId={session.actor.workspaceId} zh={zh} />
        <DropdownMenu><DropdownMenuTrigger render={<Button aria-label={zh ? '更多助手操作' : 'More assistant actions'} size="icon-sm" variant="ghost" />}><MoreHorizontalIcon aria-hidden="true" /></DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem className="whitespace-nowrap" onClick={() => openFullChat()}>{zh ? '在聊天中打开' : 'Open in Chat'}</DropdownMenuItem>
            <DropdownMenuItem className="whitespace-nowrap" onClick={() => { void navigate({ to: '/settings/models' }) }}>{zh ? '模型设置' : 'Model settings'}</DropdownMenuItem>
            {import.meta.env.DEV ? <DropdownMenuItem className="whitespace-nowrap" onClick={() => { void navigate({ to: '/settings/developer/reflections' }) }}>{zh ? '开发者工具' : 'Developer tools'}</DropdownMenuItem> : null}
          </DropdownMenuContent>
        </DropdownMenu>
        {!embedded ? <Button aria-label={zh ? '收起临床助手' : 'Collapse clinician assistant'} onClick={onCollapse} size="icon-sm" variant="ghost"><PanelRightCloseIcon aria-hidden="true" /></Button> : null}
      </div>
    </header>
    <div className="relative flex min-h-0 flex-1 flex-col">
      <MessageScrollerProvider autoScroll={!firstProseAnchored}><MessageScroller className="min-h-0 flex-1">
        <MessageScrollerViewport className="cm-assistant-scroll" ref={scrollerViewportRef}>
          <MessageScrollerContent className="cm-transcript-clearance gap-5 px-4 pt-4" data-cm="clinical-prose" ref={scrollerContentRef}>
            {groupedMessages.length === 0 ? <MessageScrollerItem messageId="assistant-empty">
              <h2 className="text-base font-semibold">{zh ? '临床助手' : 'Clinician Assistant'}</h2>
              <div className="flex flex-col gap-1.5 py-4">{(session.actor.roleCode === 'inpatient-doctor' ? INPATIENT_STARTER_PROMPTS : STARTER_PROMPTS).map(item => <Button key={item.id} data-testid={`assistant-starter-${item.id}`}
                disabled={isRunning || sendMutation.isPending} onClick={() => sendDirect(zh ? item.zhPrompt : item.enPrompt)} variant="ghost">{zh ? item.zhLabel : item.enLabel}</Button>)}</div>
            </MessageScrollerItem> : groupedMessages.map(message => <MessageScrollerItem key={message.id} messageId={message.id} scrollAnchor={message.role === 'user'}>
              <AssistantTurnView clinicalRail readOnly={isSessionReadOnly} canRetry={Boolean(activeDetail?.canRetryLatest && !isRunning && !isSessionReadOnly)}
                forkPending={false} isEditingBranch={false} isLatestAssistant={message.id === latestAssistantId} isNewlySentUser={message.id === recentSentUserId}
                isRunning={isRunning} message={message} onEditAndBranch={() => undefined} onSubmitInlineEdit={() => undefined} onForkAtEntry={() => undefined}
                onInspectCall={() => undefined} onQuoteText={text => { setQuotedText(text); focusComposer() }} onRetry={() => retryMutation.mutate()}
                onSideChatQuote={() => undefined} onTextSelection={() => undefined} retryPending={retryMutation.isPending} showLiveThinking={llmSettings.showLiveThinking} zh={zh}
                renderExtensionBlock={block => {
                  if (block.type === 'widget' && selectedSessionId !== null) return <GenerativeWidgetCard block={block}
                    onAskAssistant={prompt => { setComposerText(prompt); focusComposer() }}
                    onAskFix={prompt => { setComposerText(prompt); focusComposer() }}
                    onNavigate={path => { void navigate({ to: path }) }}
                    onOpenArtifact={setActiveArtifact} onOpenInFullChat={openFullChat} presentationEnabled={effectivePresentationEnabled} sessionId={selectedSessionId} zh={zh} />
                  if (block.type === 'artifact') return <ArtifactCard active={activeArtifact?.artifactId === block.artifactId} block={block} onOpen={setActiveArtifact}
                    onOpenInFullChat={openFullChat} presentationEnabled={effectivePresentationEnabled} zh={zh} />
                  if (block.type === 'open-artifact') return <CollaborationCanvasCardSlot block={block} onOpenInFullChat={openFullChat} presentationEnabled={effectivePresentationEnabled} zh={zh} />
                  return null
                }} />
            </MessageScrollerItem>)}
          </MessageScrollerContent>
        </MessageScrollerViewport><MessageScrollerButton />
      </MessageScroller></MessageScrollerProvider>
    </div>
    <div className="cm-composer-seat flex flex-col gap-2 px-3 pt-1.5 pb-3" data-surface="card">
      {pendingApprovals.filter(isNonClinicalApproval).map(approval => <ClinicianApprovalCard approval={approval} key={approval.approvalId}
        onDecision={(approvalId, approved) => resolveApprovalMutation.mutate({ approvalId, approved })} pending={resolveApprovalMutation.isPending} zh={zh} />)}
      {hasAgentUiEdits ? <div data-testid="assistant-ui-undo-bar"><Button data-testid="assistant-ui-undo-btn" onClick={() => {
        void window.__clinmeshAgent?.undoAgent().then(undoRes => {
          if (undoRes.remainingCount === 0) {
            clearAgentDraftMarks()
            setHasAgentUiEdits(false)
          }
          if (!undoRes.ok) {
            flashNotice(undoRes.message ?? (zh ? '部分或全部助手填写未能撤销。' : 'Failed to revert some or all agent edits.'))
          } else if (!undoRes.undone) {
            flashNotice(undoRes.message ?? (zh ? '当前没有可撤销的助手填写记录。' : 'No agent edits to revert.'))
          } else {
            flashNotice(zh ? `已撤销 ${undoRes.undoneCount} 项助手填写。` : `Reverted ${undoRes.undoneCount} agent edit(s).`)
          }
        })
      }}>{zh ? '撤销助手填写' : 'Undo agent edits'}</Button></div> : null}
      {retryState !== null ? <RetryCountdownBanner onRetryNow={() => retryMutation.mutate()} retryPending={retryMutation.isPending} retryState={retryState} zh={zh} /> : null}
      {statusNotice !== null ? <div data-testid="assistant-status-notice" role="status" onClick={() => setStatusNotice(null)}>{statusNotice}</div> : null}
      {displayedError !== null ? <Alert variant="destructive"><AlertTitle>{zh ? '模型调用受阻' : 'Model Request Failed'}</AlertTitle><AlertDescription>
        {displayedError.message}{showSettingsLink ? <Button render={<Link to="/settings/models" />}>{zh ? '前往模型与服务商设置' : 'Open model settings'}</Button> : null}
      </AlertDescription></Alert> : null}
      {isSessionReadOnly ? <SessionRecoveryNotice status={sessionRecovery?.status === 'pending' ? 'pending' : 'unrecoverable'} zh={zh} onNewConversation={startNewDraftSession} /> : <AssistantComposer clinicalRail
        voiceScopeKey={JSON.stringify([scopeKey, selectedSessionId])} attachedEntities={attachedEntities} catalog={catalogQuery.data} catalogFetching={catalogFetching}
        clinicalEntities={clinicalEntities} contextInspectorOpen={false} focusedArtifact={activeArtifact} isRunning={isRunning}
        onAttachEntity={entity => setAttachedEntities(prev => prev.some(item => item.id === entity.id) ? prev : [...prev, entity])}
        onChange={setComposerText} onClearFocusedArtifact={() => setActiveArtifact(null)} onClearQuote={() => setQuotedText(null)}
        onCompact={() => undefined} onExport={() => { if (selectedSessionId !== null && hasMessages) handleExportSession(selectedSessionId) }}
        onOpenContextInspector={() => undefined} onOpenInstructions={() => undefined} onOpenSideChat={() => undefined}
        onRecallQueuedInput={submissionId => recallQueueMutation.mutate(submissionId)} onRefreshCatalog={refreshCatalog}
        onRemoveEntity={id => setAttachedEntities(prev => prev.filter(entity => entity.id !== id))} onReset={() => undefined}
        onSend={handleSend} onStop={() => stopMutation.mutate()} queuedInputs={queuedInputs} quotedText={quotedText}
        recallPending={recallQueueMutation.isPending} sendPending={sendMutation.isPending} stopPending={stopMutation.isPending}
        textareaRef={composerTextareaRef} value={composerText} zh={zh} />}
    </div>
    {activeArtifact !== null ? <ArtifactPanel artifactId={activeArtifact.artifactId} initialVersionId={activeArtifact.versionId} layout="overlay"
      onClose={() => setActiveArtifact(null)} onOpenInFullChat={openFullChat} onVersionSelected={setActiveArtifact} zh={zh} /> : null}
  </>
  if (embedded) {
    return (
      <div
        aria-label={zh ? '临床助手侧栏' : 'Clinician Assistant sidebar'}
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
        ref={sidebarRef}
      >
        {inner}
      </div>
    )
  }
  return <aside aria-label={zh ? '临床助手侧栏' : 'Clinician Assistant sidebar'} className="cm-assistant-sidebar"
    data-agent-hidden="" data-clinmesh-assistant-sidebar="" ref={sidebarRef} style={{ width: `${railWidth.width}px` }}>
    <div aria-label={zh ? '调整临床助手侧栏宽度' : 'Resize clinician assistant sidebar'} aria-orientation="vertical"
      aria-valuemax={railWidth.maxWidth} aria-valuemin={railWidth.minWidth} aria-valuenow={railWidth.width}
      className="cm-assistant-resizer" role="separator" tabIndex={0}
      onPointerDown={event => event.currentTarget.setPointerCapture?.(event.pointerId)}
      onPointerMove={railWidth.onPointerMove} onKeyDown={railWidth.onKeyDown} />
    {inner}
  </aside>
}
