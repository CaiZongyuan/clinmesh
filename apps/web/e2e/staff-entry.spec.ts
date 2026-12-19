import { randomUUID } from 'node:crypto'
import { doctorCaseDetailSchema, sessionContextSchema } from '@clinmesh/contracts/his'
import type { Page } from '@playwright/test'
import { careOperationsEntry, consultationEntry, verifyStaffEntryBudget } from '../../../scripts/verify/staff-entry-budget.ts'
import { observeStaffScripts } from '../../../scripts/verify/staff-entry-scripts.ts'
import { expect, test } from './outpatient-diagnosis-batch.fixture.ts'
import { currentRoleHeader } from './request-role.ts'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { syntheticGuidelinePdf } from '../../server/tests/fixtures/synthetic-guideline-pdf.ts'
import { signIn } from '../../server/tests/fixtures/consultation.ts'
import { practitionerRoleHeader } from '../../server/tests/fixtures/request-role.ts'

const registrarChunk = /\/assets\/registrar-workspace-[^/]+\.js(?:\?.*)?$/

async function login(page: Page, app: { origin: string; password: string }, role: 'admin' | 'registrar' | 'doctor' | 'followup') {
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
  const { runtime, password } = browserApp
  const registrar = await signIn(runtime, 'registrar@demo.clinmesh.local', password, origin)
  const issued = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
    method: 'POST', headers: { origin, cookie: registrar, ...practitionerRoleHeader(registrar), 'content-type': 'application/json', 'idempotency-key': randomUUID() },
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: consultationCase.registrationId } }),
  })
  const { entryToken } = issueEntryResponseSchema.parse(await issued.json())
  const exchange = await runtime.app.request('/api/patient-channel/exchange', { method: 'POST',
    headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ entryToken }) })
  expect(exchange.status).toBe(200)
  const uploaded = await runtime.app.request('/api/patient-channel/documents', { method: 'POST',
    headers: { origin, cookie: exchange.headers.get('set-cookie')!.split(';')[0]!, 'x-patient-page': exchange.headers.get('x-patient-page')!,
      'content-type': 'application/pdf', 'idempotency-key': randomUUID() }, body: syntheticGuidelinePdf([['Synthetic report']]) })
  expect(uploaded.status).toBe(200)
  await login(page, browserApp, 'doctor')
  const headers = await currentRoleHeader(page, origin)
  const start = await page.request.post(`${origin}/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, {
    headers: { ...headers, origin, 'idempotency-key': randomUUID() },
    data: { expectedVersions: { [`Encounter/${encounterId}`]: encounterVersion, [`Task/${doctorTaskId}`]: '1' }, input: {} },
  })
  expect(start.ok()).toBe(true)
  const detailPath = `/api/his/v1/doctor/cases/${outpatientCaseId}`
  const detail = doctorCaseDetailSchema.parse(await (await page.request.get(origin + detailPath, { headers })).json())
  const scripts = observeStaffScripts(origin)
  page.on('request', scripts.observe)
  const read = page.waitForResponse(response => new URL(response.url()).pathname === detailPath && response.ok())
  await page.goto(`${origin}${consultationEntry.route}?caseId=${encodeURIComponent(outpatientCaseId)}`)
  await read
  await expect(page.getByRole('region', { name: '当前患者' }).getByRole('heading', { name: detail.patient.name })).toBeVisible()
  await expect(page.getByRole('tab', { name: '诊断', exact: true })).toBeVisible()
  await expect(page.getByRole('region', { name: '当前操作', exact: true })).toBeVisible()
  const report = verifyStaffEntryBudget(webRoot, await scripts.settled(), consultationEntry)
  console.log(JSON.stringify(report))
  await page.getByRole('button', { name: '外院资料', exact: true }).click()
  const panel = page.getByRole('dialog', { name: '外院资料' })
  await expect(panel.getByText('患者上传 · PDF · 第 1 版')).toBeVisible()
  await expect(panel.getByRole('button', { name: /采信/ })).toHaveCount(0)
  const original = page.waitForResponse(response => response.url().includes('/originals/') && response.ok())
  await panel.getByRole('button', { name: '查看原件' }).click()
  expect((await original).headers()['cache-control']).toContain('no-store')
  await expect(panel.locator('iframe[title="外院 PDF 原件"]')).toHaveCount(1)
  await panel.getByLabel('报告日期').fill('2026-08-23')
  await panel.getByLabel('指标值').fill('3.8')
  await panel.getByLabel('报告机构').fill('合成体检中心')
  await panel.getByRole('button', { name: '采信此项' }).click()
  await panel.getByRole('button', { name: '确认采信' }).click()
  await expect(panel.getByText(/已采信.*3.8/)).toBeVisible()
  await panel.getByRole('button', { name: '返回列表' }).click()
  await expect(panel.locator('iframe')).toHaveCount(0)
  await panel.getByRole('button', { name: '忽略归档' }).click()
  await expect(panel.getByText('暂无待核对资料')).toBeVisible()
  await expect(panel.locator('iframe')).toHaveCount(0)
})

test('随访运营台冷启动只下载当前岗位资源 @staff-entry-budget', async ({ page, browserApp, webRoot }) => {
  const { origin } = browserApp
  await login(page, browserApp, 'followup')
  const scripts = observeStaffScripts(origin)
  page.on('request', scripts.observe)
  const listLoaded = page.waitForResponse(response => new URL(response.url()).pathname === '/api/his/v1/longitudinal/work-items' && response.ok())
  await page.goto(`${origin}${careOperationsEntry.route}`)
  await listLoaded
  await expect(page.getByRole('heading', { level: 1, name: '随访运营台' })).toBeVisible()
  await expect(page.getByRole('region', { name: '随访队列' })).toBeVisible()
  const report = verifyStaffEntryBudget(webRoot, await scripts.settled(), careOperationsEntry)
  console.log(JSON.stringify(report))
})

test('挂号生产块首次请求失败后可在原页面重试', async ({ page, browserApp }) => {
  await login(page, browserApp, 'registrar')
  const attempts: string[] = []
  let documents = 0
  page.on('request', request => { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents++ })
  await page.route(registrarChunk, route => {
    attempts.push(route.request().url())
    return attempts.length === 1 ? route.abort('failed') : route.continue()
  })
  await page.goto(`${browserApp.origin}/registration`)
  await page.getByRole('alert').getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.getByRole('region', { name: '挂号记录', exact: true })).toBeVisible()
  expect(attempts).toHaveLength(2)
  expect(new Set(attempts).size).toBe(2)
  expect(new Set(attempts.map(url => new URL(url).pathname)).size).toBe(1)
  expect(documents).toBe(1)
})

test('sandbox 管理员切回场景后迟到的挂号块不挂载旧岗位', async ({ page, browserApp }) => {
  await login(page, browserApp, 'admin')
  await page.goto(`${browserApp.origin}/scenario-data`)
  await page.getByRole('tab', { name: '数据与环境管理', exact: true }).click()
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
  const scripts = observeStaffScripts(browserApp.origin)
  page.on('request', scripts.observe)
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
  await scripts.settled()
  await expect(page).toHaveURL(`${browserApp.origin}/scenario-data`)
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
