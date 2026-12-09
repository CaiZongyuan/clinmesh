import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import { sessionContextSchema } from '@clinmesh/contracts/his'
import { inpatientChargesSchema, inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import { inpatientInvestigationCatalogSchema, inpatientInvestigationResponseSchema, inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import { expect } from './fixtures.ts'
import { prepareInpatientInvestigationActions } from './investigation-actions-batch.journey.ts'
import type { startInvestigationBillingServer } from './investigation-billing.fixture.ts'
import { selectInpatientStage } from './inpatient-ui.ts'

type ReportApp = Awaited<ReturnType<typeof startInvestigationBillingServer>>
async function signIn(page: Page, app: ReportApp, role: string) {
  expect((await page.request.post(`${app.origin}/api/auth/sign-in/email`, { headers: { origin: app.origin },
    data: { email: `${role}@demo.clinmesh.local`, password: app.password } })).status()).toBe(200)
}
function post(page: Page, app: ReportApp, path: string, input: unknown) {
  return page.request.post(app.origin + path, { headers: { origin: app.origin, 'idempotency-key': randomUUID() }, data: { input } })
}

/** 公开岗位开三份独立申请、护士送检、原dispatcher签发；不提前确认已阅。 */
export async function prepareInpatientReportReader(page: Page, app: ReportApp, options: { openStage?: boolean } = {}) {
  const subject = await prepareInpatientInvestigationActions(page, app)
  const catalogResponse = await page.request.get(app.origin + '/api/his/v1/inpatient/investigation-catalog')
  expect(catalogResponse.status()).toBe(200)
  const catalog = inpatientInvestigationCatalogSchema.parse(await catalogResponse.json())
  const cbc = catalog.items.find(item => item.kind === 'laboratory' && item.display === '合成血常规（白细胞计数与血红蛋白联合检查）')
  if (!cbc) throw new Error('Missing the synthetic CBC catalog item')
  expect(cbc.available).toBe(true)
  const clinicalResponse = await page.request.get(app.origin + subject.path + '/clinical')
  expect(clinicalResponse.status()).toBe(200)
  const clinical = inpatientFullClinicalSchema.parse(await clinicalResponse.json())
  const issued = await post(page, app, subject.path + '/investigations/issue', { encounterVersion: clinical.encounterVersion,
    catalogVersion: cbc.version, selection: { kind: 'laboratory', catalogItemId: cbc.id, indicationCode: cbc.indicationCodes[0] } })
  expect(issued.status(), await issued.text()).toBe(200)
  const requests = inpatientInvestigationResponseSchema.parse(await issued.json()).data.laboratoryRequests
  expect(requests).toHaveLength(3)
  expect(requests.every(request => request.status === 'issued' && request.report === undefined)).toBe(true)
  await signIn(page, app, 'ward-nurse')
  for (const request of requests) {
    const response = await post(page, app, subject.path + '/investigations/send', { requestId: request.id, expectedRequestVersion: request.version,
      serviceRequestVersion: request.serviceRequestVersion, taskVersion: request.taskVersion })
    expect(response.status(), await response.text()).toBe(200)
    inpatientInvestigationResponseSchema.parse(await response.json())
  }
  const kinds = ['laboratory.accept-request', 'laboratory.start-request', 'laboratory.report-request']
  for (let count = 0; count < 20; count++) {
    if (await app.runtime.dispatcher.dispatchOnce({ kinds }) === undefined) break
    if (count === 19) throw new Error('Synthetic report generation exceeded its bounded setup')
  }
  await signIn(page, app, 'inpatient-doctor')
  const beforeResponse = await page.request.get(app.origin + subject.path + '/investigations')
  expect(beforeResponse.status()).toBe(200)
  const before = inpatientInvestigationsSchema.parse(await beforeResponse.json())
  expect(before.sent).toHaveLength(3)
  const reports = []
  for (const request of before.laboratoryRequests) {
    expect(request, JSON.stringify(request.generationError)).toMatchObject({ status: 'reported' })
    if (!request.report) throw new Error('Missing an original signed laboratory report')
    expect(request.report.acknowledgement).toBeUndefined()
    const response = await page.request.get(`${app.origin}/fhir/R5/DiagnosticReport/${request.report.diagnosticReportId}`)
    expect(response.status()).toBe(200)
    const report = fhirResourceSchema.parse(await response.json())
    reports.push({ name: request.laboratoryService?.nameZh ?? request.referenceConcept?.display ?? request.catalogItemId, requestId: request.id,
      diagnosticReportId: request.report.diagnosticReportId, reportVersion: request.report.diagnosticReportVersion, requestVersion: request.version,
      serviceRequestVersion: request.serviceRequestVersion, taskVersion: request.taskVersion, fhirVersion: report.meta?.versionId })
  }
  expect(new Set(reports.map(report => report.diagnosticReportId)).size).toBe(3)
  await signIn(page, app, 'cashier')
  const chargesResponse = await page.request.get(app.origin + subject.path + '/charges')
  expect(chargesResponse.status()).toBe(200)
  const charges = inpatientChargesSchema.parse(await chargesResponse.json()).charges
  expect(charges).toHaveLength(3)
  expect(charges.reduce((sum, charge) => sum + charge.amountFen, 0)).toBe(4100)
  await signIn(page, app, 'inpatient-doctor')
  const context = sessionContextSchema.parse(await (await page.request.get(app.origin + '/api/auth/context')).json())
  const clinicalBefore = inpatientFullClinicalSchema.parse(await (await page.request.get(app.origin + subject.path + '/clinical')).json())
  const result = { ...subject, before, reports, charges, context, clinicalBefore }
  if (options.openStage !== false) {
    await openInpatientReportReaderWorkspace(page, result)
  }
  return result
}

export async function openInpatientReportReaderWorkspace(page: Page, subject: { app: ReportApp; admission: { patientName: string } },
  open = async () => { await page.goto(subject.app.origin + '/inpatient') }) {
  await open()
  await page.getByRole('button', { name: `查看${subject.admission.patientName}`, exact: true }).click()
  await selectInpatientStage(page, '检查检验')
}

type ReaderSubject = Awaited<ReturnType<typeof prepareInpatientReportReader>>

/** 切入住院检查检验阶段后三份报告直接展示并自动完成真实已阅确认，无连续阅读弹窗。 */
export async function runInpatientViewOnReadJourney(page: Page, subject: ReaderSubject) {
  await page.goto(subject.app.origin + '/inpatient')
  await page.getByRole('button', { name: `查看${subject.admission.patientName}`, exact: true }).click()

  // 未切至「检查检验」阶段前，三份报告均保持未阅
  const beforeStage = inpatientInvestigationsSchema.parse(
    await (await page.request.get(subject.app.origin + subject.path + '/investigations')).json(),
  )
  expect(beforeStage.laboratoryRequests.every(item => item.status === 'reported')).toBe(true)

  const ackStatuses: number[] = []
  const onResponse = (response: import('@playwright/test').Response) => {
    if (response.url().endsWith('/investigations/acknowledge') && response.request().method() === 'POST') {
      ackStatuses.push(response.status())
    }
  }
  page.on('response', onResponse)
  try {
    await selectInpatientStage(page, '检查检验')
    await expect(page.getByRole('button', { name: '连续阅读住院报告' })).toHaveCount(0)
    await expect.poll(() => ackStatuses.length).toBe(3)
    expect(ackStatuses).toEqual([200, 200, 200])
  } finally {
    page.off('response', onResponse)
  }

  // 自动已阅后正文仍保持可见供医生继续阅读，且服务端已落库全部 3 条独立已阅记录
  const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  for (const report of subject.reports) {
    const row = page.locator('article').filter({
      has: page.locator('.clinmesh-inpatient-item-title', { hasText: new RegExp(`^${escapeRegExp(report.name)}(检验|检查|功能检查)$`) }),
    })
    await expect(row).toContainText('报告已阅')
    await expect(row.getByRole('table')).toBeVisible()
  }

  const after = inpatientInvestigationsSchema.parse(
    await (await page.request.get(subject.app.origin + subject.path + '/investigations')).json(),
  )
  expect(after.laboratoryRequests).toHaveLength(3)
  expect(new Set(after.laboratoryRequests.map(item => item.report?.acknowledgement?.id)).size).toBe(3)
  for (const report of subject.reports) {
    const current = after.laboratoryRequests.find(item => item.id === report.requestId)!
    expect(current).toMatchObject({
      report: {
        acknowledgement: { acknowledgedBy: subject.context.actor.practitionerId },
        diagnosticReportId: report.diagnosticReportId,
        diagnosticReportVersion: report.reportVersion,
      },
      serviceRequestVersion: report.serviceRequestVersion,
      status: 'acknowledged',
      taskVersion: report.taskVersion,
      version: report.requestVersion + 1,
    })
    const fhir = fhirResourceSchema.parse(
      await (await page.request.get(`${subject.app.origin}/fhir/R5/DiagnosticReport/${report.diagnosticReportId}`)).json(),
    )
    expect(fhir.meta?.versionId).toBe(report.fhirVersion)
  }
}
