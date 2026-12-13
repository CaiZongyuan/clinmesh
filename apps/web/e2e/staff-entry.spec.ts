import { randomUUID } from 'node:crypto'
import { doctorCaseDetailSchema, sessionContextSchema } from '@clinmesh/contracts/his'
import type { Page, Response } from '@playwright/test'
import { consultationEntry, verifyStaffEntryBudget } from '../../../scripts/verify/staff-entry-budget.ts'
import { expect, test } from './outpatient-diagnosis-batch.fixture.ts'
import { currentRoleHeader } from './request-role.ts'

const registrarChunk = /\/assets\/registrar-workspace-[^/]+\.js(?:\?.*)?$/

async function login(page: Page, app: { origin: string; password: string }, role: 'admin' | 'registrar' | 'doctor') {
  const response = await page.request.post(`${app.origin}/api/auth/sign-in/email`, {
    headers: { origin: app.origin }, data: { email: `${role}@demo.clinmesh.local`, password: app.password },
  })
  expect(response.ok()).toBe(true)
}

async function selectRole(page: Page, name: string) {
  await page.getByRole('button', { name: '用户菜单' }).click()
  await page.getByRole('menuitemradio', { name, exact: true }).click()
}

test('门诊病例深链冷启动只下载当前岗位资源 @staff-entry-budget', async ({ page, browserApp, consultationCase, webRoot }) => {
  const { origin } = browserApp
  const { encounterId, encounterVersion, doctorTaskId, outpatientCaseId } = consultationCase
  await login(page, browserApp, 'doctor')
  const headers = await currentRoleHeader(page, origin)
  const start = await page.request.post(`${origin}/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, {
    headers: { ...headers, origin, 'idempotency-key': randomUUID() },
    data: { expectedVersions: { [`Encounter/${encounterId}`]: encounterVersion, [`Task/${doctorTaskId}`]: '1' }, input: {} },
  })
  expect(start.ok()).toBe(true)
  const detailPath = `/api/his/v1/doctor/cases/${outpatientCaseId}`
  const detail = doctorCaseDetailSchema.parse(await (await page.request.get(origin + detailPath, { headers })).json())
  const scripts: Response[] = []
  page.on('response', response => {
    if (response.request().resourceType() === 'script' || /\.[cm]?js$/.test(new URL(response.url()).pathname)) scripts.push(response)
  })
  const read = page.waitForResponse(response => new URL(response.url()).pathname === detailPath && response.ok())
  await page.goto(`${origin}${consultationEntry.route}?caseId=${encodeURIComponent(outpatientCaseId)}`)
  await read
  await expect(page.getByRole('region', { name: '当前患者' }).getByRole('heading', { name: detail.patient.name })).toBeVisible()
  await expect(page.getByRole('tab', { name: '诊断', exact: true })).toBeVisible()
  await expect(page.getByRole('region', { name: '当前操作', exact: true })).toBeVisible()
  await page.waitForLoadState('networkidle')
  for (const script of scripts) {
    expect(new URL(script.url()).origin).toBe(origin)
    expect(script.ok(), new URL(script.url()).pathname).toBe(true)
  }
  const report = verifyStaffEntryBudget(webRoot, scripts.map(script => script.url()), consultationEntry)
  console.log(JSON.stringify(report))
})

test('挂号生产块首次请求失败后可在原页面重试', async ({ page, browserApp }) => {
  await login(page, browserApp, 'registrar')
  let attempts = 0
  let documents = 0
  page.on('request', request => { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents++ })
  await page.route(registrarChunk, route => ++attempts === 1 ? route.abort('failed') : route.continue())
  await page.goto(`${browserApp.origin}/registration`)
  await page.getByRole('alert').getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.getByRole('region', { name: '挂号记录', exact: true })).toBeVisible()
  expect(attempts).toBe(2)
  expect(documents).toBe(1)
})

test('sandbox 管理员切回场景后迟到的挂号块不挂载旧岗位', async ({ page, browserApp }) => {
  await login(page, browserApp, 'admin')
  await page.goto(`${browserApp.origin}/scenario-data`)
  const scenario = page.getByRole('form', { name: '场景虚拟时间' })
  await expect(scenario).toBeVisible()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const staleRequests: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (/\/his\/v1\/(?:catalogs\/registration|registrations|registration\/synthetic-cases)$/.test(path)) staleRequests.push(path)
  })
  await page.route(registrarChunk, async route => { await held; await route.continue() })
  const requested = page.waitForRequest(registrarChunk)
  const loaded = page.waitForResponse(registrarChunk)
  try {
    await selectRole(page, '挂号员')
    await requested
    await expect(page).toHaveURL(`${browserApp.origin}/registration`)
    await selectRole(page, '管理员')
    await expect(scenario).toBeVisible()
  } finally {
    release()
  }
  expect(await (await loaded).finished()).toBeNull()
  await page.waitForLoadState('networkidle')
  await expect(page.getByRole('region', { name: '挂号记录', exact: true })).toHaveCount(0)
  await expect(scenario).toBeVisible()
  expect(staleRequests).toEqual([])
})

test('live 管理员在无可选插件的运行时从场景深链进入职工账号', async ({ page, browserApp }) => {
  await login(page, browserApp, 'admin')
  await page.route('**/api/auth/context', async route => {
    const response = await route.fetch()
    const session = sessionContextSchema.parse(await response.json())
    await route.fulfill({ response, json: { ...session, worldMode: 'live' } })
  })
  await page.route('**/api/his/v1/operations', route => route.fulfill({ json: { worldMode: 'live', bootedModules: [] } }))
  const forbidden: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (/scenario-data-workspace-|\/api\/sim\/|\/assets\/plugin-/.test(path)) forbidden.push(path)
  })
  await page.goto(`${browserApp.origin}/scenario-data`)
  await expect(page).toHaveURL(`${browserApp.origin}/settings/staff`)
  await expect(page.getByText('职工账号与一次性激活', { exact: true })).toBeVisible()
  await expect(page.getByText('模拟数据', { exact: true })).toHaveCount(0)
  expect(forbidden).toEqual([])
})
