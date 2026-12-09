import { test } from './fixtures.ts'
import { startInvestigationBillingServer } from './investigation-billing.fixture.ts'
import { prepareInpatientReportReader, runInpatientViewOnReadJourney } from './inpatient-report-reader.journey.ts'

test('住院医生切入检查检验页查看三份真实签发报告即自动完成已阅，无连续阅读弹窗且保留正文可读', async ({ page, webRoot }) => {
  test.setTimeout(120_000)
  const app = await startInvestigationBillingServer(webRoot, true, { includeCbc: true })
  try {
    const subject = await prepareInpatientReportReader(page, app, { openStage: false })
    await runInpatientViewOnReadJourney(page, subject)
  } finally {
    await app.close()
  }
})
