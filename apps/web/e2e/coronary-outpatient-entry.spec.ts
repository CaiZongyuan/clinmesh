import type { Page } from '@playwright/test'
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
    await expect(prompt.getByRole('button', { name: '继续上次' })).toBeVisible()
    await prompt.getByRole('button', { name: '重新开始', exact: true }).click()
    await expect(entry).toContainText('已就绪')
  } finally {
    await staff.close()
  }
})

test('门诊医生从沙盒队列选择胸闷病例，刷新继续本次挂号', async ({ page, browserApp }) => {
  await page.goto(browserApp.origin + '/consultation')
  await login(page, browserApp.password, 'doctor')
  const open = page.getByRole('button', { name: '选择黄金案例' })
  await open.click()
  const entry = page.getByRole('region', { name: '黄金案例' })
  await expect(entry.getByRole('button', { name: /亲自体验预问诊/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(entry.getByRole('button', { name: 'AI 患者' })).toHaveAttribute('aria-pressed', 'true')
  await expect(entry.getByRole('button', { name: '自动交接' })).toHaveAttribute('aria-pressed', 'true')
  await entry.getByRole('button', { name: 'AI 自动完成预问诊' }).click()
  await entry.getByRole('button', { name: /病例二/ }).click()
  await entry.getByRole('button', { name: '开始体验' }).click()
  // AI 自动完成预问诊后自动进入医生站待接诊病例，刷新后可从黄金案例抽屉继续本次挂号
  await expect(page.getByRole('button', { name: '开始首诊', exact: true })).toBeVisible()
  await page.reload()
  await open.click()
  await expect(entry.getByRole('button', { name: /病例二/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(entry).toContainText('已挂号')
  await entry.getByRole("button", { name: "继续体验" }).click()
  await expect(page.getByRole("button", { name: "开始首诊", exact: true })).toBeVisible()
})
