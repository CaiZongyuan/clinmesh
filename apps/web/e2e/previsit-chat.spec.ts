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
    const trace = page.getByTestId('context-inspector-right-col').getByTestId('previsit-turn-trace')
    await expect(trace).toContainText('患者实际看到的回复')
    await expect(trace).toContainText('请问什么时候开始？')
    await expect(trace).toContainText('ask_onset')
    await expect(trace).toContainText('chief-complaint')
    await expect(trace).toContainText('ent-intake')
    await expect(trace.getByTestId('previsit-facts')).toContainText('「耳鸣」')
    await expect(trace.getByTestId('previsit-facts')).not.toContainText('两天前开始')
    await expect(trace).toContainText('get_missing_fields')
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

test('心内科试诊先确认耳鸣主诉，患者核实左右耳后保留每轮来源', async ({ request, webRoot }) => {
  const server = await startBrowserServer(webRoot, { previsitTrialEntry: true })
  try {
    const origin = server.origin
    const channel = origin + '/api/patient-channel'
    const issued = await request.post(channel + '/previsit/trial', { headers: { origin }, data: { profile: 'cardiology' } })
    const { entryToken } = await issued.json()
    const exchanged = await request.post(channel + '/exchange', { headers: { origin }, data: { entryToken } })
    const sessionId = exchanged.headers()['x-patient-page']!
    let turnNumber = 0
    const send = async (latestUserMessage: string) => {
      const response = await request.post(channel + '/previsit/assist', {
        headers: { origin, 'x-patient-page': sessionId },
        data: { mode: 'turn', respondent: 'self', turnNumber: ++turnNumber, latestUserMessage, selectedComplaints: ['ear_hearing'] },
      })
      expect(response.ok()).toBeTruthy()
      return response.json()
    }
    const first = await send('耳鸣 / 听力下降')
    expect(first.widgets[0].options.map((item: { title: string }) => item.title)).toContain('两者都有')
    const second = await send('耳鸣或听力下降')
    expect(second.widgets[0].id).toBe('ear_side')
    await send('左耳')
    const conflict = await send('右耳')
    expect(conflict.widgets[0].id).toBe('verify_fact')
    const verified = await send('右耳')
    expect(verified.widgets[0]?.id).not.toBe('verify_fact')
  } finally {
    await server.close()
  }
})
