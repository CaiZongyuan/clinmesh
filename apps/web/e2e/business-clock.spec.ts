import { openWorkspaceTab } from './workspace-tabs.fixture.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { encounterReviewResponseSchema } from '@clinmesh/contracts/encounter-review'
import { randomUUID } from 'node:crypto'
import { doctorQueueSchema, scenarioStateSchema, doctorCaseDetailSchema } from '@clinmesh/contracts/his'
import { authoredCasePackPrepareResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import { satisfyOutpatientOrderPrerequisites } from '../../server/tests/fixtures/outpatient-order-gate.ts'
import { rememberCookiePractitionerRole } from '../../server/tests/fixtures/request-role.ts'
import { openQueue, closeQueue, expectConsultationStarted } from './queue-overlay.fixture.ts'
import { test, expect } from './fixtures.ts'

test('DR-13 labs-2 自动回报只提示一次，刷新后时间线保留一条快进记录', async ({ page, webRoot }) => {
  const browserApp = await startBrowserServer(webRoot, { autoDispatchIntervalMs: 100 })
  try {
    await page.setViewportSize({ width: 1440, height: 900 })
    const { origin, password, runtime } = browserApp
    await page.goto(origin + '/consultation')
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(password)
    const login = page.waitForResponse(response => response.url().includes('/sign-in/email'))
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await login
    await openQueue(page)
    const cookie = (await page.context().cookies()).map(item => item.name + '=' + item.value).join('; ')
    await rememberCookiePractitionerRole(runtime, cookie)
    const get = async (path: string) => (await runtime.app.request(path, { headers: { cookie } })).json()
    const post = async (path: string, body: unknown, method = 'POST') => {
      const response = await runtime.app.request(path, { method, body: JSON.stringify(body),
        headers: { cookie, origin, 'content-type': 'application/json', 'idempotency-key': randomUUID() } })
      expect(response.status, await response.clone().text()).toBe(200)
      return response.json()
    }
    const scenario = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current'))
    const prepared = authoredCasePackPrepareResponseSchema.parse(await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', {
      input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: {
        draftId: 'chest-a', version: '2026-12-15.r1', runId: randomUUID(), previsitMode: 'ai', participation: 'ai', handoff: 'automatic',
      } },
    }))
    const waiting = doctorQueueSchema.parse(await get('/api/his/v1/doctor/queue?view=waiting'))
    const visit = waiting.items.find(item => item.caseId === prepared.data.handoff?.outpatientCaseId)!
    await page.reload()
    await openQueue(page)
    await page.getByRole('tab', { name: '待诊', exact: true }).click()
    await page.getByRole('button', { name: /^选择病例 / }).click()
    await page.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expectConsultationStarted(page)
    await closeQueue(page)
    await openWorkspaceTab(page, '检验检查')
    const gate = await satisfyOutpatientOrderPrerequisites(runtime, cookie, visit.caseId,
      { origin, diagnosisCatalogItemId: 'diagnosis-coronary-heart-disease' })
    const path = '/api/his/v1/encounters/' + visit.encounterId + '/examination-request'
    const expectedVersions = { [`Encounter/${visit.encounterId}`]: gate.encounterVersion }
    await post(path + '/draft', { expectedVersions, input: {
      expectedDraftVersion: 0, indication: '胸闷排查心肌缺血', serviceId: 'examination-ecg-12-lead',
    } }, 'PUT')
    await post(path + '/actions/issue', { expectedVersions, input: { expectedDraftVersion: 1 } })
    const url = '/api/his/v1/doctor/cases/' + visit.caseId
    await expect.poll(async () => doctorCaseDetailSchema.parse(await get(url)).timeAdvances?.length).toBe(1)
    const notice = page.getByText('时间已快进约 15 分钟 · 1 份报告已回传')
    await expect(notice).toBeVisible()
    await page.screenshot({ path: test.info().outputPath('labs-2.png') })
    await expect(notice).toHaveCount(0)
    await page.reload()
    await expectConsultationStarted(page)
    await expect(notice).toHaveCount(0)
    const review = encounterReviewResponseSchema.parse(await get(url + '/encounter-review'))
    expect(review.timeline.filter(event => event.title === '时间快进：等待常规十二导联心电图回报')).toHaveLength(1)
  } finally { await browserApp.close() }
})
