import type { Page } from '@playwright/test'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { expect, test } from './fixtures.ts'

async function login(page: Page, password: string, role: string) {
  await page.getByLabel('账户邮箱').fill(`${role}@demo.clinmesh.local`)
  await page.getByLabel('账户密码').fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('button', { name: '用户菜单' })).toBeVisible()
}

test('选择冠心病黄金案例后登记员直接确认专病号，签发本次挂号的预问诊入口', async ({ page, browserApp, browser }) => {
  test.setTimeout(100_000)
  await page.goto(browserApp.origin + '/scenario-data')
  await login(page, browserApp.password, 'admin')
  const entry = page.getByRole('region', { name: '黄金案例' })
  const staff = await browser.newPage()
  try {
    await staff.goto(browserApp.origin + '/registration')
    await login(staff, browserApp.password, 'registrar')
    await expect(staff.getByRole('region', { name: '患者选择' })).toBeVisible()
    await page.bringToFront()
    await entry.getByRole('button', { name: /病例一/ }).click()
    await entry.getByRole('button', { name: '真人面对面' }).click()
    await entry.getByRole('button', { name: '逐岗核对' }).click()
    await entry.getByRole('button', { name: '开始体验', exact: true }).click()
    await expect(entry).toContainText('已就绪')
    await page.reload()
    await expect(entry).toContainText('已就绪')
    await staff.bringToFront()
    // Headless Chromium can keep every isolated context visible.
    await staff.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(staff.getByRole('button', { name: /^已选择病例/ })).toBeVisible()
    await expect(staff.getByRole('combobox', { name: '号别' })).toContainText('冠心病专病门诊')
    await staff.getByRole('button', { name: '确认挂号', exact: true }).click()
    await staff.getByRole('button', { name: '签发诊前入口', exact: true }).click()
    await expect(staff.getByLabel('一次性患者链接')).toHaveValue(/\/p\/previsit#.+/)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(entry).toContainText('已挂号')
    await expect(entry.getByRole('button', { name: /病例一/ })).toHaveAttribute('aria-pressed', 'true')
    await entry.getByRole('button', { name: '重新体验', exact: true }).click()
    const prompt = page.getByRole('dialog')
    await expect(prompt.getByRole('button', { name: '继续上次' })).toHaveCount(0)
    await expect(prompt).toContainText('重新开始')
    await prompt.getByRole('button', { name: '结束并重新开始', exact: true }).click()
    await expect(entry).toContainText('已就绪')
  } finally {
    await staff.close()
  }
})

const autoPrevisit = test.extend<{ clinic: Awaited<ReturnType<typeof startBrowserServer>> & { rounds: number } }>({
  clinic: async ({ webRoot }, use) => {
    let rounds = 0
    const app = await startBrowserServer(webRoot, {
      demoProfile: 'full-hospital',
      extraEnabledModules: ['clinical-proposal'],
      chatCompletionsProvider: {
        supportsUsageAccounting: true,
        async completeJson(input) {
          if (input.schemaName === 'background_draft') {
            return { model: input.model, content: JSON.stringify({ summaryZh: '诊前自述待核实', proposals: [] }) }
          }
          if (input.schemaName !== 'previsit_intake') throw new Error(input.schemaName)
          rounds += 1
          return { model: input.model, content: JSON.stringify({
            facts: [{ concept: 'symptom.chest-discomfort', status: 'present', quote: '胸口发闷' }],
          }) }
        },
      },
    })
    try { await use({ ...app, get rounds() { return rounds } }) }
    finally { await app.close() }
  },
})

autoPrevisit('门诊医生从沙盒队列选择胸闷病例，刷新继续本次挂号', async ({ page, clinic: browserApp }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(browserApp.origin + '/consultation')
  await login(page, browserApp.password, 'doctor')
  const open = page.getByRole('button', { name: '选择黄金案例' })
  await open.click()
  const entry = page.getByRole('region', { name: '黄金案例' })
  await expect(entry.getByRole('button', { name: /亲自体验预问诊/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(entry.getByRole('button', { name: 'AI 患者' })).toHaveAttribute('aria-pressed', 'true')
  await expect(entry.getByRole('button', { name: '自动交接' })).toHaveAttribute('aria-pressed', 'true')
  await entry.getByRole('button', { name: 'AI 自动完成预问诊' }).click()
  await expect(entry).toContainText('跳过问答，挂号后在医生站查看诊前交接。')
  await entry.getByRole('button', { name: /病例二/ }).click()
  await entry.getByRole('button', { name: '开始体验' }).click()
  // 医生站在待接诊时跟随服务端交接进度，刷新后继续原挂号。
  await expect(page.getByText('预问诊已交给医生', { exact: true })).toHaveCount(2)
  await expect(page.getByRole('tab', { name: '待诊', exact: true })).toHaveAttribute('aria-selected', 'true')
  expect(browserApp.rounds).toBe(1)
  await expect(page.getByRole('button', { name: '开始首诊', exact: true })).toBeVisible()
  await page.reload()
  await open.click()
  await expect(entry.getByRole('button', { name: /病例二/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(entry).toContainText('已挂号')
  await entry.getByRole("button", { name: "继续体验" }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('region', { name: '当前患者' })).toContainText('林婉清')
  await expect(page.getByRole('button', { name: '开始首诊', exact: true })).toBeVisible()
  await expect(page.getByText('预问诊已交给医生', { exact: true })).toHaveCount(2)
  await expect(page.getByRole('tab', { name: '待诊', exact: true })).toHaveAttribute('aria-selected', 'true')
  expect(browserApp.rounds).toBe(1)
  if (process.env.CLINMESH_T06_SHOTS_DIR) await page.screenshot({ path: process.env.CLINMESH_T06_SHOTS_DIR + '/continue.png' })
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  const review = page.getByRole('dialog', { name: '核对并导入诊前自述' })
  await expect(review).toContainText('内容来自模拟患者自述')
  await page.keyboard.press('Escape')
  const handoff = page.getByRole('button', { name: /诊前交接/ }).first()
  await expect(handoff).toContainText('模拟自述')
  await handoff.click()
  const feedback = page.getByRole('region', { name: '诊前交接', exact: true })
  await expect(feedback.getByText('待医生核实', { exact: true })).toBeVisible()
  await expect(feedback.getByText(/^主诉：最近两个星期快步走或爬楼梯时胸口发闷/)).toBeVisible()
  await expect(feedback.getByText(/用药自述：/)).toBeVisible()
  expect(browserApp.rounds).toBe(1)
})
