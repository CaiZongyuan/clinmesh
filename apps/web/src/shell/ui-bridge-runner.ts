import {
  uiOpenSpacePayloadSchema,
  type AgentUiBridgeRequest,
  type SubmitAgentUiBridgeResultRequest,
  type UiOpenSpacePayload,
} from '@clinmesh/contracts/agent-sessions'
import type { AppSpaceId } from '@clinmesh/ui/appearance'
import { useEffect } from 'react'
import { useAgentPresenceStore } from './agent-presence-store.ts'
import { settingsRoutes, workspaceRoutes } from './routes.ts'
import { applySafeDeepLinkQuery, useSpaceNavigationStore } from './space-navigation-store.ts'
import { useChatHandoffStore } from './spaces/chat-handoff.ts'
import { clearAgentDraftMarks, readElementRect, waitVisualBeat } from './ui-bridge-presence.ts'

export type UiBridgeSurface = 'chat' | 'sidebar'

export interface UiBridgeHostAdapter {
  readonly navigate: (path: string, anchor?: string) => void | Promise<unknown>
  readonly getClinicalHomePath: () => string
  readonly onAgentUiEditsChange?: ((hasEdits: boolean) => void) | undefined
}

export interface UiBridgeRouterAdapter {
  readonly navigate: (opts: { readonly to: string; readonly replace?: boolean }) => void | Promise<unknown>
}

interface RequestState {
  status: 'running' | 'settled'
  startedAt: number
}

const REQUEST_DEDUP_TTL_MS = 5 * 60 * 1_000
const MAX_DEDUP_ENTRIES = 256
const executedBridgeRequests = new Map<string, RequestState>()

let routerAdapter: UiBridgeRouterAdapter | null = null
let hostAdapter: UiBridgeHostAdapter | null = null

export function registerUiBridgeRouter(router: UiBridgeRouterAdapter | null): void {
  routerAdapter = router
}

export function registerUiBridgeHost(host: UiBridgeHostAdapter | null): void {
  hostAdapter = host
}

/** Test-only helper to clear module-level dedup state between unit tests. */
export function resetUiBridgeRunnerStateForTests(): void {
  executedBridgeRequests.clear()
}

function pruneDedupMap(now = Date.now()): void {
  for (const [key, value] of executedBridgeRequests) {
    if (now - value.startedAt > REQUEST_DEDUP_TTL_MS) {
      executedBridgeRequests.delete(key)
    }
  }
  while (executedBridgeRequests.size > MAX_DEDUP_ENTRIES) {
    const oldest = executedBridgeRequests.keys().next().value
    if (oldest === undefined) break
    executedBridgeRequests.delete(oldest)
  }
}

export function serializeSnapshotEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const isSecret = entry.secret === true || entry.type === 'password'
  return {
    ref: entry.ref,
    component: entry.component,
    ...(typeof entry.label === 'string' && entry.label ? { label: entry.label } : {}),
    ...(typeof entry.placeholder === 'string' && entry.placeholder ? { placeholder: entry.placeholder } : {}),
    ...(!isSecret && entry.value !== undefined ? { value: entry.value } : {}),
    ...(entry.checked !== undefined ? { checked: entry.checked } : {}),
    ...(entry.open !== undefined ? { open: entry.open } : {}),
    ...(entry.disabled === true ? { disabled: true } : {}),
    ...(typeof entry.confirm === 'string' && entry.confirm ? { confirm: entry.confirm } : {}),
    ...(Array.isArray(entry.items) ? { items: entry.items.slice(0, 16) } : {}),
    ...(Array.isArray(entry.actions) ? { actions: entry.actions } : {}),
  }
}

function buildCompactControlsSummary(maxItems = 40): Array<Record<string, unknown>> {
  const bridge = typeof window !== 'undefined' ? window.__clinmeshAgent : undefined
  if (!bridge) return []
  return bridge
    .scopedSnapshot('main, form, section[aria-labelledby]')
    .slice(0, maxItems)
    .map(entry => {
      const raw = entry as unknown as Record<string, unknown>
      const isSecret = raw.secret === true || raw.type === 'password'
      return {
        ref: raw.ref,
        component: raw.component,
        ...(typeof raw.label === 'string' && raw.label ? { label: raw.label } : {}),
        ...(!isSecret && raw.value !== undefined ? { value: raw.value } : {}),
        ...(typeof raw.confirm === 'string' && raw.confirm ? { confirm: raw.confirm } : {}),
        ...(Array.isArray(raw.items) ? { itemCount: raw.items.length } : {}),
      }
    })
}

const SETTINGS_SECTION_PATH_MAP = new Map<string, string>(
  settingsRoutes.map(item => [item.key, item.path]),
)
const ALLOWED_SETTINGS_PATHS = new Set<string>(settingsRoutes.map(item => item.path))
const ALLOWED_CLINICAL_PATHS = new Set<string>(workspaceRoutes.map(item => item.path))
const SAFE_APP_ID_RE = /^[A-Za-z0-9._-]{1,120}$/
const SAFE_ANCHOR_RE = /^[A-Za-z0-9_-]{1,80}$/

export type SafeSpaceDestination =
  | { readonly ok: true; readonly space: AppSpaceId; readonly path: string; readonly anchor?: string | undefined }
  | { readonly ok: false; readonly error: string }

/**
 * Strict allowlist destination resolver preventing open redirects, traversal,
 * credential/role spoofing, or non-app URLs.
 */
export function resolveSafeSpaceDestination(
  payload: UiOpenSpacePayload,
  ctx: { readonly clinicalHomePath: string },
): SafeSpaceDestination {
  const clinicalHome = ALLOWED_CLINICAL_PATHS.has(ctx.clinicalHomePath) ? ctx.clinicalHomePath : '/'

  if (payload.path !== undefined) {
    const raw = payload.path.trim()
    if (
      !raw.startsWith('/')
      || raw.startsWith('//')
      || raw.includes('://')
      || raw.includes('\\')
      || raw.includes('..')
      || /[\s\u0000-\u001F\u007F]/.test(raw)
      || /(?:javascript|data|vbscript):/i.test(raw)
    ) {
      return { ok: false, error: `目标路径「${raw}」不在站内安全白名单中。` }
    }
    const cleanPath = raw.split('?')[0]?.split('#')[0] || '/'
    if (cleanPath === '/chat') return { ok: true, space: 'chat', path: '/chat' }
    if (cleanPath === '/agents') return { ok: true, space: 'agents', path: '/agents' }
    if (cleanPath === '/research') return { ok: true, space: 'research', path: raw }
    if (cleanPath === '/data') return { ok: true, space: 'data', path: raw }
    if (cleanPath === '/apps') return { ok: true, space: 'apps', path: '/apps' }
    const appStudioMatch = cleanPath.match(/^\/apps\/([^/]+)\/studio$/)
    if (appStudioMatch?.[1] && SAFE_APP_ID_RE.test(appStudioMatch[1])) {
      return { ok: true, space: 'apps', path: raw }
    }
    const appHostMatch = cleanPath.match(/^\/apps\/([^/]+)$/)
    if (appHostMatch?.[1] && SAFE_APP_ID_RE.test(appHostMatch[1])) {
      return { ok: true, space: 'apps', path: raw }
    }
    if (ALLOWED_SETTINGS_PATHS.has(cleanPath)) {
      const anchor = payload.settingsTarget?.anchor && SAFE_ANCHOR_RE.test(payload.settingsTarget.anchor)
        ? payload.settingsTarget.anchor
        : undefined
      return { ok: true, space: 'settings', path: cleanPath, anchor }
    }
    if (ALLOWED_CLINICAL_PATHS.has(cleanPath) || cleanPath === '/clinical' || cleanPath === '/outpatient') {
      // Clinical path is always normalized to the signed-in role's home route (never spoofs role switching)
      return { ok: true, space: 'clinical', path: clinicalHome }
    }
    return { ok: false, error: `不支持的站内路由路径「${cleanPath}」。` }
  }

  const space = payload.space
  if (space === 'clinical') return { ok: true, space: 'clinical', path: clinicalHome }
  if (space === 'chat') return { ok: true, space: 'chat', path: '/chat' }
  if (space === 'agents') return { ok: true, space: 'agents', path: '/agents' }
  if (space === 'research') return { ok: true, space: 'research', path: '/research' }
  if (space === 'data') return { ok: true, space: 'data', path: '/data' }
  if (space === 'apps') {
    const appId = payload.appsTarget?.appId
    if (appId && SAFE_APP_ID_RE.test(appId)) {
      const mode = payload.appsTarget?.mode === 'studio' ? '/studio' : ''
      return { ok: true, space: 'apps', path: `/apps/${encodeURIComponent(appId)}${mode}` }
    }
    return { ok: true, space: 'apps', path: '/apps' }
  }
  if (space === 'settings') {
    const section = payload.settingsTarget?.section
    const targetPath = (section ? SETTINGS_SECTION_PATH_MAP.get(section) : undefined) ?? '/settings'
    const anchor = payload.settingsTarget?.anchor && SAFE_ANCHOR_RE.test(payload.settingsTarget.anchor)
      ? payload.settingsTarget.anchor
      : undefined
    return { ok: true, space: 'settings', path: targetPath, anchor }
  }
  return { ok: false, error: '未指定合法的目标空间或站内路径。' }
}

function isJsdomLikeEnv(): boolean {
  return typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent ?? '')
}

async function waitForTargetSpaceReady(options: {
  readonly targetSpace: AppSpaceId
  readonly targetTab?: string | undefined
  readonly timeoutMs?: number | undefined
}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? (isJsdomLikeEnv() ? 150 : 4_200)
  const startedAt = Date.now()

  const isMatched = (): boolean => {
    const view = useSpaceNavigationStore.getState().activePlatformView
    if (view.space !== options.targetSpace) return false
    if (options.targetTab && view.activeTab && view.activeTab !== options.targetTab) {
      // Allow a brief grace period for sub-tab hydration
      return Date.now() - startedAt > Math.min(800, timeoutMs / 2)
    }
    return true
  }

  while (!isMatched() && Date.now() - startedAt < timeoutMs) {
    await new Promise<void>(resolve => {
      window.setTimeout(resolve, isJsdomLikeEnv() ? 16 : 60)
    })
  }

  // Yield two animation frames (or microtasks in jsdom) so React + @ui-sdk register controls
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function' && !isJsdomLikeEnv()) {
    await new Promise<void>(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve())))
  } else {
    await new Promise<void>(resolve => {
      window.setTimeout(resolve, 10)
    })
  }
}

export async function executeBrowserUiBridgeRequest(
  request: AgentUiBridgeRequest,
  context: {
    readonly sessionId: string
    readonly surface: UiBridgeSurface
  },
): Promise<SubmitAgentUiBridgeResultRequest> {
  const bridge = typeof window !== 'undefined' ? window.__clinmeshAgent : undefined
  let payload: Record<string, unknown> = {}
  try {
    payload = request.payloadJson ? JSON.parse(request.payloadJson) as Record<string, unknown> : {}
  } catch {
    return { ok: false, error: 'Invalid UI bridge payload JSON.' }
  }

  const presence = useAgentPresenceStore.getState()
  const navStore = useSpaceNavigationStore.getState()

  try {
    // 1. Global Platform View State Perception (works in ALL spaces including /chat!)
    if (request.action === 'getPlatformState') {
      const includeControls = payload.includeControlsSummary !== false
      presence.beginUiAction({
        category: 'perceive',
        headline: '正在识别当前平台空间与页面状态',
        badge: '识别状态',
        scan: true,
      })
      const platformView = navStore.getPlatformViewSnapshot()
      const controls = includeControls ? buildCompactControlsSummary(40) : []
      presence.finishUiAction(750)
      return {
        ok: true,
        resultJson: JSON.stringify({
          ok: true,
          platformView,
          canInteractInPlace: platformView.space !== 'chat',
          visibleTabs: platformView.availableTabs ?? [],
          visibleControlsSummary: controls,
          humanEditedLabels: bridge ? bridge.getHumanEditedLabels() : [],
        }),
      }
    }

    // 2. Cross-Space Navigation & Seamless Assistant Drawer Handoff (works from /chat and any space!)
    if (request.action === 'openSpace') {
      const parsed = uiOpenSpacePayloadSchema.safeParse(payload)
      if (!parsed.success) {
        return {
          ok: false,
          error: `ui_open_space 参数不合法：${parsed.error.issues[0]?.message ?? 'invalid payload'}`,
        }
      }
      const clinicalHomePath = hostAdapter?.getClinicalHomePath() ?? '/'
      const destination = resolveSafeSpaceDestination(parsed.data, { clinicalHomePath })
      if (!destination.ok) {
        return { ok: false, error: destination.error }
      }

      const currentView = navStore.getPlatformViewSnapshot()
      const shouldOpenDrawer = destination.space !== 'chat' && parsed.data.openAssistantDrawer !== false

      presence.beginUiAction({
        category: 'navigate',
        headline: `正在切换至「${destination.space}」空间`,
        badge: `跨空间 · ${destination.space}`,
      })

      // Stage space-specific deep-link targets before triggering navigation
      const cleanPath = applySafeDeepLinkQuery(destination.path)
      navStore.applyOpenSpaceTargets({
        dataStudioTarget: parsed.data.dataStudioTarget,
        researchTarget: parsed.data.researchTarget,
        appsTarget: parsed.data.appsTarget,
      })

      if (destination.space === 'chat') {
        useChatHandoffStore.getState().setHandoff({ sessionId: context.sessionId })
        navStore.setAssistantDrawerOpen(false)
        navStore.releasePinnedSession()
      } else if (shouldOpenDrawer) {
        navStore.openAssistantWithHandoff({
          sessionId: context.sessionId,
          fromSpace: currentView.space,
          handoffInFlight: true,
        })
      }

      // Execute route transition via permanent router adapter or host fallback
      if (hostAdapter) {
        await hostAdapter.navigate(cleanPath, destination.anchor)
      } else if (routerAdapter) {
        await routerAdapter.navigate({ to: cleanPath })
      } else {
        navStore.setHandoffInFlight(false)
        return { ok: false, error: '当前页面未挂载前端路由适配器，无法执行跨空间跳转。' }
      }

      const expectedTab = parsed.data.dataStudioTarget?.tab
        ?? parsed.data.researchTarget?.tab
        ?? parsed.data.appsTarget?.studioTab
        ?? parsed.data.tab
      await waitForTargetSpaceReady({
        targetSpace: destination.space,
        targetTab: expectedTab,
      })

      // If caller also passed a generic `tab` (e.g. clinical tab "病历记录"), run in-place navigate after route lands
      let tabSwitchResult: Record<string, unknown> | undefined
      if (parsed.data.tab && bridge && destination.space !== 'chat') {
        const navRes = await bridge.navigate(parsed.data.tab)
        tabSwitchResult = {
          ok: navRes.ok,
          matchedLabel: navRes.matchedLabel,
          matchedValue: navRes.matchedValue,
          ...(navRes.ok ? {} : { error: navRes.error }),
        }
      }

      navStore.setHandoffInFlight(false)
      presence.finishUiAction(1_000)

      const updatedView = useSpaceNavigationStore.getState().getPlatformViewSnapshot()
      return {
        ok: true,
        resultJson: JSON.stringify({
          ok: true,
          navigatedTo: cleanPath,
          space: destination.space,
          drawerHandedOff: shouldOpenDrawer,
          platformView: updatedView,
          visibleControlsSummary: buildCompactControlsSummary(30),
          ...(tabSwitchResult ? { tabSwitch: tabSwitchResult } : {}),
        }),
      }
    }

    // Guard in-place form operations when invoked directly while still in full-screen /chat
    if (
      context.surface === 'chat'
      && (request.action === 'stage' || request.action === 'act' || request.action === 'undoAgent')
    ) {
      return {
        ok: false,
        resultJson: JSON.stringify({
          ok: false,
          code: 'WRONG_SPACE_FOR_UI_ACTION',
          currentSpace: 'chat',
        }),
        error: '当前处于全屏聊天 /chat，未挂载临床或业务工作台控件。请先调用 ui_open_space 跳转到目标空间（如 clinical / data / research / apps），系统会自动在右侧抽屉续跑当前会话，再执行页面操作。',
      }
    }

    if (bridge === undefined) {
      return { ok: false, error: 'ClinMesh UI-SDK bridge is not mounted in this window.' }
    }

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
          platformView: navStore.getPlatformViewSnapshot(),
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
    navStore.setHandoffInFlight(false)
    presence.finishUiAction(600)
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export function dispatchPendingUiBridgeRequests(options: {
  readonly sessionId: string
  readonly requests: readonly AgentUiBridgeRequest[]
  readonly surface: UiBridgeSurface
  readonly submitResult: (
    sessionId: string,
    requestId: string,
    result: SubmitAgentUiBridgeResultRequest,
  ) => Promise<unknown>
  readonly onAgentUiEditsChange?: ((hasEdits: boolean) => void) | undefined
}): void {
  if (options.requests.length === 0) return
  pruneDedupMap()

  for (const req of options.requests) {
    if (executedBridgeRequests.has(req.requestId)) continue
    executedBridgeRequests.set(req.requestId, { status: 'running', startedAt: Date.now() })
    void executeBrowserUiBridgeRequest(req, {
      sessionId: options.sessionId,
      surface: options.surface,
    })
      .then(async (result) => {
        if (result.ok && (req.action === 'stage' || req.action === 'act')) {
          options.onAgentUiEditsChange?.(true)
          hostAdapter?.onAgentUiEditsChange?.(true)
        } else if (result.ok && req.action === 'undoAgent') {
          options.onAgentUiEditsChange?.(false)
          hostAdapter?.onAgentUiEditsChange?.(false)
        }
        await options.submitResult(options.sessionId, req.requestId, result)
      })
      .catch(() => {
        // Ignore transient network errors; server park deadline handles fallback cleanly.
      })
      .finally(() => {
        executedBridgeRequests.set(req.requestId, { status: 'settled', startedAt: Date.now() })
      })
  }
}

export function useUiBridgeDispatcher(options: {
  readonly sessionId: string | null
  readonly requests: readonly AgentUiBridgeRequest[]
  readonly surface: UiBridgeSurface
  readonly submitResult: (
    sessionId: string,
    requestId: string,
    result: SubmitAgentUiBridgeResultRequest,
  ) => Promise<unknown>
  readonly onAgentUiEditsChange?: ((hasEdits: boolean) => void) | undefined
}): void {
  const { onAgentUiEditsChange, requests, sessionId, submitResult, surface } = options
  useEffect(() => {
    if (sessionId === null || requests.length === 0) return
    dispatchPendingUiBridgeRequests({
      sessionId,
      requests,
      surface,
      submitResult,
      onAgentUiEditsChange,
    })
  }, [onAgentUiEditsChange, requests, sessionId, submitResult, surface])
}
