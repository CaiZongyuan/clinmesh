import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { expect, test } from './fixtures.ts'

test('end-to-end Data & Research Platform (M0-M6 & M8): /data 6th Space + 4-Engine Explorer (Chart.js/Vega-Lite/Perspective WASM/Mosaic vgplot), /research Projects & Bundles + Clinical Firewall, and /clinical 3-Arm Benchmark Studio', async ({ page, webRoot }) => {
  test.setTimeout(120_000)

  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  const unexpectedExternalRequests: string[] = []
  const unexpectedHttpErrors: string[] = []
  const expectedUnprofiled404Urls: string[] = []

  page.on('pageerror', error => pageErrors.push(error.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('request', (req) => {
    const url = req.url()
    if (/^https?:\/\//i.test(url) && !url.startsWith('http://127.0.0.1') && !url.startsWith('http://localhost')) {
      unexpectedExternalRequests.push(url)
    }
  })
  page.on('response', (res) => {
    const url = res.url()
    if (res.status() === 404 && url.includes('/api/data/v1/profile/')) {
      expectedUnprofiled404Urls.push(url)
      return
    }
    if (res.status() >= 400 && !url.includes('/api/auth/get-session') && !url.includes('/api/his/v1/session')) {
      unexpectedHttpErrors.push(`${res.status()} ${url}`)
    }
  })

  const server = await startBrowserServer(webRoot)

  try {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${server.origin}/`)
    await page.getByLabel('账户邮箱').fill('admin@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()

    // Wait for AppRail and clear expected pre-login 401 auth check errors
    const dataRailBtn = page.locator('[data-space="data"]').first()
    await expect(dataRailBtn).toBeVisible({ timeout: 15_000 })
    consoleErrors.length = 0
    unexpectedHttpErrors.length = 0

    // ── 1. /data Data Studio 6th Space (Alt+6) ────────────────────────────
    await dataRailBtn.click()
    await expect(page.getByTestId('data-studio-workspace')).toBeVisible({ timeout: 15_000 })

    // Sub-tabs: Sources, Virtual Patients Studio (via slot), Clinical Exports, Quality & Jobs
    await page.getByTestId('data-studio-tab-sources').click()
    await expect(page.getByTestId('data-studio-workspace')).toBeVisible()

    await page.getByTestId('data-studio-tab-virtual-patients').click()
    await expect(page.getByTestId('data-studio-virtual-patients-tab')).toBeVisible({ timeout: 10_000 })

    await page.getByTestId('data-studio-tab-clinical-exports').click()
    await expect(page.getByTestId('data-studio-clinical-exports-tab')).toBeVisible({ timeout: 10_000 })

    await page.getByTestId('data-studio-tab-quality-jobs').click()
    await expect(page.getByTestId('data-studio-workspace')).toBeVisible()

    // ── 2. /data Explorer: Generate 10k Synthetic DuckDB Parquet & Compare ALL 4 Lazy Engines ──
    await page.getByTestId('data-studio-tab-explorer').click()
    await expect(page.getByTestId('data-studio-explorer-tab')).toBeVisible({ timeout: 15_000 })

    // Trigger real 10k DuckDB Neo Parquet benchmark dataset materialization
    await page.getByTestId('generate-synthetic-benchmark-btn').click()
    await expect(page.getByTestId('synthetic-benchmark-success')).toBeVisible({ timeout: 30_000 })

    // Engine 1: Chart.js
    await page.getByTestId('explorer-engine-tab-chartjs').click()
    await expect(page.getByTestId('explorer-engine-chartjs')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('explorer-engine-chartjs').locator('canvas').first()).toBeVisible({ timeout: 15_000 })

    // Engine 2: Vega-Lite (lazy chunk + real Vega SVG/canvas rendered)
    await page.getByTestId('explorer-engine-tab-vegalite').click()
    await expect(page.getByTestId('explorer-engine-vegalite')).toBeVisible({ timeout: 15_000 })
    await expect(
      page.getByTestId('explorer-engine-vegalite').locator('svg, canvas').first(),
    ).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId('vegalite-spec-summary-fallback')).toHaveCount(0)

    // Engine 3: Perspective Virtual Server (<perspective-viewer> real WASM init, zero init error)
    await page.getByTestId('explorer-engine-tab-perspective').click()
    await expect(page.getByTestId('explorer-engine-perspective')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('perspective-viewer').first()).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId('perspective-viewer-init-error')).toHaveCount(0)

    // Engine 4: Mosaic Isolated Single-Snapshot Sandbox (real vgplot SVG, ZERO HTTP 400s!)
    await page.getByTestId('explorer-engine-tab-mosaic').click()
    await expect(page.getByTestId('explorer-engine-mosaic')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('mosaic-sandbox-badge')).toBeVisible()
    await expect(
      page.getByTestId('explorer-engine-mosaic').locator('svg').first(),
    ).toBeVisible({ timeout: 20_000 })

    // ── 3. /research Intelligence & Projects/Bundles Studio ───────────────
    const researchRailBtn = page.locator('[data-space="research"]').first()
    await expect(researchRailBtn).toBeVisible({ timeout: 10_000 })
    await researchRailBtn.click()
    await expect(page.getByTestId('research-intelligence-workspace')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('radar-today-tab')).toBeVisible()

    // Switch to Projects & Bundles Studio tab
    await page.getByTestId('research-tab-projects').click()
    await expect(page.getByTestId('research-projects-studio-tab')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('studio-clinical-firewall-banner')).toBeVisible()

    // Load Playbook C template, create project, run feasibility check, and verify runnable CLI script
    await page.getByTestId('load-playbook-c-template-btn').click()
    await expect(page.getByTestId('studio-project-title-input')).not.toHaveValue('')
    await page.getByTestId('create-research-project-btn').click()
    await expect(page.getByTestId('selected-project-feasibility-card')).toBeVisible({ timeout: 15_000 })
    await page.getByTestId('run-feasibility-btn').click()
    await expect(page.getByTestId('feasibility-report-panel')).toBeVisible({ timeout: 15_000 })
    const scriptText = await page.getByTestId('new-experiment-script-textarea').inputValue()
    expect(scriptText).toContain('--input')
    expect(scriptText).toContain('--output')

    // ── 4. /clinical Admin Scenario Data -> M8 Clinical Benchmark Studio ──
    const clinicalRailBtn = page.locator('[data-space="clinical"]').first()
    await clinicalRailBtn.click()
    const benchmarksTab = page.getByRole('tab', { name: /协作评测与回归|Benchmarks/ })
    await expect(benchmarksTab).toBeVisible({ timeout: 15_000 })
    await benchmarksTab.click()

    const runBenchmarkBtn = page.getByRole('button', { name: /运行三组无头基准评测|Run 3-Arm Headless Benchmark/ })
    await expect(runBenchmarkBtn).toBeVisible({ timeout: 15_000 })
    await runBenchmarkBtn.click()

    // Verify 3-arm results render with real 0-100 agent output scores & zero safety violations
    await expect(page.getByText('零违规').first()).toBeVisible({ timeout: 20_000 })
    await expect(page.getByText(/\/ 100/).first()).toBeVisible({ timeout: 10_000 })

    // ── 5. Strict Zero-Error & Zero-Leak Assertions ───────────────────────
    const unexpectedConsoleErrors = consoleErrors.filter(
      text => !(expectedUnprofiled404Urls.length > 0 && text.includes('status of 404 (Not Found)')),
    )
    expect(unexpectedHttpErrors).toEqual([])
    expect(unexpectedExternalRequests).toEqual([])
    expect(pageErrors).toEqual([])
    expect(unexpectedConsoleErrors).toEqual([])
  } finally {
    await server.close()
  }
})
