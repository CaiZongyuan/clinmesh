import { contrastRatio, parseColor } from '@ui-sdk/core/color'
import type { ResolvedColorMode, ThemeSwatchPalette, ThemeTokens } from './types.ts'

export type AtelierEdgesMode = 'highlight' | 'surface'
export type AtelierLogoInkMode = 'original' | 'ink' | 'accent'

export interface FiveSeedPaletteCard {
  readonly id: string
  readonly label: Readonly<{ 'zh-CN': string; 'en-US': string }>
  readonly swatch: string
  readonly accent: string
  readonly canvas: Readonly<{ light: string; dark: string }>
  readonly text: Readonly<{ light: string; dark: string }>
  readonly code: Readonly<{ light: string; dark: string }>
  readonly link: Readonly<{ light: string; dark: string }>
  readonly sidebar?: Readonly<{ light?: string; dark?: string }> | undefined
  readonly bubble?: Readonly<{ light?: string; dark?: string }> | undefined
  readonly edges: AtelierEdgesMode
  readonly logoInk: AtelierLogoInkMode
}

interface OklchColor {
  l: number
  c: number
  h: number
}

interface RgbColor {
  r: number
  g: number
  b: number
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value))

function parseHexToRgb(hex: string): RgbColor | null {
  const cleaned = hex.trim().replace(/^#/, '')
  if (cleaned.length === 3) {
    const r = Number.parseInt(cleaned[0]! + cleaned[0]!, 16)
    const g = Number.parseInt(cleaned[1]! + cleaned[1]!, 16)
    const b = Number.parseInt(cleaned[2]! + cleaned[2]!, 16)
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null
    return { r: r / 255, g: g / 255, b: b / 255 }
  }
  if (cleaned.length === 6) {
    const r = Number.parseInt(cleaned.slice(0, 2), 16)
    const g = Number.parseInt(cleaned.slice(2, 4), 16)
    const b = Number.parseInt(cleaned.slice(4, 6), 16)
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null
    return { r: r / 255, g: g / 255, b: b / 255 }
  }
  return null
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * (c ** (1 / 2.4)) - 0.055
}

/**
 * Converts sRGB [0..1] to OKLCH using Björn Ottosson's canonical OKLab matrices.
 */
export function rgbToOklch(rgb: RgbColor): OklchColor {
  const r = srgbToLinear(clamp(rgb.r, 0, 1))
  const g = srgbToLinear(clamp(rgb.g, 0, 1))
  const b = srgbToLinear(clamp(rgb.b, 0, 1))

  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)

  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s

  const c = Math.hypot(a, bb)
  const hRad = c < 1e-6 ? 0 : Math.atan2(bb, a)
  const h = ((hRad * 180) / Math.PI + 360) % 360
  return { l: clamp(L, 0, 1), c, h }
}

function oklchToLinearRgbRaw(oklch: OklchColor): RgbColor {
  const hRad = (oklch.h * Math.PI) / 180
  const a = oklch.c * Math.cos(hRad)
  const b = oklch.c * Math.sin(hRad)

  const l_ = oklch.l + 0.3963377774 * a + 0.2158037573 * b
  const m_ = oklch.l - 0.1055613458 * a - 0.0638541728 * b
  const s_ = oklch.l - 0.0894841775 * a - 1.291485548 * b

  const l = l_ * l_ * l_
  const m = m_ * m_ * m_
  const s = s_ * s_ * s_

  return {
    r: +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    g: -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    b: -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  }
}

function inSrgbGamut(rgb: RgbColor): boolean {
  const eps = 1e-4
  return rgb.r >= -eps && rgb.r <= 1 + eps
    && rgb.g >= -eps && rgb.g <= 1 + eps
    && rgb.b >= -eps && rgb.b <= 1 + eps
}

/**
 * Gamut-safe OKLCH -> sRGB conversion via binary chroma clamping so derived
 * tints never clip unpredictably or trigger Chromium powerless-hue bugs.
 */
export function oklchToRgb(oklch: OklchColor): RgbColor {
  const l = clamp(oklch.l, 0, 1)
  if (l <= 0) return { r: 0, g: 0, b: 0 }
  if (l >= 1) return { r: 1, g: 1, b: 1 }

  const candidate: OklchColor = { l, c: Math.max(0, oklch.c), h: oklch.h }
  let raw = oklchToLinearRgbRaw(candidate)
  if (!inSrgbGamut(raw)) {
    let lo = 0
    let hi = candidate.c
    for (let i = 0; i < 16; i += 1) {
      const mid = (lo + hi) * 0.5
      if (inSrgbGamut(oklchToLinearRgbRaw({ l, c: mid, h: candidate.h }))) {
        lo = mid
      } else {
        hi = mid
      }
    }
    raw = oklchToLinearRgbRaw({ l, c: lo, h: candidate.h })
  }

  return {
    r: clamp(linearToSrgb(clamp(raw.r, 0, 1)), 0, 1),
    g: clamp(linearToSrgb(clamp(raw.g, 0, 1)), 0, 1),
    b: clamp(linearToSrgb(clamp(raw.b, 0, 1)), 0, 1),
  }
}

function toHex(rgb: RgbColor): string {
  const ch = (v: number) => Math.round(clamp(v, 0, 1) * 255).toString(16).padStart(2, '0')
  return `#${ch(rgb.r)}${ch(rgb.g)}${ch(rgb.b)}`
}

function toRgba(rgb: RgbColor, alpha: number): string {
  const r = Math.round(clamp(rgb.r, 0, 1) * 255)
  const g = Math.round(clamp(rgb.g, 0, 1) * 255)
  const b = Math.round(clamp(rgb.b, 0, 1) * 255)
  return `rgba(${r}, ${g}, ${b}, ${Number(alpha.toFixed(3))})`
}

export function hexToOklch(hex: string): OklchColor {
  const rgb = parseHexToRgb(hex)
  if (rgb !== null) return rgbToOklch(rgb)
  return { l: 0.5, c: 0, h: 0 }
}

function shiftOklch(
  baseHex: string,
  step: {
    deltaL?: number
    deltaC?: number
    chroma?: number
    alpha?: number
    hueFrom?: string
  },
): string {
  const base = hexToOklch(baseHex)
  const hueSource = step.hueFrom ? hexToOklch(step.hueFrom) : base
  const l = clamp(base.l + (step.deltaL ?? 0), 0, 1)
  const c = clamp(
    step.chroma !== undefined ? step.chroma : base.c + (step.deltaC ?? 0),
    0,
    0.37,
  )
  const h = ((hueSource.h % 360) + 360) % 360
  const rgb = oklchToRgb({ l, c, h })
  return step.alpha === undefined || step.alpha >= 1 ? toHex(rgb) : toRgba(rgb, step.alpha)
}

/**
 * Guarantees a foreground color meets at least `minRatio` against `bgHex`
 * by nudging OKLCH lightness along the appropriate direction.
 */
function ensureContrastHex(
  fgHex: string,
  bgHex: string,
  minRatio: number,
  direction: 'darker' | 'lighter',
): string {
  const bgParsed = parseColor(bgHex)
  const initialParsed = parseColor(fgHex)
  if (!bgParsed || !initialParsed) return fgHex
  if (contrastRatio(initialParsed, bgParsed) >= minRatio) return fgHex

  const base = hexToOklch(fgHex)
  let lo = direction === 'darker' ? 0.08 : base.l
  let hi = direction === 'darker' ? base.l : 0.98
  let best = direction === 'darker' ? '#141414' : '#fbfbfb'

  for (let i = 0; i < 16; i += 1) {
    const mid = (lo + hi) * 0.5
    const candidate = toHex(oklchToRgb({ l: mid, c: base.c, h: base.h }))
    const parsed = parseColor(candidate)
    if (parsed && contrastRatio(parsed, bgParsed) >= minRatio) {
      best = candidate
      if (direction === 'darker') lo = mid
      else hi = mid
    } else if (direction === 'darker') {
      hi = mid
    } else {
      lo = mid
    }
  }
  return best
}

/**
 * Clean-room six-card OKLCH palette catalog for the Warm Atelier built-in theme.
 */
export const WARM_ATELIER_CARDS: readonly FiveSeedPaletteCard[] = [
  {
    id: 'clay',
    label: { 'zh-CN': '暖陶', 'en-US': 'Warm Clay' },
    swatch: '#d97757',
    accent: '#d97757',
    canvas: { light: '#ffffff', dark: '#191919' },
    text: { light: '#161616', dark: '#fdfdfd' },
    code: { light: '#161616', dark: '#fdfdfd' },
    link: { light: '#184f95', dark: '#8ab4f8' },
    sidebar: { light: '#fafafa', dark: '#1f1f1f' },
    bubble: { light: '#f4f2f3', dark: 'rgba(255, 255, 255, 0.06)' },
    edges: 'highlight',
    logoInk: 'ink',
  },
  {
    id: 'cobalt',
    label: { 'zh-CN': '静蓝', 'en-US': 'Calm Cobalt' },
    swatch: '#4d6bfe',
    accent: '#4d6bfe',
    canvas: { light: '#fbfcff', dark: '#13161d' },
    text: { light: '#131416', dark: '#f4f9ff' },
    code: { light: '#0f1115', dark: '#eef1f8' },
    link: { light: '#3b56d9', dark: '#8fa4ff' },
    sidebar: { light: '#f7f9ff', dark: '#13161d' },
    bubble: { light: '#ecf0ff', dark: '#262b36' },
    edges: 'surface',
    logoInk: 'accent',
  },
  {
    id: 'parchment',
    label: { 'zh-CN': '羊皮纸', 'en-US': 'Parchment' },
    swatch: '#b5673a',
    accent: '#b5673a',
    canvas: { light: '#f7f1e3', dark: '#1d1a16' },
    text: { light: '#100c04', dark: '#fffef9' },
    code: { light: '#2a241c', dark: '#f3ecdf' },
    link: { light: '#8f4a1c', dark: '#e3a676' },
    edges: 'highlight',
    logoInk: 'ink',
  },
  {
    id: 'forest',
    label: { 'zh-CN': '森林', 'en-US': 'Forest' },
    swatch: '#3f8f6f',
    accent: '#3f8f6f',
    canvas: { light: '#f7fbf7', dark: '#151a17' },
    text: { light: '#101310', dark: '#f7fffa' },
    code: { light: '#14201a', dark: '#e9f2ec' },
    link: { light: '#256b50', dark: '#7fcfae' },
    edges: 'surface',
    logoInk: 'ink',
  },
  {
    id: 'dusk',
    label: { 'zh-CN': '暮色', 'en-US': 'Dusk' },
    swatch: '#8a6ae6',
    accent: '#8a6ae6',
    canvas: { light: '#faf8ff', dark: '#18161f' },
    text: { light: '#121116', dark: '#fcf9ff' },
    code: { light: '#17132a', dark: '#efecfa' },
    link: { light: '#5b3fc4', dark: '#b3a1ff' },
    edges: 'surface',
    logoInk: 'ink',
  },
  {
    id: 'rose',
    label: { 'zh-CN': '蔷薇', 'en-US': 'Rose' },
    swatch: '#d4577c',
    accent: '#d4577c',
    canvas: { light: '#fdf1f2', dark: '#1d1618' },
    text: { light: '#140c0d', dark: '#fff9fc' },
    code: { light: '#24141a', dark: '#f8ecef' },
    link: { light: '#a8325a', dark: '#f29bb4' },
    edges: 'highlight',
    logoInk: 'ink',
  },
] as const

export function findWarmAtelierCard(id: string): FiveSeedPaletteCard {
  return WARM_ATELIER_CARDS.find(card => card.id === id) ?? WARM_ATELIER_CARDS[0]!
}

/**
 * Derives a complete, WCAG-verified ClinMesh semantic + frame skin token table
 * from a 5-seed palette card in either light or dark color mode.
 */
export function deriveFiveSeedThemeTokens(
  card: FiveSeedPaletteCard,
  mode: ResolvedColorMode,
  edgesOverride?: AtelierEdgesMode,
): ThemeTokens {
  const edges = edgesOverride ?? card.edges
  const canvas = card.canvas[mode]
  const text = card.text[mode]
  const code = card.code[mode]
  const link = card.link[mode]
  const accent = card.accent

  if (mode === 'light') {
    const sidebar = card.sidebar?.light ?? shiftOklch(canvas, { deltaL: -0.012, deltaC: 0.002 })
    const appShell = shiftOklch(sidebar, { deltaL: -0.018 })
    const surface1 = canvas
    const surface2 = shiftOklch(canvas, { deltaL: -0.018 })
    const surface3 = shiftOklch(canvas, { deltaL: -0.036 })
    const muted = shiftOklch(canvas, { deltaL: -0.028 })
    const secondary = shiftOklch(canvas, { deltaL: -0.044 })
    const tableHead = shiftOklch(canvas, { deltaL: -0.034 })
    const border1 = shiftOklch(canvas, { deltaL: -0.068 })
    const border2 = shiftOklch(canvas, { deltaL: -0.105 })
    const input = shiftOklch(canvas, { deltaL: -0.19 })
    const divider = shiftOklch(text, { alpha: 0.06 })
    const hoverWash = shiftOklch(text, { deltaL: -0.04, alpha: 0.075 })
    const inlineCodeBg = shiftOklch(text, { deltaL: -0.04, alpha: 0.05 })
    const bubble = card.bubble?.light ?? shiftOklch(canvas, { deltaL: -0.038, deltaC: 0.002 })
    const mutedFgRaw = shiftOklch(text, { deltaL: 0.32, deltaC: 0.008 })
    const mutedFg = ensureContrastHex(mutedFgRaw, surface1, 4.7, 'darker')
    const accentBg = shiftOklch(canvas, { deltaL: -0.035, chroma: 0.026, hueFrom: accent })
    const accentFg = ensureContrastHex(
      shiftOklch(accent, { deltaL: -0.09 }),
      accentBg,
      4.7,
      'darker',
    )
    const brandAccessible = ensureContrastHex(accent, surface1, 4.6, 'darker')
    const primaryFg = '#ffffff'
    const primary = ensureContrastHex(text, primaryFg, 7.0, 'darker')

    return {
      'app-shell': appShell,
      background: canvas,
      card: surface1,
      popover: '#ffffff',
      sidebar,
      secondary,
      'secondary-foreground': text,
      muted,
      'muted-foreground': mutedFg,
      accent: accentBg,
      'accent-foreground': accentFg,
      foreground: text,
      'card-foreground': text,
      'popover-foreground': text,
      border: border1,
      input,
      primary,
      'primary-foreground': primaryFg,
      info: brandAccessible,
      'info-foreground': '#ffffff',
      brand: accent,
      'brand-foreground': '#ffffff',
      ring: brandAccessible,
      radius: '0.625rem',
      'surface-1': surface1,
      'surface-2': surface2,
      'surface-3': surface3,
      'table-head-bg': tableHead,
      'hairline': '0.5px',
      'border-strong': border2,
      'divider': divider,
      'hover-wash': hoverWash,
      'inline-code-bg': inlineCodeBg,
      'inline-code-fg': code,
      'code-block-bg': shiftOklch(canvas, { deltaL: -0.015 }),
      'chat-bubble': bubble,
      'chat-bubble-foreground': text,
      'composer-bg': '#ffffff',
      'composer-shadow': '0 4px 12px rgba(20, 20, 19, 0.04), 0 1px 3px rgba(20, 20, 19, 0.02)',
      'composer-focus-border': 'rgba(20, 20, 19, 0.18)',
      'composer-focus-shadow': '0 0 0 1px rgba(20, 20, 19, 0.065), 0 6px 18px rgba(20, 20, 19, 0.03), 0 2px 6px rgba(20, 20, 19, 0.015)',
      'focus-ring-neutral': 'rgba(20, 20, 19, 0.45)',
      'surface-shadow': '0 10px 28px -4px rgba(20, 20, 19, 0.12), 0 2px 8px -2px rgba(20, 20, 19, 0.06), 0 0 0 1px rgba(20, 20, 19, 0.05)',
      'md-link': link,
      'md-link-underline': shiftOklch(link, { alpha: 0.58 }),
      'logo-ink': card.logoInk === 'accent' ? brandAccessible : text,
    }
  }

  // Dark mode
  const sidebar = card.sidebar?.dark ?? shiftOklch(canvas, { deltaL: 0.024 })
  const appShell = shiftOklch(canvas, { deltaL: -0.026 })
  const surface1 = shiftOklch(canvas, { deltaL: 0.038 })
  const surface2 = shiftOklch(canvas, { deltaL: 0.068 })
  const surface3 = shiftOklch(canvas, { deltaL: 0.105 })
  const muted = shiftOklch(canvas, { deltaL: 0.052 })
  const secondary = shiftOklch(canvas, { deltaL: 0.088 })
  const tableHead = surface2
  const border1 = edges === 'highlight'
    ? shiftOklch(text, { alpha: 0.095 })
    : shiftOklch(canvas, { deltaL: 0.072 })
  const border2 = edges === 'highlight'
    ? shiftOklch(text, { alpha: 0.18 })
    : shiftOklch(canvas, { deltaL: 0.115 })
  const input = edges === 'highlight'
    ? shiftOklch(text, { alpha: 0.28 })
    : shiftOklch(canvas, { deltaL: 0.17 })
  const divider = shiftOklch(text, { alpha: 0.065 })
  const hoverWash = shiftOklch(text, { alpha: 0.08 })
  const inlineCodeBg = shiftOklch(text, { alpha: 0.06 })
  const bubble = card.bubble?.dark
    ?? (edges === 'highlight'
      ? shiftOklch(text, { alpha: 0.065 })
      : shiftOklch(canvas, { deltaL: 0.085, deltaC: 0.005 }))
  const mutedFgRaw = shiftOklch(text, { deltaL: -0.22, deltaC: 0.008 })
  const mutedFg = ensureContrastHex(mutedFgRaw, surface1, 4.8, 'lighter')
  const accentBg = shiftOklch(canvas, { deltaL: 0.095, chroma: 0.048, hueFrom: accent })
  const accentFg = ensureContrastHex(
    shiftOklch(accent, { deltaL: 0.12 }),
    accentBg,
    4.8,
    'lighter',
  )
  const brandAccessible = ensureContrastHex(
    shiftOklch(accent, { deltaL: 0.08 }),
    surface1,
    4.8,
    'lighter',
  )
  const primaryFg = ensureContrastHex(canvas, text, 7.0, 'darker')
  const primary = text

  return {
    'app-shell': appShell,
    background: canvas,
    card: surface1,
    popover: surface2,
    sidebar,
    secondary,
    'secondary-foreground': text,
    muted,
    'muted-foreground': mutedFg,
    accent: accentBg,
    'accent-foreground': accentFg,
    foreground: text,
    'card-foreground': text,
    'popover-foreground': text,
    border: border1,
    input,
    primary,
    'primary-foreground': primaryFg,
    info: brandAccessible,
    'info-foreground': primaryFg,
    brand: accent,
    'brand-foreground': '#fbfbfb',
    ring: brandAccessible,
    radius: '0.625rem',
    'surface-1': surface1,
    'surface-2': surface2,
    'surface-3': surface3,
    'table-head-bg': tableHead,
    'hairline': '0.5px',
    'border-strong': border2,
    'divider': divider,
    'hover-wash': hoverWash,
    'inline-code-bg': inlineCodeBg,
    'inline-code-fg': code,
    'code-block-bg': surface1,
    'chat-bubble': bubble,
    'chat-bubble-foreground': text,
    'composer-bg': shiftOklch(canvas, { deltaL: 0.025 }),
    'composer-shadow': '0 4px 14px rgba(0, 0, 0, 0.30), 0 1px 3px rgba(0, 0, 0, 0.16)',
    'composer-focus-border': 'rgba(250, 249, 245, 0.22)',
    'composer-focus-shadow': '0 0 0 1px rgba(250, 249, 245, 0.09), 0 6px 24px rgba(0, 0, 0, 0.24), 0 2px 8px rgba(0, 0, 0, 0.12)',
    'focus-ring-neutral': 'rgba(250, 249, 245, 0.60)',
    'surface-shadow': '0 14px 32px -4px rgba(0, 0, 0, 0.46), 0 4px 10px -2px rgba(0, 0, 0, 0.24), 0 0 0 1px rgba(250, 249, 245, 0.08)',
    'md-link': link,
    'md-link-underline': shiftOklch(link, { alpha: 0.58 }),
    'logo-ink': card.logoInk === 'accent' ? brandAccessible : text,
  }
}

export function deriveSwatchFromCard(
  card: FiveSeedPaletteCard,
): { light: ThemeSwatchPalette; dark: ThemeSwatchPalette } {
  const light = deriveFiveSeedThemeTokens(card, 'light')
  const dark = deriveFiveSeedThemeTokens(card, 'dark')
  return {
    light: {
      shell: light['app-shell'] ?? '#f3f2f0',
      canvas: light.background ?? '#ffffff',
      surface: light.card ?? '#ffffff',
      border: light.border ?? '#e9e9e9',
      selected: light.accent ?? '#f6ded7',
      fg: light.foreground ?? '#161616',
      muted: light['muted-foreground'] ?? '#70696b',
      brand: card.accent,
      warn: '#9a5b04',
      info: light.info ?? card.accent,
      ok: '#187442',
    },
    dark: {
      shell: dark['app-shell'] ?? '#121212',
      canvas: dark.background ?? '#191919',
      surface: dark.card ?? '#212121',
      border: dark.border ?? '#323232',
      selected: dark.accent ?? '#48261b',
      fg: dark.foreground ?? '#fdfdfd',
      muted: dark['muted-foreground'] ?? '#beb6b8',
      brand: card.accent,
      warn: '#f0b849',
      info: dark.info ?? card.accent,
      ok: '#7ddba4',
    },
  }
}
