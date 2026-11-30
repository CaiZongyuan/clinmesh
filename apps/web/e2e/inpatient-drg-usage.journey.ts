import type { Page } from '@playwright/test'
import type { IncomingMessage } from 'node:http'
import { inpatientDetailSchema } from '@clinmesh/contracts/inpatient'
import { inpatientMaterialEstimatesSchema } from '@clinmesh/contracts/inpatient-material-estimate'
import { inpatientPciSelectionResponseSchema } from '@clinmesh/contracts/inpatient-pci-selection'
import { modelUsageAttemptSchema, modelUsageOverviewSchema } from '@clinmesh/contracts/model-usage'
import { cancelAutomaticMaterialEstimate, pciAgentParameters } from '../../server/tests/fixtures/inpatient-drg-agent.ts'
import { expect, loginPciBrowser, type PciBrowserApp } from './inpatient-pci.fixture.ts'

export async function runDrgUsageJourney(page: Page, app: PciBrowserApp, open: (admissionId: string, name: string) => Promise<void>) {
  const stay = await app.fixture.preparePciAdmission()
  await cancelAutomaticMaterialEstimate(app.fixture, stay)
  const detail = await app.fixture.read('inpatient-doctor', stay.path, inpatientDetailSchema)
  const confirmed = await app.fixture.request('inpatient-doctor', `${stay.path}/pci-selection/confirm`, {
    expectedVersion: 0, parameters: { ...pciAgentParameters, requestId: stay.requestId },
  })
  expect(confirmed.status).toBe(200)
  inpatientPciSelectionResponseSchema.parse(await confirmed.json())
  const initialEstimate = (await app.fixture.read('inpatient-doctor', `${stay.path}/material-estimates`, inpatientMaterialEstimatesSchema)).estimates[0]!
  expect((await app.fixture.request('inpatient-doctor', `${stay.path}/material-estimates/request`, {
    requestId: stay.requestId, expectedRequestVersion: initialEstimate.requestVersion,
    expectedVersion: initialEstimate.version, expectedBasisFingerprint: initialEstimate.basisFingerprint,
  })).status).toBe(200)
  await expect.poll(async () => (await app.fixture.read('inpatient-doctor', `${stay.path}/material-estimates`, inpatientMaterialEstimatesSchema)).estimates[0]?.status).toBe('succeeded')
  const readyEstimate = (await app.fixture.read('inpatient-doctor', `${stay.path}/material-estimates`, inpatientMaterialEstimatesSchema)).estimates[0]!
  const taskId = readyEstimate.id

  await loginPciBrowser(page, app, 'inpatient-doctor')
  const reads: URL[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname === '/api/model-usage/overview' || url.pathname === '/api/model-usage/requests') reads.push(url)
  })
  await open(stay.admissionId, detail.admission.patientName)
  expect(reads).toHaveLength(0)

  await page.goto(`${app.origin}/settings/model-usage`)
  const usage = page.getByRole('region', { name: '模型用量', exact: true })
  await expect(usage.getByRole('region', { name: '已派发请求', exact: true })).toContainText('2')
  await expect(usage.getByRole('region', { name: '已知输入 Token', exact: true })).toContainText('200')
  await expect(usage.getByRole('region', { name: '已知输出 Token', exact: true })).toContainText('40')
  await expect(usage.getByRole('region', { name: '已知 Token', exact: true })).toContainText('240')
  await expect(usage.getByRole('region', { name: '人民币费用', exact: true })).toContainText('暂未计价')
  const requests = usage.getByRole('table', { name: '请求明细', exact: true })
  await expect(requests.getByRole('row')).toHaveCount(3)
  await expect(requests).toContainText('住院 DRG 耗材建议')
  await expect(requests).toContainText('住院 DRG 建议核验')
  await expect(requests).toContainText('synthetic-drg-model')
  await expect(requests).toContainText('未配置单价')
  await expect.poll(() => usage.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)

  const overviewPath = `/api/model-usage/overview?caseId=${stay.admissionId}&taskId=${taskId}`
  let overviewReads = 0
  // 在真实 HTTP 边界重置首次只读核对，恢复读取不得重新派发模型。
  const resetFirstOverviewRead = (request: IncomingMessage) => {
    if (request.method !== 'GET' || request.url !== overviewPath) return
    overviewReads += 1
    if (overviewReads === 1) request.socket.destroy()
  }
  app.server.prependListener('request', resetFirstOverviewRead)
  let overview: ReturnType<typeof modelUsageOverviewSchema.parse>
  try {
    overview = modelUsageOverviewSchema.parse(await (await page.request.get(`${app.origin}${overviewPath}`, { maxRetries: 1 })).json())
  } finally { app.server.removeListener('request', resetFirstOverviewRead) }
  expect(overviewReads).toBe(2)
  expect(overview.totals).toMatchObject({ requests: 2, knownInputTokens: 200, knownOutputTokens: 40, knownTokens: 240 })
  expect(overview.stages?.map(stage => [stage.stage, stage.requests])).toEqual([
    [`estimate-${readyEstimate.version}-generation`, 1], [`estimate-${readyEstimate.version}-verification`, 1],
  ])

  await page.goto('about:blank')
  await app.fixture.restart()
  await loginPciBrowser(page, app, 'inpatient-doctor')
  await page.goto(`${app.origin}/settings/model-usage`)
  await expect(usage.getByRole('region', { name: '已派发请求', exact: true })).toContainText('2')
  await expect(usage.getByRole('region', { name: '已知 Token', exact: true })).toContainText('240')
  expect(app.modelFeatures).toEqual(['inpatient_drg_recommendation', 'inpatient_drg_verification'])

  app.fixture.options.modelPricing = { prices: [{ provider: 'synthetic.invalid', model: 'synthetic-drg-model',
    version: 'synthetic-browser-price-v1', currency: 'CNY', rates: { input: 10000, output: 20000 } }], exchangeRates: [] }
  await page.goto('about:blank')
  await app.fixture.restart()
  await loginPciBrowser(page, app, 'admin')
  expect((await page.request.post(`${app.origin}/api/auth/role`, { headers: { origin: app.origin },
    data: { practitionerRoleId: 'practitioner-role-inpatient-doctor' } })).status()).toBe(200)
  await page.goto(`${app.origin}/settings/model-usage`)
  await requests.getByRole('row').filter({ hasText: '住院 DRG 建议核验' }).getByRole('button', { name: '查看请求详情', exact: true }).click()
  const requestDetail = usage.getByRole('region', { name: '请求详情', exact: true })
  await requestDetail.getByRole('button', { name: '按当前价表补算', exact: true }).click()
  const correction = page.getByRole('dialog', { name: '按当前价表补算', exact: true })
  await expect.poll(() => correction.evaluate(element => {
    const root = element.getRootNode(), active = root instanceof ShadowRoot ? root.activeElement : document.activeElement
    return element.contains(active)
  })).toBe(true)
  await correction.getByLabel('依据引用', { exact: true }).fill('synthetic-browser-price-v1')
  const repriced = page.waitForResponse(response => response.request().method() === 'POST'
    && new URL(response.url()).pathname.endsWith('/reprice'))
  await correction.getByRole('button', { name: '确认补算', exact: true }).click()
  const response = await repriced
  expect(response.status()).toBe(200)
  expect(response.request().postDataJSON()).toEqual({ expectedRevision: 0, evidence: 'synthetic-browser-price-v1' })
  expect(modelUsageAttemptSchema.parse(await response.json())).toMatchObject({
    context: { taskId, caseId: stay.admissionId }, cost: { status: 'price-not-configured', cny: null },
    effectiveCost: { status: 'priced', cny: 1.4 }, corrections: [{ kind: 'reprice', evidence: 'synthetic-browser-price-v1' }],
  })
  await expect(correction).toBeHidden()
  await expect(usage.getByRole('region', { name: '人民币费用', exact: true })).toContainText('¥1.4')
  await expect(usage.getByRole('region', { name: '已派发请求', exact: true })).toContainText('2')
  expect(app.modelFeatures).toEqual(['inpatient_drg_recommendation', 'inpatient_drg_verification'])
  await page.goto('about:blank')
}
