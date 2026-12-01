/**
 * Luminous Reasoning Effort Slider for the Clinician Assistant composer popover.
 *
 * Visual radiation field (pixelated harmonic wave columns, energy streak
 * particles, luminous flare, white circular knob, light/dark palettes, and
 * top-level breathing glow) adapted from:
 * - HaoyueQin/dsh-better-reasoning-effort (MIT)
 * - HanaAyane/dsh-reasoning-effort (MIT)
 *
 * Interactive control is powered by @clinmesh/ui's @ui-sdk/react Slider
 * primitives (native <input type="range"> inside SliderThumb for full
 * keyboard, screen-reader, and pointer drag accessibility).
 */

import {
  SliderControl,
  SliderRoot,
  SliderThumb,
  SliderTrack,
} from '@clinmesh/ui/components/slider'
import { type CSSProperties, useCallback, useEffect, useRef } from 'react'

export interface EffortSliderLevel {
  value: string
  label: string
  description?: string
}

export interface AssistantEffortSliderProps {
  levels: readonly EffortSliderLevel[]
  valueIndex: number
  onValueIndexChange: (index: number) => void
  ariaLabel: string
  disabled?: boolean
  testId?: string
}

interface RadiationState {
  targetProgress: number
  displayProgress: number
  dragging: boolean
}

const KNOB_INSET_PX = 15

function isDarkThemeActive(): boolean {
  if (typeof document === 'undefined') return false
  return document.documentElement.classList.contains('dark')
    || document.documentElement.classList.contains('theme-dark')
}

function isReducedMotionActive(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.getAttribute('data-motion') === 'reduced') {
    return true
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  }
  return false
}

/**
 * Computes the pixel X origin for the left-clipped radiation effect inside
 * a pill of `width` px so waves and knob-side glow align directly with the
 * white circular thumb center (0 when progress === 0 so the Off stop is calm).
 */
export function computeRadiationOrigin(progress: number, width: number): number {
  const clamped = Math.max(0, Math.min(1, progress))
  if (clamped <= 0 || width <= 0) return 0
  if (width <= KNOB_INSET_PX * 2) return clamped * width
  const rampThreshold = 0.06
  if (clamped < rampThreshold) {
    const targetAtThreshold = KNOB_INSET_PX + rampThreshold * (width - KNOB_INSET_PX * 2)
    return (clamped / rampThreshold) * targetAtThreshold
  }
  return KNOB_INSET_PX + clamped * (width - KNOB_INSET_PX * 2)
}

/**
 * Draws the left-clipped radiation canvas effect behind the slider's filled run:
 * harmonic wave columns, glowing 4px pixel cells, streaming streak particles,
 * and a knob-side radial halo. Adapts automatically to ClinMesh light/dark mode.
 */
export function drawEffortRadiation(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  time: number,
  progress: number,
  dragging: boolean,
  isDark: boolean,
): void {
  const origin = computeRadiationOrigin(progress, width)
  const cell = 4
  const speed = dragging ? 2.8 : 1

  context.clearRect(0, 0, width, height)
  if (origin <= 0 || width <= 0 || height <= 0) return

  context.save()
  context.beginPath()
  context.rect(0, 0, origin, height)
  context.clip()

  for (let x = 0; x < origin; x += cell) {
    const delta = x + cell * 0.5 - origin
    const distance = Math.abs(delta)
    const phaseA = distance / 10 - time * 0.0074 * speed
    const phaseB = distance / 23 - time * 0.0041 * speed + 1.7
    const phaseC = distance / 40 - time * 0.0022 * speed + 3.4
    const sinA = Math.max(0, Math.sin(phaseA))
    const sinB = Math.max(0, Math.sin(phaseB))
    const sinC = Math.max(0, Math.sin(phaseC))
    const waveA = Math.pow(sinA, 2.6)
    const waveB = Math.pow(sinB, 3.2)
    const waveC = Math.pow(sinC, 4)
    const crest = Math.pow(sinA, 15) + Math.pow(sinB, 18) * 0.78
    const wave = Math.min(1, waveA * 0.76 + waveB * 0.58 + waveC * 0.32)
    const trail = 0.38 + 0.62 * Math.exp(-distance / Math.max(55, width * 0.72))
    const pillar = Math.pow(Math.max(0, Math.sin(x / 20 + time * 0.0016)), 3) * 0.27
    const columnEnergy = trail * (wave * 1.04 + pillar + crest * 0.32)

    if (columnEnergy > 0.012) {
      const nearness = Math.max(0, 1 - distance / Math.max(1, width * 0.78))
      const red = isDark
        ? Math.round(42 + 124 * nearness + 75 * wave)
        : Math.round(28 + 58 * nearness + 15 * wave)
      const green = isDark
        ? Math.round(56 + 58 * nearness + 44 * crest)
        : Math.round(88 + 72 * nearness + 30 * crest)
      const blue = isDark
        ? Math.round(175 + 72 * nearness + 8 * wave)
        : Math.round(182 + 62 * nearness)
      const alpha = isDark
        ? Math.min(0.88, columnEnergy * 0.72)
        : Math.min(0.62, columnEnergy * 0.54)
      context.fillStyle = `rgba(${red}, ${green}, ${blue}, ${alpha})`
      context.fillRect(x, 0, cell - 1, height)
    }

    for (let y = 0; y < height; y += cell) {
      const deltaY = y + cell * 0.5 - height * 0.5
      const radial = Math.hypot(delta / 38, deltaY / 11)
      const halo = Math.exp(-radial * 0.96) * 1.08
      const verticalShape = 0.58 + 0.42 * Math.cos((deltaY / height) * Math.PI)
      const grain = 0.72 + 0.28 * Math.sin(x * 0.73 + y * 1.31 + time * 0.006)
      const alpha = Math.min(0.96, (columnEnergy * 0.88 + halo + crest * 0.19) * verticalShape * grain)
      if (alpha < 0.035) continue

      const hot = Math.max(0, 1 - radial / 2.4)
      const red = isDark
        ? Math.round(54 + 148 * hot + 42 * wave + 35 * crest)
        : Math.round(25 + 72 * hot + 12 * wave)
      const green = isDark
        ? Math.round(68 + 78 * hot + 46 * crest)
        : Math.round(98 + 72 * hot + 24 * crest)
      const blue = isDark
        ? Math.round(186 + 64 * hot)
        : Math.round(194 + 56 * hot)
      context.fillStyle = `rgba(${red}, ${green}, ${blue}, ${isDark ? alpha : alpha * 0.72})`
      context.fillRect(x, y, cell - 1, cell - 1)
    }
  }

  for (let i = 0; i < 14; i += 1) {
    const travel = (time * (dragging ? 0.16 : 0.065) * (0.78 + (i % 5) * 0.09) + i * 23) % Math.max(30, origin + 64)
    const particleX = origin - travel
    if (particleX < -24 || particleX > width + 16) continue
    const particleY = 3 + ((i * 13 + Math.sin(time * 0.003 + i) * 5) % Math.max(7, height - 6))
    const length = 4 + (i % 4) * 4 + (dragging ? 6 : 0)
    const alpha = 0.28 + (i % 5) * 0.1
    const streak = context.createLinearGradient(particleX, 0, particleX + length, 0)
    streak.addColorStop(0, isDark ? 'rgba(72,118,255,0)' : 'rgba(24,94,184,0)')
    streak.addColorStop(
      0.68,
      isDark
        ? `rgba(112,135,255,${alpha})`
        : `rgba(36,108,202,${alpha * 0.72})`,
    )
    streak.addColorStop(
      1,
      isDark
        ? `rgba(236,222,255,${Math.min(1, alpha + 0.26)})`
        : `rgba(103,175,248,${Math.min(0.82, alpha + 0.18)})`,
    )
    context.fillStyle = streak
    context.fillRect(particleX, particleY, length, i % 3 === 0 ? 2 : 1)
  }

  const glow = context.createRadialGradient(origin, height / 2, 0, origin, height / 2, 24)
  glow.addColorStop(0, isDark ? 'rgba(255,255,255,.82)' : 'rgba(255,255,255,.86)')
  glow.addColorStop(0.14, isDark ? 'rgba(183,190,255,.54)' : 'rgba(162,210,255,.48)')
  glow.addColorStop(0.44, isDark ? 'rgba(103,74,255,.28)' : 'rgba(37,112,207,.22)')
  glow.addColorStop(1, isDark ? 'rgba(86,31,210,0)' : 'rgba(25,91,181,0)')
  context.fillStyle = glow
  context.fillRect(origin - 26, 0, 52, height)
  context.restore()
}

export function AssistantEffortSlider({
  levels,
  valueIndex,
  onValueIndexChange,
  ariaLabel,
  disabled = false,
  testId = 'assistant-thinking-slider',
}: AssistantEffortSliderProps): React.JSX.Element {
  const count = Math.max(1, levels.length)
  const clampedIndex = Math.max(0, Math.min(count - 1, valueIndex))
  const ratio = count > 1 ? clampedIndex / (count - 1) : 0
  const isEmpty = ratio <= 0
  const isTop = count > 1 && clampedIndex === count - 1

  const rootHostRef = useRef<HTMLDivElement>(null)
  const fxRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const radiationRef = useRef<RadiationState>({
    targetProgress: ratio,
    displayProgress: ratio,
    dragging: false,
  })
  const redrawRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    radiationRef.current.targetProgress = ratio
    if (radiationRef.current.dragging || isReducedMotionActive()) {
      radiationRef.current.displayProgress = ratio
    }
    redrawRef.current?.()
  }, [ratio])

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return

    let context: CanvasRenderingContext2D | null = null
    try {
      context = canvas.getContext('2d')
    } catch {
      context = null
    }
    if (context === null) return
    const ctx = context

    const motionMq = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null

    let width = 1
    let height = 1
    let frame = 0
    let lastTime = 0
    let skippedByContentVisibility = false

    const resize = (): void => {
      const bounds = canvas.getBoundingClientRect()
      const dpr = Math.min(typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1, 2)
      width = Math.max(1, bounds.width)
      height = Math.max(1, bounds.height)
      canvas.width = Math.max(1, Math.round(width * dpr))
      canvas.height = Math.max(1, Math.round(height * dpr))
      if (typeof ctx.setTransform === 'function') {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      }
    }

    const draw = (time: number): void => {
      const state = radiationRef.current
      if (state.dragging || isReducedMotionActive()) {
        state.displayProgress = state.targetProgress
      } else {
        const dt = lastTime > 0 ? Math.min(64, Math.max(1, time - lastTime)) : 16
        const alpha = 1 - Math.exp(-dt / 42)
        const diff = state.targetProgress - state.displayProgress
        state.displayProgress = Math.abs(diff) < 0.004
          ? state.targetProgress
          : state.displayProgress + diff * alpha
      }
      lastTime = time
      drawEffortRadiation(ctx, width, height, time, state.displayProgress, state.dragging, isDarkThemeActive())
    }

    const shouldAnimate = (): boolean => {
      if (skippedByContentVisibility) return false
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false
      if (isReducedMotionActive()) return false
      return typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
    }

    const stopLoop = (): void => {
      if (frame !== 0 && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(frame)
      }
      frame = 0
      lastTime = 0
    }

    const loop = (time: number): void => {
      frame = 0
      if (!shouldAnimate()) {
        draw(time)
        return
      }
      draw(time)
      frame = window.requestAnimationFrame(loop)
    }

    const syncLoop = (): void => {
      if (shouldAnimate()) {
        if (frame === 0) {
          frame = window.requestAnimationFrame(loop)
        }
      } else {
        stopLoop()
        draw(typeof performance !== 'undefined' ? performance.now() : 0)
      }
    }

    const redraw = (): void => {
      if (!shouldAnimate()) {
        draw(typeof performance !== 'undefined' ? performance.now() : 0)
      }
    }

    let resizeObserver: ResizeObserver | undefined
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => {
        resize()
        draw(typeof performance !== 'undefined' ? performance.now() : 0)
      })
      resizeObserver.observe(canvas)
    }

    // Track ClinMesh theme (.dark) and appearance motion mode (data-motion) on <html>
    const htmlObserver = typeof MutationObserver === 'function' && typeof document !== 'undefined'
      ? new MutationObserver(() => syncLoop())
      : undefined
    if (htmlObserver && typeof document !== 'undefined') {
      htmlObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'data-motion'],
      })
    }

    // Track @ui-sdk/react Slider's authoritative data-dragging attribute
    const rootHost = rootHostRef.current
    const dragObserver = typeof MutationObserver === 'function' && rootHost !== null
      ? new MutationObserver(() => {
          const dragging = rootHost.querySelector('[data-dragging]') !== null
          if (radiationRef.current.dragging !== dragging) {
            radiationRef.current.dragging = dragging
            if (dragging) {
              radiationRef.current.displayProgress = radiationRef.current.targetProgress
            }
            redraw()
          }
        })
      : undefined
    if (dragObserver && rootHost !== null) {
      dragObserver.observe(rootHost, {
        subtree: true,
        attributes: true,
        attributeFilter: ['data-dragging'],
      })
    }

    // Progressive enhancement: pause rAF when skipped by content-visibility: auto or tab hide
    const fxEl = fxRef.current
    const onContentVisibility = (event: Event): void => {
      const skipped = (event as Event & { skipped?: boolean }).skipped === true
      skippedByContentVisibility = skipped
      syncLoop()
    }
    fxEl?.addEventListener('contentvisibilityautostatechange', onContentVisibility)

    const onVisibilityChange = (): void => syncLoop()
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    motionMq?.addEventListener('change', syncLoop)

    redrawRef.current = redraw
    resize()
    syncLoop()

    return () => {
      stopLoop()
      resizeObserver?.disconnect()
      htmlObserver?.disconnect()
      dragObserver?.disconnect()
      fxEl?.removeEventListener('contentvisibilityautostatechange', onContentVisibility)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      motionMq?.removeEventListener('change', syncLoop)
      redrawRef.current = null
    }
  }, [])

  const formatLevel = useCallback(
    (numericIndex: number): string => {
      const idx = Math.max(0, Math.min(levels.length - 1, Math.round(numericIndex)))
      return levels[idx]?.label ?? String(idx)
    },
    [levels],
  )

  const handleValueChange = useCallback(
    (nextValue: number | number[]) => {
      const raw = Array.isArray(nextValue) ? nextValue[0] : nextValue
      if (typeof raw !== 'number' || Number.isNaN(raw)) return
      const snapped = Math.max(0, Math.min(count - 1, Math.round(raw)))
      if (snapped !== clampedIndex) {
        onValueIndexChange(snapped)
      }
    },
    [clampedIndex, count, onValueIndexChange],
  )

  const fillCss = isEmpty
    ? '0%'
    : isTop
      ? '100%'
      : `calc(${KNOB_INSET_PX}px + (100% - ${KNOB_INSET_PX * 2}px) * ${ratio})`

  const flareXCss = isEmpty
    ? '0%'
    : isTop
      ? `calc(100% - ${KNOB_INSET_PX}px)`
      : `calc(${KNOB_INSET_PX}px + (100% - ${KNOB_INSET_PX * 2}px) * ${ratio})`

  const sliderStyle = {
    '--cm-effort-fill': fillCss,
    '--cm-effort-flare-x': flareXCss,
  } as CSSProperties

  return (
    <div
      className="cm-effort-host"
      data-empty={isEmpty ? 'true' : 'false'}
      data-testid={testId}
      data-top={isTop ? 'true' : 'false'}
      ref={rootHostRef}
    >
      <SliderRoot
        className="cm-effort-root"
        disabled={disabled || count <= 1}
        format={formatLevel}
        largeStep={1}
        max={Math.max(1, count - 1)}
        min={0}
        onValueChange={handleValueChange}
        step={1}
        value={clampedIndex}
      >
        <SliderControl className="cm-effort-control">
          <div
            className="cm-effort-slider"
            data-empty={isEmpty ? 'true' : 'false'}
            data-top={isTop ? 'true' : 'false'}
            style={sliderStyle}
          >
            <div aria-hidden="true" className="cm-effort-track" />
            <div aria-hidden="true" className="cm-effort-fx" ref={fxRef}>
              <canvas className="cm-effort-canvas" ref={canvasRef} />
              <span className="cm-effort-flare" />
            </div>
            <div className="cm-effort-rail">
              <SliderTrack className="cm-effort-rail-track">
                <SliderThumb
                  aria-label={ariaLabel}
                  className="cm-effort-knob"
                  data-testid={`${testId}-thumb`}
                />
              </SliderTrack>
            </div>
          </div>
        </SliderControl>
      </SliderRoot>
    </div>
  )
}
