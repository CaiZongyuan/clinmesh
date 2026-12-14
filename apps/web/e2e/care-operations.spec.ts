import { fileURLToPath } from 'node:url'
import { signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { build } from 'vite'
import { startDsapBrowserServer } from '../../server/tests/fixtures/dsap-browser.ts'
import { openDsapScenario, selectDsapPatient } from './dsap.fixture.ts'
import { expect, test } from './fixtures.ts'

test.describe.configure({ timeout: 180_000 })

test('W4-24a 随访护士在 /care-operations 完成认领、签发/换领随访入口、登记交付、患者 /p/followup 回复回看与结案，且门诊医生可只读查看并返回接诊台', async ({ page, webRoot, browser }, testInfo) => {
  const patientRoot = testInfo.outputPath('patient')
  await build({
    root: fileURLToPath(new URL('../../patient-h5/', import.meta.url)),
    envDir: false,
    logLevel: 'silent',
    build: { outDir: patientRoot, emptyOutDir: true },
  })
  const dsapApp = await startDsapBrowserServer(webRoot, { patientRoot })
  try {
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
    const patientRecord = runtime.fhir.read(scope, 'Patient', visit.patientId)
    const birthDate = typeof patientRecord.birthDate === 'string' ? patientRecord.birthDate : ''
    expect(birthDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)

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
    await expect(page.getByRole('button', { name: /签发患者随访入口|换领患者随访入口/ })).toHaveCount(0)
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

    // 4. 随访护士在 /care-operations 完整闭环：认领 -> 签发/换领随访入口 -> 登记交付 -> 患者 H5 回复 -> 右栏回看 -> 结案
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

    // 4b. 在中栏预留槽位签发与换领一次性随访入口，核验二维码与仅内存展示（绝不写入本地存储或地址栏）
    const entrySlot = detail.locator('[data-slot="care-operations-patient-entry"]')
    const issueBtn = entrySlot.getByRole('button', { name: '签发患者随访入口', exact: true })
    await expect(issueBtn).toHaveAttribute('data-agent-confirm', '')
    const issueResp1 = page.waitForResponse(
      response => response.url().endsWith('/api/his/v1/identity/patient-channel/entries') && response.ok(),
    )
    await issueBtn.click()
    await issueResp1

    const linkInput = entrySlot.getByLabel('一次性随访链接')
    await expect(linkInput).toBeVisible()
    await expect(entrySlot.getByRole('img', { name: '患者随访入口二维码' })).toBeVisible()
    const firstLink = await linkInput.inputValue()
    expect(firstLink).toMatch(new RegExp(`^${origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/p/followup#[A-Za-z0-9_-]{43}$`))
    const firstToken = firstLink.slice(firstLink.indexOf('#') + 1)
    const nurseStorage1 = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, location.href, history.state]))
    expect(nurseStorage1).not.toContain(firstToken)

    // 换领新入口：验证旧入口作废提示与令牌更新
    const reissueResp = page.waitForResponse(
      response => response.url().endsWith('/api/his/v1/identity/patient-channel/entries') && response.ok(),
    )
    await entrySlot.getByRole('button', { name: '换领患者随访入口', exact: true }).click()
    await reissueResp
    await expect(entrySlot.getByText('已换领新随访入口，旧入口与原会话已作废。')).toBeVisible()
    const activeLink = await linkInput.inputValue()
    expect(activeLink).not.toBe(firstLink)
    const activeToken = activeLink.slice(activeLink.indexOf('#') + 1)
    const nurseStorage2 = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, location.href, history.state]))
    expect(nurseStorage2).not.toContain(firstToken)
    expect(nurseStorage2).not.toContain(activeToken)

    // 4c. 登记人工联系并标记入口已交付
    await detail.getByRole('combobox', { name: '联系结果' }).click()
    await page.getByRole('option', { name: '已交付随访入口', exact: true }).click()
    await detail.getByLabel('交付依据').fill('电话核实并人工告知随访指引')
    const deliverResp = page.waitForResponse(response => response.url().endsWith('/record-contact') && response.ok())
    await detail.getByRole('button', { name: '登记联系记录', exact: true }).click()
    await deliverResp
    await expect(timeline.getByText('电话核实并人工告知随访指引').first()).toBeVisible()
    await expect(timeline.getByText('已交付', { exact: true })).toBeVisible()
    await expect(detail.getByText('等待患者回复')).toBeVisible()

    // 4d. 患者在独立浏览器上下文打开 /p/followup 完成出生日期核对、AI 同意与提交随访回复
    const patientContext = await browser.newContext({ viewport: { width: 390, height: 844 } })
    try {
      const patientPage = await patientContext.newPage()
      await patientPage.goto(activeLink)
      await expect(patientPage.getByLabel('出生日期')).toBeVisible()
      expect(patientPage.url()).toBe(`${origin}/p/followup`)
      const patientStorage = await patientPage.evaluate(() => JSON.stringify([localStorage, sessionStorage, history.state]))
      expect(patientStorage).not.toContain(activeToken)

      await patientPage.getByLabel('出生日期').fill(birthDate)
      await patientPage.getByRole('button', { name: '核对并查看', exact: true }).click()
      await expect(patientPage.getByRole('heading', { name: 'ClinMesh AI 随访助手' })).toBeVisible()
      await patientPage.getByRole('button', { name: '同意并开始随访', exact: true }).click()
      await expect(patientPage.getByText('冠心病二级预防规律服药与血脂达标')).toBeVisible()

      const groups = patientPage.locator('fieldset.question')
      const count = await groups.count()
      expect(count).toBeGreaterThan(0)
      for (let index = 0; index < count; index += 1) {
        const group = groups.nth(index)
        if (index === count - 1) {
          await group.getByRole('button', { name: '记不清', exact: true }).click()
        } else if (await group.getByRole('button', { name: '没有停药或减量想法', exact: true }).count() > 0) {
          await group.getByRole('button', { name: '没有停药或减量想法', exact: true }).click()
        } else if (await group.getByRole('button', { name: '没有', exact: true }).count() > 0) {
          await group.getByRole('button', { name: '没有', exact: true }).click()
        } else {
          await group.getByRole('button', { name: '按医嘱规律服药', exact: true }).click()
        }
      }
      await patientPage.getByRole('button', { name: '提交随访回复', exact: true }).click()
      await expect(patientPage.getByText('本期随访回复已记录')).toBeVisible()
    } finally {
      await patientContext.close()
    }

    // 4e. 护士在右栏看到患者原始回复与外发记录（且不暴露任何明文令牌）
    const repliesSlot = timeline.locator('[data-slot="care-operations-patient-replies"]')
    const outreachSlot = timeline.locator('[data-slot="care-operations-outreach-records"]')
    await expect(repliesSlot.getByText('患者随访回复', { exact: true })).toBeVisible({ timeout: 15_000 })
    await expect(repliesSlot.getByText('记不清').first()).toBeVisible()
    await expect(outreachSlot.getByText('患者已读', { exact: true })).toBeVisible()
    await expect(outreachSlot.getByText('患者随访回复', { exact: true })).toBeVisible()
    await expect(timeline).not.toContainText(activeToken)
    await expect(timeline).not.toContainText(firstToken)

    // 4f. 处置结案并核验当日已处理量更新为 1，终态自动清空内存一次性入口
    await detail.getByLabel('结案说明').fill('已核对患者随访回复并交代复诊计划')
    const resolveResp = page.waitForResponse(response => response.url().endsWith('/resolve') && response.ok())
    await detail.getByRole('button', { name: '处置结案', exact: true }).click()
    await resolveResp

    const dailyStatus = page.getByRole('status', { name: '当日已处理量', exact: true })
    await expect(dailyStatus).toBeVisible()
    await expect(dailyStatus).toContainText('1')
    await expect(entrySlot.getByLabel('一次性随访链接')).toHaveCount(0)
  } finally {
    await dsapApp.close()
  }
})
