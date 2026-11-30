import { selectInpatientStage } from './inpatient-ui.ts'
import type { Page } from '@playwright/test'
import { inpatientMaterialEstimatesSchema } from '@clinmesh/contracts/inpatient-material-estimate'
import { inpatientMaterialReservationListSchema } from '@clinmesh/contracts/inpatient-drg-simulation'
import { inpatientChargesSchema } from '@clinmesh/contracts/inpatient-clinical'
import { modelUsageOverviewSchema } from '@clinmesh/contracts/model-usage'
import { expect, openEstimatePatient, requestAngiography, type EstimateBrowserApp, type PendingEstimateBrowserApp } from './inpatient-material-estimate.fixture.ts'

/** 生产表单写入与公开读取断言由 standalone Web 和 React 18/19 Surface 共用。 */
export async function runMaterialEstimateJourney(page: Page, app: EstimateBrowserApp) {
  const errors: string[] = [], writes: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', request => { if (request.method() === 'POST') writes.push(new URL(request.url()).pathname) })
  const stay = await app.fixture.admitSyntheticCase(['I25.103'], 'bed-general-1')
  await openEstimatePatient(page, app)
  await requestAngiography(page)
  const panel = page.getByRole('region', { name: '手术耗材', exact: true })
  await expect(panel.getByRole('spinbutton', { name: /预计数量/ })).toHaveValue('2')
  await expect(panel).toContainText('¥100.00')
  await expect(panel).toContainText('独立合成双根造影方案')
  expect(app.modelFeatures).toEqual(['inpatient_drg_recommendation', 'inpatient_drg_verification'])
  expect((await app.fixture.read('inpatient-doctor', `${stay.path}/drg/reservations`, inpatientMaterialReservationListSchema)).reservations).toEqual([])
  const usageOverview = await app.fixture.read('inpatient-doctor', `/api/model-usage/overview?caseId=${stay.admissionId}`, modelUsageOverviewSchema)
  expect(usageOverview.totals.requests).toBe(2)

  const estimate = (await app.fixture.read('inpatient-doctor', `${stay.path}/material-estimates`, inpatientMaterialEstimatesSchema)).estimates[0]!
  for (let index = 0; index < 31; index++) {
    const created = await app.fixture.request('inpatient-doctor', `${stay.path}/drg/reservations`, {
      encounterVersion: stay.encounterVersion, requestId: estimate.requestId,
      materialId: 'hospital-material-catheter', catalogVersion: 1, quantity: 1, reason: '合成历史逐项预留，整批审阅替换',
    })
    expect(created.status).toBe(200)
  }
  await page.reload()
  await page.getByRole('button', { name: /合成固定病组联合验收/ }).click()
  await selectInpatientStage(page, '手术')
  await expect(panel.getByRole('spinbutton', { name: /预计数量/ })).toHaveValue('2')
  await expect(page.getByRole('region', { name: '当前操作', exact: true }).getByRole('button', { name: '确认手术耗材', exact: true })).toBeEnabled()
  await panel.getByLabel('耗材清单说明', { exact: true }).fill('重新预计后继续保留原材料并人工复核')
  await page.getByRole('region', { name: '当前操作', exact: true }).getByRole('button', { name: '确认手术耗材', exact: true }).click()
  await expect(panel).toContainText('已为本计划预留 导管 2 · 预计 ¥100.00')
  const reserved = await app.fixture.read('inpatient-doctor', `${stay.path}/drg/reservations`, inpatientMaterialReservationListSchema)
  expect(reserved.reservations.filter(item => item.status === 'released')).toHaveLength(31)
  expect(reserved.reservations.filter(item => item.status === 'reserved')).toMatchObject([{ requestId: estimate.requestId,
    materialId: 'hospital-material-catheter', quantity: 2, priceFen: 5000, unit: '根', status: 'reserved' }])
  expect(writes.filter(path => path.endsWith('/material-estimates/confirm'))).toHaveLength(1)
  expect((await app.fixture.read('cashier', `${stay.path}/charges`, inpatientChargesSchema)).charges).toEqual([])
  await openEstimatePatient(page, app, 'ward-nurse')
  await expect(page.getByRole('region', { name: '住院手术', exact: true })).toContainText('术前核对')
  await expect(panel).toHaveCount(0)
  expect(errors).toEqual([])
}

export async function runMaterialEstimateDraftRecoveryJourney(page: Page, app: PendingEstimateBrowserApp) {
  const stay = await app.fixture.admitSyntheticCase(['I25.103'], 'bed-general-1')
  try {
    await openEstimatePatient(page, app)
    await requestAngiography(page)
    const panel = page.getByRole('region', { name: '手术耗材', exact: true })
    await expect(panel).toContainText('助手正在预填耗材，可直接填写。')
    const note = panel.getByLabel('耗材清单说明', { exact: true })
    await note.fill('生成期间保留的人工说明')
    app.releaseGeneration()
    const read = () => app.fixture.read('inpatient-doctor', `${stay.path}/material-estimates`, inpatientMaterialEstimatesSchema)
    await expect(panel).toContainText('独立合成双根造影方案')
    await expect(note).toHaveValue('生成期间保留的人工说明')
    await page.getByRole('region', { name: '当前操作', exact: true }).getByRole('button', { name: '确认手术耗材', exact: true }).click()
    await expect(panel).toContainText('已为本计划预留')
    await expect.poll(async () => (await read()).estimates[0]?.draft?.note).toBe('生成期间保留的人工说明')
    await page.reload()
    await page.getByRole('button', { name: /合成固定病组联合验收/ }).click()
    await selectInpatientStage(page, '手术')
    await expect(panel).toContainText('已为本计划预留')
    expect(app.modelFeatures).toEqual(['inpatient_drg_recommendation', 'inpatient_drg_verification'])
  } finally {
    app.releaseGeneration()
    await page.unrouteAll({ behavior: 'wait' })
  }
}
