import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

export type ScrollOwnerKind = 'jump' | 'fold' | 'reader' | 'composer' | 'follow' | 'process'

/**
 * Explicit scroll ownership priority table preventing scroll-tug-of-war between
 * user navigation/reading and automated streaming follow or process expansion.
 */
export const SCROLL_OWNER_PRIORITY: Readonly<Record<ScrollOwnerKind, number>> = {
  jump: 6,
  fold: 5,
  reader: 4,
  composer: 3,
  follow: 2,
  process: 1,
}

export function canClaimScrollOwner(
  current: ScrollOwnerKind | null,
  incoming: ScrollOwnerKind,
): boolean {
  if (current === null) return true
  return SCROLL_OWNER_PRIORITY[incoming] >= SCROLL_OWNER_PRIORITY[current]
}

const REVEAL_STEP_COUNT = 8
const REVEAL_STEP_NAMES = Array.from(
  { length: REVEAL_STEP_COUNT },
  (_, index) => `cm-stream-reveal-${index}`,
)

const CIRCUIT_SLOW_FRAME_MS = 50
const CIRCUIT_MAX_FRAME_MS = 1_000
const CIRCUIT_CONSECUTIVE_LIMIT = 4
const CIRCUIT_COOLDOWN_MS = 3_000

/**
 * Pure frame-drop circuit breaker evaluation for `::highlight()` streaming reveals.
 * Trips after 4 consecutive slow frames (>50ms, excluding background-tab wake spikes >=1s).
 */
export function shouldTripRevealCircuit(
  consecutiveSlowFrames: number,
  frameDeltaMs: number,
): { nextCount: number; tripped: boolean } {
  if (frameDeltaMs > CIRCUIT_SLOW_FRAME_MS && frameDeltaMs < CIRCUIT_MAX_FRAME_MS) {
    const next = consecutiveSlowFrames + 1
    if (next >= CIRCUIT_CONSECUTIVE_LIMIT) {
      return { nextCount: 0, tripped: true }
    }
    return { nextCount: next, tripped: false }
  }
  return { nextCount: 0, tripped: false }
}

interface ActiveRevealRun {
  range: Range
  startTime: number
  durationMs: number
}

interface HighlightRegistryLike {
  get(name: string): Set<Range> | undefined
  set(name: string, highlight: Set<Range>): void
  delete(name: string): boolean
}

function getHighlightRegistry(): HighlightRegistryLike | null {
  if (typeof window === 'undefined' || typeof CSS === 'undefined') return null
  const cssAny = CSS as unknown as { highlights?: HighlightRegistryLike }
  const HighlightCtor = (window as unknown as { Highlight?: new () => Set<Range> }).Highlight
  if (!cssAny.highlights || typeof HighlightCtor !== 'function') return null
  return cssAny.highlights
}

const activeRevealRuns = new Set<ActiveRevealRun>()
let revealRafId: number | null = null
let stepHighlightObjects: Set<Range>[] | null = null
let lastRevealFrameAt = 0
let consecutiveSlowFrames = 0
let circuitPausedUntil = 0

function clearHighlightBuckets(registry: HighlightRegistryLike): void {
  const buckets = ensureHighlightBuckets(registry)
  for (const bucket of buckets) {
    bucket.clear()
  }
}

function ensureHighlightBuckets(registry: HighlightRegistryLike): Set<Range>[] {
  if (stepHighlightObjects !== null) return stepHighlightObjects
  const HighlightCtor = (window as unknown as { Highlight: new () => Set<Range> }).Highlight
  stepHighlightObjects = REVEAL_STEP_NAMES.map((name) => {
    const existing = registry.get(name)
    if (existing) return existing
    const created = new HighlightCtor()
    registry.set(name, created)
    return created
  })
  return stepHighlightObjects
}

function tickRevealLoop(now: number): void {
  revealRafId = null
  const registry = getHighlightRegistry()
  if (registry === null) {
    activeRevealRuns.clear()
    lastRevealFrameAt = 0
    return
  }

  // Pause highlight loop immediately while the document is hidden
  if (typeof document !== 'undefined' && document.hidden) {
    clearHighlightBuckets(registry)
    activeRevealRuns.clear()
    lastRevealFrameAt = 0
    return
  }

  if (lastRevealFrameAt > 0) {
    const { nextCount, tripped } = shouldTripRevealCircuit(
      consecutiveSlowFrames,
      now - lastRevealFrameAt,
    )
    consecutiveSlowFrames = nextCount
    if (tripped) {
      circuitPausedUntil = now + CIRCUIT_COOLDOWN_MS
      clearHighlightBuckets(registry)
      activeRevealRuns.clear()
      lastRevealFrameAt = 0
      return
    }
  }
  lastRevealFrameAt = now

  const buckets = ensureHighlightBuckets(registry)
  for (const bucket of buckets) {
    bucket.clear()
  }

  for (const run of Array.from(activeRevealRuns)) {
    if (!run.range.startContainer.isConnected || !run.range.endContainer.isConnected) {
      activeRevealRuns.delete(run)
      continue
    }
    const elapsed = now - run.startTime
    if (elapsed >= run.durationMs) {
      activeRevealRuns.delete(run)
      continue
    }
    const progress = Math.max(0, Math.min(0.999, elapsed / run.durationMs))
    const step = Math.floor(progress * REVEAL_STEP_COUNT)
    buckets[step]?.add(run.range)
  }

  if (activeRevealRuns.size > 0 && typeof window !== 'undefined') {
    revealRafId = window.requestAnimationFrame(tickRevealLoop)
  } else {
    lastRevealFrameAt = 0
    consecutiveSlowFrames = 0
  }
}

function scheduleRevealTick(): void {
  if (revealRafId !== null || typeof window === 'undefined') return
  revealRafId = window.requestAnimationFrame(tickRevealLoop)
}

function collectTextNodes(root: HTMLElement): Text[] {
  const nodes: Text[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let current = walker.nextNode()
  while (current !== null) {
    if (current.nodeType === Node.TEXT_NODE && (current.textContent?.length ?? 0) > 0) {
      nodes.push(current as Text)
    }
    current = walker.nextNode()
  }
  return nodes
}

export function isReducedMotionActive(): boolean {
  if (typeof document === 'undefined') return true
  if (document.documentElement.dataset.motion === 'reduced') return true
  if (document.documentElement.dataset.motion === 'full') return false
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  }
  return false
}

let sleepSubscriberCount = 0

function syncDocumentSleepState(): void {
  if (typeof document === 'undefined') return
  if (document.hidden) {
    document.documentElement.dataset.cmAsleep = 'true'
  } else {
    delete document.documentElement.dataset.cmAsleep
  }
}

/**
 * Reference-counted `visibilitychange` hook that stamps `data-cm-asleep="true"`
 * on `<html>` while the tab is hidden so compositor loops (shimmer, orbit dots,
 * pulse indicators) pause cleanly with zero background GPU cost.
 */
export function useDocumentSleepAttribute(): void {
  useEffect(() => {
    if (typeof document === 'undefined') return
    sleepSubscriberCount += 1
    if (sleepSubscriberCount === 1) {
      syncDocumentSleepState()
      document.addEventListener('visibilitychange', syncDocumentSleepState)
    }
    return () => {
      sleepSubscriberCount = Math.max(0, sleepSubscriberCount - 1)
      if (sleepSubscriberCount === 0) {
        document.removeEventListener('visibilitychange', syncDocumentSleepState)
        delete document.documentElement.dataset.cmAsleep
      }
    }
  }, [])
}

/**
 * Clean-room incremental text fade-in powered by the CSS Custom Highlight API (`::highlight()`).
 * Only newly appended character offsets receive transient opacity steps (0..7) so existing
 * text never flickers. Includes a frame-drop circuit breaker and graceful degradation when
 * `CSS.highlights` is unavailable.
 */
export function useStreamingTextReveal(
  containerRef: RefObject<HTMLElement | null>,
  textLength: number,
  streaming: boolean,
  enabled: boolean,
): void {
  const previousLenRef = useRef<number>(streaming ? 0 : textLength)
  const ownedRunsRef = useRef<Set<ActiveRevealRun>>(new Set())

  useEffect(() => {
    const owned = ownedRunsRef.current
    return () => {
      for (const run of owned) {
        activeRevealRuns.delete(run)
      }
      owned.clear()
    }
  }, [])

  useEffect(() => {
    const el = containerRef.current
    if (!streaming || !enabled || el === null || isReducedMotionActive()) {
      previousLenRef.current = textLength
      if (el !== null) {
        el.removeAttribute('data-cm-reveal-run')
      }
      return
    }

    const prevLen = previousLenRef.current
    previousLenRef.current = textLength
    if (textLength <= prevLen) return

    if (typeof document !== 'undefined' && document.hidden) return
    const now = performance.now()
    if (now < circuitPausedUntil) return

    const registry = getHighlightRegistry()
    if (registry === null) {
      el.dataset.cmRevealFallback = 'true'
      return
    }

    const textNodes = collectTextNodes(el)
    if (textNodes.length === 0) return

    let totalDomChars = 0
    for (const node of textNodes) {
      totalDomChars += node.textContent?.length ?? 0
    }
    const deltaChars = Math.min(totalDomChars, Math.max(1, textLength - prevLen))
    const startOffsetGlobal = Math.max(0, totalDomChars - deltaChars)

    let cursor = 0
    const durationMs = 240
    for (const node of textNodes) {
      const len = node.textContent?.length ?? 0
      const nodeStart = cursor
      const nodeEnd = cursor + len
      cursor = nodeEnd
      if (nodeEnd <= startOffsetGlobal) continue
      const localStart = Math.max(0, startOffsetGlobal - nodeStart)
      if (localStart >= len) continue
      const range = document.createRange()
      range.setStart(node, localStart)
      range.setEnd(node, len)
      const parentEl = node.parentElement
      if (parentEl && !parentEl.hasAttribute('data-cm-reveal-run')) {
        parentEl.setAttribute('data-cm-reveal-run', '')
      }
      const run: ActiveRevealRun = { range, startTime: now, durationMs }
      activeRevealRuns.add(run)
      ownedRunsRef.current.add(run)
    }

    if (ownedRunsRef.current.size > 0) {
      scheduleRevealTick()
    }
  }, [containerRef, enabled, streaming, textLength])
}

export interface CompositorSmoothFollowOptions {
  viewportRef: RefObject<HTMLElement | null>
  contentRef: RefObject<HTMLElement | null>
  streaming: boolean
  enabled: boolean
  /**
   * When true, once the active assistant turn emits its first prose block
   * (`[data-streaming="true"] [data-cm-first-prose="true"]`), anchor that opening
   * line near the top of the reading viewport and yield scroll ownership to the reader
   * so long streaming answers never push line 1 off-screen.
   */
  anchorFirstProse?: boolean | undefined
  /** Unique identifier of the active streaming assistant turn so anchoring runs once per turn. */
  turnKey?: string | null | undefined
}

const READER_INTENT_KEYS = new Set(['PageUp', 'ArrowUp', 'Home'])

/**
 * Clean-room compositor smooth scroll-follow + first-line prose anchoring layered over MessageScroller.
 * - Uses explicit scroll-owner priority (`jump > fold > reader > composer > follow > process`).
 * - When content grows while following the bottom edge, animates a compositor-only
 *   `translate3d(0, dy, 0)` offset back to 0 (clamped to chunk interval, <= 240ms) and
 *   counter-pins sticky reasoning headers to prevent visual jitter.
 * - Cancels instantly upon any reader `wheel`, `touchstart`, scrollbar `pointerdown`, or upward `keydown`.
 * - When `anchorFirstProse` is enabled, pins the opening line of the streaming reply once and
 *   yields tail-follow to the reader so they can read top-to-bottom undisturbed.
 */
export interface CompositorSmoothFollowHandle {
  /** True once the active streaming reply's opening prose line has been anchored to the top of the viewport. */
  firstProseAnchored: boolean
  /** Claims highest-priority `'jump'` ownership briefly during manual turn navigation. */
  claimJumpOwner: () => void
}

export function useCompositorSmoothFollow(
  options: CompositorSmoothFollowOptions,
): CompositorSmoothFollowHandle {
  const {
    viewportRef,
    contentRef,
    streaming,
    enabled,
    anchorFirstProse = false,
    turnKey = null,
  } = options

  const anchoredTurnKeyRef = useRef<string | null>(null)
  const ownerRef = useRef<ScrollOwnerKind | null>('follow')
  const cooldownUntilRef = useRef<number>(0)
  const [firstProseAnchored, setFirstProseAnchored] = useState(false)

  const claimJumpOwner = useCallback(() => {
    if (canClaimScrollOwner(ownerRef.current, 'jump')) {
      ownerRef.current = 'jump'
      cooldownUntilRef.current = performance.now() + 650
    }
  }, [])

  useEffect(() => {
    if (!streaming) {
      anchoredTurnKeyRef.current = null
      ownerRef.current = 'follow'
      setFirstProseAnchored(false)
    }
  }, [streaming])

  useEffect(() => {
    const viewport = viewportRef.current
    const content = contentRef.current
    if (!streaming || !enabled || viewport === null || content === null) return
    if (typeof ResizeObserver === 'undefined') return

    let lastScrollTop = viewport.scrollTop
    let lastGrowAt = performance.now()
    ownerRef.current = anchoredTurnKeyRef.current === turnKey && turnKey !== null ? 'reader' : 'follow'
    let activeContentAnim: Animation | null = null
    let counterPinAnims: Animation[] = []

    const cancelSlide = () => {
      if (activeContentAnim !== null) {
        activeContentAnim.cancel()
        activeContentAnim = null
      }
      for (const anim of counterPinAnims) {
        anim.cancel()
      }
      counterPinAnims = []
      content.style.transform = ''
    }

    const claimReaderOwnership = () => {
      if (canClaimScrollOwner(ownerRef.current, 'reader')) {
        ownerRef.current = 'reader'
      }
      cancelSlide()
    }

    const onPointerDown = (event: PointerEvent) => {
      if (event.target === viewport) {
        claimReaderOwnership()
      }
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (READER_INTENT_KEYS.has(event.key) || (event.key === ' ' && event.shiftKey)) {
        claimReaderOwnership()
      }
    }

    const onScroll = () => {
      const now = performance.now()
      const distFromBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
      if (now < cooldownUntilRef.current) {
        lastScrollTop = viewport.scrollTop
        return
      }
      if (ownerRef.current === 'jump') {
        ownerRef.current = 'reader'
      }
      if (distFromBottom <= 10) {
        // Reader explicitly scrolled downward back to the live tail -> resume follow
        if (viewport.scrollTop > lastScrollTop + 4) {
          ownerRef.current = 'follow'
          setFirstProseAnchored(false)
        }
      } else if (viewport.scrollTop < lastScrollTop - 2) {
        claimReaderOwnership()
      }
      lastScrollTop = viewport.scrollTop
    }

    const tryAnchorFirstProse = (): boolean => {
      if (!anchorFirstProse || !turnKey) return false
      if (anchoredTurnKeyRef.current === turnKey) return true
      if (!canClaimScrollOwner(ownerRef.current, 'follow')) return false

      const firstProse = content.querySelector<HTMLElement>(
        '[data-streaming="true"] [data-cm-first-prose="true"]',
      )
      if (!firstProse) return false

      const elRect = firstProse.getBoundingClientRect()
      const vpRect = viewport.getBoundingClientRect()
      if (elRect.height <= 0 || vpRect.height <= 0) return false

      const relativeTop = elRect.top - vpRect.top
      const desiredTop = Math.max(0, viewport.scrollTop + relativeTop - 20)
      const maxScrollable = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
      const exceedsFold = maxScrollable > desiredTop + 24

      if (exceedsFold || (relativeTop > vpRect.height * 0.35 && maxScrollable >= desiredTop)) {
        anchoredTurnKeyRef.current = turnKey
        ownerRef.current = 'reader'
        cooldownUntilRef.current = performance.now() + 600
        setFirstProseAnchored(true)
        cancelSlide()
        const targetTop = Math.min(maxScrollable, desiredTop)
        if (Math.abs(targetTop - viewport.scrollTop) > 4) {
          if (typeof viewport.scrollTo === 'function') {
            viewport.scrollTo({
              top: targetTop,
              behavior: isReducedMotionActive() ? 'auto' : 'smooth',
            })
          } else {
            viewport.scrollTop = targetTop
          }
        }
        return true
      }

      return false
    }

    viewport.addEventListener('wheel', claimReaderOwnership, { passive: true })
    viewport.addEventListener('touchstart', claimReaderOwnership, { passive: true })
    viewport.addEventListener('pointerdown', onPointerDown, { passive: true })
    viewport.addEventListener('keydown', onKeyDown)
    viewport.addEventListener('scroll', onScroll, { passive: true })

    let mutationObserver: MutationObserver | null = null
    if (anchorFirstProse && turnKey && typeof MutationObserver !== 'undefined') {
      if (!tryAnchorFirstProse()) {
        mutationObserver = new MutationObserver(() => {
          if (tryAnchorFirstProse()) {
            mutationObserver?.disconnect()
            mutationObserver = null
          }
        })
        mutationObserver.observe(content, { childList: true, subtree: true })
      }
    }

    let prevHeight = content.getBoundingClientRect().height
    const observer = new ResizeObserver(() => {
      const nextHeight = content.getBoundingClientRect().height
      const delta = nextHeight - prevHeight
      prevHeight = nextHeight

      if (anchorFirstProse && turnKey && anchoredTurnKeyRef.current !== turnKey) {
        if (tryAnchorFirstProse()) {
          mutationObserver?.disconnect()
          mutationObserver = null
          return
        }
      }

      if (delta <= 1 || !canClaimScrollOwner(ownerRef.current, 'follow')) return
      if (isReducedMotionActive() || typeof content.animate !== 'function') return

      const distFromBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
      if (distFromBottom > 36) return

      const now = performance.now()
      const intervalMs = now - lastGrowAt
      lastGrowAt = now
      const durationMs = Math.max(70, Math.min(240, intervalMs))
      const clampedOffset = Math.min(delta, Math.max(48, viewport.clientHeight * 0.4))

      cancelSlide()
      activeContentAnim = content.animate(
        [
          { transform: `translate3d(0, ${clampedOffset}px, 0)` },
          { transform: 'translate3d(0, 0, 0)' },
        ],
        {
          duration: durationMs,
          easing: 'cubic-bezier(0.22, 0.61, 0.36, 1)',
        },
      )

      const pinned = content.querySelectorAll<HTMLElement>('[data-cm-counter-pin="true"]')
      for (const pinEl of pinned) {
        const anim = pinEl.animate(
          [
            { transform: `translate3d(0, ${-clampedOffset}px, 0)` },
            { transform: 'translate3d(0, 0, 0)' },
          ],
          {
            duration: durationMs,
            easing: 'cubic-bezier(0.22, 0.61, 0.36, 1)',
          },
        )
        counterPinAnims.push(anim)
      }
    })

    observer.observe(content)

    return () => {
      observer.disconnect()
      mutationObserver?.disconnect()
      viewport.removeEventListener('wheel', claimReaderOwnership)
      viewport.removeEventListener('touchstart', claimReaderOwnership)
      viewport.removeEventListener('pointerdown', onPointerDown)
      viewport.removeEventListener('keydown', onKeyDown)
      viewport.removeEventListener('scroll', onScroll)
      cancelSlide()
    }
  }, [anchorFirstProse, contentRef, enabled, streaming, turnKey, viewportRef])

  return { firstProseAnchored, claimJumpOwner }
}

/**
 * Tracks which user turn anchor (`[data-turn-anchor]`) is currently positioned
 * near the top of the reading viewport so the edge tick-rail stays synchronized
 * while scrolling or jumping.
 */
export function useActiveTurnId(
  viewportRef: RefObject<HTMLElement | null>,
  turns: readonly { id: string }[],
): {
  activeTurnId: string | null
  markActiveTurn: (turnId: string) => void
} {
  const latestTurnId = turns.length > 0 ? (turns[turns.length - 1]?.id ?? null) : null
  const [activeTurnId, setActiveTurnId] = useState<string | null>(latestTurnId)

  useEffect(() => {
    setActiveTurnId(prev => {
      if (prev && turns.some(t => t.id === prev)) return prev
      return latestTurnId
    })
  }, [latestTurnId, turns])

  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport || turns.length < 2 || typeof window === 'undefined') return

    let rafId: number | null = null
    const computeActive = () => {
      rafId = null
      const vpTop = viewport.getBoundingClientRect().top
      const threshold = vpTop + 110
      const anchors = viewport.querySelectorAll<HTMLElement>('[data-turn-anchor]')
      let matched: string | null = null
      for (const el of anchors) {
        const id = el.getAttribute('data-turn-anchor')
        if (!id) continue
        if (el.getBoundingClientRect().top <= threshold) {
          matched = id
        } else if (matched === null) {
          matched = id
          break
        }
      }
      if (matched !== null) {
        setActiveTurnId(matched)
      }
    }

    const onScroll = () => {
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(computeActive)
    }

    viewport.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      viewport.removeEventListener('scroll', onScroll)
      if (rafId !== null) window.cancelAnimationFrame(rafId)
    }
  }, [turns, viewportRef])

  const markActiveTurn = useCallback((turnId: string) => {
    setActiveTurnId(turnId)
  }, [])

  return { activeTurnId, markActiveTurn }
}
