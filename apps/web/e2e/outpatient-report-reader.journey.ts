import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations-runtime'
import { billingCaseSchema, paymentPreviewResponseSchema, paymentResponseSchema } from '@clinmesh/contracts/his'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import { imagingStudyViewSchema } from '@clinmesh/contracts/imaging'
import { expect } from './fixtures.ts'
import { issueDoctorImagingOrPathologyRequest, issueDoctorLaboratoryRequest, openDoctorFirstVisit, readDoctorBillingCase, type startInvestigationBillingServer } from './investigation-billing.fixture.ts'
import { currentRoleHeader } from './request-role.ts'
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
export async function prepareOutpatientReportReader(page: Page, app: ReportApp, options: { mixed?: boolean } = {}) {
  await openDoctorFirstVisit(page, app)
  const items: Array<{ name: string; requestId: string; kind: 'laboratory' | 'imaging' | 'pathology' }> = []
  for (const item of options.mixed ? laboratoryItems.slice(0, 1) : laboratoryItems) items.push({ name: item.name, kind: 'laboratory', requestId: await issueDoctorLaboratoryRequest(page, item) })
  if (options.mixed) {
    for (const kind of ['imaging', 'pathology'] as const) items.push({ kind, name: kind === 'imaging' ? '胸片' : '乳腺切片病理会诊', requestId: await issueDoctorImagingOrPathologyRequest(page, kind) })
  }
  const issued = await readDoctorBillingCase(page, app)
  expect(issued.laboratoryRequests?.requests.every(request => request.status === 'issued' && request.report === undefined)).toBe(true)
  await payForReports(page, app, items)
  const kinds = (options.mixed ? ['laboratory', 'imaging', 'pathology'] : ['laboratory']).flatMap(kind => ['accept', 'start', 'report'].map(action => `${kind}.${action}-request`))
  for (let index = 0; index < 20; index++) {
    if (await app.runtime.dispatcher.dispatchOnce({ kinds }) === undefined) break
    if (index === 19) throw new Error('Synthetic report generation exceeded its bounded setup')
  }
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
  await openOutpatientReportReaderWorkspace(page, { app, before }, async () => { await page.reload() })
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

export async function makeNextOutpatientStudyUnavailable(page: Page) {
  await page.route(/\/imaging-studies\/[^/]+$/, async route => {
    const response = await route.fetch({ url: route.request().url().replace('/clinmesh-api/', '/api/') })
    const study = imagingStudyViewSchema.parse(await response.json())
    await route.fulfill({ json: { ...study, available: false, series: [] } })
  }, { times: 1 })
}

/** 门诊 SameVisitReader：逐份打开记录同次查看，第二份写入响应丢失后刷新凭原回执恢复且不重复写入，不改写诊断/摘要/报告版本。 */
export async function runOutpatientReportReaderJourney(page: Page, subject: ReaderSubject, step = async (_caption: string) => {}) {
  const viewAttempts: Array<{ reportId: string; version: string; key: string }> = []
  await page.route(/\/(?:api|clinmesh-api)\/his\/v1\/encounters\/[^/]+\/reports\/actions\/view$/, async route => {
    const request = route.request()
    const body = request.postDataJSON() as { input: { reportId: string; version: string } }
    const matched = subject.reports.find(item => item.diagnosticReportId === body.input.reportId)
    if (!matched) throw new Error(`Unexpected report view: ${body.input.reportId}`)
    expect(body.input.version).toBe(matched.version)
    viewAttempts.push({ reportId: body.input.reportId, version: body.input.version, key: request.headers()['idempotency-key']! })
    const response = await route.fetch({ url: request.url().replace('/clinmesh-api/', '/api/') })
    expect(response.status()).toBe(200)
    if (viewAttempts.length === 2) await route.abort('failed')
    else await route.fulfill({ response })
  })
  try {
    const trigger = page.getByRole('button', { name: /^(连续阅读报告|查看报告)/ })
    const reader = page.getByRole('dialog', { name: '本次报告全文', exact: true })
    await trigger.click()
    await expect(reader).toBeVisible()
    await expect(reader.getByRole('button', { name: /^打开报告：/ })).toHaveCount(3)
    await step('进入同一报告窗口并从第一份待阅报告开始')

    // 第一份报告正常提交并记录查看
    await expect.poll(() => viewAttempts.length).toBe(1)
    const firstReport = subject.reports.find(item => item.diagnosticReportId === viewAttempts[0]!.reportId)!
    await expect(reader.getByRole('button', { name: `打开报告：${firstReport.name}`, exact: true })).toContainText('已查看 · 未复核')

    // 第二份报告已提交但响应丢失：显示原回执恢复入口，暂停后续写入
    const secondReport = subject.reports.find(item => item.diagnosticReportId !== firstReport.diagnosticReportId)!
    const secondButton = reader.getByRole('button', { name: `打开报告：${secondReport.name}`, exact: true })
    await secondButton.click()
    const full = reader.getByRole('article', { name: '当前报告全文', exact: true })
    await expect(full.getByRole('table')).toBeVisible()
    await expect(full.getByText(secondReport.name, { exact: true }).first()).toBeVisible()
    await expect(reader.getByRole('button', { name: '恢复原查看记录', exact: true })).toBeEnabled()
    expect(viewAttempts).toHaveLength(2)
    expect(viewAttempts[1]!.reportId).toBe(secondReport.diagnosticReportId)
    expect((await readDoctorBillingCase(page, subject.app)).sameVisitReportViews).toHaveLength(2)
    await step('第一份成功，第二份已提交但响应丢失；等待凭原回执恢复')

    // 未恢复原回执前打开第三份报告不得发起新的写入
    const thirdReport = subject.reports.find(item => !viewAttempts.some(attempt => attempt.reportId === item.diagnosticReportId))!
    const thirdButton = reader.getByRole('button', { name: `打开报告：${thirdReport.name}`, exact: true })
    await thirdButton.click()
    await expect(full.getByText(thirdReport.name, { exact: true }).first()).toBeVisible()
    await expect(thirdButton).toContainText('未查看')
    expect(viewAttempts).toHaveLength(2)

    // 刷新页面后重新进入阅读窗口，凭原 idempotencyKey 查询回执恢复，不重复写入
    await page.reload()
    await openOutpatientReportReaderWorkspace(page, subject, async () => {})
    await trigger.click()
    await expect(reader).toBeVisible()
    const recoverButton = reader.getByRole('button', { name: '恢复原查看记录', exact: true })
    await expect(recoverButton).toBeEnabled()
    const recoveryRequest = page.waitForRequest(request => request.url().includes('/command-receipts?'))
    await recoverButton.click()
    const lookup = new URL((await recoveryRequest).url())
    expect(lookup.searchParams.get('operationId')).toBe('same-visit-report.view')
    expect(lookup.searchParams.get('idempotencyKey')).toBe(viewAttempts[1]!.key)
    await expect(recoverButton).toHaveCount(0)
    await expect(reader.getByRole('button', { name: `打开报告：${secondReport.name}`, exact: true })).toContainText('已查看 · 未复核')
    expect(viewAttempts).toHaveLength(2)
    const receiptResponse = await page.request.get(`${subject.app.origin}/api/his/v1/command-receipts?${lookup.searchParams}`, {
      headers: await currentRoleHeader(page, subject.app.origin),
    })
    expect(receiptResponse.status()).toBe(200)
    expect(commandReceiptLookupSchema.parse(await receiptResponse.json()).status).toBe('completed')
    await expect(reader.getByRole('button', { name: `打开报告：${thirdReport.name}`, exact: true })).toContainText('未查看')
    await step('刷新后只查询原回执，前两份不会重复写入；余下一份仍须打开记录查看')

    // 打开余下第三份报告，仅发一次新写入且使用独立幂等键
    await reader.getByRole('button', { name: `打开报告：${thirdReport.name}`, exact: true }).click()
    await expect(full.getByRole('table')).toBeVisible()
    await expect(full.getByText(thirdReport.name, { exact: true }).first()).toBeVisible()
    await expect(reader.getByRole('button', { name: `打开报告：${thirdReport.name}`, exact: true })).toContainText('已查看 · 未复核')
    await reader.getByRole('button', { name: '关闭阅读窗口', exact: true }).click()
    await expect(reader).toBeHidden()
    expect(viewAttempts).toHaveLength(3)
    expect(new Set(viewAttempts.map(item => item.reportId))).toEqual(new Set(subject.reports.map(item => item.diagnosticReportId)))
    expect(new Set(viewAttempts.map(item => item.key)).size).toBe(3)

    await page.reload()
    await openOutpatientReportReaderWorkspace(page, subject, async () => {})
    await trigger.click()
    await expect(reader).toBeVisible()
    for (const report of subject.reports) {
      await expect(reader.getByRole('button', { name: `打开报告：${report.name}`, exact: true })).toContainText('已查看 · 未复核')
    }
    await reader.getByRole('button', { name: '关闭阅读窗口', exact: true }).click()

    const after = await readDoctorBillingCase(page, subject.app)
    const requests = after.laboratoryRequests!.requests
    expect(requests).toHaveLength(3)
    expect(new Set(after.sameVisitReportViews?.map(view => view.reportId))).toEqual(new Set(subject.reports.map(item => item.diagnosticReportId)))
    expect(after.diagnosis).toEqual(subject.before.diagnosis)
    expect(after.presentation).toEqual(subject.before.presentation)
    for (const report of subject.reports) {
      const request = requests.find(item => item.id === report.requestId)!
      const original = subject.before.laboratoryRequests!.requests.find(item => item.id === report.requestId)!
      expect(request).toMatchObject({
        status: 'reported',
        version: report.requestVersion,
        serviceRequestVersion: original.serviceRequestVersion,
        taskVersion: original.taskVersion,
        billing: original.billing,
        report: { diagnosticReportId: report.diagnosticReportId, diagnosticReportVersion: report.version, status: 'final' },
      })
      const response = await page.request.get(`${subject.app.origin}/fhir/R5/DiagnosticReport/${report.diagnosticReportId}`)
      expect(response.status()).toBe(200)
      expect(fhirResourceSchema.parse(await response.json()).meta?.versionId).toBe(report.fhirVersion)
    }
    await step('三份报告逐项查看与丢响应回执恢复完成；刷新保留查看记录且没有改写收费、诊断、摘要或报告版本')
    return { posts: viewAttempts.length, independentKeys: viewAttempts.map(item => item.key), reportIds: subject.reports.map(item => item.diagnosticReportId) }
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' })
  }
}

export async function payForReports(page: Page, app: ReportApp,
  items: Array<{ name: string; requestId: string; kind: 'laboratory' | 'imaging' | 'pathology' }>) {
  await signIn(page, app, 'cashier')
  const cashierRoleHeader = await currentRoleHeader(page, app.origin)
  const billResponse = await page.request.get(`${app.origin}/api/his/v1/billing/cases/${app.caseId}`)
  expect(billResponse.status()).toBe(200)
  const bill = billingCaseSchema.parse(await billResponse.json())
  for (const item of items) {
    const charge = bill.charges.find(charge => charge.requestId === item.requestId)
    if (!charge) throw new Error(`Missing original charge for ${item.name}`)
    const expectedVersions = { [`ChargeItem/${charge.chargeItemId}`]: String(charge.chargeVersion) }
    const headers = { origin: app.origin, 'idempotency-key': randomUUID(), ...cashierRoleHeader }
    const previewResponse = await page.request.post(`${app.origin}/api/his/v1/payments/actions/preview`, { headers,
      data: { expectedVersions, input: { caseId: app.caseId, category: item.kind, chargeItemId: charge.chargeItemId, simulatorRule: 'success' } } })
    expect(previewResponse.status(), await previewResponse.text()).toBe(200)
    const preview = paymentPreviewResponseSchema.parse(await previewResponse.json()).data
    const confirmed = await page.request.post(`${app.origin}/api/his/v1/payments/${preview.previewId}/actions/confirm`, {
      headers: { origin: app.origin, 'idempotency-key': randomUUID(), ...cashierRoleHeader }, data: { expectedVersions, input: { commitToken: preview.commitToken } },
    })
    expect(confirmed.status(), await confirmed.text()).toBe(200)
    expect(paymentResponseSchema.parse(await confirmed.json()).data.outcome).toBe('success')
  }
  await signIn(page, app, 'doctor')
}
