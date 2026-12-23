import { doctorCompletedCaseDetailSchema, doctorCompletedCaseListSchema } from '@clinmesh/contracts/his'
import { expect, test } from './fixtures.ts'
import { findScrollViewport } from './scroll-viewport.browser.fixture.ts'

test('completed doctor case reaches its final timeline and preserves navigation in columns and a single column', async ({ page, browserApp }) => {
  const detail = doctorCompletedCaseDetailSchema.parse({
    caseId: 'scroll-case', completedAt: '2026-10-06T09:00:00+08:00',
    clinicalDocuments: [], laboratoryRequests: [],
    encounter: { id: 'scroll-encounter', status: 'completed', versionId: '1' },
    patient: { id: 'scroll-patient', identifier: 'SYNTHETIC-SCROLL', name: '滚动测试患者', synthetic: true, versionId: '1' },
    timeline: Array.from({ length: 30 }, (_, index) => ({
      kind: 'encounter-completed', occurredAt: '2026-10-06T09:00:00+08:00',
      reference: `Encounter/scroll-event-${index}`, relatedReferences: [],
    })),
  })
  await page.route('**/api/his/v1/doctor/completed-cases?*', route => route.fulfill({ json: doctorCompletedCaseListSchema.parse({
    items: [{ caseId: detail.caseId, completedAt: detail.completedAt, encounterId: detail.encounter.id,
      encounterVersion: '1', patient: detail.patient }],
    page: 1, pageSize: 20, total: 1,
  }) }))
  await page.route('**/api/his/v1/doctor/completed-cases/scroll-case', route => route.fulfill({ json: detail }))
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByRole('tab', { name: '完诊', exact: true }).click()
  const pageErrors: string[] = []
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.getByRole('button', { name: '查看病例 滚动测试患者', exact: true }).click()
  const region = page.getByRole('region', { name: '已完诊病例详情', exact: true })
  await region.getByRole('tab', { name: /数据血缘与审计/ }).click()
  await region.getByRole('radio', { name: '全链路审计轴 & 原始问诊', exact: true }).click()
  const end = region.locator('[data-timeline-reference="Encounter/scroll-event-29"]')
  await expect(end).toBeAttached()
  const governanceHeader = region.locator('header').first()
  for (const width of [1440, 720, 390, 1440]) {
    await page.setViewportSize({ width, height: 700 })
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    const viewport = await end.evaluateHandle(findScrollViewport)
    await viewport.evaluate(element => { element.scrollTop = 0 })
    await expect(end).not.toBeInViewport()
    const bounds = await viewport.boundingBox()
    expect(bounds).not.toBeNull()
    const queueTab = page.getByRole('tab', { name: '完诊', exact: true, includeHidden: true })
    // 800px 以下队列改为浮层，单栏只核对固定页头与展开入口。
    const queueTop = width >= 800 ? await queueTab.evaluate(element => element.getBoundingClientRect().top) : undefined
    const pageHeader = page.locator('.clinmesh-web-root header[data-cm="header"]')
    const headerTop = await pageHeader.evaluate(element => element.getBoundingClientRect().top)
    const governanceTop = width >= 720 ? await governanceHeader.evaluate(element => element.getBoundingClientRect().top) : undefined
    if (governanceTop !== undefined) expect(governanceTop).toBeGreaterThanOrEqual(0)
    await page.mouse.move(bounds!.x + bounds!.width / 2, bounds!.y + Math.min(100, bounds!.height / 2))
    await page.mouse.wheel(0, 10000)
    await expect(end).toBeInViewport()
    if (queueTop !== undefined) expect(await queueTab.evaluate(element => element.getBoundingClientRect().top)).toBe(queueTop)
    else {
      expect(await pageHeader.evaluate(element => element.getBoundingClientRect().top)).toBe(headerTop)
      await expect(page.getByRole('button', { name: '展开队列', exact: true })).toBeInViewport()
    }
    if (governanceTop !== undefined) {
      expect(Math.abs(await governanceHeader.evaluate(element => element.getBoundingClientRect().top) - governanceTop)).toBeLessThanOrEqual(1)
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
    expect(await viewport.evaluate(element => element.getBoundingClientRect().bottom <= innerHeight)).toBe(true)
    await viewport.dispose()
  }
  expect(pageErrors).toEqual([])
})
