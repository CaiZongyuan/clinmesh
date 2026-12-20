import type { Page, TestInfo } from '@playwright/test'
import { inpatientDrgSimulationSchema } from '@clinmesh/contracts/inpatient-drg-simulation'
import { inpatientSurgeryResponseSchema, inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import { createDrgBrowserPatient, expect } from './inpatient-drg.fixture.ts'
import { selectInpatientStage } from './inpatient-ui.ts'
import { openQueue } from './queue-overlay.fixture.ts'

const money = (fen: number) => new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' }).format(fen / 100)

/** 真实患者入口 + 公开 HTTP 回读；截图只包含无影像的患者头部。 */
export async function runDrgProgressJourney(page: Page, app: { origin: string; password: string }, info: TestInfo, mount: () => Promise<void>) {
  const s = await createDrgBrowserPatient(page, app, '合成全程DRG进度患者')
  await mount()
  await openQueue(page)
  await page.getByRole('button', { name: `查看${s.name}`, exact: true }).click()
  const patient = page.getByRole('region', { name: '当前住院患者', exact: true })
  const header = patient.getByRole('button', { name: 'DRG 费用进度，点击查看 DRG 预分组', exact: true })
  await expect.poll(async () => {
    const initial = inpatientDrgSimulationSchema.parse(await (await s.api.post(`${s.path}/drg/simulation`, {})).json())
    return [initial.grouping.formal?.drgCode, initial.paymentReference?.referenceFen]
  }).toEqual(['RA15', 300000])
  for (const name of ['诊断医嘱', '检查检验', '手术', 'DRG 预分组', '出院', '病案']) {
    await selectInpatientStage(page, name)
    await expect(header).toHaveCount(0)
  }
  await selectInpatientStage(page, 'DRG 预分组')
  await expect(page.getByRole('tab', { name: 'DRG 预分组', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tabpanel', { name: 'DRG 预分组', exact: true })).toContainText('RA15')
  await expect(page.getByRole('region', { name: '费用与支付参考', exact: true })).toContainText('¥3,000.00')
  const workspace = page.locator('.clinmesh-card-workspace')
  for (const host of [1600, 1280]) for (const theme of ['light', 'dark']) {
    await page.setViewportSize({ width: host, height: host === 1600 ? 1000 : 800 })
    const surface = host === 1600 ? 1101 : 826
    await workspace.evaluate((element, width) => { (element as HTMLElement).style.width = `${width}px` }, surface)
    await page.locator('.clinmesh-web-root').evaluate((element, value) => {
      element.classList.toggle('dark', value === 'dark'); element.setAttribute('data-theme', value); element.setAttribute('data-font-size', 'standard')
    }, theme)
    await expect.poll(() => patient.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
    const bounds = await patient.getByRole('heading', { name: s.name, exact: true }).evaluate(element => {
      const box = element.getBoundingClientRect(), parent = element.closest('[aria-label="当前住院患者"]')!.getBoundingClientRect()
      return { left: box.left - parent.left, right: box.right - parent.right }
    })
    expect(bounds.left).toBeGreaterThanOrEqual(-1)
    expect(bounds.right).toBeLessThanOrEqual(1)
    await patient.screenshot({ path: info.outputPath(`drg-progress-${host}-${theme}.png`), animations: 'disabled' })
  }
  // 本计划的进行中事实继续参与预计分组；登记后费用在一次刷新周期内更新。
  const before = inpatientSurgerySchema.parse(await (await s.api.get(`${s.path}/surgeries`)).json())
  const requested = inpatientSurgeryResponseSchema.parse(await (await s.api.post(`${s.path}/surgeries/request`, {
    encounterVersion: before.encounterVersion, procedureId: 'hospital-surgery-1', catalogVersion: 1,
    surgeryType: 'elective', locationId: 'location-catheterization-lab',
    surgeonPractitionerId: 'practitioner-inpatient-doctor', anesthesiaMethod: 'local-infiltration', preopOrderPolicy: 'continue-active',
    plannedFor: '2026-08-24T15:00:00+08:00', reason: '合成全程费用进度验证',
  })).json()).data.requests[0]!
  await s.api.login('ward-nurse')
  expect((await s.api.post(`${s.path}/surgeries/check-preop`, { requestId: requested.id, expectedRequestVersion: requested.version, note: '合成术前已核对' })).status()).toBe(200)
  await s.api.login('inpatient-doctor')
  let current = inpatientSurgerySchema.parse(await (await s.api.get(`${s.path}/surgeries`)).json()).requests[0]!
  const expectedDiagnosisRevision = ((await (await s.api.get(`${s.path}/clinical`)).json()) as { diagnosis: { revision: number } }).diagnosis.revision
  expect((await s.api.post(`${s.path}/surgeries/confirm-consent`, {
    requestId: current.id, expectedRequestVersion: current.version, expectedDiagnosisRevision,
    signerRole: 'patient', signerName: s.name, patientChoice: 'agree', note: '合成签署已确认',
  })).status()).toBe(200)
  current = inpatientSurgerySchema.parse(await (await s.api.get(`${s.path}/surgeries`)).json()).requests[0]!
  const running = inpatientSurgeryResponseSchema.parse(await (await s.api.post(`${s.path}/surgeries/start`, {
    requestId: current.id, expectedRequestVersion: current.version, procedureId: 'hospital-surgery-1', catalogVersion: 1, note: '合成开始手术',
  })).json()).data
  await expect(header).toHaveCount(0)
  await expect(page.getByRole('tabpanel', { name: 'DRG 预分组', exact: true })).toContainText('RA25')
  const record = await s.api.post(`${s.path}/surgeries/record-material`, {
    requestId: current.id, expectedRequestVersion: running.requests[0]!.version, executionId: running.inProgress[0]!.id,
    material: { materialId: 'hospital-material-balloon', catalogVersion: 1, quantity: 1 }, note: '合成实际使用一只球囊',
  })
  expect(record.status()).toBe(200)
  const simulation = inpatientDrgSimulationSchema.parse(await (await s.api.post(`${s.path}/drg/simulation`, {})).json())
  await expect(header).toHaveCount(0)
  expect(simulation.formal.chargesFen).toBeGreaterThan(0)
  await expect(page.getByRole('region', { name: '费用与支付参考', exact: true })).toContainText(money(simulation.formal.chargesFen))
  await s.api.login('ward-nurse')
  await mount()
  await openQueue(page)
  await page.getByRole('button', { name: `1床 ${s.name}`, exact: true }).click()
  await expect(header).toHaveCount(0)
  await page.goto('about:blank')
}
