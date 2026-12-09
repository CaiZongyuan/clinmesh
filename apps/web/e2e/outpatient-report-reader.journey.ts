import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { billingCaseSchema, paymentPreviewResponseSchema, paymentResponseSchema } from '@clinmesh/contracts/his'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import { expect } from './fixtures.ts'
import { issueDoctorImagingOrPathologyRequest, issueDoctorLaboratoryRequest, openDoctorFirstVisit, readDoctorBillingCase, type startInvestigationBillingServer } from './investigation-billing.fixture.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

type ReportApp = Awaited<ReturnType<typeof startInvestigationBillingServer>>
const laboratoryItems = [
  { query: '白细胞', name: '合成白细胞计数', code: '0100101A' },
  { query: '血红蛋白', name: '合成血红蛋白', code: '0100501A' },
  { query: '血常规', name: '合成血常规（白细胞计数与血红蛋白联合检查）', code: 'CN-LAB-CBC', priceYuan: '25.00' },
]

async function signIn(page: Page, app: ReportApp, role: string) {
  expect((await page.request.post(app.origin + '/api/auth/sign-in/email', {
    headers: { origin: app.origin }, data: { email: `${role}@demo.clinmesh.local`, password: app.password },
  })).status()).toBe(200)
}

/** 真实医生开三申请，收费员公开缴清原费用，再由原outbox签发报告；不提前写已阅。 */
export async function prepareOutpatientReportReader(
  page: Page,
  app: ReportApp,
  options: { mixed?: boolean; openInvestigationsTab?: boolean } = {},
) {
  await openDoctorFirstVisit(page, app)
  const items: Array<{ name: string; requestId: string; kind: 'laboratory' | 'imaging' | 'pathology' }> = []
  for (const item of options.mixed ? laboratoryItems.slice(0, 1) : laboratoryItems) items.push({ name: item.name, kind: 'laboratory', requestId: await issueDoctorLaboratoryRequest(page, item) })
  if (options.mixed) {
    for (const kind of ['imaging', 'pathology'] as const) items.push({ kind, name: kind === 'imaging' ? '胸片' : '乳腺切片病理会诊', requestId: await issueDoctorImagingOrPathologyRequest(page, kind) })
  }
  const issued = await readDoctorBillingCase(page, app)
  expect(issued.laboratoryRequests?.requests.every(request => request.status === 'issued' && request.report === undefined)).toBe(true)
  // 离开当前诊室页再由后台推进收费与出报告，避免后台轮询提前展示并自动已阅最后开立的申请。
  await page.goto('about:blank')
  await signIn(page, app, 'cashier')
  const billResponse = await page.request.get(`${app.origin}/api/his/v1/billing/cases/${app.caseId}`)
  expect(billResponse.status()).toBe(200)
  const bill = billingCaseSchema.parse(await billResponse.json())
  for (const item of items) {
    const charge = bill.charges.find(charge => charge.requestId === item.requestId)
    if (!charge) throw new Error(`Missing original charge for ${item.name}`)
    const expectedVersions = { [`ChargeItem/${charge.chargeItemId}`]: String(charge.chargeVersion) }
    const headers = { origin: app.origin, 'idempotency-key': randomUUID() }
    const previewResponse = await page.request.post(`${app.origin}/api/his/v1/payments/actions/preview`, { headers,
      data: { expectedVersions, input: { caseId: app.caseId, category: item.kind, chargeItemId: charge.chargeItemId, simulatorRule: 'success' } } })
    expect(previewResponse.status(), await previewResponse.text()).toBe(200)
    const preview = paymentPreviewResponseSchema.parse(await previewResponse.json()).data
    const confirmed = await page.request.post(`${app.origin}/api/his/v1/payments/${preview.previewId}/actions/confirm`, {
      headers: { origin: app.origin, 'idempotency-key': randomUUID() }, data: { expectedVersions, input: { commitToken: preview.commitToken } },
    })
    expect(confirmed.status(), await confirmed.text()).toBe(200)
    expect(paymentResponseSchema.parse(await confirmed.json()).data.outcome).toBe('success')
  }
  const kinds = (options.mixed ? ['laboratory', 'imaging', 'pathology'] : ['laboratory']).flatMap(kind => ['accept', 'start', 'report'].map(action => `${kind}.${action}-request`))
  for (let index = 0; index < 20; index++) {
    if (await app.runtime.dispatcher.dispatchOnce({ kinds }) === undefined) break
    if (index === 19) throw new Error('Synthetic report generation exceeded its bounded setup')
  }
  await signIn(page, app, 'doctor')
  const before = await readDoctorBillingCase(page, app)
  expect(before.laboratoryRequests?.requests).toHaveLength(options.mixed ? 1 : 3)
  const reports = []
  for (const item of items) {
    const request = (item.kind === 'laboratory' ? before.laboratoryRequests : item.kind === 'imaging' ? before.imagingRequests : before.pathologyRequests)?.requests.find(request => request.id === item.requestId)
    expect(request, JSON.stringify(request?.generationError)).toMatchObject({ status: 'reported', billing: { status: 'paid', remainingFen: 0 } })
    if (!request?.report) throw new Error(`Missing signed report for ${item.name}`)
    expect(request.report.acknowledgement).toBeUndefined()
    const report = fhirResourceSchema.parse(await (await page.request.get(`${app.origin}/fhir/R5/DiagnosticReport/${request.report.diagnosticReportId}`)).json())
    reports.push({ ...item, diagnosticReportId: request.report.diagnosticReportId, version: request.report.diagnosticReportVersion,
      requestVersion: request.version, fhirVersion: report.meta?.versionId })
  }
  expect(new Set(reports.map(report => report.diagnosticReportId)).size).toBe(3)
  if (options.openInvestigationsTab !== false) {
    await openOutpatientReportReaderWorkspace(page, { app, before })
  }
  return { app, before, reports }
}

export async function openOutpatientReportReaderWorkspace(page: Page, subject: { app: ReportApp; before: Awaited<ReturnType<typeof readDoctorBillingCase>> },
  open = async () => { await page.goto(subject.app.origin + '/consultation') }) {
  await open()
  const queue = page.getByRole('button', { name: /^候诊队列 ·/ })
  if (await queue.isVisible()) await queue.click()
  await page.getByRole('tab', { name: '在诊', exact: true }).click()
  await page.getByRole('button', { name: `选择病例 ${subject.before.patient.name}`, exact: true }).click()
  await openWorkspaceTab(page, '检验检查')
}

type ReaderSubject = Awaited<ReturnType<typeof prepareOutpatientReportReader>>

/** 核验检验检查 4 个子分类 Tab（检验/放射检查/病理会诊/功能检查）的几何尺寸完全一致，且激活态白框尺寸与当前 Tab 贴合。 */
export async function verifyInvestigationCategoryTabsUniform(page: Page) {
  const tablist = page.getByRole('tablist', { name: '检查分类', exact: true })
  await expect(tablist).toBeVisible()
  const metrics = await tablist.evaluate(list => {
    const tabs = [...list.querySelectorAll<HTMLElement>('[role="tab"]')].map(tab => {
      const rect = tab.getBoundingClientRect()
      return {
        height: rect.height,
        label: tab.getAttribute('aria-label') ?? tab.textContent?.trim() ?? '',
        selected: tab.getAttribute('aria-selected') === 'true',
        width: rect.width,
      }
    })
    const indicator = list.querySelector<HTMLElement>('[data-slot="tabs-indicator"], [class*="bg-card"]')
    const indicatorRect = indicator?.getBoundingClientRect()
    return {
      indicator: indicatorRect ? { height: indicatorRect.height, width: indicatorRect.width } : null,
      tabs,
    }
  })
  expect(metrics.tabs).toHaveLength(4)
  const [first, ...rest] = metrics.tabs
  for (const tab of rest) {
    expect(Math.abs(tab.width - first!.width)).toBeLessThanOrEqual(2)
    expect(Math.abs(tab.height - first!.height)).toBeLessThanOrEqual(2)
  }
  const activeTab = metrics.tabs.find(tab => tab.selected)!
  expect(activeTab).toBeDefined()
  if (metrics.indicator !== null) {
    expect(Math.abs(metrics.indicator.width - activeTab.width)).toBeLessThanOrEqual(2)
    expect(Math.abs(metrics.indicator.height - activeTab.height)).toBeLessThanOrEqual(2)
  }
}

/** 切入各检验申请后直接展示全文并自动完成真实已阅写入，无需连续阅读弹窗或手动勾选确认。 */
export async function runOutpatientViewOnReadJourney(page: Page, subject: ReaderSubject) {
  await expect(page.getByRole('button', { name: '连续阅读报告' })).toHaveCount(0)
  await verifyInvestigationCategoryTabsUniform(page)

  // 进入检验页默认展示第 1 份报告，仅该份自动标记已阅，其余 2 份在未切过去查看前仍为待阅
  const labPanel = page.getByRole('tabpanel', { name: /^检验 / })
  await expect(labPanel.getByRole('region', { name: '申请详情', exact: true }).getByRole('table')).toBeVisible()
  await expect.poll(async () => (
    (await readDoctorBillingCase(page, subject.app)).laboratoryRequests?.requests.filter(item => item.status === 'acknowledged').length
  )).toBe(1)

  // 逐个切过去查看第 2、第 3 份报告，切换即自动完成已阅
  for (const report of subject.reports.slice(1)) {
    const requestBtn = labPanel.getByRole('region', { name: '申请列表', exact: true }).getByRole('button', { name: new RegExp(`^${report.name}`) })
    await requestBtn.click()
    await expect(labPanel.getByRole('region', { name: '申请详情', exact: true }).getByRole('heading', { name: `${report.name} · 检验报告`, exact: true })).toBeVisible()
    await expect(requestBtn).toContainText('医生已阅')
  }

  await expect(labPanel.getByText('共 3 份申请 · 0 份待阅', { exact: true })).toBeVisible()
  const after = await readDoctorBillingCase(page, subject.app)
  const requests = after.laboratoryRequests!.requests
  expect(requests).toHaveLength(3)
  expect(new Set(requests.map(item => item.report?.acknowledgement?.id)).size).toBe(3)
  expect(after.diagnosis).toEqual(subject.before.diagnosis)
  expect(after.presentation).toEqual(subject.before.presentation)
  for (const report of subject.reports) {
    const request = requests.find(item => item.id === report.requestId)!
    const original = subject.before.laboratoryRequests!.requests.find(item => item.id === report.requestId)!
    expect(request).toMatchObject({
      billing: original.billing,
      report: { diagnosticReportId: report.diagnosticReportId, diagnosticReportVersion: report.version, status: 'final' },
      serviceRequestVersion: original.serviceRequestVersion,
      status: 'acknowledged',
      taskVersion: original.taskVersion,
      version: report.requestVersion + 1,
    })
    expect(request.report?.acknowledgement?.id).toBeTruthy()
    const response = await page.request.get(`${subject.app.origin}/fhir/R5/DiagnosticReport/${report.diagnosticReportId}`)
    expect(response.status()).toBe(200)
    expect(fhirResourceSchema.parse(await response.json()).meta?.versionId).toBe(report.fhirVersion)
  }
}
