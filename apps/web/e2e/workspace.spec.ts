import { sessionContextSchema } from '@clinmesh/contracts/his'
import type { Page } from '@playwright/test'
import { expect, test } from './fixtures.ts'
import { currentRoleHeader } from './request-role.ts'
import { addSecondaryInpatientWard } from '../../server/tests/fixtures/inpatient-secondary-ward.ts'

async function signIn(page: Page, origin: string, email: string, password: string, path = '/') {
  await page.goto(`${origin}${path}`)
  await expect(page.getByRole('heading', { name: '登录科灵脉智' })).toBeVisible()
  await page.getByLabel('账户邮箱').fill(email)
  await page.getByLabel('账户密码').fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
}

test('a registrar signs in from a deep link, retains the session on reload and signs out', async ({ page, browserApp }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await signIn(page, browserApp.origin, 'registrar@demo.clinmesh.local', browserApp.password, '/registration')
  await expect(page.getByRole('heading', { name: '门诊挂号', exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: '分诊护理', exact: true })).toHaveCount(0)
  await expect(page.getByRole('link', { name: '门诊收费', exact: true })).toHaveCount(0)
  const response = await page.request.get(`${browserApp.origin}/api/auth/context`)
  expect(response.status()).toBe(200)
  expect(sessionContextSchema.parse(await response.json()).actor.roleCode).toBe('registrar')
  await page.reload()
  await expect(page.getByRole('heading', { name: '门诊挂号', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '用户菜单' }).click()
  await page.getByRole('menuitem', { name: '退出登录' }).click()
  await expect(page.getByRole('heading', { name: '登录科灵脉智' })).toBeVisible()
  expect((await page.request.get(`${browserApp.origin}/api/auth/context`)).status()).toBe(401)
  expect(errors).toEqual([])
})

test('an administrator switches the server-bound role and restores it after reload', async ({ page, browserApp }) => {
  await signIn(page, browserApp.origin, 'admin@demo.clinmesh.local', browserApp.password)
  await expect(page.getByRole('heading', { name: '模拟数据', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '用户菜单' }).click()
  await expect(page.getByRole('menuitemradio', { name: '管理员 · 管理员', exact: true })).toHaveCount(0)
  await expect(page.getByRole('menuitemradio', { name: '挂号员 · 挂号员', exact: true })).toHaveCount(0)
  await page.getByRole('menuitemradio', { name: '挂号员', exact: true }).click()
  await expect(page).toHaveURL(`${browserApp.origin}/registration`)
  await expect(page.getByRole('heading', { name: '门诊挂号', exact: true })).toBeVisible()
  const pageHeaders = await currentRoleHeader(page, browserApp.origin)
  const response = await page.request.get(`${browserApp.origin}/api/auth/context`, { headers: pageHeaders })
  expect(response.status()).toBe(200)
  expect(sessionContextSchema.parse(await response.json()).actor.roleCode).toBe('registrar')
  const defaultResponse = await page.request.get(`${browserApp.origin}/api/auth/context`)
  expect(defaultResponse.status()).toBe(200)
  expect(sessionContextSchema.parse(await defaultResponse.json()).actor.roleCode).toBe('administrator')
  await page.reload()
  await expect(page.getByRole('heading', { name: '门诊挂号', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '用户菜单' }).click()
  await page.getByRole('menuitemradio', { name: '管理员', exact: true }).click()
  await expect(page).toHaveURL(`${browserApp.origin}/scenario-data`)
  await expect(page.getByRole('heading', { name: '模拟数据', exact: true })).toBeVisible()
})

test('theme and font size persist on a narrow viewport', async ({ page, browserApp }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await signIn(page, browserApp.origin, 'registrar@demo.clinmesh.local', browserApp.password, '/settings')
  await expect(page.getByRole('button', { name: '大', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '大', exact: true }).click()
  await page.getByRole('button', { name: '暗色', exact: true }).click()
  const root = page.locator('.clinmesh-web-root')
  await expect(root).toHaveAttribute('data-font-size', 'large')
  await expect(page.locator('html')).toHaveClass(/dark/)
  await expect(root).toHaveCSS('font-size', '17.5px')
  await page.reload()
  await expect(root).toHaveAttribute('data-font-size', 'large')
  await expect(page.locator('html')).toHaveClass(/dark/)
  await expect(page.getByRole('button', { name: '大', exact: true })).toHaveAttribute('aria-pressed', 'true')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

test('新环境每个住院岗位只显示一次且不要求选择病区', async ({ page, browserApp }) => {
  await signIn(page, browserApp.origin, 'admin@demo.clinmesh.local', browserApp.password)
  await page.getByRole('button', { name: '用户菜单' }).click()
  await expect(page.getByRole('menuitemradio', { name: '住院医生', exact: true })).toHaveCount(1)
  await expect(page.getByRole('menuitemradio', { name: '病区护士', exact: true })).toHaveCount(1)
  await page.getByRole('menuitemradio', { name: '住院医生', exact: true }).click()
  await expect(page).toHaveURL(`${browserApp.origin}/inpatient`)
  const context = sessionContextSchema.parse(
    await (await page.request.get(`${browserApp.origin}/api/auth/context`, {
      headers: await currentRoleHeader(page, browserApp.origin),
    })).json(),
  )
  expect(context.availableRoles.filter(role => role.code === 'inpatient-doctor')).toHaveLength(1)
  expect(context.availableRoles.filter(role => role.code === 'ward-nurse')).toHaveLength(1)
  expect(context.actor.locationId).toBe('ward-general')
  await expect(page.getByRole('combobox', { name: '工作病区' })).toHaveCount(0)
})

test('旧病区职责保留在会话中，住院工作台不提供病区切换', async ({ page, browserApp }) => {
  await addSecondaryInpatientWard(browserApp.runtime)
  await signIn(page, browserApp.origin, 'admin@demo.clinmesh.local', browserApp.password)
  await page.getByRole('button', { name: '用户菜单' }).click()
  await expect(page.getByRole('menuitemradio', { name: '住院医生', exact: true })).toHaveCount(1)
  await page.getByRole('menuitemradio', { name: '住院医生', exact: true }).click()
  await expect(page).toHaveURL(`${browserApp.origin}/inpatient`)
  await expect(page.getByRole('combobox', { name: '工作病区' })).toHaveCount(0)
  const context = sessionContextSchema.parse(
    await (await page.request.get(`${browserApp.origin}/api/auth/context`, {
      headers: await currentRoleHeader(page, browserApp.origin),
    })).json(),
  )
  expect(context.actor).toMatchObject({ roleCode: 'inpatient-doctor', locationId: 'ward-general' })
  await page.reload()
  await expect(page.getByRole('combobox', { name: '工作病区' })).toHaveCount(0)
  const selected = page.getByRole('menuitemradio', { name: '住院医生', exact: true })
  await page.getByRole('button', { name: '用户菜单' }).click()
  await expect(selected).toHaveCount(1)
  await expect(selected).toHaveAttribute('aria-checked', 'true')
})
