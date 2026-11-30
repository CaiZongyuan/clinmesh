import { useEffect, useRef, type RefObject } from 'react'

const REVEAL_STEP_COUNT = 8
const REVEAL_STEP_NAMES = Array.from(
  { length: REVEAL_STEP_COUNT },
  (_, index) => `cm-stream-reveal-${index}`,
)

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
    return
  }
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

function isReducedMotionActive(): boolean {
  if (typeof document === 'undefined') return true
  if (document.documentElement.dataset.motion === 'reduced') return true
  if (document.documentElement.dataset.motion === 'full') return false
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  }
  return false
}

/**
 * Clean-room incremental text fade-in inspired by CSS Custom Highlight API (::highlight()).
 * Only newly appended character offsets receive transient opacity steps (0..7) so existing
 * text never flickers. Gracefully degrades to CSS block fade when CSS.highlights is unavailable.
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

    const registry = getHighlightRegistry()
    if (registry === null) {
      // Fallback: mark container so CSS performs a subtle block reveal
      el.dataset.cmRevealFallback = 'true'
      return
    }

    const textNodes = collectTextNodes(el)
    if (textNodes.length === 0) return

    // Count total visible text in DOM to align trailing delta safely even after markdown formatting
    let totalDomChars = 0
    for (const node of textNodes) {
      totalDomChars += node.textContent?.length ?? 0
    }
    const deltaChars = Math.min(totalDomChars, Math.max(1, textLength - prevLen))
    const startOffsetGlobal = Math.max(0, totalDomChars - deltaChars)

    let cursor = 0
    const now = performance.now()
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

/**
 * Clean-room compositor smooth scroll-follow layered over MessageScroller.
 * When content grows while following the bottom edge, animates a compositor-only
 * translateY offset back to 0 (clamped to the interval between stream chunks, <= 240ms),
 * counter-pins sticky headers / waiting lines to prevent jitter, and cancels instantly
 * upon any reader scroll / wheel / touch / pointer intent.
 */
export function useCompositorSmoothFollow(options: {
  viewportRef: RefObject<HTMLElement | null>
  contentRef: RefObject<HTMLElement | null>
  streaming: boolean
  enabled: boolean
}): void {
  const { viewportRef, contentRef, streaming, enabled } = options

  useEffect(() => {
    const viewport = viewportRef.current
    const content = contentRef.current
    if (!streaming || !enabled || viewport === null || content === null) return
    if (typeof ResizeObserver === 'undefined' || typeof content.animate !== 'function') return
    if (isReducedMotionActive()) return

    let lastScrollTop = viewport.scrollTop
    let lastGrowAt = performance.now()
    let readerOwnsScroll = false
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

    const onReaderIntent = () => {
      readerOwnsScroll = true
      cancelSlide()
    }

    const onScroll = () => {
      const distFromBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
      if (distFromBottom <= 10) {
        readerOwnsScroll = false
      } else if (viewport.scrollTop < lastScrollTop - 2) {
        readerOwnsScroll = true
        cancelSlide()
      }
      lastScrollTop = viewport.scrollTop
    }

    viewport.addEventListener('wheel', onReaderIntent, { passive: true })
    viewport.addEventListener('touchstart', onReaderIntent, { passive: true })
    viewport.addEventListener('scroll', onScroll, { passive: true })

    let prevHeight = content.getBoundingClientRect().height
    const observer = new ResizeObserver(() => {
      const nextHeight = content.getBoundingClientRect().height
      const delta = nextHeight - prevHeight
      prevHeight = nextHeight
      if (delta <= 1 || readerOwnsScroll || isReducedMotionActive()) return

      const distFromBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
      // Only slide when viewport is actively following the tail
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

      // Counter-pin sticky reasoning headers and waiting lines so they stay visually steady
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
      viewport.removeEventListener('wheel', onReaderIntent)
      viewport.removeEventListener('touchstart', onReaderIntent)
      viewport.removeEventListener('scroll', onScroll)
      cancelSlide()
    }
  }, [contentRef, enabled, streaming, viewportRef])
}
