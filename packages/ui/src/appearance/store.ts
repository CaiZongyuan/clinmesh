import { BUILT_IN_THEMES, findBuiltInTheme } from './built-in-themes.ts'
import { validateThemeAssets, validateThemeManifest } from './theme-contrast.ts'
import {
  collectThemeOptionAttributes,
  compileAppearanceOverrides,
  safeCssColorOrValue,
  sanitizeThemeCss,
} from './theme-css.ts'
import type {
  AppearancePreferences,
  AppRailMode,
  CjkFont,
  ColorMode,
  ContentLeading,
  Density,
  FontSize,
  LegacyWebPreferencesV1,
  MotionMode,
  ResolvedColorMode,
  ResolvedMotionMode,
  Theme,
  ThemeOptionValue,
  ThemeOptionValues,
  ThemeSwatchPalette,
  UiFont,
} from './types.ts'
import {
  APPEARANCE_STORAGE_KEY,
  CJK_FONTS,
  CONTENT_LEADINGS,
  DEFAULT_FONT_SIZE,
  DEFAULT_THEME_ID,
  DENSITIES,
  FONT_SIZES,
  INSTALLED_THEMES_DB_NAME,
  INSTALLED_THEMES_FALLBACK_KEY,
  INSTALLED_THEMES_STORE_NAME,
  LEGACY_PREFERENCES_STORAGE_KEY,
  MAX_INSTALLED_THEMES,
  MOTION_MODES,
  THEME_SAFE_MODE_SESSION_KEY,
  UI_FONTS,
} from './types.ts'

export const DEFAULT_APPEARANCE_PREFERENCES: AppearancePreferences = {
  version: 2,
  colorMode: 'system',
  theme: DEFAULT_THEME_ID,
  themeOptions: {},
  uiFont: 'system',
  uiCjkFont: 'sans',
  fontSize: DEFAULT_FONT_SIZE,
  contentLeading: 'default',
  density: 'default',
  railMode: 'rail',
  motionMode: 'system',
  reduceMotion: false,
  highContrast: false,
}

export function legacyFontSizeToPx(size: LegacyWebPreferencesV1['fontSize']): FontSize {
  if (size === 'large') return 18
  if (size === 'larger') return 16
  return 14
}

export function fontSizePxToLegacy(px: FontSize): LegacyWebPreferencesV1['fontSize'] {
  if (px >= 17) return 'large'
  if (px >= 15) return 'larger'
  return 'standard'
}

export function fontSizePxToScale(px: FontSize): number {
  if (px === 18) return 1.25 // preserves exact 17.5px on 14px base for existing E2E contracts
  if (px === 16) return 1.125
  return Number((px / 14).toFixed(4))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const THEME_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/

function isSafeObjectKey(key: string): boolean {
  return (
    key.length > 0
    && key.length <= 64
    && key !== '__proto__'
    && key !== 'constructor'
    && key !== 'prototype'
  )
}

function sanitizeThemeOptionValue(value: unknown): ThemeOptionValue | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') return value.length <= 512 ? value : undefined
  if (isRecord(value)) {
    const keys = Object.keys(value)
    if (keys.length === 0) return undefined
    const color: { light?: string; dark?: string } = {}
    for (const key of keys) {
      if (key !== 'light' && key !== 'dark') return undefined
      const channel = value[key]
      if (typeof channel !== 'string' || channel.length > 160) return undefined
      color[key] = channel
    }
    return color
  }
  return undefined
}

export function sanitizePersistedThemeOptions(
  raw: unknown,
): Readonly<Record<string, ThemeOptionValues>> {
  if (!isRecord(raw)) return {}
  const out: Record<string, ThemeOptionValues> = {}
  for (const [themeId, rawThemeOpts] of Object.entries(raw)) {
    if (!isSafeObjectKey(themeId) || !isRecord(rawThemeOpts)) continue
    const cleanThemeOpts: Record<string, ThemeOptionValue> = {}
    let count = 0
    for (const [optId, rawOptVal] of Object.entries(rawThemeOpts)) {
      if (!isSafeObjectKey(optId)) continue
      const validVal = sanitizeThemeOptionValue(rawOptVal)
      if (validVal !== undefined) {
        cleanThemeOpts[optId] = validVal
        count += 1
      }
    }
    if (count > 0) {
      out[themeId] = cleanThemeOpts
    }
  }
  return out
}

function validateSwatchPalette(raw: unknown): ThemeSwatchPalette | null {
  if (!isRecord(raw)) return null
  const pick = (key: string): string | null => {
    const val = raw[key]
    return typeof val === 'string' ? safeCssColorOrValue(val) : null
  }
  const shell = pick('shell')
  const canvas = pick('canvas')
  const surface = pick('surface')
  const border = pick('border')
  const selected = pick('selected')
  const fg = pick('fg')
  const muted = pick('muted')
  const brand = pick('brand')
  const warn = pick('warn')
  const info = pick('info')
  const ok = pick('ok')
  if (
    shell === null || canvas === null || surface === null || border === null
    || selected === null || fg === null || muted === null || brand === null
    || warn === null || info === null || ok === null
  ) {
    return null
  }
  return { shell, canvas, surface, border, selected, fg, muted, brand, warn, info, ok }
}

export function validatePersistedTheme(raw: unknown): Theme | null {
  if (!isRecord(raw)) return null
  const manifestResult = validateThemeManifest(raw)
  if (!manifestResult.ok) return null
  if (typeof raw.css !== 'string') return null
  const assetResult = validateThemeAssets(raw.assets)
  if (!assetResult.ok) return null
  const sanitizedCss = sanitizeThemeCss(raw.css, {}, { allowValidatedDataUrls: true })
  if (!sanitizedCss.ok) return null

  let swatch: Theme['swatch'] | undefined
  if (raw.swatch !== undefined) {
    if (!isRecord(raw.swatch)) return null
    const light = validateSwatchPalette(raw.swatch.light)
    const dark = validateSwatchPalette(raw.swatch.dark)
    if (light === null || dark === null) return null
    swatch = { light, dark }
  }

  return {
    ...manifestResult.manifest,
    css: sanitizedCss.css,
    ...(Object.keys(assetResult.assets).length > 0 ? { assets: assetResult.assets } : {}),
    ...(swatch !== undefined ? { swatch } : {}),
  }
}

export function sanitizePersistedThemes(raw: unknown): Theme[] {
  if (!Array.isArray(raw)) return []
  const themes: Theme[] = []
  const seenIds = new Set<string>()
  for (const item of raw) {
    if (themes.length >= MAX_INSTALLED_THEMES) break
    const valid = validatePersistedTheme(item)
    if (valid === null || seenIds.has(valid.id)) continue
    seenIds.add(valid.id)
    themes.push(valid)
  }
  return themes
}

function isColorMode(v: unknown): v is ColorMode {
  return v === 'light' || v === 'dark' || v === 'system'
}

function isRailMode(v: unknown): v is AppRailMode {
  return v === 'rail' || v === 'expanded' || v === 'hidden'
}

function isUiFont(v: unknown): v is UiFont {
  return typeof v === 'string' && (UI_FONTS as readonly string[]).includes(v)
}

function isCjkFont(v: unknown): v is CjkFont {
  return typeof v === 'string' && (CJK_FONTS as readonly string[]).includes(v)
}

function isFontSize(v: unknown): v is FontSize {
  return typeof v === 'number' && (FONT_SIZES as readonly number[]).includes(v)
}

function isContentLeading(v: unknown): v is ContentLeading {
  return typeof v === 'string' && (CONTENT_LEADINGS as readonly string[]).includes(v)
}

function isDensity(v: unknown): v is Density {
  return typeof v === 'string' && (DENSITIES as readonly string[]).includes(v)
}

function isMotionMode(v: unknown): v is MotionMode {
  return typeof v === 'string' && (MOTION_MODES as readonly string[]).includes(v)
}

export function normalizeMotionPreferences(raw: {
  motionMode?: unknown
  reduceMotion?: unknown
}): { motionMode: MotionMode; reduceMotion: boolean } {
  if (isMotionMode(raw.motionMode)) {
    return {
      motionMode: raw.motionMode,
      reduceMotion: raw.motionMode === 'reduced',
    }
  }
  if (raw.reduceMotion === true) {
    return { motionMode: 'reduced', reduceMotion: true }
  }
  return { motionMode: 'system', reduceMotion: false }
}

export function resolveMotionMode(motionMode: MotionMode): ResolvedMotionMode {
  if (motionMode === 'reduced') return 'reduced'
  if (motionMode === 'full') return 'full'
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'reduced' : 'full'
  }
  return 'full'
}

export function migrateLegacyPreferences(rawV1: unknown): AppearancePreferences {
  if (!isRecord(rawV1)) return DEFAULT_APPEARANCE_PREFERENCES
  const colorMode: ColorMode = isColorMode(rawV1.theme) ? rawV1.theme : 'system'
  const fontSize: FontSize = rawV1.fontSize === 'large' || rawV1.fontSize === 'larger' || rawV1.fontSize === 'standard'
    ? legacyFontSizeToPx(rawV1.fontSize)
    : DEFAULT_FONT_SIZE
  return {
    ...DEFAULT_APPEARANCE_PREFERENCES,
    colorMode,
    fontSize,
  }
}

export function readAppearancePreferences(): AppearancePreferences {
  if (typeof localStorage === 'undefined') return DEFAULT_APPEARANCE_PREFERENCES
  try {
    const rawV2 = localStorage.getItem(APPEARANCE_STORAGE_KEY)
    if (rawV2 !== null) {
      const parsed: unknown = JSON.parse(rawV2)
      if (isRecord(parsed) && parsed.version === 2) {
        const motion = normalizeMotionPreferences({
          motionMode: parsed.motionMode,
          reduceMotion: parsed.reduceMotion,
        })
        return {
          version: 2,
          colorMode: isColorMode(parsed.colorMode) ? parsed.colorMode : 'system',
          theme: typeof parsed.theme === 'string' && THEME_ID_RE.test(parsed.theme) ? parsed.theme : DEFAULT_THEME_ID,
          themeOptions: sanitizePersistedThemeOptions(parsed.themeOptions),
          uiFont: isUiFont(parsed.uiFont) ? parsed.uiFont : 'system',
          uiCjkFont: isCjkFont(parsed.uiCjkFont) ? parsed.uiCjkFont : 'sans',
          fontSize: isFontSize(parsed.fontSize) ? parsed.fontSize : DEFAULT_FONT_SIZE,
          contentLeading: isContentLeading(parsed.contentLeading) ? parsed.contentLeading : 'default',
          density: isDensity(parsed.density) ? parsed.density : 'default',
          railMode: isRailMode(parsed.railMode) ? parsed.railMode : 'rail',
          motionMode: motion.motionMode,
          reduceMotion: motion.reduceMotion,
          highContrast: parsed.highContrast === true,
        }
      }
    }
    const rawV1 = localStorage.getItem(LEGACY_PREFERENCES_STORAGE_KEY)
    if (rawV1 !== null) {
      return migrateLegacyPreferences(JSON.parse(rawV1))
    }
  } catch {
    // Storage access is optional.
  }
  return DEFAULT_APPEARANCE_PREFERENCES
}

export function writeAppearancePreferences(prefs: AppearancePreferences): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // Ignore storage quota errors.
  }
}

export function resolveColorMode(colorMode: ColorMode): ResolvedColorMode {
  if (colorMode === 'light' || colorMode === 'dark') return colorMode
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  return 'light'
}

export function readThemeSafeMode(): boolean {
  if (typeof window === 'undefined') return false
  try {
    const params = new URLSearchParams(window.location.search)
    if (params.get('theme') === DEFAULT_THEME_ID) {
      window.sessionStorage.setItem(THEME_SAFE_MODE_SESSION_KEY, '1')
      return true
    }
    return window.sessionStorage.getItem(THEME_SAFE_MODE_SESSION_KEY) === '1'
  } catch {
    return false
  }
}

export function writeThemeSafeMode(active: boolean): void {
  if (typeof window === 'undefined') return
  try {
    if (active) window.sessionStorage.setItem(THEME_SAFE_MODE_SESSION_KEY, '1')
    else window.sessionStorage.removeItem(THEME_SAFE_MODE_SESSION_KEY)
  } catch {
    // Session storage optional.
  }
}

/* ── IndexedDB + localStorage Fallback for Installed Custom Themes ───────── */

function openThemesDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  return new Promise(resolve => {
    try {
      const req = indexedDB.open(INSTALLED_THEMES_DB_NAME, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(INSTALLED_THEMES_STORE_NAME)) {
          db.createObjectStore(INSTALLED_THEMES_STORE_NAME, { keyPath: 'id' })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

export async function listInstalledThemes(): Promise<Theme[]> {
  const db = await openThemesDb()
  if (db !== null) {
    return new Promise(resolve => {
      try {
        const tx = db.transaction(INSTALLED_THEMES_STORE_NAME, 'readonly')
        const req = tx.objectStore(INSTALLED_THEMES_STORE_NAME).getAll()
        req.onsuccess = () => resolve(sanitizePersistedThemes(req.result))
        req.onerror = () => resolve([])
      } catch {
        resolve([])
      }
    })
  }
  try {
    const raw = localStorage.getItem(INSTALLED_THEMES_FALLBACK_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    return sanitizePersistedThemes(parsed)
  } catch {
    return []
  }
}

export async function saveInstalledTheme(theme: Theme): Promise<Theme[]> {
  const current = await listInstalledThemes()
  const filtered = current.filter(t => t.id !== theme.id)
  if (filtered.length >= MAX_INSTALLED_THEMES) {
    throw new Error(`Maximum of ${MAX_INSTALLED_THEMES} custom themes reached.`)
  }
  const db = await openThemesDb()
  if (db !== null) {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(INSTALLED_THEMES_STORE_NAME, 'readwrite')
      tx.objectStore(INSTALLED_THEMES_STORE_NAME).put(theme)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error('Failed to store theme.'))
    })
    return listInstalledThemes()
  }
  const next = [...filtered, theme]
  localStorage.setItem(INSTALLED_THEMES_FALLBACK_KEY, JSON.stringify(next))
  return next
}

export async function removeInstalledTheme(id: string): Promise<Theme[]> {
  const db = await openThemesDb()
  if (db !== null) {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(INSTALLED_THEMES_STORE_NAME, 'readwrite')
      tx.objectStore(INSTALLED_THEMES_STORE_NAME).delete(id)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error('Failed to delete theme.'))
    })
    return listInstalledThemes()
  }
  const current = await listInstalledThemes()
  const next = current.filter(t => t.id !== id)
  localStorage.setItem(INSTALLED_THEMES_FALLBACK_KEY, JSON.stringify(next))
  return next
}

/* ── DOM Application Engine ──────────────────────────────────────────────── */

const THEME_STYLE_ID = 'clinmesh-theme-css'
const OVERRIDE_STYLE_ID = 'clinmesh-appearance-overrides'

function isStyleElement(node: Element | null): node is HTMLStyleElement {
  return node !== null && node.tagName.toUpperCase() === 'STYLE'
}

function ensureStyleElement(id: string): HTMLStyleElement {
  const existing = document.getElementById(id)
  if (isStyleElement(existing)) {
    return existing
  }
  const el = document.createElement('style')
  el.id = id
  document.head.appendChild(el)
  return el
}

function clearThemeOptionAttributes(el: HTMLElement): void {
  const toRemove: string[] = []
  for (let i = 0; i < el.attributes.length; i += 1) {
    const name = el.attributes[i]?.name
    if (name && name.startsWith('data-theme-option-')) toRemove.push(name)
  }
  for (const name of toRemove) el.removeAttribute(name)
}

const COLOR_TRANSITION_PROPERTIES = new Set([
  'color',
  'background-color',
  'border-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'border-inline-start-color',
  'border-inline-end-color',
  'border-block-start-color',
  'border-block-end-color',
  'outline-color',
  'box-shadow',
  'fill',
  'stroke',
  'text-decoration-color',
])

/**
 * Cancels in-flight color/border/shadow CSS transitions in the same paint frame
 * when light/dark mode flips so surfaces and borders snap atomically without
 * trailing color smears while keeping motion transforms intact.
 */
function cancelColorTransitionsOnThemeFlip(): void {
  if (typeof document === 'undefined' || typeof document.getAnimations !== 'function') return
  const flushAndCancel = () => {
    // Force a single synchronous style resolution so newly started color transitions appear in getAnimations().
    void document.documentElement.offsetHeight
    for (const anim of document.getAnimations()) {
      const transitionProp = (anim as { transitionProperty?: string }).transitionProperty
      if (typeof transitionProp === 'string' && COLOR_TRANSITION_PROPERTIES.has(transitionProp)) {
        anim.cancel()
      }
    }
  }
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(flushAndCancel)
  } else {
    flushAndCancel()
  }
}

export function applyAppearanceToDom(options: {
  prefs: AppearancePreferences
  resolvedMode: ResolvedColorMode
  resolvedMotionMode?: ResolvedMotionMode
  installedThemes: readonly Theme[]
  safeMode: boolean
  previewThemeId: string | null
  appRoot?: HTMLElement | null
}): Theme {
  const { prefs, resolvedMode, installedThemes, safeMode, previewThemeId, appRoot } = options
  const resolvedMotion = options.resolvedMotionMode ?? resolveMotionMode(prefs.motionMode)
  const targetId = safeMode ? DEFAULT_THEME_ID : (previewThemeId ?? prefs.theme)
  const theme: Theme =
    findBuiltInTheme(targetId) ??
    installedThemes.find(t => t.id === targetId) ??
    BUILT_IN_THEMES[0]!

  if (typeof document === 'undefined') return theme

  const previousMode = document.documentElement.dataset.colorMode
  const didColorModeFlip = previousMode !== undefined && previousMode !== resolvedMode

  const targets: HTMLElement[] = [document.documentElement]
  if (appRoot) targets.push(appRoot)

  const optionAttrs = collectThemeOptionAttributes(theme, prefs.themeOptions[theme.id])
  const legacySize = fontSizePxToLegacy(prefs.fontSize)
  const fontScale = String(fontSizePxToScale(prefs.fontSize))

  for (const el of targets) {
    el.classList.toggle('dark', resolvedMode === 'dark')
    el.classList.toggle('theme-dark', resolvedMode === 'dark')
    el.classList.toggle('theme-light', resolvedMode !== 'dark')
    el.style.colorScheme = resolvedMode
    el.dataset.theme = theme.id
    el.dataset.colorMode = resolvedMode
    el.dataset.density = prefs.density
    el.dataset.motion = resolvedMotion
    el.dataset.motionPref = prefs.motionMode
    el.dataset.fontSize = legacySize
    el.style.setProperty('--clinmesh-font-scale', fontScale)
    clearThemeOptionAttributes(el)
    for (const [attr, val] of Object.entries(optionAttrs)) {
      el.setAttribute(attr, val)
    }
  }

  const sanitizedThemeCss = sanitizeThemeCss(theme.css, {}, { allowValidatedDataUrls: true })
  ensureStyleElement(THEME_STYLE_ID).textContent = sanitizedThemeCss.ok ? sanitizedThemeCss.css : ''
  ensureStyleElement(OVERRIDE_STYLE_ID).textContent = compileAppearanceOverrides(theme, {
    ...prefs,
    reduceMotion: resolvedMotion === 'reduced',
  })

  if (didColorModeFlip) {
    cancelColorTransitionsOnThemeFlip()
  }
  return theme
}

export function updateThemeOptionValue(
  prefs: AppearancePreferences,
  themeId: string,
  optionId: string,
  value: ThemeOptionValue,
): AppearancePreferences {
  return {
    ...prefs,
    themeOptions: {
      ...prefs.themeOptions,
      [themeId]: {
        ...prefs.themeOptions[themeId],
        [optionId]: value,
      },
    },
  }
}
