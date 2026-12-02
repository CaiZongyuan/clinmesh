import { contrastRatio, parseColor } from '@ui-sdk/core/color'
import {
  isAllowedThemeOptionUnit,
  isLockedClinicalVariableId,
  safeCssColorOrValue,
  sanitizeThemeCss,
  validateThemeAssetDataUrl,
} from './theme-css.ts'
import type {
  BuiltInTheme,
  ContrastCheck,
  ResolvedColorMode,
  Theme,
  ThemeCheckIssue,
  ThemeCheckReport,
  ThemeManifest,
  ThemeOption,
  ThemePackageInput,
  ThemePackageResult,
  ThemeTokens,
} from './types.ts'
import {
  THEME_API_VERSION,
  THEME_MAX_ASSETS,
  THEME_MAX_CHOICES,
  THEME_MAX_OPTIONS,
} from './types.ts'

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
const OPTION_ID_RE = /^[a-z][a-z0-9-]{0,47}$/

const DEFAULT_FALLBACK_TOKENS: Record<ResolvedColorMode, Record<string, string>> = {
  light: {
    background: '#f5f6f7',
    card: '#ffffff',
    foreground: '#0f1115',
    'muted-foreground': '#61666b',
    primary: '#0f1115',
    'primary-foreground': '#ffffff',
    info: '#1764c0',
  },
  dark: {
    background: '#151517',
    card: '#232324',
    foreground: '#f9fafb',
    'muted-foreground': '#cfd3d6',
    primary: '#f9fafb',
    'primary-foreground': '#151517',
    info: '#8dbbff',
  },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function measureContrastRatio(fg: string, bg: string): number | null {
  try {
    const fgColor = parseColor(fg.trim())
    const bgColor = parseColor(bg.trim())
    if (fgColor === null || bgColor === null) return null
    return Number(contrastRatio(fgColor, bgColor).toFixed(2))
  } catch {
    return null
  }
}

function evaluateTokenPair(
  mode: ResolvedColorMode,
  area: ContrastCheck['area'],
  fg: string,
  bg: string,
  required: 4.5 | 3,
): ContrastCheck | null {
  const ratio = measureContrastRatio(fg, bg)
  if (ratio === null) return null
  return {
    mode,
    area,
    foreground: fg,
    background: bg,
    ratio,
    required,
    passed: ratio >= required,
  }
}

export function auditTokenTableContrast(
  tokens: { light: ThemeTokens; dark: ThemeTokens },
): ContrastCheck[] {
  const results: ContrastCheck[] = []
  for (const mode of ['light', 'dark'] as const) {
    const merged = { ...DEFAULT_FALLBACK_TOKENS[mode], ...tokens[mode] }
    const pairs: Array<[ContrastCheck['area'], string, string, 4.5 | 3]> = [
      ['surface-text', merged.foreground ?? '', merged.card ?? '', 4.5],
      ['surface-muted', merged['muted-foreground'] ?? '', merged.card ?? '', 4.5],
      ['page-text', merged.foreground ?? '', merged.background ?? '', 4.5],
      ['brand-button', merged['primary-foreground'] ?? '', merged.primary ?? '', 4.5],
    ]
    for (const [area, fg, bg, req] of pairs) {
      const check = evaluateTokenPair(mode, area, fg, bg, req)
      if (check !== null) results.push(check)
    }
  }
  return results
}

export function auditBuiltInTheme(theme: BuiltInTheme): ThemeCheckReport {
  const issues: ThemeCheckIssue[] = []
  const sanitized = sanitizeThemeCss(theme.css)
  if (!sanitized.ok) {
    for (const err of sanitized.errors) {
      issues.push({
        level: 'error',
        code: err.message.includes('specimen-cap')
          ? 'LOCKED_CLINICAL_VARIABLE'
          : err.message.includes('data-agent-confirm')
            ? 'PROTECTED_SELECTOR_TAMPER'
            : 'CSS_SANITIZE_ERROR',
        message: `Line ${err.line}: ${err.message}`,
      })
    }
  }
  const contrast = auditTokenTableContrast(theme.tokens)
  for (const check of contrast) {
    if (!check.passed) {
      issues.push({
        level: 'error',
        code: 'CONTRAST_FAILURE',
        message: `[${theme.id}/${check.mode}] ${check.area} contrast ${check.ratio}:1 < ${check.required}:1 (${check.foreground} on ${check.background})`,
      })
    }
  }
  return {
    ok: issues.every(i => i.level !== 'error'),
    theme,
    issues,
    contrast,
  }
}

function isLocalizedText(value: unknown): value is string | Readonly<Record<string, string>> {
  if (typeof value === 'string') return value.trim().length > 0
  if (!isRecord(value)) return false
  const entries = Object.entries(value)
  if (entries.length === 0) return false
  return entries.every(([, val]) => typeof val === 'string' && val.trim().length > 0)
}

function isThemedColor(value: unknown): value is { light: string; dark: string } {
  return (
    isRecord(value)
    && typeof value.light === 'string'
    && value.light.trim().length > 0
    && typeof value.dark === 'string'
    && value.dark.trim().length > 0
  )
}

function validateThemeOptions(raw: unknown): { ok: true; options: ThemeOption[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, options: [] }
  if (!Array.isArray(raw)) return { ok: false, error: 'manifest.options must be an array.' }
  if (raw.length > THEME_MAX_OPTIONS) {
    return { ok: false, error: `manifest.options exceeds maximum of ${THEME_MAX_OPTIONS}.` }
  }
  const seen = new Set<string>()
  const options: ThemeOption[] = []
  for (const item of raw) {
    if (!isRecord(item)) return { ok: false, error: 'Each theme option must be an object.' }
    const id = item.id
    const type = item.type
    const label = item.label
    const description = item.description
    if (typeof id !== 'string' || !OPTION_ID_RE.test(id)) {
      return { ok: false, error: `Invalid theme option id "${String(id)}".` }
    }
    if (isLockedClinicalVariableId(id)) {
      return {
        ok: false,
        error: `Clinical safety guardrail: theme option "${id}" cannot override locked clinical variable "--${id}".`,
      }
    }
    if (seen.has(id)) return { ok: false, error: `Duplicate theme option id "${id}".` }
    seen.add(id)
    if (!isLocalizedText(label)) {
      return { ok: false, error: `Theme option "${id}" is missing a valid label.` }
    }
    if (description !== undefined && !isLocalizedText(description)) {
      return { ok: false, error: `Theme option "${id}" has an invalid description.` }
    }
    const base = {
      id,
      label,
      ...(description === undefined ? {} : { description }),
    }

    if (type === 'heading') {
      options.push({ ...base, type: 'heading' })
      continue
    }
    if (type === 'toggle') {
      if (typeof item.default !== 'boolean') {
        return { ok: false, error: `Toggle option "${id}" must specify a boolean default.` }
      }
      options.push({ ...base, type: 'toggle', default: item.default })
      continue
    }
    if (type === 'select' || type === 'variable-select') {
      if (!Array.isArray(item.choices) || item.choices.length === 0) {
        return { ok: false, error: `Select option "${id}" must provide a non-empty choices array.` }
      }
      if (item.choices.length > THEME_MAX_CHOICES) {
        return { ok: false, error: `Theme option "${id}" exceeds ${THEME_MAX_CHOICES} choices.` }
      }
      const validatedChoices: Array<{ value: string; label: string | Readonly<Record<string, string>>; swatch?: string }> = []
      const seenValues = new Set<string>()
      for (const rawChoice of item.choices) {
        if (!isRecord(rawChoice)) {
          return { ok: false, error: `Theme option "${id}" contains an invalid choice entry.` }
        }
        if (typeof rawChoice.value !== 'string' || rawChoice.value.trim().length === 0) {
          return { ok: false, error: `Theme option "${id}" contains a choice with an invalid value.` }
        }
        if (type === 'variable-select' && safeCssColorOrValue(rawChoice.value) === null) {
          return { ok: false, error: `Theme option "${id}" choice "${rawChoice.value}" contains an unsafe CSS value.` }
        }
        if (seenValues.has(rawChoice.value)) {
          return { ok: false, error: `Theme option "${id}" contains duplicate choice value "${rawChoice.value}".` }
        }
        seenValues.add(rawChoice.value)
        if (!isLocalizedText(rawChoice.label)) {
          return { ok: false, error: `Theme option "${id}" choice "${rawChoice.value}" is missing a valid label.` }
        }
        if (
          rawChoice.swatch !== undefined
          && (typeof rawChoice.swatch !== 'string' || safeCssColorOrValue(rawChoice.swatch) === null)
        ) {
          return { ok: false, error: `Theme option "${id}" choice "${rawChoice.value}" has an invalid swatch.` }
        }
        validatedChoices.push({
          value: rawChoice.value,
          label: rawChoice.label,
          ...(type === 'select' && rawChoice.swatch !== undefined ? { swatch: rawChoice.swatch } : {}),
        })
      }
      if (typeof item.default !== 'string' || !seenValues.has(item.default)) {
        return { ok: false, error: `Select option "${id}" default must match one of its choices.` }
      }
      if (type === 'select') {
        options.push({ ...base, type: 'select', default: item.default, choices: validatedChoices })
      } else {
        options.push({
          ...base,
          type: 'variable-select',
          default: item.default,
          choices: validatedChoices.map(({ value, label: choiceLabel }) => ({ value, label: choiceLabel })),
        })
      }
      continue
    }
    if (type === 'color') {
      if (
        !isThemedColor(item.default)
        || safeCssColorOrValue(item.default.light) === null
        || safeCssColorOrValue(item.default.dark) === null
      ) {
        return { ok: false, error: `Color option "${id}" must specify valid, safe light and dark default colors.` }
      }
      options.push({ ...base, type: 'color', default: { light: item.default.light.trim(), dark: item.default.dark.trim() } })
      continue
    }
    if (type === 'number' || type === 'slider') {
      if (typeof item.default !== 'number' || !Number.isFinite(item.default)) {
        return { ok: false, error: `Numeric option "${id}" must specify a finite numeric default.` }
      }
      if (item.min !== undefined && (typeof item.min !== 'number' || !Number.isFinite(item.min))) {
        return { ok: false, error: `Numeric option "${id}" has an invalid min bound.` }
      }
      if (item.max !== undefined && (typeof item.max !== 'number' || !Number.isFinite(item.max))) {
        return { ok: false, error: `Numeric option "${id}" has an invalid max bound.` }
      }
      if (item.min !== undefined && item.max !== undefined && item.min >= item.max) {
        return { ok: false, error: `Numeric option "${id}" must satisfy min < max.` }
      }
      if (item.min !== undefined && item.default < item.min) {
        return { ok: false, error: `Numeric option "${id}" default is below min.` }
      }
      if (item.max !== undefined && item.default > item.max) {
        return { ok: false, error: `Numeric option "${id}" default exceeds max.` }
      }
      if (item.step !== undefined && (typeof item.step !== 'number' || !Number.isFinite(item.step) || item.step <= 0)) {
        return { ok: false, error: `Numeric option "${id}" step must be a positive number.` }
      }
      if (item.unit !== undefined && !isAllowedThemeOptionUnit(item.unit)) {
        return { ok: false, error: `Numeric option "${id}" unit "${String(item.unit)}" is not in the allowed CSS unit allowlist.` }
      }
      options.push({
        ...base,
        type,
        default: item.default,
        ...(item.min === undefined ? {} : { min: item.min }),
        ...(item.max === undefined ? {} : { max: item.max }),
        ...(item.step === undefined ? {} : { step: item.step }),
        ...(item.unit === undefined ? {} : { unit: item.unit }),
      })
      continue
    }
    if (type === 'text' || type === 'font') {
      if (typeof item.default !== 'string' || (item.default.length > 0 && safeCssColorOrValue(item.default) === null)) {
        return { ok: false, error: `Text option "${id}" must specify a valid, safe string default.` }
      }
      options.push({ ...base, type, default: item.default })
      continue
    }
    return { ok: false, error: `Theme option "${id}" has unsupported type "${String(type)}".` }
  }
  return { ok: true, options }
}

export function validateThemeManifest(raw: unknown): { ok: true; manifest: ThemeManifest } | { ok: false; errors: string[] } {
  if (!isRecord(raw)) return { ok: false, errors: ['manifest.json must be a JSON object.'] }
  const errors: string[] = []
  if (raw.apiVersion !== THEME_API_VERSION) {
    errors.push(`manifest.apiVersion must be ${THEME_API_VERSION}.`)
  }
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) {
    errors.push('manifest.id must be 1–40 lowercase alphanumeric/hyphen characters.')
  }
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) {
    errors.push('manifest.name must be a non-empty string.')
  }
  const optCheck = validateThemeOptions(raw.options)
  if (!optCheck.ok) errors.push(optCheck.error)
  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    manifest: {
      apiVersion: THEME_API_VERSION,
      id: raw.id as string,
      name: (raw.name as string).trim(),
      ...(typeof raw.enName === 'string' ? { enName: raw.enName.trim() } : {}),
      ...(typeof raw.author === 'string' ? { author: raw.author.trim() } : {}),
      ...(typeof raw.version === 'string' ? { version: raw.version.trim() } : {}),
      ...(isLocalizedText(raw.description) ? { description: raw.description } : {}),
      ...(optCheck.ok && optCheck.options.length > 0 ? { options: optCheck.options } : {}),
    },
  }
}

function extractSimpleCssVars(css: string): { light: Record<string, string>; dark: Record<string, string> } {
  const light: Record<string, string> = {}
  const dark: Record<string, string> = {}
  const blockRe = /([^{}]+)\{([^{}]+)\}/g
  for (const match of css.matchAll(blockRe)) {
    const sel = (match[1] ?? '').trim()
    const body = match[2] ?? ''
    const isDark = /\.dark\b|\.theme-dark\b/.test(sel)
    const isLight = /:root\b|\.theme-light\b/.test(sel) && !isDark
    if (!isDark && !isLight) continue
    const target = isDark ? dark : light
    for (const decl of body.matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      const key = decl[1]
      const val = decl[2]?.trim()
      if (key && val) target[key] = val
    }
  }
  return { light, dark }
}

export function validateThemeAssets(
  rawAssets: unknown,
): { ok: true; assets: Record<string, string> } | { ok: false; error: string } {
  const assets: Record<string, string> = {}
  if (rawAssets === undefined) {
    return { ok: true, assets }
  }
  if (!isRecord(rawAssets)) {
    return { ok: false, error: 'Theme assets must be a JSON object mapping paths to data URLs.' }
  }
  const entries = Object.entries(rawAssets)
  if (entries.length > THEME_MAX_ASSETS) {
    return { ok: false, error: `Theme assets exceed the maximum count of ${THEME_MAX_ASSETS}.` }
  }
  for (const [key, val] of entries) {
    const trimmedKey = key.trim()
    if (
      trimmedKey.length === 0
      || trimmedKey.length > 256
      || trimmedKey === '__proto__'
      || trimmedKey === 'constructor'
      || trimmedKey === 'prototype'
      || trimmedKey.includes('..')
      || trimmedKey.includes('\0')
    ) {
      return { ok: false, error: `Invalid theme asset key "${key}".` }
    }
    const checked = validateThemeAssetDataUrl(val)
    if (!checked.ok) {
      return { ok: false, error: `Invalid theme asset "${key}": ${checked.error}` }
    }
    assets[trimmedKey] = checked.url
  }
  return { ok: true, assets }
}

export function parseThemePackage(input: ThemePackageInput): ThemePackageResult {
  const manifestResult = validateThemeManifest(input.manifest)
  if (!manifestResult.ok) return { ok: false, errors: manifestResult.errors }
  if (typeof input.css !== 'string') return { ok: false, errors: ['theme.css must be a string.'] }
  const assetResult = validateThemeAssets(input.assets)
  if (!assetResult.ok) return { ok: false, errors: [assetResult.error] }
  const assets = assetResult.assets
  const sanitized = sanitizeThemeCss(input.css, assets)
  if (!sanitized.ok) {
    return {
      ok: false,
      errors: sanitized.errors.map(e => `Line ${e.line}: ${e.message}`),
    }
  }
  const theme: Theme = {
    ...manifestResult.manifest,
    css: sanitized.css,
    ...(Object.keys(assets).length > 0 ? { assets } : {}),
  }
  return { ok: true, theme }
}

export function checkThemePackage(input: ThemePackageInput): ThemeCheckReport {
  const issues: ThemeCheckIssue[] = []
  const parsed = parseThemePackage(input)
  if (!parsed.ok) {
    for (const message of parsed.errors) {
      issues.push({
        level: 'error',
        code: message.includes('specimen-cap')
          ? 'LOCKED_CLINICAL_VARIABLE'
          : message.includes('data-agent-confirm')
            ? 'PROTECTED_SELECTOR_TAMPER'
            : message.startsWith('manifest.')
              ? 'INVALID_MANIFEST'
              : 'CSS_SANITIZE_ERROR',
        message,
      })
    }
    return { ok: false, issues, contrast: [] }
  }

  const extracted = extractSimpleCssVars(parsed.theme.css)
  const contrast = auditTokenTableContrast(extracted)
  for (const check of contrast) {
    if (!check.passed) {
      issues.push({
        level: 'error',
        code: 'CONTRAST_FAILURE',
        message: `[${check.mode}] ${check.area} contrast ${check.ratio}:1 < ${check.required}:1 (${check.foreground} on ${check.background})`,
      })
    }
  }

  return {
    ok: issues.every(i => i.level !== 'error'),
    theme: parsed.theme,
    issues,
    contrast,
  }
}
