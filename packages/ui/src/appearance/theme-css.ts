import {
  LOCKED_CLINICAL_VARIABLES,
  THEME_CSS_MAX_BYTES,
  THEME_OPTION_ATTR_PREFIX_VAL,
} from './constants.ts'
import {
  deriveFiveSeedThemeTokens,
  findWarmAtelierCard,
  type AtelierEdgesMode,
  type FiveSeedPaletteCard,
} from './oklch-palette.ts'
import type {
  AppearancePreferences,
  ThemeCssError,
  ThemeCssResult,
  ThemeManifest,
} from './types.ts'

const FORBIDDEN_AT_RULES = /@(?:import|namespace)\b/gi
const FORBIDDEN_FUNCTIONS = /(?<![a-z0-9_-])(?:image-set|-webkit-image-set|expression)\s*\(/gi
const FORBIDDEN_PROPERTIES = /(?<![a-z0-9_-])(?:-moz-binding|behavior)\s*:/gi
const FORBIDDEN_SCHEMES = /\b(?:javascript|vbscript)\s*:/gi
const FORBIDDEN_STYLE_CLOSE = /<\/\s*style\b/gi
const PROTECTED_SELECTOR_TAMPER = /\[[^\]]*\bdata-agent-(?:confirm|secret|hidden)\b[^\]]*\]/gi
const SAFE_CSS_FRAGMENT_RE = /^#[a-zA-Z0-9_-]+$/

const LOCKED_CLINICAL_VARIABLE_SET = new Set<string>(LOCKED_CLINICAL_VARIABLES)
const OPTION_ID_SAFE_RE = /^[a-z][a-z0-9-]{0,47}$/

export const ALLOWED_THEME_OPTION_UNITS = [
  '',
  'px',
  'rem',
  'em',
  '%',
  'vw',
  'vh',
  'ch',
  'ms',
  's',
  'deg',
] as const

const ALLOWED_THEME_OPTION_UNIT_SET = new Set<string>(ALLOWED_THEME_OPTION_UNITS)

export function isAllowedThemeOptionUnit(unit: unknown): unit is (typeof ALLOWED_THEME_OPTION_UNITS)[number] {
  return typeof unit === 'string' && ALLOWED_THEME_OPTION_UNIT_SET.has(unit)
}

export function isLockedClinicalVariableId(id: string): boolean {
  return LOCKED_CLINICAL_VARIABLE_SET.has(id) || id.startsWith('specimen-cap-')
}

const THEME_DATA_IMAGE_HEADER_RE = /^data:image\/(?:png|jpeg|webp|gif);base64$/i
const BASE64_PAYLOAD_RE = /^[A-Za-z0-9+/]+={0,2}$/
const THEME_DATA_URL_MAX_LENGTH = 2 * 1024 * 1024
const THEME_INLINED_CSS_MAX_BYTES = 4 * 1024 * 1024

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function isSafeThemeDataImageUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value.length > THEME_DATA_URL_MAX_LENGTH) return false
  if (hasControlChar(value) || /["'()\\\s]/.test(value)) return false
  const commaIdx = value.indexOf(',')
  if (commaIdx <= 0) return false
  const header = value.slice(0, commaIdx)
  const payload = value.slice(commaIdx + 1)
  if (!THEME_DATA_IMAGE_HEADER_RE.test(header)) return false
  if (payload.length === 0 || payload.length % 4 !== 0 || !BASE64_PAYLOAD_RE.test(payload)) return false
  return true
}

export function validateThemeAssetDataUrl(
  value: unknown,
): { ok: true; url: string } | { ok: false; error: string } {
  if (!isSafeThemeDataImageUrl(value)) {
    return {
      ok: false,
      error: 'Theme asset must be a valid base64 raster image data URL (image/png, image/jpeg, image/webp, or image/gif).',
    }
  }
  return { ok: true, url: value }
}

function lineAt(source: string, index: number): number {
  let line = 1
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1
  }
  return line
}

function stripCommentsPreserveLines(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '))
}

export interface SanitizeThemeCssOptions {
  /**
   * When re-sanitizing already-persisted custom theme CSS prior to DOM injection,
   * allow inline `url("data:image/...")` ONLY when strictly validated by
   * `isSafeThemeDataImageUrl` (base64 raster PNG/JPEG/WebP/GIF).
   */
  readonly allowValidatedDataUrls?: boolean
}

/**
 * Tokenizer-safe CSS sanitizer for zero-JS custom theme packages:
 * - Blocks `</style>`, backslash escapes, `@import`, `@namespace`, `image-set()`, `expression()`, `-moz-binding`, `behavior:`, `javascript:`/`vbscript:`
 * - Blocks any external/data/javascript `url(...)` and rewrites validated relative `url(...)` to base64 data URLs
 *   (or preserves strictly validated raster `data:image/...` URLs when `allowValidatedDataUrls` is enabled)
 * - Rejects overrides of `LOCKED_CLINICAL_VARIABLES` (`--specimen-cap-*`)
 * - Rejects rules attempting to hide or disable `[data-agent-confirm]` clinical confirmation gates
 */
export function sanitizeThemeCss(
  rawCss: string,
  assets: Readonly<Record<string, string>> = {},
  options: SanitizeThemeCssOptions = {},
): ThemeCssResult {
  const rawBytes = new TextEncoder().encode(rawCss).byteLength
  if (options.allowValidatedDataUrls === true) {
    if (rawBytes > THEME_INLINED_CSS_MAX_BYTES) {
      return {
        ok: false,
        errors: [{ line: 1, message: 'Persisted theme CSS exceeds the 4 MiB inlined size limit.' }],
      }
    }
  } else if (rawBytes > THEME_CSS_MAX_BYTES) {
    return {
      ok: false,
      errors: [{ line: 1, message: 'Theme CSS exceeds the 512 KiB size limit.' }],
    }
  }

  const errors: ThemeCssError[] = []

  for (const match of rawCss.matchAll(FORBIDDEN_STYLE_CLOSE)) {
    errors.push({
      line: lineAt(rawCss, match.index ?? 0),
      message: 'Disallowed "</style>" closing tag sequence in theme CSS.',
    })
  }

  const cleaned = stripCommentsPreserveLines(rawCss)

  for (const match of cleaned.matchAll(/\\/g)) {
    errors.push({
      line: lineAt(cleaned, match.index ?? 0),
      message: 'CSS backslash escape sequences are disallowed in custom themes.',
    })
  }

  for (const match of cleaned.matchAll(FORBIDDEN_AT_RULES)) {
    errors.push({
      line: lineAt(cleaned, match.index ?? 0),
      message: `Disallowed CSS at-rule "${match[0]}". External imports are blocked.`,
    })
  }
  for (const match of cleaned.matchAll(FORBIDDEN_FUNCTIONS)) {
    errors.push({
      line: lineAt(cleaned, match.index ?? 0),
      message: `Disallowed CSS function "${match[0].trim()}".`,
    })
  }
  for (const match of cleaned.matchAll(FORBIDDEN_PROPERTIES)) {
    errors.push({
      line: lineAt(cleaned, match.index ?? 0),
      message: `Disallowed CSS property "${match[0].trim()}".`,
    })
  }
  for (const match of cleaned.matchAll(FORBIDDEN_SCHEMES)) {
    errors.push({
      line: lineAt(cleaned, match.index ?? 0),
      message: `Disallowed URI scheme "${match[0].trim()}" in theme CSS.`,
    })
  }
  for (const locked of LOCKED_CLINICAL_VARIABLES) {
    const lockedRe = new RegExp(`--${locked}\\s*:`, 'g')
    for (const match of cleaned.matchAll(lockedRe)) {
      errors.push({
        line: lineAt(cleaned, match.index ?? 0),
        message: `Clinical safety guardrail: "--${locked}" is locked and cannot be overridden by themes.`,
      })
    }
  }
  for (const match of cleaned.matchAll(PROTECTED_SELECTOR_TAMPER)) {
    errors.push({
      line: lineAt(cleaned, match.index ?? 0),
      message: 'Clinical safety guardrail: themes cannot style or tamper with [data-agent-confirm] or protected agent controls.',
    })
  }

  const rewritten = cleaned.replace(
    /url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi,
    (full, dq: string | undefined, sq: string | undefined, bare: string | undefined, offset: number) => {
      const target = (dq ?? sq ?? bare ?? '').trim()
      if (target === '' || SAFE_CSS_FRAGMENT_RE.test(target)) return full
      if (/^data:/i.test(target)) {
        if (options.allowValidatedDataUrls === true && isSafeThemeDataImageUrl(target)) {
          return `url("${target}")`
        }
        errors.push({
          line: lineAt(cleaned, offset),
          message: `External or inline URL "${target.slice(0, 48)}" is blocked in themes. Bundle local files inside the theme package instead.`,
        })
        return 'none'
      }
      if (/^(?:https?:|javascript:|vbscript:|file:|\/\/)/i.test(target)) {
        errors.push({
          line: lineAt(cleaned, offset),
          message: `External or inline URL "${target.slice(0, 48)}" is blocked in themes. Bundle local files inside the theme package instead.`,
        })
        return 'none'
      }
      const normalized = target.replace(/^\.\//, '').replaceAll('\\', '/')
      const resolved = Object.hasOwn(assets, normalized) ? assets[normalized] : undefined
      if (resolved === undefined) {
        errors.push({
          line: lineAt(cleaned, offset),
          message: `Referenced local asset "${normalized}" was not found in the theme package.`,
        })
        return 'none'
      }
      if (!isSafeThemeDataImageUrl(resolved)) {
        errors.push({
          line: lineAt(cleaned, offset),
          message: `Referenced local asset "${normalized}" has an invalid or disallowed data URL.`,
        })
        return 'none'
      }
      return `url("${resolved}")`
    },
  )

  const remainingWithoutSafeUrls = rewritten
    .replace(/url\("data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}"\)/gi, '')
    .replace(/url\(\s*(?:"#[a-zA-Z0-9_-]+"|'#[a-zA-Z0-9_-]+'|#[a-zA-Z0-9_-]+)\s*\)/gi, '')
    .replace(/url\(\s*(?:""|'')?\s*\)/gi, '')
  if (
    options.allowValidatedDataUrls === true
    && new TextEncoder().encode(remainingWithoutSafeUrls).byteLength > THEME_CSS_MAX_BYTES
  ) {
    errors.push({
      line: 1,
      message: 'Theme CSS exceeds the 512 KiB size limit.',
    })
  }
  for (const match of remainingWithoutSafeUrls.matchAll(/(?<![a-z0-9_-])url\s*\(/gi)) {
    errors.push({
      line: lineAt(remainingWithoutSafeUrls, match.index ?? 0),
      message: 'Malformed or unclosed url() expression is disallowed in custom themes.',
    })
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }
  return { ok: true, css: rewritten }
}

const FONT_UI_STACKS: Record<AppearancePreferences['uiFont'], string> = {
  system: 'ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial',
  inter: '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "Helvetica Neue", Arial',
  serif: '"Source Serif 4", Georgia, "Times New Roman", serif',
  mono: '"SFMono-Regular", Consolas, "Liberation Mono", ui-monospace, Menlo, monospace',
}

const FONT_CJK_STACKS: Record<AppearancePreferences['uiCjkFont'], string> = {
  sans: '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif',
  serif: '"Songti SC", "STSong", "Source Han Serif SC", "Noto Serif SC", "SimSun", serif',
  kai: '"LXGW WenKai", "Kaiti SC", "STKaiti", "KaiTi", "Songti SC", serif',
}

const CONTENT_LEADING_MAP: Record<AppearancePreferences['contentLeading'], string> = {
  compact: '1.45',
  default: '1.625',
  relaxed: '1.85',
}

export function safeCssColorOrValue(value: string): string | null {
  if (hasControlChar(value)) return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 160) return null
  if (/[;{}<>\\]|\/\*|\*\//.test(trimmed)) return null
  if (
    /url\s*\(|expression\s*\(|@(?:import|namespace)\b/i.test(trimmed)
    || /(?<![a-z0-9_-])(?:-webkit-)?image-set\s*\(/i.test(trimmed)
    || /(?<![a-z0-9_-])(?:-moz-binding|behavior)(?=$|[^a-z0-9_-])/i.test(trimmed)
  ) {
    return null
  }
  return trimmed
}

export function collectThemeOptionAttributes(
  manifest: ThemeManifest,
  values: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string>> {
  const attrs: Record<string, string> = {}
  for (const option of manifest.options ?? []) {
    const raw = values?.[option.id]
    if (option.type === 'toggle') {
      const enabled = typeof raw === 'boolean' ? raw : option.default
      if (enabled) attrs[`${THEME_OPTION_ATTR_PREFIX_VAL}${option.id}`] = 'on'
    } else if (option.type === 'select') {
      const selected = typeof raw === 'string' && option.choices.some(c => c.value === raw)
        ? raw
        : option.default
      attrs[`${THEME_OPTION_ATTR_PREFIX_VAL}${option.id}`] = selected
    }
  }
  return attrs
}

export function compileAppearanceOverrides(
  manifest: ThemeManifest,
  prefs: Pick<
    AppearancePreferences,
    'themeOptions' | 'uiFont' | 'uiCjkFont' | 'fontSize' | 'contentLeading' | 'highContrast' | 'reduceMotion'
  >,
): string {
  const rules: string[] = []
  const values = prefs.themeOptions[manifest.id]
  const lightVars: string[] = []
  const darkVars: string[] = []
  const sharedVars: string[] = []

  const warmAtelierLightVars: string[] = []
  const warmAtelierDarkVars: string[] = []
  const warmAtelierSharedVars: string[] = []

  // Dynamic OKLCH 5-seed synthesis when Warm Atelier users customize seed colors or radius
  const WARM_ATELIER_MANAGED_OPTIONS = new Set([
    'custom-accent',
    'custom-canvas',
    'custom-text',
    'custom-code',
    'custom-link',
    'custom-radius',
  ])

  if (manifest.id === 'warm-atelier' && values !== undefined) {
    const paletteId = typeof values.palette === 'string' ? values.palette : 'clay'
    const baseCard = findWarmAtelierCard(paletteId)
    const edgesOpt: AtelierEdgesMode | undefined =
      values.edges === 'highlight' || values.edges === 'surface' ? values.edges : undefined

    const readSeedPair = (
      optId: string,
      fallbackLight: string,
      fallbackDark: string,
    ): { light: string; dark: string; changed: boolean } => {
      const raw = values[optId]
      if (typeof raw !== 'object' || raw === null) {
        return { light: fallbackLight, dark: fallbackDark, changed: false }
      }
      const rec = raw as { light?: unknown; dark?: unknown }
      const l = typeof rec.light === 'string' ? safeCssColorOrValue(rec.light) : null
      const d = typeof rec.dark === 'string' ? safeCssColorOrValue(rec.dark) : null
      const nextLight = l ?? fallbackLight
      const nextDark = d ?? fallbackDark
      return {
        light: nextLight,
        dark: nextDark,
        changed: nextLight.toLowerCase() !== fallbackLight.toLowerCase()
          || nextDark.toLowerCase() !== fallbackDark.toLowerCase(),
      }
    }

    const accentSeed = readSeedPair('custom-accent', baseCard.accent, baseCard.accent)
    const canvasSeed = readSeedPair('custom-canvas', baseCard.canvas.light, baseCard.canvas.dark)
    const textSeed = readSeedPair('custom-text', baseCard.text.light, baseCard.text.dark)
    const codeSeed = readSeedPair('custom-code', baseCard.code.light, baseCard.code.dark)
    const linkSeed = readSeedPair('custom-link', baseCard.link.light, baseCard.link.dark)

    if (
      accentSeed.changed
      || canvasSeed.changed
      || textSeed.changed
      || codeSeed.changed
      || linkSeed.changed
    ) {
      const customLightCard: FiveSeedPaletteCard = {
        ...baseCard,
        accent: accentSeed.light,
        canvas: { light: canvasSeed.light, dark: canvasSeed.dark },
        text: { light: textSeed.light, dark: textSeed.dark },
        code: { light: codeSeed.light, dark: codeSeed.dark },
        link: { light: linkSeed.light, dark: linkSeed.dark },
        sidebar: canvasSeed.changed ? undefined : baseCard.sidebar,
        bubble: canvasSeed.changed ? undefined : baseCard.bubble,
      }
      const customDarkCard: FiveSeedPaletteCard = {
        ...customLightCard,
        accent: accentSeed.dark,
      }
      const derivedLight = deriveFiveSeedThemeTokens(customLightCard, 'light', edgesOpt)
      const derivedDark = deriveFiveSeedThemeTokens(customDarkCard, 'dark', edgesOpt)
      for (const [k, v] of Object.entries(derivedLight)) {
        warmAtelierLightVars.push(`  --${k}: ${v};`)
      }
      for (const [k, v] of Object.entries(derivedDark)) {
        warmAtelierDarkVars.push(`  --${k}: ${v};`)
      }
    }

    const rawRadius = values['custom-radius']
    if (typeof rawRadius === 'number' && Number.isFinite(rawRadius)) {
      const clamped = Math.min(16, Math.max(4, rawRadius))
      warmAtelierSharedVars.push(`  --radius: ${(clamped / 16).toFixed(4)}rem;`)
    }
  }

  for (const option of manifest.options ?? []) {
    if (!OPTION_ID_SAFE_RE.test(option.id) || isLockedClinicalVariableId(option.id)) {
      continue
    }
    if (manifest.id === 'warm-atelier' && WARM_ATELIER_MANAGED_OPTIONS.has(option.id)) {
      continue
    }
    const raw = values?.[option.id]
    if (option.type === 'color') {
      const colorObj = (typeof raw === 'object' && raw !== null ? raw : {}) as {
        light?: unknown
        dark?: unknown
      }
      const lightVal = safeCssColorOrValue(
        typeof colorObj.light === 'string' ? colorObj.light : option.default.light,
      )
      const darkVal = safeCssColorOrValue(
        typeof colorObj.dark === 'string' ? colorObj.dark : option.default.dark,
      )
      if (lightVal) lightVars.push(`  --${option.id}: ${lightVal};`)
      if (darkVal) darkVars.push(`  --${option.id}: ${darkVal};`)
    } else if (option.type === 'number' || option.type === 'slider') {
      if (option.unit !== undefined && !isAllowedThemeOptionUnit(option.unit)) {
        continue
      }
      const num = typeof raw === 'number' && Number.isFinite(raw) ? raw : option.default
      const clamped = Math.min(option.max ?? num, Math.max(option.min ?? num, num))
      sharedVars.push(`  --${option.id}: ${clamped}${option.unit ?? ''};`)
    } else if (option.type === 'variable-select') {
      const val = typeof raw === 'string' && option.choices.some(c => c.value === raw)
        ? raw
        : option.default
      const safe = safeCssColorOrValue(val)
      if (safe) sharedVars.push(`  --${option.id}: ${safe};`)
    } else if (option.type === 'text' || option.type === 'font') {
      const safe = safeCssColorOrValue(typeof raw === 'string' ? raw : option.default)
      if (safe) sharedVars.push(`  --${option.id}: ${safe};`)
    }
  }

  // Font stack & scale overrides (only emit when departing from default so default baseline stays untouched)
  if (prefs.uiFont !== 'system' || prefs.uiCjkFont !== 'sans') {
    sharedVars.push(`  --font-ui: ${FONT_UI_STACKS[prefs.uiFont]}, ${FONT_CJK_STACKS[prefs.uiCjkFont]};`)
  }
  sharedVars.push(`  --content-leading: ${CONTENT_LEADING_MAP[prefs.contentLeading]};`)

  if (sharedVars.length > 0) {
    rules.push(`:root, .clinmesh-web-root {\n${sharedVars.join('\n')}\n}`)
  }
  if (lightVars.length > 0) {
    rules.push(`:root.theme-light, .clinmesh-web-root:not(.dark) {\n${lightVars.join('\n')}\n}`)
  }
  if (darkVars.length > 0) {
    rules.push(`:root.theme-dark, .clinmesh-web-root.dark {\n${darkVars.join('\n')}\n}`)
  }
  // Emit Warm Atelier custom 5-seed & radius rules at >= (0,5,0) specificity so they cleanly win over palette/edge presets
  if (warmAtelierSharedVars.length > 0) {
    rules.push(
      `:root[data-theme="warm-atelier"], :root[data-theme="warm-atelier"][data-theme-option-palette], .clinmesh-web-root[data-theme="warm-atelier"], .clinmesh-web-root[data-theme="warm-atelier"][data-theme-option-palette] {\n${warmAtelierSharedVars.join('\n')}\n}`,
    )
  }
  if (warmAtelierLightVars.length > 0) {
    rules.push(
      `:root.theme-light[data-theme="warm-atelier"], :root.theme-light[data-theme="warm-atelier"][data-theme-option-palette][data-theme-option-edges], .clinmesh-web-root:not(.dark)[data-theme="warm-atelier"], .clinmesh-web-root:not(.dark)[data-theme="warm-atelier"][data-theme-option-palette][data-theme-option-edges] {\n${warmAtelierLightVars.join('\n')}\n}`,
    )
  }
  if (warmAtelierDarkVars.length > 0) {
    rules.push(
      `:root.theme-dark[data-theme="warm-atelier"], :root.theme-dark[data-theme="warm-atelier"][data-theme-option-palette][data-theme-option-edges], .clinmesh-web-root.dark[data-theme="warm-atelier"], .clinmesh-web-root.dark[data-theme="warm-atelier"][data-theme-option-palette][data-theme-option-edges] {\n${warmAtelierDarkVars.join('\n')}\n}`,
    )
  }

  if (prefs.highContrast) {
    rules.push(`:root.theme-light, .clinmesh-web-root:not(.dark), :root.theme-dark, .clinmesh-web-root.dark {
  --muted-foreground: color-mix(in oklab, var(--foreground) 80%, var(--background));
  --border: color-mix(in oklab, var(--foreground) 28%, var(--background));
  --input: color-mix(in oklab, var(--foreground) 44%, var(--background));
}`)
  }

  if (prefs.reduceMotion) {
    rules.push(`*, *::before, *::after {
  animation-duration: 0.01ms !important;
  animation-iteration-count: 1 !important;
  transition-duration: 0.01ms !important;
  scroll-behavior: auto !important;
}`)
  }

  return rules.join('\n\n')
}
