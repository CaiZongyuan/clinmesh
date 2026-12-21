import { assetHashSchema, parseAssetHashFromPath } from '@clinmesh/contracts/workspace-error'
import { z } from 'zod'

const RELOAD_KEY = 'clinmesh.workspace-reload:v1'
const MAX_RELOAD_PAIRS = 16
const reloadGuardSchema = z.strictObject({
  chunk: z.union([assetHashSchema, z.literal('unknown')]).optional(),
  pairs: z.array(z.string().min(1).max(32)).max(MAX_RELOAD_PAIRS),
})
type ReloadGuardState = z.infer<typeof reloadGuardSchema>

export const MODAL_OVERLAY_SELECTOR = [
  'dialog[open]',
  '[role="dialog"]:not([hidden]):not([aria-hidden="true"]):not([data-closed])',
  '[role="alertdialog"]:not([hidden]):not([aria-hidden="true"]):not([data-closed])',
  '[aria-modal="true"]:not([hidden]):not([aria-hidden="true"]):not([data-closed])',
].join(', ')
const OVERLAY_SELECTOR = `${MODAL_OVERLAY_SELECTOR}, [data-consultation-pip]:not([hidden]):not([aria-hidden="true"])`
const NON_TEXT_INPUT_TYPES = new Set([
  'button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit',
])

const beforeReloadHooks = new Set<() => void>()
const activePointerIds = new Set<number>()
let activeKeyboardInteraction = false
let inFlightMutations = 0
let pendingServerBuild: string | null = null
let listenersAttached = false
let observer: MutationObserver | null = null
let deferredCheckTimer: ReturnType<typeof setTimeout> | null = null
let deferredCheckRaf: number | null = null

export function assetHash(path: string): string | null {
  return parseAssetHashFromPath(path)
}

export function buildVersion(): string | null {
  if (typeof document === 'undefined') return null
  const entry = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/main-"]')
  return entry ? parseAssetHashFromPath(entry.src) : null
}

export function registerBeforeReload(hook: () => void): () => void {
  beforeReloadHooks.add(hook)
  return () => { beforeReloadHooks.delete(hook) }
}

function readReloadGuard(): ReloadGuardState | null {
  let raw: string | null
  try {
    raw = sessionStorage.getItem(RELOAD_KEY)
  } catch {
    return null
  }
  if (raw === null) return { pairs: [] }
  try {
    const parsed = reloadGuardSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : { pairs: [] }
  } catch {
    return { pairs: [] }
  }
}

function writeReloadGuard(next: ReloadGuardState): boolean {
  const parsed = reloadGuardSchema.safeParse(next)
  if (!parsed.success) return false
  try {
    sessionStorage.setItem(RELOAD_KEY, JSON.stringify(parsed.data))
    return true
  } catch {
    return false
  }
}

function hasReloadedForPair(pair: string): boolean {
  const state = readReloadGuard()
  if (state === null) return true
  return state.pairs.includes(pair)
}

export function reloadOnce(guardVersion?: string): boolean {
  const state = readReloadGuard()
  if (state === null) return false
  if (guardVersion === undefined) {
    const chunk = buildVersion() ?? 'unknown'
    if (state.chunk === chunk) return false
    if (!writeReloadGuard({ chunk, pairs: state.pairs })) return false
  } else {
    if (state.pairs.includes(guardVersion)) return false
    const nextPairs = [...state.pairs, guardVersion].slice(-MAX_RELOAD_PAIRS)
    if (!writeReloadGuard({
      ...(state.chunk === undefined ? {} : { chunk: state.chunk }),
      pairs: nextPairs,
    })) {
      return false
    }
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
  if (element instanceof HTMLElement && element.isContentEditable) {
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
  if (element instanceof HTMLTextAreaElement) {
    return !element.disabled && !element.readOnly
  }
  if (element instanceof HTMLInputElement) {
    return !element.disabled && !element.readOnly && !NON_TEXT_INPUT_TYPES.has((element.type || 'text').toLowerCase())
  }
  if (element instanceof HTMLSelectElement) {
    return !element.disabled
  }
  if (element.getAttribute('role') === 'textbox' && element.getAttribute('aria-readonly') !== 'true') {
    return true
  }
  return isContentEditable(element)
}

function hasVisibleMatch(selector: string): boolean {
  if (typeof document === 'undefined') return false
  for (const candidate of document.querySelectorAll(selector)) {
    if (candidate.closest('[hidden], [aria-hidden="true"], [data-closed]') === null) {
      return true
    }
  }
  return false
}

export function hasActiveModalOverlay(): boolean {
  return hasVisibleMatch(MODAL_OVERLAY_SELECTOR)
}

function hasOpenOverlay(): boolean {
  return hasVisibleMatch(OVERLAY_SELECTOR)
}

function canReloadSafely(): boolean {
  if (typeof document === 'undefined') return false
  if (inFlightMutations > 0) return false
  if (activePointerIds.size > 0 || activeKeyboardInteraction) return false
  if (isEditableElement(document.activeElement)) return false
  if (hasOpenOverlay()) return false
  return true
}

function clearDeferredCheck(): void {
  if (deferredCheckTimer !== null) {
    clearTimeout(deferredCheckTimer)
    deferredCheckTimer = null
  }
  if (deferredCheckRaf !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(deferredCheckRaf)
    deferredCheckRaf = null
  }
}

function detachListeners(): void {
  clearDeferredCheck()
  activePointerIds.clear()
  activeKeyboardInteraction = false
  if (!listenersAttached) return
  listenersAttached = false
  if (typeof document !== 'undefined') {
    document.removeEventListener('focusout', handleFocusOut, true)
    document.removeEventListener('pointerdown', handlePointerDown, true)
    document.removeEventListener('pointerup', handlePointerEnd, true)
    document.removeEventListener('pointercancel', handlePointerEnd, true)
    document.removeEventListener('keydown', handleKeyDown, true)
    document.removeEventListener('keyup', handleKeyUp, true)
    document.removeEventListener('click', handleClick)
    document.removeEventListener('visibilitychange', handleVisibilityChange)
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('blur', handleWindowBlur)
  }
  observer?.disconnect()
  observer = null
}

function schedulePostInteractionCheck(): void {
  clearDeferredCheck()
  if (pendingServerBuild === null) return
  deferredCheckTimer = setTimeout(() => {
    deferredCheckTimer = null
    if (
      typeof document !== 'undefined'
      && document.visibilityState === 'visible'
      && typeof requestAnimationFrame === 'function'
    ) {
      deferredCheckRaf = requestAnimationFrame(() => {
        deferredCheckRaf = null
        evaluatePendingReload()
      })
      return
    }
    evaluatePendingReload()
  }, 0)
}

function handleFocusOut(event: FocusEvent): void {
  if (event.relatedTarget instanceof Element && isEditableElement(event.relatedTarget)) {
    return
  }
  schedulePostInteractionCheck()
}

function handlePointerDown(event: Event): void {
  const pointerId = event instanceof PointerEvent ? event.pointerId : 0
  activePointerIds.add(pointerId)
  clearDeferredCheck()
}

function handlePointerEnd(event: Event): void {
  const pointerId = event instanceof PointerEvent ? event.pointerId : 0
  activePointerIds.delete(pointerId)
  if (activePointerIds.size === 0) {
    schedulePostInteractionCheck()
  }
}

function handleKeyDown(event: KeyboardEvent): void {
  if ((event.key === 'Enter' || event.key === ' ') && !isEditableElement(event.target instanceof Element ? event.target : null)) {
    activeKeyboardInteraction = true
    clearDeferredCheck()
  }
}

function handleKeyUp(event: KeyboardEvent): void {
  if (activeKeyboardInteraction && (event.key === 'Enter' || event.key === ' ')) {
    activeKeyboardInteraction = false
    schedulePostInteractionCheck()
  }
}

function handleClick(): void {
  if (pendingServerBuild !== null) {
    schedulePostInteractionCheck()
  }
}

function handleWindowBlur(): void {
  activePointerIds.clear()
  activeKeyboardInteraction = false
  schedulePostInteractionCheck()
}

function handleVisibilityChange(): void {
  evaluatePendingReload()
}

function attachListeners(): void {
  if (listenersAttached || typeof document === 'undefined') return
  listenersAttached = true
  document.addEventListener('focusout', handleFocusOut, true)
  document.addEventListener('pointerdown', handlePointerDown, true)
  document.addEventListener('pointerup', handlePointerEnd, true)
  document.addEventListener('pointercancel', handlePointerEnd, true)
  document.addEventListener('keydown', handleKeyDown, true)
  document.addEventListener('keyup', handleKeyUp, true)
  document.addEventListener('click', handleClick)
  document.addEventListener('visibilitychange', handleVisibilityChange)
  if (typeof window !== 'undefined') {
    window.addEventListener('blur', handleWindowBlur)
  }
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
  if (hasReloadedForPair(guard)) {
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
  if (hasReloadedForPair(guard)) {
    if (pendingServerBuild === parsed.data) {
      pendingServerBuild = null
      detachListeners()
    }
    return
  }
  pendingServerBuild = parsed.data
  evaluatePendingReload()
}
