import {
  applyAppearanceToDom,
  readAppearancePreferences,
  writeAppearancePreferences,
} from '@clinmesh/ui/appearance'
import { WebApp } from '@clinmesh/web/application'
import { useCallback, useEffect, useRef, useState } from 'react'
import '../../../../web/src/shell/ui-agent-bridge.ts'
import '../../../../web/src/shell/agent-action-feedback.css'
import '../../../../web/src/shell/agent-presence-overlay.css'
import '../../../../web/src/shell/clinical-document-updates.css'
import '../../../../web/src/shell/workspace-card-layout.css'
import {
  SANDBOX_BRIEF_ARTIFACT_ID,
  SANDBOX_PRIMARY_SESSION_ID,
  installBrowserDemoRuntime,
  type BrowserDemoRuntimeHandle,
} from './demo-api-runtime.ts'
import { createSandboxMemoryHistory, type SandboxMemoryHistory } from './sandbox-history.ts'
import {
  SANDBOX_PROTOCOL_CHANNEL,
  isParentToSandboxMessage,
  sanitizeSandboxRoute,
  type SandboxColorMode,
  type SandboxToParentMessage,
} from './sandbox-protocol.ts'

const WEB_PREFERENCES_KEY = 'clinmesh.preferences:v1'
const ARTIFACT_PANEL_WIDTH_KEY = 'clinmesh.artifactPanel.width:v1'
const LLM_SETTINGS_KEY = 'clinmesh.llm-settings:v1'

function parseInitialParams(): {
  readonly route: string
  readonly mode: SandboxColorMode | null
  readonly autoplay: boolean
} {
  const params = new URLSearchParams(window.location.search)
  const route = sanitizeSandboxRoute(params.get('route'))
  const rawMode = params.get('mode')
  const mode: SandboxColorMode | null = rawMode === 'dark' || rawMode === 'light' ? rawMode : null
  const autoplay = params.get('autoplay') === '1'
  return { route, mode, autoplay }
}

function applySandboxColorMode(mode: SandboxColorMode): void {
  const root = document.documentElement
  root.classList.toggle('dark', mode === 'dark')
  root.classList.toggle('rp-dark', mode === 'dark')
  root.dataset.theme = mode
  root.style.colorScheme = mode

  try {
    window.localStorage.setItem(
      WEB_PREFERENCES_KEY,
      JSON.stringify({ fontSize: 'standard', locale: 'zh-CN', theme: mode }),
    )
    const current = readAppearancePreferences()
    const next = { ...current, colorMode: mode }
    writeAppearancePreferences(next)
    const appRoot = document.querySelector<HTMLElement>('.clinmesh-web-root')
    applyAppearanceToDom({
      prefs: next,
      resolvedMode: mode,
      resolvedMotionMode: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'reduced' : 'full',
      installedThemes: [],
      safeMode: false,
      previewThemeId: null,
      appRoot,
    })
  } catch {
    // Storage may be restricted in hardened browser profiles; DOM classes still apply cleanly.
  }
}

function postToParent(message: SandboxToParentMessage): void {
  if (typeof window === 'undefined' || window.parent === window) return
  try {
    window.parent.postMessage(message, window.location.origin)
  } catch {
    // Ignore cross-window messaging errors when opened standalone.
  }
}

interface SandboxBoot {
  readonly handle: BrowserDemoRuntimeHandle
  readonly history: SandboxMemoryHistory
  readonly initialRoute: string
  readonly initialAutoplay: boolean
}

let activeSandboxBoot: SandboxBoot | null = null

function getOrCreateSandboxBoot(): SandboxBoot {
  if (activeSandboxBoot !== null) return activeSandboxBoot
  const { route, mode, autoplay } = parseInitialParams()

  try {
    // Keep ArtifactPanel split pane compact inside embedded hero iframe.
    if (window.localStorage.getItem(ARTIFACT_PANEL_WIDTH_KEY) === null) {
      window.localStorage.setItem(ARTIFACT_PANEL_WIDTH_KEY, '400')
    }
    // Display the truthful local browser sandbox engine in the composer model picker.
    if (window.localStorage.getItem(LLM_SETTINGS_KEY) === null) {
      window.localStorage.setItem(LLM_SETTINGS_KEY, JSON.stringify({
        mockMode: true,
        provider: 'openai-compatible',
        baseUrl: '',
        apiKey: '',
        showLiveThinking: true,
        patient: {
          modelId: 'clinmesh-demo-synthetic-v1',
          reasoningEffort: 'off',
          thinkingMode: 'auto',
          localProviderId: 'sandbox-deterministic-v1',
        },
        assistant: {
          modelId: 'clinmesh-demo-synthetic-v1',
          reasoningEffort: 'medium',
          thinkingMode: 'auto',
          localProviderId: 'sandbox-deterministic-v1',
        },
      }))
    }
  } catch {
    // Ignore storage errors.
  }

  if (mode !== null) {
    applySandboxColorMode(mode)
  }

  const handle = installBrowserDemoRuntime({ stepDelayMs: 420 })
  const history = createSandboxMemoryHistory([route])

  const reducedMotion = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches

  activeSandboxBoot = {
    handle,
    history,
    initialRoute: route,
    initialAutoplay: autoplay && !reducedMotion,
  }
  return activeSandboxBoot
}

export default function SandboxAppMount(): React.JSX.Element {
  const [boot] = useState<SandboxBoot>(() => getOrCreateSandboxBoot())
  const autoplayRunIdRef = useRef(0)
  const autoplayActiveRef = useRef(false)
  const timersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())

  const clearAutoplayTimers = useCallback(() => {
    for (const timer of timersRef.current) clearTimeout(timer)
    timersRef.current.clear()
  }, [])

  const stopAutoplay = useCallback((abortRunningTurn: boolean) => {
    autoplayRunIdRef.current += 1
    clearAutoplayTimers()
    const wasPlaying = autoplayActiveRef.current
    autoplayActiveRef.current = false
    if (wasPlaying) {
      postToParent({
        channel: SANDBOX_PROTOCOL_CHANNEL,
        type: 'autoplay-state',
        playing: false,
      })
    }
    if (abortRunningTurn) {
      void window.fetch(`/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}/stop`, {
        method: 'POST',
      }).catch(() => undefined)
    }
  }, [clearAutoplayTimers])

  const scheduleStep = useCallback((runId: number, delayMs: number, fn: () => void) => {
    const timer = setTimeout(() => {
      timersRef.current.delete(timer)
      if (autoplayRunIdRef.current !== runId) return
      fn()
    }, delayMs)
    timersRef.current.add(timer)
  }, [])

  const startAutoplay = useCallback(() => {
    clearAutoplayTimers()
    const runId = autoplayRunIdRef.current + 1
    autoplayRunIdRef.current = runId
    autoplayActiveRef.current = true
    postToParent({
      channel: SANDBOX_PROTOCOL_CHANNEL,
      type: 'autoplay-state',
      playing: true,
    })

    // Reset to clean deterministic starting point and navigate to /chat
    boot.handle.runtime.reset()
    if (boot.history.location.pathname !== '/chat') {
      boot.history.push('/chat')
    }

    // Step 1: Dispatch a scripted clinical order turn (triggers live SSE + ClinicianApprovalCard)
    scheduleStep(runId, 700, () => {
      void window.fetch(`/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '请为林建国开立双抗处方并提交审批' }),
      }).catch(() => undefined)
    })

    // Step 2: Approve the high-risk prescription in-place after visitor sees the approval gate
    scheduleStep(runId, 3_600, () => {
      void window.fetch(`/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}`)
        .then(res => (res.ok ? res.json() : null))
        .then((detail: { pendingApprovals?: Array<{ approvalId: string }> } | null) => {
          if (autoplayRunIdRef.current !== runId) return
          const approvalId = detail?.pendingApprovals?.[0]?.approvalId
          if (!approvalId) return
          return window.fetch(
            `/api/agents/sessions/${SANDBOX_PRIMARY_SESSION_ID}/approvals/${encodeURIComponent(approvalId)}`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ approved: true }),
            },
          )
        })
        .catch(() => undefined)
    })

    // Step 3: Click the clinical briefing artifact card to open the real split-pane preview
    scheduleStep(runId, 5_600, () => {
      const card = document.querySelector<HTMLButtonElement>(
        `[data-cm-artifact-card="${SANDBOX_BRIEF_ARTIFACT_ID}"]`,
      )
      card?.click()
    })

    // Step 4: Hand complete control back to the visitor
    scheduleStep(runId, 7_600, () => {
      autoplayActiveRef.current = false
      postToParent({
        channel: SANDBOX_PROTOCOL_CHANNEL,
        type: 'autoplay-state',
        playing: false,
      })
    })
  }, [boot.handle.runtime, boot.history, clearAutoplayTimers, scheduleStep])

  // Subscribe to route changes & notify parent shell
  useEffect(() => {
    const unsub = boot.history.subscribe(({ location }) => {
      postToParent({
        channel: SANDBOX_PROTOCOL_CHANNEL,
        type: 'route-change',
        route: location.pathname,
      })
    })

    postToParent({
      channel: SANDBOX_PROTOCOL_CHANNEL,
      type: 'ready',
      route: boot.initialRoute,
      playing: boot.initialAutoplay,
    })

    if (boot.initialAutoplay) {
      startAutoplay()
    }

    return () => {
      unsub()
      clearAutoplayTimers()
    }
  }, [boot, clearAutoplayTimers, startAutoplay])

  // Listen for parent control messages (route switches, light/dark sync, autoplay start/stop)
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      if (event.origin !== window.location.origin) return
      if (!isParentToSandboxMessage(event.data)) return
      const msg = event.data

      if (msg.type === 'navigate') {
        stopAutoplay(false)
        const nextRoute = sanitizeSandboxRoute(msg.route)
        if (boot.history.location.pathname !== nextRoute) {
          boot.history.push(nextRoute)
        }
      } else if (msg.type === 'set-mode') {
        applySandboxColorMode(msg.mode)
      } else if (msg.type === 'autoplay') {
        if (msg.action === 'start') {
          startAutoplay()
        } else {
          stopAutoplay(true)
        }
      }
    }

    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [boot.history, startAutoplay, stopAutoplay])

  // Immediately yield control whenever the human interacts inside the sandbox
  useEffect(() => {
    const yieldToHuman = (): void => {
      if (autoplayActiveRef.current) {
        stopAutoplay(false)
      }
    }
    window.addEventListener('pointerdown', yieldToHuman, { capture: true })
    window.addEventListener('keydown', yieldToHuman, { capture: true })
    return () => {
      window.removeEventListener('pointerdown', yieldToHuman, { capture: true })
      window.removeEventListener('keydown', yieldToHuman, { capture: true })
    }
  }, [stopAutoplay])

  // Keep browser demo runtime alive across React StrictMode / dev HMR remounts; only clear timers.
  useEffect(() => () => {
    clearAutoplayTimers()
  }, [clearAutoplayTimers])

  return (
    <div className="cm-sandbox-shell" data-clinmesh-sandbox="live">
      <WebApp history={boot.history as unknown as NonNullable<NonNullable<Parameters<typeof WebApp>[0]>['history']>} />
    </div>
  )
}
