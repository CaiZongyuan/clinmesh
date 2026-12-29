import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { build } from 'vite'
import { expect, test } from '@playwright/test'
import { z } from 'zod'

const uiPrimitivesMetricsSchema = z.object({
  buttonHeightsPx: z.object({
    xs: z.number(),
    sm: z.number(),
    default: z.number(),
    lg: z.number(),
  }),
  smallControlRadiusPx: z.number(),
  inputRadiusPx: z.number(),
  cardRadiusPx: z.number(),
  cardBoxShadow: z.string(),
  menuBorderWidthPx: z.number(),
  menuBorderColor: z.string(),
  menuBoxShadow: z.string(),
  table: z.object({
    fontSizePx: z.number(),
    fontVariantNumeric: z.string(),
  }),
})

async function buildUiPrimitivesBundle(): Promise<{ css: string; js: string }> {
  const result = await build({
    mode: 'production',
    build: {
      cssCodeSplit: false,
      lib: {
        entry: fileURLToPath(new URL('./ui-primitives.browser.fixture.tsx', import.meta.url)),
        fileName: 'ui-primitives-browser',
        formats: ['iife'],
        name: 'ClinMeshUiPrimitivesContract',
      },
      minify: true,
      write: false,
    },
    configFile: false,
    define: {
      'process.env.NODE_ENV': JSON.stringify('development'),
    },
    logLevel: 'silent',
    plugins: [react(), tailwindcss()],
    root: fileURLToPath(new URL('../../', import.meta.url)),
  })
  const outputs = (Array.isArray(result) ? result : [result]).flatMap(output => {
    if (!('output' in output)) throw new Error('Unexpected Vite watcher while building UI primitives fixture.')
    return output.output
  })
  const cssAsset = outputs.find(output => output.type === 'asset' && output.fileName.endsWith('.css'))
  const jsChunk = outputs.find(output => output.type === 'chunk' && output.isEntry)
  if (cssAsset === undefined || cssAsset.type !== 'asset') {
    throw new Error('Missing compiled CSS asset for UI primitives browser test.')
  }
  if (jsChunk === undefined || jsChunk.type !== 'chunk') {
    throw new Error('Missing compiled JS entry for UI primitives browser test.')
  }
  const css = typeof cssAsset.source === 'string' ? cssAsset.source : Buffer.from(cssAsset.source).toString('utf8')
  return { css, js: jsChunk.code }
}

test('enforces real @clinmesh/ui Button, Input, Card, and Table computed geometry & tabular-nums contracts', async ({ page }) => {
  const bundle = await buildUiPrimitivesBundle()
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))

  await page.setContent('<!doctype html><html data-clinmesh-app="web"><head><meta charset="UTF-8"></head><body><div id="app"></div></body></html>')
  await page.addStyleTag({ content: bundle.css })
  await page.addScriptTag({ content: bundle.js })
  expect(errors).toEqual([])
  await page.waitForFunction(() => document.title !== '', undefined, { timeout: 10_000 })

  const metrics = uiPrimitivesMetricsSchema.parse(
    JSON.parse(Buffer.from(await page.title(), 'base64').toString('utf8')),
  )

  expect(metrics.buttonHeightsPx).toEqual({ xs: 24, sm: 28, default: 32, lg: 36 })
  expect(metrics.smallControlRadiusPx).toBe(6)
  expect(metrics.inputRadiusPx).toBe(8)
  expect(metrics.cardRadiusPx).toBe(8)
  // Resting Card keeps hairline ring only (zero offset & zero blur, no floating drop shadow).
  expect(metrics.cardBoxShadow).not.toMatch(/[1-9]\d*px\s+[1-9]\d*px/)
  expect(metrics.menuBorderWidthPx).toBeGreaterThanOrEqual(1)
  expect(metrics.menuBorderColor).not.toBe('rgba(0, 0, 0, 0)')
  expect(metrics.menuBorderColor).not.toBe('rgb(255, 255, 255)')
  expect(metrics.menuBoxShadow).not.toBe('none')
  expect(metrics.menuBoxShadow).toMatch(/[1-9]\d*px\s+[1-9]\d*px/)
  expect(metrics.table.fontSizePx).toBe(13)
  expect(metrics.table.fontVariantNumeric).toContain('tabular-nums')
})
