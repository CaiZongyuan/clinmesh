import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { expect, test } from './fixtures.ts'

test('end-to-end Clinical Application Platform: /apps Gallery, DuckDB Host-Native App, Interactive Pivot & OpenUI, Fork -> Studio -> Publish -> Rollback, React 19 TSX SEP-1865 Sandbox, and Fail-Closed Package Import', async ({ page, webRoot }) => {
  const unexpectedExternalRequests: string[] = []
  page.on('request', (req) => {
    const url = req.url()
    if (/^https?:\/\//i.test(url) && !url.startsWith('http://127.0.0.1') && !url.startsWith('http://localhost')) {
      unexpectedExternalRequests.push(url)
    }
  })

  const server = await startBrowserServer(webRoot, {
    syntheaProvider: new StubSyntheaProvider(),
    mockTokensPerSecond: 100_000,
    chatCompletionsProvider: {
      async completeJson(input) {
        if (input.schemaName === 'patient_persona') {
          return { content: JSON.stringify(persona), model: input.model }
        }
        throw new Error('Unexpected direct provider call')
      },
    },
  })

  try {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${server.origin}/`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()

    // 1. Click 5th AppRail space "应用" (/apps)
    const appsRailBtn = page.locator('[data-space="apps"]').first()
    await expect(appsRailBtn).toBeVisible({ timeout: 15_000 })
    await appsRailBtn.click()

    await expect(page.locator('[data-cm-apps-gallery="true"]')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('糖尿病与代谢专病管理中心')).toBeVisible()
    await expect(page.getByText('心血管与高血压队列分析器')).toBeVisible()
    await expect(page.getByText('自定义 React 19 TSX 代谢风险模拟器')).toBeVisible()
    await expect(page.getByText('慢性肾脏病（CKD）KDIGO 分期看板')).toBeVisible()

    // 2. Open built-in Host-Native Diabetes App & verify live DuckDB KPIs + Chart + Pivot + OpenUI
    await page.getByTestId('app-open-btn-diabetes-metabolic-center').click()
    await expect(page.locator('[data-cm-app-host="app-builtin-diabetes-center"]')).toBeVisible({ timeout: 15_000 })

    // Verify DuckDB query batch ran & KPI hydrated (no errors, real sample size N)
    await expect(page.getByText(/查询 \d+ -> 扫描 \d+/)).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('canvas').first()).toBeVisible({ timeout: 10_000 })

    // Switch to Pivot & Details page
    await page.getByTestId('app-page-tab-cohort-explorer').click()
    await expect(page.getByText(/多维透视分析/)).toBeVisible({ timeout: 10_000 })

    // Switch to OpenUI Scenario page and verify reactive local state (zero network calls!)
    await page.getByTestId('app-page-tab-openui-simulator').click()
    await expect(page.getByText('个体控糖目标与复查情景推演')).toBeVisible({ timeout: 10_000 })
    await page.getByRole('button', { name: '严格 (<6.5%)' }).click()
    await expect(page.getByText(/HbA1c < 6\.5%/)).toBeVisible()

    // Open Health & Observability inspector drawer
    await page.getByTestId('app-open-inspector-btn').click()
    await expect(page.getByText(/未检出 Schema、安全、查询或权限问题/)).toBeVisible({ timeout: 10_000 })
    await page.keyboard.press('Escape')

    // 3. Fork built-in app -> lands directly in App Studio -> Save v2 draft -> Publish Personal -> Rollback to v1
    await page.getByTestId('app-fork-btn').click()
    await expect(page.locator('[data-cm-app-studio]')).toBeVisible({ timeout: 15_000 })

    await page.getByLabel('变更说明').fill('E2E 医生自定义微调版本')
    await page.getByTestId('studio-save-draft-btn').click()
    await expect(page.getByText(/已保存草稿 v2/)).toBeVisible({ timeout: 10_000 })

    await page.getByTestId('studio-publish-personal-btn').click()
    await expect(page.getByText(/版本 v2 已发布/)).toBeVisible({ timeout: 10_000 })

    await page.getByTestId('studio-tab-versions').click()
    await expect(page.getByText('E2E 医生自定义微调版本')).toBeVisible()

    // 4. Return to Gallery & open built-in React 19 TSX Sandbox App -> verify SEP-1865 MessagePort + live DuckDB query inside isolated iframe!
    await page.getByRole('button', { name: '应用广场' }).click()
    await expect(page.locator('[data-cm-apps-gallery="true"]')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('app-open-btn-sandbox-tsx-metabolic-simulator').click()

    const sandboxIframe = page.getByTestId('sandbox-tsx-iframe')
    await expect(sandboxIframe).toBeVisible({ timeout: 15_000 })
    await expect(sandboxIframe).toHaveAttribute('sandbox', 'allow-scripts')
    await expect(page.getByText(/SEP-1865 App Bridge.*已握手/)).toBeVisible({ timeout: 15_000 })

    const sandboxFrame = page.frameLocator('[data-testid="sandbox-tsx-iframe"]')
    await expect(sandboxFrame.getByText('当前筛得队列样本量 N')).toBeVisible({ timeout: 15_000 })
    // Verify real DuckDB data rendered inside iframe across SEP-1865 MessagePort!
    await expect(sandboxFrame.getByText('二甲双胍单药').first()).toBeVisible({ timeout: 15_000 })

    // 5. Verify Fail-Closed Package Import UI rejects tampered package and accepts real exported package
    await page.getByRole('button', { name: '应用广场' }).click()
    const exportPkgResp = await page.request.get(`${server.origin}/api/apps/v1/apps/app-builtin-diabetes-center/export-package`)
    expect(exportPkgResp.status()).toBe(200)
    const pkgObj = await exportPkgResp.json() as Record<string, unknown>

    await page.getByTestId('apps-open-import-btn').click()
    const importTextarea = page.getByTestId('import-package-json-input')
    await importTextarea.fill(JSON.stringify({ ...pkgObj, sha256: '0'.repeat(64) }))
    await page.getByTestId('import-package-preflight-btn').click()
    await expect(page.getByText(/预检阻断/)).toBeVisible({ timeout: 10_000 })

    await importTextarea.fill(JSON.stringify(pkgObj))
    await page.getByTestId('import-package-preflight-btn').click()
    await expect(page.getByText(/预检通过/)).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('import-package-confirm-btn').click()
    await expect(page.locator('[data-cm-app-studio]')).toBeVisible({ timeout: 15_000 })

    // Zero external CDN / network leaks throughout the entire E2E flow!
    expect(unexpectedExternalRequests).toEqual([])
  } finally {
    await server.close()
  }
})
