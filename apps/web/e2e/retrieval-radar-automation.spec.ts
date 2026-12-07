import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { expect, test } from './fixtures.ts'

test('doctor-first Nature /research Variant B, topbar Inbox Bell, /settings/reminders, and unified /settings/search-sources (desktop + narrow viewport)', async ({ page, webRoot }) => {
  test.setTimeout(90_000)

  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  const unexpectedHttpErrors: string[] = []

  page.on('pageerror', error => pageErrors.push(error.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('response', (res) => {
    const url = res.url()
    if (res.status() >= 400 && !url.includes('/api/auth/get-session') && !url.includes('/api/his/v1/session')) {
      unexpectedHttpErrors.push(`${res.status()} ${url}`)
    }
  })

  const shotsDir = process.env.CLINMESH_E2E_SHOTS_DIR
  if (shotsDir) mkdirSync(shotsDir, { recursive: true })
  const capture = async (name: string) => {
    if (shotsDir) await page.screenshot({ path: join(shotsDir, name) })
  }

  const server = await startBrowserServer(webRoot)

  try {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${server.origin}/`)
    await page.getByLabel('账户邮箱').fill('admin@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()

    const researchRailBtn = page.locator('[data-space="research"]').first()
    await expect(researchRailBtn).toBeVisible({ timeout: 15_000 })
    consoleErrors.length = 0
    unexpectedHttpErrors.length = 0

    // 1. Open Variant B /research (Nature Front Page 5 tabs)
    await researchRailBtn.click()
    await expect(page.getByTestId('research-intelligence-workspace')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('radar-today-tab')).toBeVisible()
    await expect(page.getByTestId('research-tab-today')).toBeVisible()
    await expect(page.getByTestId('research-tab-topics')).toBeVisible()
    await expect(page.getByTestId('research-tab-library')).toBeVisible()
    await expect(page.getByTestId('research-tab-evidence-wiki')).toBeVisible()
    await expect(page.getByTestId('research-tab-projects')).toBeVisible()

    // Check zero horizontal overflow at desktop 1440x900
    const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    expect(desktopOverflow).toBe(false)
    await capture('01-research-variant-b-desktop.png')

    // 2. Quick-follow NEJM -> switch to Following tab -> generate Daily Briefing -> check Topbar Inbox Bell!
    await page.getByRole('button', { name: /NEJM/ }).click()
    await expect(page.getByTestId('radar-sync-summary')).toBeVisible({ timeout: 10_000 })

    await page.getByTestId('radar-generate-digest-btn').click()
    await expect(page.getByTestId('radar-sync-summary')).toContainText('简报', { timeout: 10_000 })

    // Open Topbar Notification Bell Popover and verify delivered briefing appears
    await page.getByTestId('topbar-inbox-bell').click()
    await expect(page.getByTestId('topbar-inbox-popover')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('topbar-inbox-popover')).toContainText('今日医学前沿简报')
    await capture('02-topbar-inbox-bell.png')

    // Jump to /settings/reminders from Inbox Popover
    await page.getByTestId('topbar-inbox-popover').getByRole('button', { name: /定时与简报/ }).click()
    await expect(page.getByTestId('reminders-settings-page')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('reminders-settings-page')).toContainText('前沿更新：NEJM')

    // Create a custom reminder & verify it appears
    await page.getByTestId('create-reminder-trigger').click()
    await page.getByLabel('标题').fill('门诊早交班指南复核提醒')
    await page.getByRole('button', { name: '保存并启用' }).click()
    await expect(page.getByTestId('reminders-settings-page')).toContainText('门诊早交班指南复核提醒', { timeout: 10_000 })
    await capture('03-settings-reminders.png')

    // 3. Navigate to unified /settings/search-sources
    await page.goto(`${server.origin}/settings/search-sources`)
    await expect(page.getByTestId('search-sources-settings-page')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('provider-row-local-guidelines')).toBeVisible()
    await expect(page.getByTestId('provider-row-pubmed')).toBeVisible()
    await expect(page.getByTestId('provider-row-openfda')).toBeVisible()
    await expect(page.getByText('US-FDA（非中国 NMPA 获批文本）').first()).toBeVisible()
    await capture('04-settings-search-sources.png')

    // 4. Verify narrow viewport (390x844) has zero horizontal overflow on /research
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`${server.origin}/research`)
    await expect(page.getByTestId('research-intelligence-workspace')).toBeVisible({ timeout: 15_000 })
    const narrowOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
    expect(narrowOverflow).toBe(false)
    await capture('05-research-variant-b-narrow.png')

    // Strict zero-error assertions
    expect(unexpectedHttpErrors).toEqual([])
    expect(pageErrors).toEqual([])
    expect(consoleErrors).toEqual([])
  } finally {
    await server.close()
  }
})
