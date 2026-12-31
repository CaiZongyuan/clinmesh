import type { Page } from '@playwright/test'
import { expect, test } from './fixtures.ts'
import { selectInpatientStage } from './inpatient-ui.ts'

async function login(page: Page, password: string, role: string) {
  await page.getByLabel('账户邮箱').fill(`${role}@demo.clinmesh.local`)
  await page.getByLabel('账户密码').fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('button', { name: '用户菜单' })).toBeVisible()
}

async function logout(page: Page) {
  await page.getByRole('button', { name: '用户菜单' }).click()
  await page.getByRole('menuitem', { name: '退出登录' }).click()
  await expect(page.getByLabel('账户邮箱')).toBeVisible()
}

test('Issue #1160: 管理员一键准备 3 床住院监护演示病例 -> 病区全景 -> 2床 7 天趋势/三测单与红线 -> 医生二次确认写入 SBAR -> 1床待同台决策与窦缓红线', async ({ page, browserApp }) => {
  test.setTimeout(120_000)

  // 1. 管理员登录「模拟数据」一键准备 3 床梯度住院监护演示病例
  await page.goto(`${browserApp.origin}/scenario-data`)
  await login(page, browserApp.password, 'admin')
  await page.getByRole('tab', { name: '数据与环境管理', exact: true }).click()

  const preparation = page.getByRole('region', { name: 'PCI 演示准备', exact: true })
  const prepareDemoBtn = preparation.getByRole('button', { name: '准备住院监护演示病例（3 床）', exact: true })
  await expect(prepareDemoBtn).toBeVisible()
  await prepareDemoBtn.click()

  const demoSummary = page.getByTestId('inpatient-monitoring-demo-summary')
  await expect(demoSummary).toBeVisible({ timeout: 30_000 })
  await expect(demoSummary).toContainText('周秀兰')
  await expect(demoSummary).toContainText('赵德明')
  await expect(demoSummary).toContainText('林建国')
  await logout(page)

  // 2. 住院医生打开 /inpatient：查看病区全景 3 床风险梯度与右栏查房优先级
  await page.goto(`${browserApp.origin}/inpatient`)
  await login(page, browserApp.password, 'inpatient-doctor')

  await expect(page.getByRole('button', { name: '查看赵德明' })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('button', { name: '查看周秀兰' })).toBeVisible()
  await expect(page.getByRole('button', { name: '查看林建国' })).toBeVisible()

  // 右栏自动挂载「诊疗建议」并按高危 P1 赵德明 -> 关注 P2 周秀兰 -> 平稳 P3 林建国排序
  const adviceRail = page.getByTestId('inpatient-advice-rail')
  await expect(adviceRail).toBeVisible()
  const wardText = await adviceRail.textContent()
  expect(wardText).toBeTruthy()
  expect(wardText!.indexOf('2床 赵德明')).toBeGreaterThan(-1)
  expect(wardText!.indexOf('1床 周秀兰')).toBeGreaterThan(wardText!.indexOf('2床 赵德明'))
  expect(wardText!.indexOf('3床 林建国')).toBeGreaterThan(wardText!.indexOf('1床 周秀兰'))

  // 3. 进入 2床 赵德明，默认保留既有诊断医嘱页签，再切至「照料与监测」核验 7 天趋势、三测单、红线与 SBAR 二次确认
  await page.getByRole('button', { name: '查看赵德明' }).click()
  await expect(page.getByRole('tab', { name: '诊断医嘱', selected: true })).toBeVisible()
  await selectInpatientStage(page, '照料与监测')

  await expect(page.getByTestId('monitoring-track-vitals-core')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('mews-breakdown-grid')).toBeVisible()

  // 切换至标准三测单核验 6 时点可打印表格，并验证出入量「护理日 07–07 / 滚动 24h」统计口径切换
  await page.getByRole('button', { name: '标准三测单', exact: true }).click()
  await expect(page.getByTestId('inpatient-three-test-sheet')).toBeVisible()
  const fluidModeSwitch = page.getByTestId('fluid-balance-mode-switch')
  await fluidModeSwitch.getByRole('button', { name: '护理日 07–07', exact: true }).click()
  await expect(page.getByTestId('fluid-kpi-mode-badge')).toContainText('07–07')
  await fluidModeSwitch.getByRole('button', { name: '滚动 24h', exact: true }).click()
  await expect(page.getByTestId('fluid-rolling-24h-panel')).toBeVisible()
  await fluidModeSwitch.getByRole('button', { name: '自然日 00–24', exact: true }).click()

  // 核验右栏床旁安全红线（低氧 + 容量正平衡/少尿 + CKD 3b+）
  const redlines = page.getByTestId('inpatient-redlines-section')
  await expect(redlines).toContainText('低氧血症警示')
  await expect(redlines).toContainText('容量正平衡 / 少尿红线')
  await expect(redlines).toContainText('CKD 3b+')

  // 点击红线中的「AI 深入分析」触发只读归因：自动切至右栏「助手对话」并带入客观上下文
  await redlines.getByRole('button', { name: 'AI 深入分析' }).first().click()
  await expect(page.getByTestId('assistant-tab-chat')).toHaveAttribute('aria-pressed', 'true')
  const rightRail = page.getByRole('complementary', { name: '诊疗建议侧栏', exact: true })
  await expect(rightRail).toContainText('SpO2', { timeout: 15_000 })

  // 切回「诊疗建议」由医生本人二次确认 SBAR 查房回应（零 AI 自动直写，确认按钮带 data-agent-confirm）
  await page.getByTestId('assistant-tab-advice').click()
  await page.getByTestId('inpatient-sbar-open-confirm-btn').click()
  const confirmSubmit = page.getByTestId('inpatient-sbar-confirm-submit')
  await expect(confirmSubmit).toBeVisible()
  expect(await confirmSubmit.getAttribute('data-agent-confirm')).toBeTruthy()
  await confirmSubmit.click()
  await expect(adviceRail).toContainText('已核实生效', { timeout: 15_000 })

  // 刷新页面验证 SBAR 查房记录真实落库，并在重载后仍与服务端状态一致对账
  await page.reload()
  await expect(page.getByRole('button', { name: '查看赵德明' })).toBeVisible({ timeout: 15_000 })
  await page.getByRole('button', { name: '查看赵德明' }).click()
  await selectInpatientStage(page, '照料与监测')
  await expect(page.getByTestId('inpatient-advice-rail')).toContainText('已核实生效', { timeout: 15_000 })
  await expect(page.getByText(/医生床旁查房已阅护理上报/).first()).toBeVisible()

  // 4. 返回病区全景并由 1床 周秀兰直达手术决策页，核验窦缓慎用 β 阻滞剂红线
  await page.getByRole('button', { name: '返回病区全景', exact: true }).click()
  await expect(page.getByRole('button', { name: /去手术决策/ })).toBeVisible()
  await page.getByRole('button', { name: /去手术决策/ }).click()
  await expect(page.getByRole('tab', { name: '手术', selected: true })).toBeVisible()
  await expect(page.getByTestId('inpatient-redlines-section')).toContainText('拦截/慎用 β 受体阻滞剂')
})
