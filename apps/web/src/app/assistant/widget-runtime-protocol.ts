export const WIDGET_RUNTIME_PATH = '/widget-runtime/index.html'
export const WIDGET_BRIDGE_CHANNEL = 'clinmesh-widget-rt' as const
// Kept in sync with WIDGET_RUNTIME_VERSION in @clinmesh/contracts/artifacts (verified by unit tests)
// without importing zod into the isolated browser widget runtime chunk.
export const WIDGET_RUNTIME_EXPECTED_VERSION = 'cm-widget-rt-v1' as const

export const WIDGET_SANDBOX_CSP_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "connect-src 'none'",
  "worker-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ')

export const ALLOWED_WIDGET_THEME_VARS = [
  '--background',
  '--foreground',
  '--card',
  '--card-foreground',
  '--popover',
  '--popover-foreground',
  '--primary',
  '--primary-foreground',
  '--secondary',
  '--secondary-foreground',
  '--muted',
  '--muted-foreground',
  '--accent',
  '--accent-foreground',
  '--border',
  '--input',
  '--ring',
  '--info',
  '--success',
  '--warning',
  '--destructive',
  '--chart-1',
  '--chart-2',
  '--chart-3',
  '--chart-4',
  '--chart-5',
  '--radius',
  '--font-sans',
  '--font-mono',
] as const

export type AllowedWidgetThemeVar = (typeof ALLOWED_WIDGET_THEME_VARS)[number]

export interface WidgetThemeSnapshot {
  vars: Partial<Record<AllowedWidgetThemeVar, string>>
  dark: boolean
  reducedMotion: boolean
}

export interface WidgetPortOfferMessage {
  channel: typeof WIDGET_BRIDGE_CHANNEL
  type: 'port-offer'
  nonce: string
  runtimeVersion: string
}

export type HostToWidgetMessage =
  | { type: 'theme'; theme: WidgetThemeSnapshot }
  | { type: 'preview'; html: string; revision: number }
  | { type: 'render'; html: string; kind: 'html' | 'svg' }
  | { type: 'destroy' }

export type WidgetToHostMessage =
  | { type: 'ready'; runtimeVersion: string }
  | { type: 'rendered'; mode: 'preview' | 'final'; height: number }
  | { type: 'resize'; height: number }
  | { type: 'error'; message: string; phase: 'sanitize' | 'script' | 'runtime' }

export function buildWidgetRuntimeSrc(nonce: string, autosize = true): string {
  const params = new URLSearchParams({
    nonce,
    rt: WIDGET_RUNTIME_EXPECTED_VERSION,
    autosize: autosize ? '1' : '0',
  })
  return `${WIDGET_RUNTIME_PATH}#${params.toString()}`
}

export function createWidgetBridgeNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16)
    crypto.getRandomValues(bytes)
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

export function isSafeWidgetThemeVarValue(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return false
  }
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 240) return false
  if (/[;{}<>\\]|\/\*|\*\//.test(trimmed)) return false
  if (
    /url\s*\(|expression\s*\(|@(?:import|namespace)\b/i.test(trimmed)
    || /(?<![a-z0-9_-])(?:-webkit-)?image-set\s*\(/i.test(trimmed)
    || /(?<![a-z0-9_-])(?:-moz-binding|behavior)(?=$|[^a-z0-9_-])/i.test(trimmed)
  ) {
    return false
  }
  return true
}

export function readHostWidgetThemeSnapshot(): WidgetThemeSnapshot {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return { vars: {}, dark: false, reducedMotion: false }
  }
  const root = document.documentElement
  const computed = getComputedStyle(root)
  const vars: Partial<Record<AllowedWidgetThemeVar, string>> = {}
  for (const key of ALLOWED_WIDGET_THEME_VARS) {
    const val = computed.getPropertyValue(key).trim()
    if (isSafeWidgetThemeVarValue(val)) {
      vars[key] = val
    }
  }
  return {
    vars,
    dark: root.classList.contains('dark'),
    reducedMotion: root.dataset.motion === 'reduced',
  }
}

export function isWidgetPortOfferMessage(data: unknown): data is WidgetPortOfferMessage {
  if (typeof data !== 'object' || data === null) return false
  const rec = data as Record<string, unknown>
  return (
    rec.channel === WIDGET_BRIDGE_CHANNEL
    && rec.type === 'port-offer'
    && typeof rec.nonce === 'string'
    && rec.nonce.length >= 8
    && typeof rec.runtimeVersion === 'string'
  )
}

export function parseWidgetToHostMessage(data: unknown): WidgetToHostMessage | null {
  if (typeof data !== 'object' || data === null) return null
  const rec = data as Record<string, unknown>
  if (rec.type === 'ready' && typeof rec.runtimeVersion === 'string') {
    return { type: 'ready', runtimeVersion: rec.runtimeVersion }
  }
  if (
    rec.type === 'rendered'
    && (rec.mode === 'preview' || rec.mode === 'final')
    && typeof rec.height === 'number'
    && Number.isFinite(rec.height)
  ) {
    return { type: 'rendered', mode: rec.mode, height: clampWidgetHeight(rec.height) }
  }
  if (
    rec.type === 'resize'
    && typeof rec.height === 'number'
    && Number.isFinite(rec.height)
  ) {
    return { type: 'resize', height: clampWidgetHeight(rec.height) }
  }
  if (
    rec.type === 'error'
    && typeof rec.message === 'string'
    && (rec.phase === 'sanitize' || rec.phase === 'script' || rec.phase === 'runtime')
  ) {
    return {
      type: 'error',
      message: rec.message.slice(0, 600),
      phase: rec.phase,
    }
  }
  return null
}

export function clampWidgetHeight(rawHeight: number): number {
  if (!Number.isFinite(rawHeight)) return 160
  return Math.max(56, Math.min(3_200, Math.ceil(rawHeight)))
}
