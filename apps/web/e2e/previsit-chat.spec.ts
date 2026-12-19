import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { expect, test } from './fixtures.ts'

test('管理员在全屏聊天查看其他设备的试诊、自动刷新和只读上下文', async ({ page, webRoot, request }) => {
  const server = await startBrowserServer(webRoot, {
    previsitTrialEntry: true,
    chatCompletionsProvider: {
      async completeJson() {
        return { model: 'synthetic-intake', content: JSON.stringify({
          action: 'ask', assistantMessage: '请问什么时候开始？', clinicalFocus: '当前主诉',
          keepCurrentWidgets: false, positiveFindings: [], deniedFindings: [], capturedNote: '',
          inferredDuration: '', widgets: [],
        }) }
      },
    },
  })
  try {
    const origin = server.origin
    const channel = origin + '/api/patient-channel'
    const issued = await request.post(channel + '/previsit/trial', { headers: { origin }, data: { profile: 'ent' } })
    expect(issued.ok()).toBeTruthy()
    const { entryToken } = await issued.json()
    const exchange = await request.post(channel + '/exchange', { headers: { origin }, data: { entryToken } })
    const turn = async (turnNumber: number, latestUserMessage: string) => {
      const response = await request.post(channel + '/previsit/assist', {
        headers: { origin, 'x-patient-page': exchange.headers()['x-patient-page']! },
        data: { mode: 'turn', respondent: 'self', turnNumber, latestUserMessage },
      })
      expect(response.ok()).toBeTruthy()
    }
    await turn(1, '耳鸣')
    await page.goto(origin + '/chat')
    await page.getByLabel('账户邮箱').fill('admin@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(server.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.waitForURL(url => !url.pathname.includes('login'))
    await page.goto(origin + '/chat')
    await expect(page.getByTestId('previsit-session-row')).toBeVisible()
    await page.getByTestId('chat-care-tab-previsit').click()
    await page.getByTestId('previsit-session-row').click()
    await expect(page.getByText('耳鸣', { exact: true })).toBeVisible()
    await turn(2, '两天前开始')
    await expect(page.getByText('两天前开始', { exact: true })).toBeVisible({ timeout: 12000 })
    await page.getByRole('button', { name: '查看上下文' }).first().click()
    await expect(page.getByTestId('context-inspector-overlay')).toBeVisible()
    await page.locator('[data-item-kind="USER_MESSAGE"]').getByTestId('context-browser-item-toggle').click()
    await expect(page.getByTestId('context-inspector-right-col')).toContainText('耳鸣')
    await expect(page.getByTestId('context-compact-now-btn')).toHaveCount(0)
    await expect(page.getByTestId('context-reset-btn')).toHaveCount(0)
    await page.getByTestId('context-inspector-close').click()
    await page.getByTestId('chat-care-tab-general').click()
    await expect(page.getByTestId('previsit-session-row')).toHaveCount(0)
  } finally {
    await server.close()
  }
})
