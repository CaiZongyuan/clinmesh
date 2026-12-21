import { assetHashSchema } from '@clinmesh/contracts/workspace-error'

const RELOAD_KEY = 'clinmesh.workspace-reload:v1'
const OVERLAY_SELECTOR = [
  'dialog[open]',
  '[role="dialog"]:not([hidden]):not([aria-hidden="true"]):not([data-closed])',
  '[role="alertdialog"]:not([hidden]):not([aria-hidden="true"]):not([data-closed])',
  '[aria-modal="true"]:not([hidden]):not([aria-hidden="true"]):not([data-closed])',
  '[data-consultation-pip]:not([hidden]):not([aria-hidden="true"])',
].join(', ')
const NON_TEXT_INPUT_TYPES = new Set([
  'button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit',
])

const beforeReloadHooks = new Set<() => void>()
let inFlightMutations = 0
let pendingServerBuild: string | null = null
let listenersAttached = false
let observer: MutationObserver | null = null
let deferredCheckTimer: ReturnType<typeof setTimeout> | null = null

export function assetHash(path: string): string | null {
  if (!path.endsWith('.js') || path.at(-12) !== '-') return null
  return assetHashSchema.safeParse(path.slice(-11, -3)).data ?? null
}

export function buildVersion(): string | null {
  if (typeof document === 'undefined') return null
  const entry = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/main-"]')
  return entry ? assetHash(entry.src) : null
}

export function registerBeforeReload(hook: () => void): () => void {
  beforeReloadHooks.add(hook)
  return () => { beforeReloadHooks.delete(hook) }
}

function hasReloadedFor(version: string): boolean {
  try {
    return sessionStorage.getItem(RELOAD_KEY) === version
  } catch {
    return true
  }
}

export function reloadOnce(guardVersion?: string): boolean {
  try {
    const version = guardVersion ?? buildVersion() ?? 'unknown'
    if (sessionStorage.getItem(RELOAD_KEY) === version) return false
    sessionStorage.setItem(RELOAD_KEY, version)
  } catch {
    // Without a persistent guard only an explicit user retry is safe.
    return false
  }
  for (const hook of beforeReloadHooks) {
    try {
      hook()
    } catch {
      // Snapshot persistence must never block reloading into a fresh build.
    }
  }
  location.reload()
  return true
}

function isContentEditable(element: Element): boolean {
  if ('isContentEditable' in element && (element as HTMLElement).isContentEditable === true) {
    return true
  }
  let current: Element | null = element
  while (current !== null) {
    const attr = current.getAttribute('contenteditable')
    if (attr !== null) {
      const normalized = attr.toLowerCase()
      return normalized === '' || normalized === 'true' || normalized === 'plaintext-only'
    }
    current = current.parentElement
  }
  return false
}

function isEditableElement(element: Element | null): boolean {
  if (element === null) return false
  const tag = element.tagName.toUpperCase()
  if (tag === 'TEXTAREA') {
    const textarea = element as HTMLTextAreaElement
    return !textarea.disabled && !textarea.readOnly
  }
  if (tag === 'INPUT') {
    const input = element as HTMLInputElement
    return !input.disabled && !input.readOnly && !NON_TEXT_INPUT_TYPES.has((input.type || 'text').toLowerCase())
  }
  if (tag === 'SELECT') {
    return !(element as HTMLSelectElement).disabled
  }
  if (element.getAttribute('role') === 'textbox' && element.getAttribute('aria-readonly') !== 'true') {
    return true
  }
  return isContentEditable(element)
}

function hasOpenOverlay(): boolean {
  if (typeof document === 'undefined') return false
  for (const candidate of document.querySelectorAll(OVERLAY_SELECTOR)) {
    if (candidate.closest('[hidden], [aria-hidden="true"], [data-closed]') === null) {
      return true
    }
  }
  return false
}

function canReloadSafely(): boolean {
  if (typeof document === 'undefined') return false
  if (inFlightMutations > 0) return false
  if (isEditableElement(document.activeElement)) return false
  if (hasOpenOverlay()) return false
  return true
}

function clearDeferredCheck(): void {
  if (deferredCheckTimer !== null) {
    clearTimeout(deferredCheckTimer)
    deferredCheckTimer = null
  }
}

function detachListeners(): void {
  clearDeferredCheck()
  if (!listenersAttached) return
  listenersAttached = false
  if (typeof document !== 'undefined') {
    document.removeEventListener('focusout', handleFocusOut, true)
    document.removeEventListener('visibilitychange', handleVisibilityChange)
  }
  observer?.disconnect()
  observer = null
}

function scheduleDeferredCheck(): void {
  if (deferredCheckTimer !== null || pendingServerBuild === null) return
  deferredCheckTimer = setTimeout(() => {
    deferredCheckTimer = null
    evaluatePendingReload()
  }, 0)
}

function handleFocusOut(event: FocusEvent): void {
  if (event.relatedTarget instanceof Element && isEditableElement(event.relatedTarget)) {
    return
  }
  scheduleDeferredCheck()
}

function handleVisibilityChange(): void {
  evaluatePendingReload()
}

function attachListeners(): void {
  if (listenersAttached || typeof document === 'undefined') return
  listenersAttached = true
  document.addEventListener('focusout', handleFocusOut, true)
  document.addEventListener('visibilitychange', handleVisibilityChange)
  if (typeof MutationObserver !== 'undefined' && document.body !== null) {
    observer = new MutationObserver(() => {
      evaluatePendingReload()
    })
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['open', 'hidden', 'aria-hidden', 'aria-modal', 'role', 'data-closed', 'data-consultation-pip'],
    })
  }
}

function evaluatePendingReload(): void {
  if (pendingServerBuild === null) {
    detachListeners()
    return
  }
  const current = buildVersion()
  if (current === null || pendingServerBuild === current) {
    pendingServerBuild = null
    detachListeners()
    return
  }
  const guard = `${current}->${pendingServerBuild}`
  if (hasReloadedFor(guard)) {
    pendingServerBuild = null
    detachListeners()
    return
  }
  if (!canReloadSafely()) {
    attachListeners()
    return
  }
  pendingServerBuild = null
  detachListeners()
  reloadOnce(guard)
}

export function beginApiMutation(): void {
  inFlightMutations += 1
}

export function endApiMutation(): void {
  if (inFlightMutations > 0) inFlightMutations -= 1
  if (inFlightMutations === 0) evaluatePendingReload()
}

export function observeServerBuildVersion(rawHeader: string | null): void {
  if (rawHeader === null) return
  const current = buildVersion()
  if (current === null) return
  const parsed = assetHashSchema.safeParse(rawHeader)
  if (!parsed.success || parsed.data === current) return
  const guard = `${current}->${parsed.data}`
  if (hasReloadedFor(guard)) {
    pendingServerBuild = null
    detachListeners()
    return
  }
  pendingServerBuild = parsed.data
  evaluatePendingReload()
}
