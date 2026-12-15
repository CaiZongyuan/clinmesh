import { mkdirSync } from 'node:fs'
import type { Locator, Page } from '@playwright/test'
import { clinicalPromptBundleSchema } from '@clinmesh/contracts/clinical-prompt-cards'
import { expect, openDsapScenario, selectDsapPatient, test } from './dsap.fixture.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

/*
 * 无指征黄牌三段显示与“缺项待补”的界面。
 * 首个用例走“功能检查草稿→开立”路径：预检读取与首次开立的 409 由 page.route 在真实响应上改写，
 * 只验证黄牌三段文案、Override 表单和带理由重试的请求体；其余请求（保存草稿、带 Override 重试、开立）都走真实服务端。
 * 低危胸壁痛开冠脉 CTA 的真实 409 由后端 HTTP 测试证明，不在本文件覆盖。
 * 设置 DSAP_SHOT_DIR 时按 1600/1280 × 明暗存截图。
 */
const shotDir = process.env.DSAP_SHOT_DIR
const pendingMessage = '缺项待补：先做心电图和肌钙蛋白，再判断该项目的适应证；资料不全不拦截，可以直接开具。'
const alertBody = {
  error: {
    code: 'CLINICAL_QUALITY_ALERT',
    message: '该检查缺乏明确临床适应症',
    clinicalQuality: {
      evaluatedAt: '2026-11-28T10:00:00+08:00', gate: 'outpatient-completion', redLines: [], status: 'alert',
      alerts: [{
        code: 'INVESTIGATION_WITHOUT_INDICATION', tier: 'alert', ruleId: 'internal-rule-id', catalogItemId: 'examination-ecg-12-lead',
        message: '内部原文：INVESTIGATION_WITHOUT_INDICATION',
        evidence: [{ label: '十二导联心电图', reference: 'DiagnosticReport/internal-ref' }],
        basis: {
          needZh: '冠心病 / ACS 诊断，或心肌缺血的客观依据（心电图异常或肌钙蛋白升高）',
          foundZh: '心电图窦性心律、无 ST-T 改变；肌钙蛋白 3 项均正常',
          judgementZh: '低危非心源性胸壁痛，没有常规检查适应证',
        },
      }],
    },
  },
}

async function shoot(page: Page, name: string, target: Locator) {
  if (shotDir === undefined) return
  mkdirSync(shotDir, { recursive: true })
  const original = page.viewportSize()!
  for (const width of [1600, 1280]) {
    await page.setViewportSize({ width, height: 1000 })
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await expect.poll(() => page.locator('.clinmesh-web-root').evaluate(element => element.classList.contains('dark'))).toBe(colorScheme === 'dark')
      await target.scrollIntoViewIfNeeded()
      await page.screenshot({ animations: 'disabled', path: `${shotDir}/${name}-${width}-${colorScheme}.png` })
    }
  }
  await page.emulateMedia({ colorScheme: 'light' })
  await page.setViewportSize(original)
}

test('检查页黄牌显示与填理由重试', async ({ page, dsapApp }) => {
  test.setTimeout(180_000)
  const { chestWallPainLowRisk } = dsapApp.scenarios.cases
  await page.setViewportSize({ width: 1600, height: 1000 })
  const previews: string[] = []
  await page.route('**/clinical-prompts?*timing=order-sign*', async route => {
    previews.push(route.request().url())
    const bundle = clinicalPromptBundleSchema.parse(await (await route.fetch()).json())
    await route.fulfill({ json: { ...bundle, pendingIndications: [{ catalogItemId: 'examination-ecg-12-lead', messageZh: pendingMessage, missingInputs: ['心电图', '肌钙蛋白'], orderDisplay: '常规十二导联心电图' }] } })
  })
  let issues = 0
  const issueBodies: unknown[] = []
  await page.route('**/examination-request/actions/issue', async route => {
    issues += 1
    issueBodies.push(route.request().postDataJSON())
    if (issues === 1) return route.fulfill({ json: alertBody, status: 409 })
    return route.continue()
  })

  await openDsapScenario(page, dsapApp, chestWallPainLowRisk)
  await selectDsapPatient(page, chestWallPainLowRisk)
  await openWorkspaceTab(page, '检验检查')
  await page.getByRole('tab', { name: /^功能检查/ }).click()
  const pendingExam = page.getByRole('region', { name: '待开具功能检查', exact: true })
  await pendingExam.getByRole('button', { name: '添加功能检查', exact: true }).click()
  const examComposer = page.getByRole('dialog', { name: '选择功能检查', exact: true })
  await examComposer.getByRole('button', { name: /心电图/ }).click()
  await examComposer.getByLabel('检查指征').fill('左侧胸壁压痛，排除心源性胸痛')
  await examComposer.getByRole('button', { name: '加入功能检查', exact: true }).click()
  await examComposer.getByRole('button', { name: '关闭', exact: true }).click()

  const line = page.locator('[data-pending-indication]')
  await expect(line).toContainText(pendingMessage)
  expect(previews.at(-1)).toContain('catalogItemId=examination-ecg-12-lead')
  await expect(pendingExam.getByRole('button', { name: '开具选中项目（1）', exact: true })).toBeEnabled()
  await shoot(page, 'pending-line', line)

  await pendingExam.getByRole('button', { name: '开具选中项目（1）', exact: true }).click()
  const banner = page.getByRole('region', { name: '临床质控警示' })
  await expect(banner.getByText('需要', { exact: true })).toBeVisible()
  await expect(banner).toContainText('冠心病 / ACS 诊断，或心肌缺血的客观依据')
  await expect(banner.getByText('已查到', { exact: true })).toBeVisible()
  await expect(banner.getByText('判断', { exact: true })).toBeVisible()
  await expect(banner).not.toContainText('INVESTIGATION_WITHOUT_INDICATION')
  await expect(banner).not.toContainText('internal-rule-id')
  await expect(banner).not.toContainText('DiagnosticReport/')
  await shoot(page, 'banner-after', banner)

  await banner.getByLabel('受控越权原因').click()
  await page.getByRole('option', { name: '患者或家属知情拒绝相关检查/用药' }).click()
  await banner.getByLabel('医学说明（至少 4 字）').fill('患者焦虑并强烈要求排外')
  await banner.getByRole('button', { name: '登记说明并重新提交' }).click()

  await expect(page.getByRole('region', { name: '临床质控警示' })).toHaveCount(0)
  await expect(pendingExam.getByText('暂无可直接确认或开具的项目。')).toBeVisible()
  await expect(page.getByRole('tab', { name: /^功能检查/ })).toContainText('已开 1')
  expect(issues).toBe(2)
  expect(issueBodies[1]).toMatchObject({ input: { clinicalOverride: { acknowledgedAlerts: ['INVESTIGATION_WITHOUT_INDICATION'], note: '患者焦虑并强烈要求排外', reasonCode: 'patient-informed-refusal' } } })
})

test('放射检查待开具行：行下显示缺项待补，不影响勾选', async ({ page, dsapApp }) => {
  test.setTimeout(180_000)
  const { chestWallPainLowRisk } = dsapApp.scenarios.cases
  await page.setViewportSize({ width: 1600, height: 1000 })
  const serviceId = 'imaging-chest-ct-plain'
  await page.route('**/clinical-prompts?*timing=order-sign*', async route => {
    const url = new URL(route.request().url())
    const bundle = clinicalPromptBundleSchema.parse(await (await route.fetch()).json())
    const catalogItemId = url.searchParams.get('catalogItemId')
    await route.fulfill({ json: { ...bundle, pendingIndications: catalogItemId === serviceId ? [{ catalogItemId, messageZh: pendingMessage, missingInputs: ['心电图'], orderDisplay: '胸部 CT 平扫' }] : [] } })
  })
  await openDsapScenario(page, dsapApp, chestWallPainLowRisk)
  const detail = await (await page.request.get(`${dsapApp.origin}/api/his/v1/doctor/cases/${chestWallPainLowRisk.caseId}`)).json()
  const saved = await page.request.put(`${dsapApp.origin}/api/his/v1/encounters/${chestWallPainLowRisk.encounterId}/imaging-request/draft`, {
    data: { expectedVersions: { [`Encounter/${chestWallPainLowRisk.encounterId}`]: detail.encounter.versionId }, input: { expectedDraftVersion: detail.imagingRequests?.draftVersion ?? 0, indication: '胸壁疼痛，评估', serviceId } },
    headers: { 'idempotency-key': 'dsap-indication-alert-imaging', origin: dsapApp.origin },
  })
  expect(saved.status(), await saved.text()).toBe(200)
  await selectDsapPatient(page, chestWallPainLowRisk)
  await openWorkspaceTab(page, '检验检查')
  await page.getByRole('tab', { name: /^放射检查 \d+$/ }).click()
  const row = page.getByRole('region', { name: '待开具放射检查', exact: true }).getByRole('group', { name: '胸部 CT 平扫' })
  await expect(row.locator('[data-pending-indication]')).toContainText(pendingMessage)
  await expect(row.getByRole('checkbox')).toBeChecked()
  await shoot(page, 'imaging-row', row)
})
