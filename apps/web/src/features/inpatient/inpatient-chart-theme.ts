import { useEffect, useState } from 'react'

export interface InpatientChartPalette {
  readonly border: string
  readonly card: string
  readonly destructive: string
  readonly destructiveSoft: string
  readonly foreground: string
  readonly grid: string
  readonly info: string
  readonly infoSoft: string
  readonly muted: string
  readonly mutedForeground: string
  readonly primary: string
  readonly primarySoft: string
  readonly success: string
  readonly successSoft: string
  readonly warning: string
  readonly warningSoft: string
}

const FALLBACK_PALETTE: InpatientChartPalette = {
  border: 'rgba(148, 163, 184, 0.35)',
  card: 'rgba(255, 255, 255, 1)',
  destructive: 'rgba(220, 38, 38, 1)',
  destructiveSoft: 'rgba(220, 38, 38, 0.16)',
  foreground: 'rgba(15, 23, 42, 1)',
  grid: 'rgba(148, 163, 184, 0.22)',
  info: 'rgba(37, 99, 235, 1)',
  infoSoft: 'rgba(37, 99, 235, 0.14)',
  muted: 'rgba(241, 245, 249, 1)',
  mutedForeground: 'rgba(100, 116, 139, 1)',
  primary: 'rgba(15, 23, 42, 1)',
  primarySoft: 'rgba(15, 23, 42, 0.16)',
  success: 'rgba(22, 163, 74, 1)',
  successSoft: 'rgba(22, 163, 74, 0.14)',
  warning: 'rgba(217, 119, 6, 1)',
  warningSoft: 'rgba(217, 119, 6, 0.16)',
}

function resolveCssVarRgb(
  probe: HTMLElement,
  canvasCtx: CanvasRenderingContext2D,
  varName: string,
  fallback: string,
): readonly [number, number, number] | null {
  probe.style.color = ''
  probe.style.color = `var(${varName})`
  const computed = getComputedStyle(probe).color
  if (!computed) return null
  try {
    canvasCtx.clearRect(0, 0, 1, 1)
    canvasCtx.fillStyle = fallback
    canvasCtx.fillStyle = computed
    canvasCtx.fillRect(0, 0, 1, 1)
    const data = canvasCtx.getImageData(0, 0, 1, 1).data
    return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0] as const
  } catch {
    return null
  }
}

function rgba(rgb: readonly [number, number, number] | null, alpha: number, fallback: string): string {
  if (!rgb) return fallback
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`
}

export function readInpatientChartPalette(): InpatientChartPalette {
  if (typeof document === 'undefined' || !document.body) return FALLBACK_PALETTE
  const canvas = document.createElement('canvas')
  canvas.width = 1
  canvas.height = 1
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return FALLBACK_PALETTE

  const probe = document.createElement('span')
  probe.style.position = 'absolute'
  probe.style.visibility = 'hidden'
  probe.style.pointerEvents = 'none'
  document.body.appendChild(probe)

  try {
    const info = resolveCssVarRgb(probe, ctx, '--info', FALLBACK_PALETTE.info)
    const destructive = resolveCssVarRgb(probe, ctx, '--destructive', FALLBACK_PALETTE.destructive)
    const warning = resolveCssVarRgb(probe, ctx, '--warning', FALLBACK_PALETTE.warning)
    const success = resolveCssVarRgb(probe, ctx, '--success', FALLBACK_PALETTE.success)
    const primary = resolveCssVarRgb(probe, ctx, '--primary', FALLBACK_PALETTE.primary)
    const foreground = resolveCssVarRgb(probe, ctx, '--foreground', FALLBACK_PALETTE.foreground)
    const mutedFg = resolveCssVarRgb(probe, ctx, '--muted-foreground', FALLBACK_PALETTE.mutedForeground)
    const border = resolveCssVarRgb(probe, ctx, '--border', FALLBACK_PALETTE.border)
    const card = resolveCssVarRgb(probe, ctx, '--card', FALLBACK_PALETTE.card)
    const muted = resolveCssVarRgb(probe, ctx, '--muted', FALLBACK_PALETTE.muted)

    return {
      border: rgba(border, 0.85, FALLBACK_PALETTE.border),
      card: rgba(card, 1, FALLBACK_PALETTE.card),
      destructive: rgba(destructive, 1, FALLBACK_PALETTE.destructive),
      destructiveSoft: rgba(destructive, 0.16, FALLBACK_PALETTE.destructiveSoft),
      foreground: rgba(foreground, 1, FALLBACK_PALETTE.foreground),
      grid: rgba(mutedFg, 0.18, FALLBACK_PALETTE.grid),
      info: rgba(info, 1, FALLBACK_PALETTE.info),
      infoSoft: rgba(info, 0.14, FALLBACK_PALETTE.infoSoft),
      muted: rgba(muted, 1, FALLBACK_PALETTE.muted),
      mutedForeground: rgba(mutedFg, 1, FALLBACK_PALETTE.mutedForeground),
      primary: rgba(primary, 1, FALLBACK_PALETTE.primary),
      primarySoft: rgba(primary, 0.18, FALLBACK_PALETTE.primarySoft),
      success: rgba(success, 1, FALLBACK_PALETTE.success),
      successSoft: rgba(success, 0.14, FALLBACK_PALETTE.successSoft),
      warning: rgba(warning, 1, FALLBACK_PALETTE.warning),
      warningSoft: rgba(warning, 0.16, FALLBACK_PALETTE.warningSoft),
    }
  } finally {
    probe.remove()
  }
}

function palettesEqual(a: InpatientChartPalette, b: InpatientChartPalette): boolean {
  return (
    a.border === b.border
    && a.card === b.card
    && a.destructive === b.destructive
    && a.destructiveSoft === b.destructiveSoft
    && a.foreground === b.foreground
    && a.grid === b.grid
    && a.info === b.info
    && a.infoSoft === b.infoSoft
    && a.muted === b.muted
    && a.mutedForeground === b.mutedForeground
    && a.primary === b.primary
    && a.primarySoft === b.primarySoft
    && a.success === b.success
    && a.successSoft === b.successSoft
    && a.warning === b.warning
    && a.warningSoft === b.warningSoft
  )
}

export function useInpatientChartPalette(): InpatientChartPalette {
  const [palette, setPalette] = useState<InpatientChartPalette>(() => readInpatientChartPalette())

  useEffect(() => {
    const sync = () => {
      const next = readInpatientChartPalette()
      setPalette(prev => (palettesEqual(prev, next) ? prev : next))
    }
    sync()
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, {
      attributeFilter: ['class', 'data-theme', 'style'],
      attributes: true,
    })
    return () => observer.disconnect()
  }, [])

  return palette
}
