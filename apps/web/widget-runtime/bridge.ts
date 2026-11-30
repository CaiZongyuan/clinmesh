import {
  ALLOWED_WIDGET_THEME_VARS,
  WIDGET_BRIDGE_CHANNEL,
  WIDGET_RUNTIME_EXPECTED_VERSION,
  WIDGET_SANDBOX_CSP_POLICY,
  clampWidgetHeight,
  type HostToWidgetMessage,
  type WidgetThemeSnapshot,
  type WidgetToHostMessage,
} from '../src/app/assistant/widget-runtime-protocol.ts'

const nativeApply = Reflect.apply
const nativePortPostMessage = MessagePort.prototype.postMessage
const nativePreventDefault = Event.prototype.preventDefault
const nativeComposedPath = Event.prototype.composedPath
const nativeMatches = Element.prototype.matches
const nativeGetAttribute = Element.prototype.getAttribute
const nativeGetElementById = Document.prototype.getElementById
const nativeScrollIntoView = Element.prototype.scrollIntoView

export interface WidgetBridgeHandle {
  send: (message: WidgetToHostMessage) => void
  measureAndReportHeight: (root: HTMLElement, options?: { silent?: boolean }) => number
  observeHeight: (root: HTMLElement) => void
  dispose: () => void
}

function lockSandboxEnvironment(): void {
  // 1. Activate strict CSP meta tag after the trusted runtime script & CSS have loaded.
  const existing = document.head.querySelector('meta[http-equiv="Content-Security-Policy"]')
  if (!existing) {
    const meta = document.createElement('meta')
    meta.httpEquiv = 'Content-Security-Policy'
    meta.content = WIDGET_SANDBOX_CSP_POLICY
    document.head.appendChild(meta)
  }

  // 2. Neutralize network & popup APIs as defense-in-depth alongside CSP connect-src 'none'.
  const blockedNetwork = () => {
    throw new DOMException('Network access is disabled inside the ClinMesh widget sandbox.', 'SecurityError')
  }
  const blockedFetch = () => Promise.reject(
    new DOMException('Network fetch is disabled inside the ClinMesh widget sandbox.', 'SecurityError'),
  )
  const defineLocked = (target: object, prop: string, value: unknown) => {
    try {
      Object.defineProperty(target, prop, {
        value,
        writable: false,
        configurable: false,
      })
    } catch {
      // Property may already be non-configurable in some environments
    }
  }
  defineLocked(window, 'fetch', blockedFetch)
  defineLocked(window, 'XMLHttpRequest', blockedNetwork)
  defineLocked(window, 'WebSocket', blockedNetwork)
  defineLocked(window, 'EventSource', blockedNetwork)
  defineLocked(window, 'open', () => null)
  if (typeof navigator !== 'undefined') {
    defineLocked(navigator, 'sendBeacon', () => false)
  }

  // 3. Navigation lockdown: block external links & form submits; permit smooth in-page #id scroll.
  const findTarget = (event: Event, selector: string): Element | null => {
    const path = nativeApply(nativeComposedPath, event, []) as EventTarget[]
    for (const node of path) {
      if (node instanceof Element && nativeApply(nativeMatches, node, [selector])) {
        return node
      }
    }
    return null
  }

  const handleClick = (event: Event) => {
    const mouse = event as MouseEvent
    const link = findTarget(event, 'a[href], area[href]')
    if (!link) return
    nativeApply(nativePreventDefault, event, [])
    if (mouse.ctrlKey || mouse.metaKey || mouse.shiftKey || mouse.altKey || mouse.button !== 0) {
      return
    }
    const href = (nativeApply(nativeGetAttribute, link, ['href']) as string | null) ?? ''
    if (href.startsWith('#') && href.length > 1) {
      let id = href.slice(1)
      try {
        id = decodeURIComponent(id)
      } catch {
        // Keep raw fragment
      }
      const el = nativeApply(nativeGetElementById, document, [id]) as Element | null
      if (el) {
        nativeApply(nativeScrollIntoView, el, [{ behavior: 'smooth', block: 'nearest' }])
      }
    }
  }

  window.addEventListener('click', handleClick, true)
  window.addEventListener('auxclick', handleClick, true)
  window.addEventListener('submit', (event) => {
    nativeApply(nativePreventDefault, event, [])
  }, true)
}

export function applyWidgetTheme(theme: WidgetThemeSnapshot): void {
  const root = document.documentElement
  root.classList.toggle('dark', theme.dark)
  root.dataset.motion = theme.reducedMotion ? 'reduced' : 'full'
  for (const key of ALLOWED_WIDGET_THEME_VARS) {
    const value = theme.vars[key]
    if (typeof value === 'string' && value.length > 0 && value.length <= 240 && !/url\s*\(|expression\s*\(|@import/i.test(value)) {
      root.style.setProperty(key, value)
    }
  }
}

function parseHandshakeParams(): { nonce: string; autosize: boolean } {
  const rawHash = window.location.hash.startsWith('#')
    ? window.location.hash.slice(1)
    : window.location.hash
  const params = new URLSearchParams(rawHash)
  return {
    nonce: params.get('nonce') ?? '',
    autosize: params.get('autosize') !== '0',
  }
}

function isValidWidgetThemeSnapshot(value: unknown): value is WidgetThemeSnapshot {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const theme = value as Record<string, unknown>
  if (typeof theme.dark !== 'boolean' || typeof theme.reducedMotion !== 'boolean') return false
  if (typeof theme.vars !== 'object' || theme.vars === null || Array.isArray(theme.vars)) return false
  return true
}

function isHostToWidgetMessage(data: unknown): data is HostToWidgetMessage {
  if (typeof data !== 'object' || data === null) return false
  const rec = data as Record<string, unknown>
  if (rec.type === 'theme' && isValidWidgetThemeSnapshot(rec.theme)) return true
  if (rec.type === 'preview' && typeof rec.html === 'string' && typeof rec.revision === 'number' && Number.isFinite(rec.revision)) return true
  if (rec.type === 'render' && typeof rec.html === 'string' && (rec.kind === 'html' || rec.kind === 'svg')) return true
  if (rec.type === 'destroy') return true
  return false
}

export function initializeWidgetBridge(
  onMessage: (message: HostToWidgetMessage) => void,
): WidgetBridgeHandle {
  const { nonce, autosize } = parseHandshakeParams()
  if (autosize) {
    document.documentElement.dataset.cmAutosize = 'true'
  }
  lockSandboxEnvironment()

  const channel = new MessageChannel()
  const port = channel.port1
  let disposed = false
  let resizeObserver: ResizeObserver | null = null
  let rafId = 0
  let lastReportedHeight = 0

  const send = (message: WidgetToHostMessage) => {
    if (disposed) return
    try {
      nativeApply(nativePortPostMessage, port, [message])
    } catch {
      // Port may already be closed during unmount
    }
  }

  port.onmessage = (event: MessageEvent) => {
    if (disposed) return
    if (!isHostToWidgetMessage(event.data)) return
    onMessage(event.data)
  }

  window.addEventListener('error', (event) => {
    const msg = event.message || (event.error instanceof Error ? event.error.message : '小组件运行时发生未捕获错误')
    send({ type: 'error', message: String(msg).slice(0, 600), phase: 'runtime' })
  })

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason instanceof Error ? event.reason.message : String(event.reason ?? '未处理的异步异常')
    send({ type: 'error', message: reason.slice(0, 600), phase: 'runtime' })
  })

  const measureAndReportHeight = (root: HTMLElement, options?: { silent?: boolean }): number => {
    const rectHeight = root.getBoundingClientRect().height
    const scrollHeight = root.scrollHeight
    const rawHeight = Math.max(rectHeight, scrollHeight)
    const height = clampWidgetHeight(rawHeight)
    if (autosize) {
      document.documentElement.dataset.cmOverflow = rawHeight > 3_200 ? 'true' : 'false'
    }
    if (Math.abs(height - lastReportedHeight) >= 2) {
      lastReportedHeight = height
      if (!options?.silent) {
        send({ type: 'resize', height })
      }
    }
    return height
  }

  const observeHeight = (root: HTMLElement) => {
    resizeObserver?.disconnect()
    if (typeof ResizeObserver === 'undefined') return
    resizeObserver = new ResizeObserver(() => {
      if (rafId !== 0) return
      rafId = window.requestAnimationFrame(() => {
        rafId = 0
        measureAndReportHeight(root)
      })
    })
    resizeObserver.observe(root)
  }

  // Hand private port2 to parent once with our URL hash nonce so generated widget JS can never spoof control frames.
  if (window.parent && window.parent !== window) {
    window.parent.postMessage(
      {
        channel: WIDGET_BRIDGE_CHANNEL,
        type: 'port-offer',
        nonce,
        runtimeVersion: WIDGET_RUNTIME_EXPECTED_VERSION,
      },
      '*',
      [channel.port2],
    )
  }

  send({ type: 'ready', runtimeVersion: WIDGET_RUNTIME_EXPECTED_VERSION })

  return {
    send,
    measureAndReportHeight,
    observeHeight,
    dispose: () => {
      disposed = true
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId)
        rafId = 0
      }
      resizeObserver?.disconnect()
      resizeObserver = null
      try {
        port.close()
      } catch {
        // Ignore
      }
    },
  }
}
