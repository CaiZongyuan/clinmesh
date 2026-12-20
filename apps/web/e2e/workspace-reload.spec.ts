import { workspaceErrorSchema } from '@clinmesh/contracts/workspace-error'
import { expect, test } from './fixtures.ts'

test('旧页面切换工作区遇到失效代码块时只刷新一次', async ({ page, browserApp }) => {
  await page.goto(browserApp.origin)
  await page.getByLabel('账户邮箱').fill('admin@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('heading', { name: '模拟数据', exact: true })).toBeVisible()
  let documents = 0
  page.on('request', request => {
    if (request.isNavigationRequest()) documents++
  })
  // 模拟发布后旧 URL 消失，重新拉取入口后可正常加载工作区。
  let missing = false
  await page.route('**/assets/settings-workspace-*.js', async route => {
    if (documents > 0) return route.continue()
    missing = true
    await route.fulfill({ status: 404, body: 'Not Found' })
  })
  const report = page.waitForRequest('**/api/his/v1/workspace/errors')
  await page.getByRole('button', { name: '用户菜单' }).click()
  await page.getByRole('menuitem', { name: '设置', exact: true }).click()
  await expect.poll(() => documents).toBe(1)
  await expect(page.getByRole('navigation', { name: '设置导航' })).toBeVisible()
  expect(missing).toBe(true)
  expect(documents).toBe(1)
  await expect(page.locator('[data-clinmesh-error-boundary]')).toHaveCount(0)
  const request = await report
  const payload = workspaceErrorSchema.parse(request.postDataJSON())
  expect(payload).toMatchObject({
    type: 'TypeError', message: 'Failed to fetch dynamically imported module', route: '/settings',
  })
  expect(payload.build).not.toBeNull()
  expect(payload.componentStack.length).toBeGreaterThan(0)
  expect(request.headers()['referer']).toBeUndefined()
})
