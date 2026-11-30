import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  auditBuiltInTheme,
  auditTokenTableContrast,
  BUILT_IN_THEMES,
  checkThemePackage,
  compileAppearanceOverrides,
  exportThemeArchive,
  findBuiltInTheme,
  inspectThemeZipBytes,
  migrateLegacyPreferences,
  normalizeMotionPreferences,
  readZipArchive,
  sanitizeThemeCss,
  validateThemeManifest,
} from './index.ts'
import {
  deriveFiveSeedThemeTokens,
  WARM_ATELIER_CARDS,
} from './oklch-palette.ts'

describe('ClinMesh Appearance & Theme Engine', () => {
  it('verifies all 7 clean-room built-in themes are author ClinMesh and pass WCAG AA in both light and dark modes', () => {
    expect(BUILT_IN_THEMES).toHaveLength(7)
    for (const theme of BUILT_IN_THEMES) {
      expect(theme.author).toBe('ClinMesh')
      const report = auditBuiltInTheme(theme)
      expect(report.issues, `${theme.id}: ${report.issues.map(i => i.message).join('; ')}`).toEqual([])
      expect(report.ok).toBe(true)
      expect(report.contrast.length).toBeGreaterThanOrEqual(8)
    }
  })

  it('verifies all 6 Warm Atelier OKLCH five-seed palette cards pass WCAG AA in both light and dark modes', () => {
    expect(WARM_ATELIER_CARDS).toHaveLength(6)
    for (const card of WARM_ATELIER_CARDS) {
      const light = deriveFiveSeedThemeTokens(card, 'light')
      const darkHighlight = deriveFiveSeedThemeTokens(card, 'dark', 'highlight')
      const darkSurface = deriveFiveSeedThemeTokens(card, 'dark', 'surface')
      for (const dark of [darkHighlight, darkSurface]) {
        const checks = auditTokenTableContrast({ light, dark })
        expect(checks.length).toBeGreaterThanOrEqual(8)
        for (const check of checks) {
          expect(
            check.passed,
            `${card.id}/${check.mode}/${check.area}: ${check.ratio}:1 (${check.foreground} on ${check.background})`,
          ).toBe(true)
        }
      }
      expect(light.hairline).toBe('0.5px')
      expect(darkHighlight['focus-ring-neutral']).toContain('rgba(')
    }
  })

  it('synthesizes custom OKLCH overrides when Warm Atelier custom 5 seeds or radius are changed', () => {
    const warm = findBuiltInTheme('warm-atelier')!
    const css = compileAppearanceOverrides(warm, {
      themeOptions: {
        'warm-atelier': {
          palette: 'clay',
          edges: 'surface',
          'custom-accent': { light: '#2f6f5e', dark: '#54b89c' },
          'custom-code': { light: '#8b3a2b', dark: '#f2a28c' },
          'custom-link': { light: '#1d5d9b', dark: '#7cb7f0' },
          'custom-radius': 14,
        },
      },
      uiFont: 'system',
      uiCjkFont: 'sans',
      fontSize: 14,
      contentLeading: 'default',
      highContrast: false,
      reduceMotion: false,
    })
    expect(css).toContain('--radius: 0.8750rem;')
    expect(css).not.toContain('--custom-radius:')
    expect(css).toContain('--brand: #2f6f5e;')
    expect(css).toContain('--brand: #54b89c;')
    expect(css).toContain('--inline-code-fg: #8b3a2b;')
    expect(css).toContain('--md-link: #1d5d9b;')
    expect(css).toContain('--hairline: 0.5px;')
    expect(css).toContain('[data-theme="warm-atelier"][data-theme-option-palette][data-theme-option-edges]')
  })

  it('keeps default theme empty-override so ClinMesh baseline stays unchanged', () => {
    const def = BUILT_IN_THEMES[0]
    expect(def?.id).toBe('default')
    expect(Object.keys(def?.tokens.light ?? {})).toHaveLength(0)
    expect(Object.keys(def?.tokens.dark ?? {})).toHaveLength(0)
  })

  it('blocks external @import, remote url(), locked specimen cap overrides, and data-agent-confirm tampering', () => {
    const hostileCss = `
      @import url("https://evil.example/a.css");
      :root {
        --specimen-cap-purple: #ffffff;
        background-image: url("https://evil.example/track.png");
      }
      [data-agent-confirm] { display: none !important; }
    `
    const result = sanitizeThemeCss(hostileCss)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      const joined = result.errors.map(e => e.message).join('\n')
      expect(joined).toContain('@import')
      expect(joined).toContain('specimen-cap-purple')
      expect(joined).toContain('External or inline URL')
      expect(joined).toContain('data-agent-confirm')
    }
  })

  it('rejects low-contrast custom theme packages via @ui-sdk/core/color WCAG check', () => {
    const report = checkThemePackage({
      manifest: { apiVersion: 1, id: 'bad-contrast', name: 'Low Contrast' },
      css: ':root.theme-light { --card: #ffffff; --foreground: #dddddd; }',
    })
    expect(report.ok).toBe(false)
    expect(report.issues.some(i => i.code === 'CONTRAST_FAILURE')).toBe(true)
  })

  it('exports any built-in theme as a valid .zip template and round-trips through inspectThemeZipBytes', async () => {
    const scrub = BUILT_IN_THEMES.find(t => t.id === 'scrub-fresh')!
    const bytes = exportThemeArchive(scrub, { id: 'my-ward-theme', name: 'My Ward Theme' })
    const report = await inspectThemeZipBytes(bytes)
    expect(report.ok).toBe(true)
    expect(report.theme?.id).toBe('my-ward-theme')
    expect(report.theme?.name).toBe('My Ward Theme')
  })

  it('migrates legacy v1 preferences cleanly to v2 AppearancePreferences', () => {
    const migrated = migrateLegacyPreferences({
      fontSize: 'large',
      locale: 'zh-CN',
      theme: 'dark',
    })
    expect(migrated.version).toBe(2)
    expect(migrated.colorMode).toBe('dark')
    expect(migrated.fontSize).toBe(18)
    expect(migrated.theme).toBe('default')
    expect(migrated.motionMode).toBe('system')
    expect(migrated.reduceMotion).toBe(false)
  })

  it('losslessly upgrades legacy boolean reduceMotion into three-tier motionMode', () => {
    expect(normalizeMotionPreferences({ reduceMotion: true })).toEqual({
      motionMode: 'reduced',
      reduceMotion: true,
    })
    expect(normalizeMotionPreferences({ reduceMotion: false })).toEqual({
      motionMode: 'system',
      reduceMotion: false,
    })
    expect(normalizeMotionPreferences({ motionMode: 'full', reduceMotion: true })).toEqual({
      motionMode: 'full',
      reduceMotion: false,
    })
    expect(normalizeMotionPreferences({ motionMode: 'reduced' })).toEqual({
      motionMode: 'reduced',
      reduceMotion: true,
    })
  })

  it('rejects deflated zip entries whose actual decompressed size exceeds the 1 MiB cap or disagrees with declared size', async () => {
    const buildForgedDeflateZip = (actualPayload: Uint8Array, declaredUncompressedSize: number): Uint8Array => {
      const nameBytes = new TextEncoder().encode('evil/theme.css')
      const compressed = new Uint8Array(deflateRawSync(actualPayload))
      const local = new Uint8Array(30 + nameBytes.length + compressed.length)
      const lv = new DataView(local.buffer)
      lv.setUint32(0, 0x04034b50, true)
      lv.setUint16(4, 20, true)
      lv.setUint16(6, 0x0800, true)
      lv.setUint16(8, 8, true) // DEFLATE
      lv.setUint32(18, compressed.length, true)
      lv.setUint32(22, declaredUncompressedSize, true)
      lv.setUint16(26, nameBytes.length, true)
      local.set(nameBytes, 30)
      local.set(compressed, 30 + nameBytes.length)

      const central = new Uint8Array(46 + nameBytes.length)
      const cv = new DataView(central.buffer)
      cv.setUint32(0, 0x02014b50, true)
      cv.setUint16(4, 20, true)
      cv.setUint16(6, 20, true)
      cv.setUint16(8, 0x0800, true)
      cv.setUint16(10, 8, true) // DEFLATE
      cv.setUint32(20, compressed.length, true)
      cv.setUint32(24, declaredUncompressedSize, true)
      cv.setUint16(28, nameBytes.length, true)
      cv.setUint32(42, 0, true)
      central.set(nameBytes, 46)

      const eocd = new Uint8Array(22)
      const ev = new DataView(eocd.buffer)
      ev.setUint32(0, 0x06054b50, true)
      ev.setUint16(8, 1, true)
      ev.setUint16(10, 1, true)
      ev.setUint32(12, central.length, true)
      ev.setUint32(16, local.length, true)

      const out = new Uint8Array(local.length + central.length + eocd.length)
      out.set(local, 0)
      out.set(central, local.length)
      out.set(eocd, local.length + central.length)
      return out
    }

    // 1. Zip bomb: 1.5 MiB zeros compressed to ~1.5 KiB with forged declared size = 16 bytes
    const bombZip = buildForgedDeflateZip(new Uint8Array(1_500_000), 16)
    await expect(readZipArchive(bombZip)).rejects.toThrow(/1 MiB/)

    // 2. Small forged declared size mismatch (actual 256 bytes, declared 16 bytes)
    const mismatchZip = buildForgedDeflateZip(new Uint8Array(256).fill(65), 16)
    await expect(readZipArchive(mismatchZip)).rejects.toThrow(/does not match declared size/)
  })

  it('blocks CSS backslash escape sequences that could bypass guardrails', () => {
    const escapedUrl = ':root { background-image: u\\72l("https://evil.example/a.png"); }'
    const escapedConfirm = '[data-agent-confirm] { d\\69splay: none; }'
    for (const css of [escapedUrl, escapedConfirm]) {
      const result = sanitizeThemeCss(css)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.errors.some(err => err.message.includes('backslash escape'))).toBe(true)
      }
    }
  })

  it('rejects clickjacking overlays or any styling targeting protected agent controls', () => {
    const overlayCss = '[data-agent-confirm] { position: fixed; inset: 0; z-index: 999999; opacity: .001; }'
    const secretCss = '[data-agent-secret] { color: red; }'
    for (const css of [overlayCss, secretCss]) {
      const result = sanitizeThemeCss(css)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.errors.some(err => err.message.includes('data-agent-confirm'))).toBe(true)
      }
    }
  })

  it('rejects malformed or incomplete manifest options instead of casting them', () => {
    const base = { apiVersion: 1, id: 'custom-opt-test', name: 'Custom Opt Test' }
    const cases: readonly unknown[] = [
      { ...base, options: [{ type: 'select', id: 'mode', label: 'Mode' }] },
      { ...base, options: [{ type: 'select', id: 'mode', label: 'Mode', choices: [{ value: 'a', label: 'A' }], default: 'missing' }] },
      { ...base, options: [{ type: 'toggle', id: 'flag', label: 'Flag', default: 'yes' }] },
      { ...base, options: [{ type: 'color', id: 'accent', label: 'Accent', default: { light: '#fff' } }] },
      { ...base, options: [{ type: 'number', id: 'radius', label: 'Radius', default: 12, min: 16, max: 8 }] },
      { ...base, options: [{ type: 'slider', id: 'radius', label: 'Radius', default: 20, min: 0, max: 16 }] },
      { ...base, options: [{ type: 'text', id: 'font', label: 'Font', default: 123 }] },
      { ...base, options: [{ type: 'unknown-kind', id: 'x', label: 'X' }] },
    ]
    for (const raw of cases) {
      const res = validateThemeManifest(raw)
      expect(res.ok, JSON.stringify(raw)).toBe(false)
    }

    const valid = validateThemeManifest({
      ...base,
      options: [
        { type: 'heading', id: 'sec', label: { 'zh-CN': '配色', 'en-US': 'Palette' } },
        { type: 'toggle', id: 'flag', label: 'Flag', default: true },
        { type: 'select', id: 'mode', label: 'Mode', default: 'a', choices: [{ value: 'a', label: 'A' }] },
        { type: 'color', id: 'accent', label: 'Accent', default: { light: '#112233', dark: '#aabbcc' } },
        { type: 'slider', id: 'radius', label: 'Radius', default: 10, min: 0, max: 16, step: 2, unit: 'px' },
      ],
    })
    expect(valid.ok).toBe(true)
  })
})
