import { signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { expect, openDsapScenario, selectDsapPatient, test } from './dsap.fixture.ts'

test.describe.configure({ timeout: 180_000 })

test('W4-24a 随访护士在 /care-operations 完成认领、联系交付、升级与结案，且门诊医生可跨工作区只读查看并返回接诊台', async ({ page, dsapApp }) => {
  const visit = dsapApp.scenarios.cases.epigastricDiabetesRuleOut
  const { origin, password, runtime } = dsapApp

  // 1. 门诊医生激活照护计划（加入科室单元池）并推进虚拟时钟跨过 T+7 生成待联系工作项
  await openDsapScenario(page, dsapApp, visit)
  await selectDsapPatient(page, visit)

  const patient = page.getByRole('region', { name: '当前患者', exact: true })
  await patient.locator('summary').filter({ hasText: /^更多$/ }).click()
  await patient.getByRole('button', { name: '照护计划', exact: true }).click()

  const panel = page.getByRole('dialog', { name: '照护计划', exact: true })
  const protocolGroup = panel.getByRole('group', { name: /冠心病出院与门诊二级预防/ })
  await protocolGroup.getByRole('button', { name: '确认采用', exact: true }).click()
  const addBtn = protocolGroup.getByRole('button', { name: '加入计划', exact: true })
  await expect(addBtn).toBeVisible()
  await addBtn.click()
  await panel.getByLabel('个体目标（每行一项）').fill('冠心病二级预防规律服药与血脂达标')
  await panel.getByRole('button', { name: '加入科室单元池', exact: true }).click()

  const previewResp = page.waitForResponse(response => response.url().endsWith('/clinical-changesets/actions/preview-sign') && response.ok())
  await panel.getByRole('button', { name: '保存并预演' }).click()
  await previewResp
  await expect(panel.getByText('预演通过 · 1 份计划将同时生效')).toBeVisible()

  const signResp = page.waitForResponse(response => response.url().endsWith('/clinical-changesets/actions/sign') && response.ok())
  await panel.getByRole('button', { name: '本人签批照护计划' }).click()
  const receipt = signClinicalChangesetResponseSchema.parse(await (await signResp).json())
  expect(receipt.data.outcome).toBe('committed')
  await expect(panel.getByText('计划已生效')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()

  const scope = runtime.database.driver.prepare(
    "SELECT workspace_id AS workspaceId, epoch, scenario_run_id AS scenarioRunId FROM scenario_run WHERE status = 'active' ORDER BY started_at DESC LIMIT 1",
  ).get() as { workspaceId: string; epoch: string; scenarioRunId: string }
  const nowMs = Date.parse(runtime.workflow.businessClock.now(scope))
  runtime.workflow.businessClock.advanceTo(scope, new Date(nowMs + 8 * 86_400_000).toISOString())
  await runtime.workflow.businessClock.waitForDueWork(scope)

  // 2. 门诊医生从菜单进入 /care-operations 只读查看队列，不被强制跳回，并可一键返回接诊台
  await page.getByRole('button', { name: '用户菜单' }).click()
  await page.getByRole('menuitem', { name: '随访运营台', exact: true }).click()
  await expect(page).toHaveURL(`${origin}/care-operations`)
  await expect(page.getByRole('heading', { level: 1, name: '随访运营台' })).toBeVisible()
  await expect(page.getByText('只读查看', { exact: true })).toBeVisible()
  const doctorQueue = page.getByRole('region', { name: '随访队列', exact: true })
  await expect(doctorQueue.getByText('待联系（未交付入口）')).toBeVisible()
  await expect(doctorQueue.getByRole('button', { name: new RegExp(visit.patientName) })).toBeVisible()
  await expect(page.getByRole('button', { name: '认领工作项' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '处置结案' })).toHaveCount(0)

  await page.getByRole('button', { name: '返回接诊台', exact: true }).click()
  await expect(page).toHaveURL(`${origin}/consultation`)
  await expect(page.getByRole('heading', { level: 1, name: '门诊诊疗' })).toBeVisible()

  // 3. 切换为合成随访护士账号登录，核验路由隔离（/consultation、/inpatient 均回落 /care-operations）
  await page.request.post(`${origin}/api/auth/sign-out`, { headers: { origin } })
  const nurseLogin = await page.request.post(`${origin}/api/auth/sign-in/email`, {
    headers: { origin },
    data: { email: 'followup@demo.clinmesh.local', password },
  })
  expect(nurseLogin.status()).toBe(200)

  await page.goto(`${origin}/consultation`)
  await expect(page).toHaveURL(`${origin}/care-operations`)
  await page.goto(`${origin}/inpatient`)
  await expect(page).toHaveURL(`${origin}/care-operations`)

  // 4. 随访护士在 /care-operations 完整处置：认领 -> 未接通 -> 登记已交付 -> 升级责任医生 -> 处置结案
  const queue = page.getByRole('region', { name: '随访队列', exact: true })
  await expect(queue.getByRole('button', { name: new RegExp(visit.patientName) })).toBeVisible()
  const detail = page.getByRole('region', { name: '工作项详情与处置', exact: true })
  await expect(detail.getByText('冠心病二级预防规律服药与血脂达标')).toBeVisible()
  // 界面减法：无“建设中”占位文案
  await expect(page.locator('body')).not.toContainText('建设中')

  const claimResp = page.waitForResponse(response => response.url().endsWith('/claim') && response.ok())
  await detail.getByRole('button', { name: '认领工作项', exact: true }).click()
  await claimResp

  // 4a. 先登记一次未接通，保持待联系状态
  const unreachableResp = page.waitForResponse(response => response.url().endsWith('/record-contact') && response.ok())
  await detail.getByRole('button', { name: '登记联系记录', exact: true }).click()
  await unreachableResp
  const timeline = page.getByRole('complementary', { name: '回复与流转记录', exact: true })
  await expect(timeline.getByText('未接通')).toBeVisible()

  // 4b. 登记人工联系并标记入口已交付
  await detail.getByRole('combobox', { name: '联系结果' }).click()
  await page.getByRole('option', { name: '已交付随访入口', exact: true }).click()
  await detail.getByLabel('交付依据').fill('电话核实并人工告知随访指引')
  const deliverResp = page.waitForResponse(response => response.url().endsWith('/record-contact') && response.ok())
  await detail.getByRole('button', { name: '登记联系记录', exact: true }).click()
  await deliverResp
  await expect(timeline.getByText('电话核实并人工告知随访指引').first()).toBeVisible()
  await expect(detail.getByText('等待患者回复')).toBeVisible()

  // 4c. 升级给责任医生
  await detail.getByLabel('升级原因').fill('患者电话诉偶发胸闷需医生复核')
  const escalateResp = page.waitForResponse(response => response.url().endsWith('/escalate') && response.ok())
  await detail.getByRole('button', { name: '升级给责任医生', exact: true }).click()
  await escalateResp
  await expect(detail.getByText('待认领升级')).toBeVisible()

  // 4d. 处置结案并核验当日已处理量更新为 1
  await detail.getByLabel('结案说明').fill('已电话确认随访要点并安排复诊')
  const resolveResp = page.waitForResponse(response => response.url().endsWith('/resolve') && response.ok())
  await detail.getByRole('button', { name: '处置结案', exact: true }).click()
  await resolveResp

  const dailyStatus = page.getByRole('status', { name: '当日已处理量', exact: true })
  await expect(dailyStatus).toBeVisible()
  await expect(dailyStatus).toContainText('1')
})
