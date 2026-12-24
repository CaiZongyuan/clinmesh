import { billingCaseSchema } from '@clinmesh/contracts/his'
import type { Page } from '@playwright/test'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { journeyOptions, openRole, workspaces } from '../../../scripts/dev/dev-journey.ts'
import { startHandoff } from '../../../scripts/dev/journey-handoff.ts'
import { test, expect } from './fixtures.ts'
import { buildPatientH5Bundle } from './outpatient-longitudinal-journey.journey.ts'
import { satisfyActiveInProgressOutpatientOrderPrerequisitesAndRefresh } from './outpatient-order-gate.fixture.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'
import { issueDoctorLaboratoryRequest } from './investigation-billing.fixture.ts'
import { submitPayment } from './billing-payments.fixture.ts'

for (const ambiguous of [false, true]) test(ambiguous
  ? '自动挂号后逐岗分诊，支付未知定位原单并锁定模式'
  : '逐岗挂号后自动分诊，人工收款核对原回执后可切回自动', async ({ browser, webRoot }, info) => {
  test.setTimeout(120_000)
  const patientRoot = await buildPatientH5Bundle(info.outputPath('handoff-h5'))
  const app = await startBrowserServer(webRoot, { isDevelopmentMode: true, patientRoot, trustedOrigins: ['http://localhost'] })
  const { origin, password } = app
  const options = journeyOptions(['--headless', '--port=' + new URL(origin).port])
  const pages: Page[] = []
  try {
    const team = await Promise.all(workspaces.slice(0, 5).map(job => openRole(browser, options, job, password)))
    pages.push(...team.map(item => item.page))
    const admin = team[0]!.page
    const registrar = team[1]!.page
    const entry = admin.getByRole('region', { name: '黄金案例' })
    const manual = entry.getByRole('button', { name: '逐岗核对' })
    const auto = entry.getByRole('button', { name: '自动交接' })
    await expect(entry).toContainText('自动交接')
    await expect(manual).toHaveCount(1)
    let resolvePhone!: (page: Page) => void
    const phone = new Promise<Page>(resolve => { resolvePhone = resolve })
    const handoff = startHandoff(browser, team, origin, page => { pages.push(page); resolvePhone(page) }, ambiguous ? 'ambiguous' : 'success')
    await handoff.ready
    await expect(auto).toHaveAttribute('aria-pressed', 'true')
    if (!ambiguous) {
      await manual.click()
      await expect(manual).toHaveAttribute('aria-pressed', 'true')
      await admin.reload()
      await expect(manual).toHaveAttribute('aria-pressed', 'true')
    }
    await entry.getByRole('button', { name: '开始体验', exact: true }).click()
    // 进度栏会提前显示“等待挂号员”，交接脚本装好每一步的响应监听后才发布具体任务。
    const status = entry.getByRole('status')
    if (!ambiguous) {
      await expect(status.filter({ hasText: '等待挂号员' })).toHaveText('等待挂号员 · 确认挂号')
      await expect(auto).toBeDisabled()
      await registrar.getByRole('button', { name: '确认挂号', exact: true }).click()
      await expect(status.filter({ hasText: '等待挂号员' })).toHaveText('等待挂号员 · 签发诊前入口')
      await registrar.getByRole('button', { name: '签发诊前入口', exact: true }).click()
    }
    await expect(status.filter({ hasText: '患者填写' })).toHaveText('挂号完成 · 请患者填写预问诊')
    await expect(entry).toContainText('已挂号')
    const triageMode = ambiguous ? manual : auto
    await triageMode.click()
    await expect(triageMode).toHaveAttribute('aria-pressed', 'true')
    const patient = await phone
    await expect(patient.getByRole('button', { name: '本人填写', exact: true })).toBeVisible()
    await patient.getByLabel('回复').fill('这次有些不舒服')
    await patient.getByRole('button',{name:'发送'}).click()
    await patient.getByText('查看', {exact:true}).click()
    await patient.getByRole('button', { name: '交给医生' }).click()
    if (ambiguous) {
      await expect(entry).toContainText('等待护士')
      const nurse = team[2]!.page
      await nurse.getByLabel('主诉', { exact: true }).fill('合成病例上坡时胸闷')
      await nurse.getByRole('group', { name: '分诊级别' }).getByRole('button', { name: /三级/ }).click()
      for (const [label, value] of Object.entries({
        '体温（°C）': '36.7', '脉搏（次/分）': '76', '呼吸（次/分）': '17',
        '收缩压（mmHg）': '124', '舒张压（mmHg）': '76', '血氧饱和度（%）': '99',
      })) await nurse.getByLabel(label, { exact: true }).fill(value)
      await nurse.getByRole('button', { name: '完成分诊', exact: true }).click()
    }
    await expect(entry).toContainText(ambiguous ? '人工分诊完成' : '自动分诊完成')
    await entry.getByRole('button', { name: '返回医生站' }).click()
    await expect(team[3]!.page.getByRole('button', { name: /^选择病例 / }).first()).toBeVisible()
    const doctor = team[3]!.page
    const paymentMode = ambiguous ? auto : manual
    await paymentMode.click()
    await expect(paymentMode).toHaveAttribute('aria-pressed', 'true')
    await doctor.getByRole('button', { name: /^选择病例 / }).first().click()
    await doctor.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expect(doctor.getByRole('tab', { name: '在诊', exact: true })).toHaveAttribute('aria-selected', 'true')
    const detail = await satisfyActiveInProgressOutpatientOrderPrerequisitesAndRefresh(doctor, origin)
    await openWorkspaceTab(doctor, '检验')
    await issueDoctorLaboratoryRequest(doctor, {
      query: '低密度脂蛋白', code: '2000404A', name: '低密度脂蛋白胆固醇测定', priceYuan: '15.00',
    })
    if (!ambiguous) {
      await expect(entry).toContainText('等待收费员')
      await expect(auto).toBeDisabled()
      await entry.getByRole('button', { name: '进入收费台' }).click()
      expect(await submitPayment(team[4]!.page)).toMatchObject({ outcome: 'success', amountFen: 1500 })
      await expect(entry).toContainText('已核对收款回执')
      await auto.click()
      await expect(auto).toHaveAttribute('aria-pressed', 'true')
    } else {
      await expect(entry).toContainText('支付结果未知')
      await expect(manual).toBeDisabled()
      await expect(team[4]!.page.getByRole('tab', { name: '结果未知' })).toHaveAttribute('aria-selected', 'true')
      await admin.reload()
      await expect(auto).toBeDisabled()
      await entry.getByRole('button', { name: '返回医生站' }).click()
    }
    const bill = await team[4]!.page.request.get(origin + '/api/his/v1/billing/cases/' + detail.caseId)
    expect(billingCaseSchema.parse(await bill.json()).payments).toMatchObject([{ outcome: ambiguous ? 'ambiguous' : 'success', amountFen: 1500 }])
    handoff.stop()
  } finally {
    await Promise.all(pages.map(page => page.context().close()))
    await app.close()
  }
})
