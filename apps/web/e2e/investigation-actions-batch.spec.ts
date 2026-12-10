import { test } from './fixtures.ts'
import { startInvestigationBillingServer } from './investigation-billing.fixture.ts'
import { prepareInpatientInvestigationActions, prepareOutpatientInvestigationCancel, runInpatientInvestigationCancelJourney, runInpatientInvestigationRetryJourney, runOutpatientInvestigationCancelJourney } from './investigation-actions-batch.journey.ts'

test('门诊医生在真实检验入口的未完成清单逐项取消同次就诊两项申请', async ({ page, webRoot }) => {
  const app = await startInvestigationBillingServer(webRoot)
  try {
    const subject = await prepareOutpatientInvestigationCancel(page, app)
    await runOutpatientInvestigationCancelJourney(page, subject)
  } finally {
    await app.close()
  }
})

test('住院医生将两项明确失败的检查集中重新生成，原申请与执行费用不重复', async ({ page, webRoot }) => {
  const app = await startInvestigationBillingServer(webRoot, true, { includeCt: true })
  try {
    const patient = await prepareInpatientInvestigationActions(page, app, { retry: true })
    await runInpatientInvestigationRetryJourney(page, patient)
  } finally {
    await app.close()
  }
})

test('门诊行内取消第二项丢响应即阻止其余行，刷新按原回执恢复后逐项确认余项', async ({ page, webRoot }) => {
  const app = await startInvestigationBillingServer(webRoot, false, { includeCbc: true })
  try {
    const subject = await prepareOutpatientInvestigationCancel(page, app, 3)
    await runOutpatientInvestigationCancelJourney(page, subject, true)
  } finally {
    await app.close()
  }
})

test('住院医生从真实检查检验入口集中核对并取消两项待送检申请', async ({ page, webRoot }) => {
  const app = await startInvestigationBillingServer(webRoot)
  try {
    const patient = await prepareInpatientInvestigationActions(page, app)
    await runInpatientInvestigationCancelJourney(page, patient)
  } finally {
    await app.close()
  }
})
