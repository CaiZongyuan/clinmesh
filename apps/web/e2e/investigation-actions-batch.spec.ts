import { expect, test } from './fixtures.ts'
import { selectInpatientStage } from './inpatient-ui.ts'
import { startInvestigationBillingServer } from './investigation-billing.fixture.ts'
import { prepareInpatientInvestigationActions, openInpatientInvestigationSelection, prepareOutpatientInvestigationCancel, runInpatientInvestigationCancelJourney, runInpatientInvestigationRetryJourney, runOutpatientInvestigationCancelJourney } from './investigation-actions-batch.journey.ts'

test('住院检查从两项到一项和零项按资格显示更多入口，选中后才出现操作条且单项由人确认', async ({ page, webRoot }) => {
  const app = await startInvestigationBillingServer(webRoot)
  try {
    const subject = await prepareInpatientInvestigationActions(page, app)
    await page.goto(app.origin + '/inpatient')
    await page.getByRole('button', { name: `查看${subject.admission.patientName}`, exact: true }).click()
    await selectInpatientStage(page, '检查检验')
    const batch = page.getByRole('region', { name: '检查申请', exact: true })
    const actions = batch.getByRole('region', { name: '集中取消申请操作', exact: true })
    await expect(batch.getByRole('button', { name: '取消申请', exact: true })).toHaveCount(2)
    await expect(batch.getByRole('checkbox')).toHaveCount(0); await expect(actions).toHaveCount(0)
    await openInpatientInvestigationSelection(page, 'cancel')
    await expect(actions).toHaveCount(0)
    await batch.getByRole('checkbox').first().check(); await expect(actions).toContainText('已选 1 项')
    await batch.getByRole('button', { name: '退出多选', exact: true }).click(); await expect(actions).toHaveCount(0)
    for (const remaining of [1, 0]) {
      await batch.getByRole('button', { name: '取消申请', exact: true }).first().click()
      const confirmation = page.getByRole('dialog', { name: '集中取消检查申请', exact: true })
      await expect(confirmation.getByRole('article')).toHaveCount(1)
      await confirmation.getByRole('button', { name: '确认取消申请', exact: true }).click()
      await expect(batch.getByRole('button', { name: '取消申请', exact: true })).toHaveCount(remaining)
      await expect(batch.getByRole('button', { name: '更多', exact: true })).toHaveCount(0)
      await expect(actions).toHaveCount(0)
    }
  } finally { await app.close() }
})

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
