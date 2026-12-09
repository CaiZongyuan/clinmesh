import { test, expect } from './fixtures.ts'
import { startInvestigationBillingServer } from './investigation-billing.fixture.ts'
import { readDoctorBillingCase } from './investigation-billing.fixture.ts'
import {
  openOutpatientReportReaderWorkspace,
  prepareOutpatientReportReader,
  runOutpatientViewOnReadJourney,
  verifyInvestigationCategoryTabsUniform,
} from './outpatient-report-reader.journey.ts'

test('门诊检验检查 4 分类 Tab 尺寸一致且切过去查看三份报告即自动已阅（无连续阅读弹窗）', async ({ page, webRoot }) => {
  test.setTimeout(120_000)
  await page.setViewportSize({ width: 1440, height: 900 })
  const app = await startInvestigationBillingServer(webRoot, true, { includeCbc: true })
  const errors: string[] = []
  const pixels: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route(/\/blocks\/|\/tiles\//, async route => {
    pixels.push(new URL(route.request().url()).pathname)
    await route.abort('blockedbyclient')
  })
  try {
    const subject = await prepareOutpatientReportReader(page, app)
    await runOutpatientViewOnReadJourney(page, subject)
    // 展开右侧临床助手窄视口下，4 个子分类 Tab 仍保持完全等宽等高
    const expandAssistant = page.getByRole('button', { name: '展开临床助手' })
    if (await expandAssistant.isVisible()) {
      await expandAssistant.click()
      await verifyInvestigationCategoryTabsUniform(page)
    }
    expect(errors).toEqual([])
    expect(pixels).toEqual([])
  } finally {
    await app.close()
  }
})

test('门诊跨模态（检验/放射/病理）切过去查看报告即自动已阅，后端拒绝时展示重试提示不死循环', async ({ page, webRoot }) => {
  test.setTimeout(120_000)
  const app = await startInvestigationBillingServer(webRoot, true)
  try {
    const subject = await prepareOutpatientReportReader(page, app, { mixed: true, openInvestigationsTab: false })
    let imagingAckRejections = 0
    await page.route(/\/imaging-requests\/[^/]+\/reports\/[^/]+\/actions\/acknowledge$/, async route => {
      if (imagingAckRejections === 0) {
        imagingAckRejections += 1
        await route.fulfill({
          json: { error: { code: 'IMAGING_STUDY_UNAVAILABLE', message: 'The imaging study is not available for viewing' } },
          status: 409,
        })
        return
      }
      await route.continue()
    })

    await openOutpatientReportReaderWorkspace(page, subject, async () => { await page.reload() })
    await expect(page.getByRole('button', { name: '连续阅读报告' })).toHaveCount(0)

    // 1. 检验自动已阅
    await expect.poll(async () => (
      (await readDoctorBillingCase(page, app)).laboratoryRequests?.requests[0]?.status
    )).toBe('acknowledged')

    // 2. 切到放射检查：首次模拟后端拒绝 -> 显示重试按钮 -> 点击重试成功已阅
    await page.getByRole('tab', { name: /^放射检查 / }).click()
    const imagingPanel = page.getByRole('tabpanel', { name: /^放射检查 / })
    await expect(imagingPanel.getByText('报告自动已阅未完成')).toBeVisible()
    await imagingPanel.getByRole('button', { name: '重试已阅', exact: true }).click()
    await expect.poll(async () => (
      (await readDoctorBillingCase(page, app)).imagingRequests?.requests[0]?.status
    )).toBe('acknowledged')

    // 3. 切到病理会诊：自动已阅
    await page.getByRole('tab', { name: /^病理会诊 / }).click()
    await expect.poll(async () => (
      (await readDoctorBillingCase(page, app)).pathologyRequests?.requests[0]?.status
    )).toBe('acknowledged')
  } finally {
    await app.close()
  }
})
