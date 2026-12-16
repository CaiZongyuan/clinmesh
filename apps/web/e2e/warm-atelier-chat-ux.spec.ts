import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { expect, test } from './fixtures.ts'

test('Warm Atelier skin framework, /chat single header & sidebar peek, edge tick-rail, inline edit, and 1440/390 responsive integrity', async ({ page, webRoot }) => {
  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  page.on('pageerror', error => pageErrors.push(error.message))
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })

  const server = await startBrowserServer(webRoot, {
    syntheaProvider: new StubSyntheaProvider(),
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
    await startConsultationCase(server.runtime, server.password, server.origin)

    // 1. Sign in at desktop 1440x900
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${server.origin}/consultation`)
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByRole('complementary', { name: '候诊队列' })).toBeVisible()
    consoleErrors.length = 0

    // 2. Enable Mock Mode in Settings -> Models so /chat runs deterministic multi-turn exchanges
    const rail = page.locator('[data-cm="app-rail"]')
    await rail.getByRole('button', { name: '用户菜单' }).click()
    await page.getByRole('menuitem', { name: '设置', exact: true }).click()
    await page.getByRole('link', { name: '模型与服务商' }).click()
    await page.getByRole('switch', { name: '演示 / Mock 模式' }).click()
    await expect(page.locator('[data-clinmesh-mock-badge]')).toBeVisible()

    // 3. Switch to Warm Atelier (静雅暖陶) in Appearance Settings and verify extended Theme Options
    await page.getByRole('link', { name: '通用' }).click()
    await expect(page).toHaveURL(`${server.origin}/settings`)
    await page.getByRole('button', { name: '选择界面主题' }).click()
    const warmOption = page.getByRole('button', { name: /静雅暖陶/ })
    await expect(warmOption).toBeVisible()
    await warmOption.click()

    await expect(page.locator('html')).toHaveAttribute('data-theme', 'warm-atelier')
    const warmBg = await page.locator('.clinmesh-web-root').evaluate(el => getComputedStyle(el).backgroundColor)
    expect(warmBg).not.toBe('rgb(245, 246, 247)')

    // Verify ThemeOptionRow renders color/slider/variable-select controls cleanly
    await expect(page.getByText('色卡预设')).toBeVisible()
    await expect(page.getByText('自定义五种子与几何微调')).toBeVisible()
    await expect(page.getByText('表面圆角基准')).toBeVisible()

    // 4. Open /chat and verify single 48px header, Hero stage, sidebar collapse + peek
    await rail.getByRole('button', { name: '全屏聊天' }).click()
    await expect(page).toHaveURL(`${server.origin}/chat`)
    await expect(page.getByRole('heading', { level: 1, name: '全屏聊天' })).toBeVisible()

    // Single header height sanity (48px shell header, no 92px stacked double header)
    const headerHeight = await page.locator('header').first().evaluate(el => Math.round(el.getBoundingClientRect().height))
    expect(headerHeight).toBeLessThanOrEqual(52)

    // Hero composer tray on empty conversation
    await expect(page.locator('.cm-composer-hero-tray')).toBeVisible()

    // Collapse desktop sidebar and trigger left-edge hover Sidebar Peek
    const sidebar = page.getByTestId('chat-session-sidebar')
    await expect(sidebar).toBeVisible()
    await expect(page.getByTestId('chat-care-filter')).toBeVisible()
    // Outpatient-only doctor defaults to All tab, sees General + Outpatient tabs, and hides Inpatient tab
    await expect(page.getByTestId('chat-care-tab-all')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('chat-care-tab-general')).toBeVisible()
    await expect(page.getByTestId('chat-care-tab-outpatient')).toBeVisible()
    await expect(page.getByTestId('chat-care-tab-inpatient')).toHaveCount(0)
    await expect(sidebar.locator('[data-testid="chat-session-row"]').getByText('通用')).toHaveCount(0)

    // Verify Tailwind v4 tracking-* utility is NOT overridden by unlayered * { letter-spacing: 0 }
    const trackingPx = await page.evaluate(() => {
      const probe = document.createElement('span')
      probe.className = 'tracking-widest'
      probe.textContent = 'DRG'
      document.querySelector('.clinmesh-web-root')?.appendChild(probe)
      const val = getComputedStyle(probe).letterSpacing
      probe.remove()
      return Number.parseFloat(val) || 0
    })
    expect(trackingPx).toBeGreaterThan(0)
    await page.getByTestId('chat-sidebar-toggle').click()
    await expect(sidebar).toHaveCount(0)
    await page.locator('.cm-chat-sidebar-peek-hotspot').hover()
    await expect(page.getByTestId('chat-session-sidebar-peek')).toBeVisible()

    // 5. Send two turns in /chat to exercise fade composer seat, edge tick-rail, and inline edit
    const composer = page.getByLabel('向临床助手提问')
    await composer.fill('第一轮：请对比常见 CAP 经验用药方案')
    await page.getByRole('button', { name: '发送临床助手消息', exact: true }).click()
    await expect(page.getByText(/Mock 模式/).first()).toBeVisible({ timeout: 10_000 })

    // Transitioned out of hero into bottom fade composer seat
    await expect(page.locator('.cm-composer-seat')).toBeVisible()

    // Second turn triggers edge tick-rail (>= 2 turns)
    await composer.fill('第二轮：请补充肾功能不全时的剂量调整要点')
    await page.getByRole('button', { name: '发送临床助手消息', exact: true }).click()
    await expect(page.getByText(/已收到你的问题/)).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('assistant-turn-nav')).toBeVisible({ timeout: 10_000 })
    await page.getByTestId('assistant-turn-nav-trigger').hover()
    await expect(page.getByTestId('assistant-turn-nav-popover')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('assistant-turn-nav-popover')).toHaveCount(0)
    await page.getByTestId('assistant-turn-nav-trigger').click()
    await expect(page.getByTestId('assistant-turn-nav-popover')).toBeVisible()
    await page.getByTestId('assistant-turn-nav-item-1').click()

    // Inline bubble edit opens in-place editor and Esc cancels cleanly
    await page.getByTestId('assistant-edit-branch-btn').first().click({ force: true })
    await expect(page.getByTestId('assistant-inline-editor')).toBeVisible()
    await page.getByTestId('assistant-inline-editor-input').press('Escape')
    await expect(page.getByTestId('assistant-inline-editor')).toHaveCount(0)

    // Desktop 1440px zero horizontal overflow
    const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(desktopOverflow).toBeLessThanOrEqual(1)

    // 6. Narrow viewport (390x844): verify zero horizontal overflow & mobile history sheet
    await page.setViewportSize({ width: 390, height: 844 })
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    expect(mobileOverflow).toBeLessThanOrEqual(1)

    await page.getByTestId('chat-mobile-sidebar-toggle').click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await page.keyboard.press('Escape')

    // 7. Return to desktop consultation & verify 396px clinical drawer composer fits cleanly
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${server.origin}/consultation`)
    await expect(page.getByRole('complementary', { name: '候诊队列' })).toBeVisible()
    const drawerOverflow = await page.evaluate(() => {
      const aside = document.querySelector<HTMLElement>('[data-clinmesh-assistant-sidebar]')
      if (!aside) return 0
      return aside.scrollWidth - aside.clientWidth
    })
    expect(drawerOverflow).toBeLessThanOrEqual(2)

    expect(pageErrors).toEqual([])
    expect(consoleErrors).toEqual([])
  } finally {
    await server.close()
  }
})
