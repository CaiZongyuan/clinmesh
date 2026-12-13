import { signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { expect, openDsapScenario, selectDsapPatient, test } from './dsap.fixture.ts'

test.describe.configure({ timeout: 180_000 })

test('W4-9a 门诊医生签批照护计划并推进虚拟时间后，在 CarePlanPanel 可见生成的 pending-contact 随访工作项摘要', async ({ page, dsapApp }) => {
  const visit = dsapApp.scenarios.cases.epigastricDiabetesRuleOut
  const { runtime } = dsapApp
  await openDsapScenario(page, dsapApp, visit)
  await selectDsapPatient(page, visit)

  const patient = page.getByRole('region', { name: '当前患者', exact: true })
  await patient.locator('summary').filter({ hasText: /^更多$/ }).click()
  const openPlans = patient.getByRole('button', { name: '照护计划', exact: true })
  await openPlans.click()

  const panel = page.getByRole('dialog', { name: '照护计划', exact: true })
  const protocolGroup = panel.getByRole('group', { name: /冠心病出院与门诊二级预防/ })
  const adoptBtn = protocolGroup.getByRole('button', { name: '确认采用', exact: true })
  await expect(adoptBtn).toBeVisible()
  await adoptBtn.click()
  const add = protocolGroup.getByRole('button', { name: '加入计划', exact: true })
  await expect(add).toBeVisible()
  await add.click()
  await expect(add).toBeDisabled()
  await panel.getByLabel('个体目标（每行一项）').fill('合成随访血脂目标')
  const previewRespPromise = page.waitForResponse(response => response.url().endsWith('/clinical-changesets/actions/preview-sign'))
  await panel.getByRole('button', { name: '保存并预演' }).click()
  const previewResp = await previewRespPromise
  const previewText = await previewResp.text()
  expect(previewResp.status(), previewText).toBe(200)
  expect(JSON.parse(previewText), previewText).toMatchObject({ canSign: true, groups: [{ groupKind: 'longitudinal-action' }] })
  await expect(panel.getByText('预演通过 · 1 份计划将同时生效')).toBeVisible()

  const sign = panel.getByRole('button', { name: '本人签批照护计划' })
  const signed = page.waitForResponse(response => response.url().endsWith('/clinical-changesets/actions/sign'))
  await sign.click()
  const receipt = signClinicalChangesetResponseSchema.parse(await (await signed).json())
  expect(receipt.data.outcome).toBe('committed')
  await expect(panel.getByText('计划已生效')).toBeVisible()

  // 关闭弹窗后推进业务时钟跨过 T+7（offsetDays: 7），等待到期扫描器生成 pending-contact 工作项
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()

  const scope = runtime.database.driver.prepare(
    "SELECT workspace_id AS workspaceId, epoch, scenario_run_id AS scenarioRunId FROM scenario_run WHERE status = 'active' ORDER BY started_at DESC LIMIT 1",
  ).get() as { workspaceId: string; epoch: string; scenarioRunId: string }
  const nowMs = Date.parse(runtime.workflow.businessClock.now(scope))
  runtime.workflow.businessClock.advanceTo(scope, new Date(nowMs + 8 * 86_400_000).toISOString())
  await runtime.workflow.businessClock.waitForDueWork(scope)

  await openPlans.click()
  const reopened = page.getByRole('dialog', { name: '照护计划', exact: true })
  const summarySection = reopened.getByRole('region', { name: '随访工作项摘要' })
  await expect(summarySection).toBeVisible()
  await expect(summarySection.getByText(/计划生效后第 7 天|t-plus-7/)).toBeVisible()
  await expect(summarySection.getByText(/待联系/)).toBeVisible()
  await expect(summarySection.getByText(/常规/)).toBeVisible()
  await expect(summarySection.locator('time').first()).toBeVisible()
})
