import { test, expect } from './fixtures.ts'
import { startInvestigationBillingServer } from './investigation-billing.fixture.ts'
import { makeNextOutpatientStudyUnavailable, prepareOutpatientReportReader, runOutpatientReportReaderJourney } from './outpatient-report-reader.journey.ts'

test('门诊医生从真实三份签发报告进入同一连续阅读窗口，从第一份开始并仅记录已打开报告的查看', async ({ page, webRoot }) => {
  const app = await startInvestigationBillingServer(webRoot, true, { includeCbc: true })
  try {
    const subject = await prepareOutpatientReportReader(page, app)
    await page.getByRole('button', { name: /^连续阅读报告/ }).click()
    const dialog = page.getByRole('dialog', { name: '本次报告全文', exact: true })
    await expect(dialog).toBeVisible()
    const reportButtons = dialog.getByRole('button', { name: /^打开报告：/ })
    await expect(reportButtons).toHaveCount(3)
    // 从排序后的第一份开始阅读并记录查看，其余未打开的两份保持「未查看」。
    await expect(dialog.getByRole('article', { name: '当前报告全文', exact: true })).toBeVisible()
    await expect(reportButtons.filter({ hasText: '已查看 · 未复核' })).toHaveCount(1)
    await expect(reportButtons.filter({ hasText: '未查看' })).toHaveCount(2)
    expect(subject.reports).toHaveLength(3)
  } finally { await app.close() }
})

test('真实三份报告连续阅读后逐项记录同次查看，刷新保留查看记录且不改写诊断与报告版本', async ({ page, webRoot }) => {
  test.setTimeout(120_000)
  const app = await startInvestigationBillingServer(webRoot, true, { includeCbc: true })
  const errors: string[] = [], pixels: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route(/\/blocks\/|\/tiles\//, async route => { pixels.push(new URL(route.request().url()).pathname); await route.abort('blockedbyclient') })
  try {
    const subject = await prepareOutpatientReportReader(page, app)
    await runOutpatientReportReaderJourney(page, subject)
    expect(errors).toEqual([])
    expect(pixels).toEqual([])
  } finally { await app.close() }
})

test('门诊连续阅读可重读暂不可用的影像，成功显示前不记录查看且不直接写已阅', async ({ page, webRoot }) => {
  test.setTimeout(120_000)
  const app = await startInvestigationBillingServer(webRoot, true)
  const ackWrites: string[] = []
  const viewWrites: Array<{ reportId: string; version: string }> = []
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/actions/acknowledge')) ackWrites.push(request.url())
    if (request.method() === 'POST' && request.url().endsWith('/reports/actions/view')) {
      const body = request.postDataJSON() as { input?: { reportId: string; version: string } }
      if (body.input) viewWrites.push(body.input)
    }
  })
  try {
    const subject = await prepareOutpatientReportReader(page, app, { mixed: true })
    const report = subject.reports.find(item => item.kind === 'imaging')!
    await makeNextOutpatientStudyUnavailable(page)
    await page.getByRole('button', { name: /^连续阅读报告/ }).click()
    const dialog = page.getByRole('dialog', { name: '本次报告全文', exact: true })
    const imagingButton = dialog.getByRole('button', { name: `打开报告：${report.name}`, exact: true })
    await imagingButton.click()
    await expect(dialog.getByRole('button', { name: '重新读取影像或切片', exact: true })).toBeVisible()
    await expect(imagingButton).toContainText('未查看')
    expect(viewWrites.some(item => item.reportId === report.diagnosticReportId)).toBe(false)
    await dialog.getByRole('button', { name: '重新读取影像或切片', exact: true }).click()
    await expect(imagingButton).toContainText('已查看 · 未复核')
    await expect.poll(() => viewWrites.some(item => item.reportId === report.diagnosticReportId && item.version === report.version)).toBe(true)
    expect(ackWrites).toEqual([])
  } finally { await app.close() }
})
