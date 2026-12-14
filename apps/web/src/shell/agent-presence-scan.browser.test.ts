import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { z } from 'zod'
import { readJsonFromBrowser } from '../../../../scripts/verify/browser-contract.ts'

const scanSampleSchema = z.object({
  beamTop: z.number(),
  beamBottom: z.number(),
  opacity: z.number(),
})

const scanSweepMetricsSchema = z.object({
  containerHeight: z.number(),
  beamHeight: z.number(),
  durationMs: z.number(),
  atStart: scanSampleSchema,
  atMid: scanSampleSchema,
  atBottomEdge: scanSampleSchema,
  atEnd: scanSampleSchema,
})

function testDocument(overlayStyles: string): string {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8">
    <style>
      :root {
        --info: #2563eb;
        --primary: #0f172a;
        --foreground: #0f172a;
        --background: #ffffff;
        --border: #e2e8f0;
        --radius-md: 0.5rem;
        --primary-foreground: #ffffff;
      }
      html, body {
        margin: 0;
        padding: 0;
      }
      main {
        position: relative;
        width: 960px;
        height: 800px;
        overflow: hidden;
      }
      ${overlayStyles}
    </style>
  </head>
  <body>
    <main id="workspace">
      <div class="cm-presence-scan" data-paused="false" data-scanning="true">
        <div class="cm-presence-scan-beam" id="beam"></div>
      </div>
    </main>
    <script>
      const container = document.querySelector('.cm-presence-scan')
      const beam = document.querySelector('#beam')
      if (!(container instanceof HTMLElement) || !(beam instanceof HTMLElement)) {
        throw new Error('Missing scan overlay elements')
      }
      const animation = beam.getAnimations()[0]
      if (!animation) {
        throw new Error('Expected active CSS animation on .cm-presence-scan-beam')
      }
      animation.pause()
      const timing = animation.effect?.getComputedTiming()
      const durationMs = typeof timing?.duration === 'number' ? timing.duration : 0
      const containerRect = container.getBoundingClientRect()

      const sampleAt = (fraction) => {
        animation.currentTime = durationMs * fraction
        const beamRect = beam.getBoundingClientRect()
        const style = getComputedStyle(beam)
        return {
          beamTop: beamRect.top - containerRect.top,
          beamBottom: beamRect.bottom - containerRect.top,
          opacity: Number.parseFloat(style.opacity),
        }
      }

      document.title = btoa(JSON.stringify({
        containerHeight: containerRect.height,
        beamHeight: beam.offsetHeight,
        durationMs,
        atStart: sampleAt(0),
        atMid: sampleAt(0.5),
        atBottomEdge: sampleAt(0.68),
        atEnd: sampleAt(1),
      }))
    </script>
  </body>
</html>`
}

test('agent presence scan beam sweeps full workspace height from top edge past bottom edge', async ({ page }) => {
  const overlayStyles = readFileSync(
    fileURLToPath(new URL('./agent-presence-overlay.css', import.meta.url)),
    'utf8',
  )
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const rawMetrics = await readJsonFromBrowser(page, testDocument(overlayStyles))
  const metrics = scanSweepMetricsSchema.parse(rawMetrics)

  expect(metrics.containerHeight).toBe(800)
  expect(metrics.beamHeight).toBeCloseTo(800 * 0.36, 1)
  expect(metrics.durationMs).toBe(1600)

  // Starts completely above the workspace top edge.
  expect(metrics.atStart.beamBottom).toBeLessThanOrEqual(1)
  expect(metrics.atStart.opacity).toBeCloseTo(0, 2)

  // Passes smoothly across the middle of the workspace while fully visible.
  expect(metrics.atMid.beamBottom).toBeGreaterThan(metrics.containerHeight * 0.6)
  expect(metrics.atMid.opacity).toBeGreaterThanOrEqual(0.8)

  // Leading edge sweeps all the way through the bottom of the workspace while still clearly visible.
  expect(metrics.atBottomEdge.beamBottom).toBeGreaterThanOrEqual(metrics.containerHeight)
  expect(metrics.atBottomEdge.opacity).toBeGreaterThanOrEqual(0.8)

  // Finishes completely past the bottom edge (top >= 100% of workspace height) and fades out.
  expect(metrics.atEnd.beamTop).toBeGreaterThanOrEqual(metrics.containerHeight - 1)
  expect(metrics.atEnd.opacity).toBeCloseTo(0, 2)
})
