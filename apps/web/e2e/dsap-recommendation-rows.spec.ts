import { mkdirSync } from 'node:fs'
import type { Locator, Page } from '@playwright/test'
import { expect, openDsapScenario, readDsapPacksAndPrompts, selectDsapPatient, test } from './dsap.fixture.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

/*
 * 专病包建议行界面：排雷清单逐项进「待开具检验」、外院待核实链接、识别包只提示行。
 * 设置 DSAP_SHOT_DIR 时按 1600/1280 × 明暗存截图（无影像像素界面）。
 */
test.describe.configure({ timeout: 180_000 })
const shotDir = process.env.DSAP_SHOT_DIR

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

test('排雷清单：逐项进待开具检验并标来源与目的，已出结果不再列待开，勾选开具后改显已开，外院肌酐可核实', async ({ page, dsapApp }) => {
  const { epigastricDiabetesRuleOut } = dsapApp.scenarios.cases
  await page.setViewportSize({ width: 1600, height: 1000 })
  await openDsapScenario(page, dsapApp, epigastricDiabetesRuleOut)
  await selectDsapPatient(page, epigastricDiabetesRuleOut)
  const before = await readDsapPacksAndPrompts(page, dsapApp, epigastricDiabetesRuleOut)
  const checklist = before.prompts.cards.find(card => card.category === 'rule-out-checklist' && card.packId === 'coronary-cad')!
  const byId = (id: string) => checklist.ruleOutItems.find(item => item.id === id)!
  const cadTitle = before.packs.packs.find(pack => pack.packId === checklist.packId)!.titleZh
  const renal = before.prompts.cards.find(card => card.category === 'rule-out-checklist' && card.packId === 't2dm-renal-care')!
  const renalItem = renal.ruleOutItems[0]!
  const renalTitle = before.packs.packs.find(pack => pack.packId === renal.packId)!.titleZh

  await openWorkspaceTab(page, '检验检查')
  const panel = page.getByRole('region', { name: '待开具检验', exact: true })
  const troponin = panel.getByRole('group', { name: byId('serial-hs-ctni').labelZh })
  const dDimer = panel.getByRole('group', { name: byId('d-dimer').labelZh })
  const creatinine = panel.getByRole('group', { name: renalItem.labelZh })
  await expect(troponin).toContainText(`${cadTitle} · 排查心肌损伤`)
  await expect(dDimer).toContainText(`${cadTitle} · 排查肺栓塞`)
  // 副标题来自后端排雷项的说明与最近结果摘要，前端不拼文案。
  const troponinItem = byId('serial-hs-ctni')
  expect(troponinItem.noteZh).toContain('未核对')
  await expect(troponin).toContainText(troponinItem.noteZh!)
  if (troponinItem.latestResult) await expect(troponin).toContainText(troponinItem.latestResult.summaryZh)
  await expect(creatinine).toContainText(`${renalTitle} · ${renalItem.purposeZh}`)
  // 已出结果的心电图在“已开具”里显示结果文字，不列为待开行。
  await expect(panel.getByRole('group', { name: byId('ecg-12-lead').labelZh })).toHaveCount(0)
  await expect(panel.getByRole('region', { name: '专病包排查已开具' })).toContainText(byId('ecg-12-lead').resultText!)
  await expect(troponin.getByRole('button', { name: `移除${byId('serial-hs-ctni').labelZh}` })).toBeVisible()
  // 外院肌酐：行内核实链接。
  await expect(creatinine.getByRole('button', { name: '核实外院结果' })).toBeVisible()
  await shoot(page, 'epigastricDiabetesRuleOut-rows', panel)

  // 只开 D-二聚体。
  await expect(troponin.getByRole('checkbox')).toBeChecked()
  await troponin.getByRole('checkbox').click()
  await creatinine.getByRole('checkbox').click()
  const issued = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/recommendations/laboratory/actions/confirm') && response.request().method() === 'POST')
  await panel.getByRole('button', { name: /^开具选中项目/ }).click()
  expect((await issued).status()).toBe(200)
  await expect(dDimer).toHaveCount(0)
  await expect(panel.getByRole('region', { name: '专病包排查已开具' })).toContainText(`${byId('d-dimer').labelZh} · 已开`)
  // 只开了 D-二聚体：另两项仍待开，勾选状态不受影响。
  await expect(troponin).toBeVisible()
  await expect(creatinine).toBeVisible()
  // “已开”来自后端排雷项状态，不是前端推断。
  const afterIssue = await readDsapPacksAndPrompts(page, dsapApp, epigastricDiabetesRuleOut)
  const issuedItems = afterIssue.prompts.cards.find(card => card.category === 'rule-out-checklist' && card.packId === 'coronary-cad')!.ruleOutItems
  expect(issuedItems.find(item => item.id === 'd-dimer')!.status).toBe('ordered')

  // 核实外院肌酐：走已有的受审计接口，成功后提示卡不含该事实。
  const verified = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/clinical-fact-verifications') && response.request().method() === 'POST')
  await creatinine.getByRole('button', { name: '核实外院结果' }).click()
  const verifiedRes = await verified
  expect(verifiedRes.status()).toBe(200)
  const verifiedBody = await verifiedRes.json() as { auditId: string }
  expect(verifiedBody.auditId).not.toBe('')
  await expect(creatinine.getByRole('button', { name: '核实外院结果' })).toHaveCount(0)
  await expect(creatinine).toContainText('已核实')
  const reported = await readDsapPacksAndPrompts(page, dsapApp, epigastricDiabetesRuleOut, 'timing=report-arrived')
  expect(reported.prompts.cards.filter(card => card.suggestions.some(suggestion => suggestion.actionKind === 'verify-external-fact') && card.summary.includes('血清肌酐'))).toHaveLength(0)

  // 逐项移除排雷行：要填原因和说明，经接口按排雷项不采纳，行消失并显示已不采纳；整张清单卡不受影响。
  await troponin.getByRole('button', { name: `移除${byId('serial-hs-ctni').labelZh}` }).click()
  const submit = troponin.getByRole('button', { name: '确认不采纳' })
  await expect(submit).toBeDisabled()
  await troponin.getByLabel('不采纳原因').click()
  await page.getByRole('option', { name: '经专科综合评估符合个体化诊疗方案' }).click()
  await troponin.getByLabel('医学说明（至少 4 字）').fill('已有院内高敏结果')
  const itemDismissed = page.waitForResponse(response => new URL(response.url()).pathname.endsWith(`/clinical-prompts/${encodeURIComponent(checklist.cardId)}/dismiss`) && response.request().method() === 'POST')
  await submit.click()
  const dismissResponse = await itemDismissed
  expect(dismissResponse.status()).toBe(200)
  expect(dismissResponse.request().postDataJSON()).toMatchObject({ input: { note: '已有院内高敏结果', ruleOutItemId: 'serial-hs-ctni' } })
  await expect(troponin).toHaveCount(0)
  await expect(panel).toContainText(`已不采纳${byId('serial-hs-ctni').labelZh} · 已有院内高敏结果`)
  await expect(dDimer).toHaveCount(0)
  const dismissedState = await readDsapPacksAndPrompts(page, dsapApp, epigastricDiabetesRuleOut, 'timing=encounter-open&includeDismissed=true')
  const dismissedCard = dismissedState.prompts.cards.find(card => card.category === 'rule-out-checklist' && card.packId === 'coronary-cad')!
  expect(dismissedCard.dismissal).toBeNull()
  expect(dismissedCard.ruleOutItems.find(item => item.id === 'serial-hs-ctni')!.dismissal).not.toBeNull()
})

test('识别包：提示可折叠和一键忽略，按日期和数值逐条核实外院结果', async ({ page, dsapApp }) => {
  const { familialHypercholesterolemia } = dsapApp.scenarios.cases
  await page.setViewportSize({ width: 1600, height: 1000 })
  await openDsapScenario(page, dsapApp, familialHypercholesterolemia)
  await selectDsapPatient(page, familialHypercholesterolemia)
  const before = await readDsapPacksAndPrompts(page, dsapApp, familialHypercholesterolemia)
  const card = before.prompts.cards.find(item => item.category === 'recognition')!
  const packTitle = before.packs.packs.find(pack => pack.packId === card.packId)!.titleZh

  const workup = card.suggestions.filter(suggestion => suggestion.actionKind === 'draft-order')
  expect(workup.length).toBeGreaterThan(0)
  await openWorkspaceTab(page, '检验检查')
  const labPanel = page.getByRole('region', { name: '待开具检验', exact: true })
  const labGuidance = page.getByRole('region', { name: '专病提示', exact: true })
  for (const suggestion of workup) {
    const canOrder = suggestion.catalogItemKind === 'laboratory' && suggestion.reviewedService != null
    const workupRow = labGuidance.getByRole('group', { name: suggestion.labelZh })
    await expect(workupRow).toContainText(`${packTitle} · 只提示`)
    await expect(workupRow.getByRole('button', { name: '加入待开具' })).toHaveCount(canOrder ? 1 : 0)
    await expect(labPanel.getByRole('group', { name: suggestion.labelZh })).toHaveCount(0)
  }
  const verification = page.getByRole('region', { name: '外院记录核实', exact: true })
  const result2023 = verification.locator('p').filter({ hasText: /5\.5 mmol\/L.*2023-09-12/ })
  const result2025 = verification.locator('p').filter({ hasText: /5\.8 mmol\/L.*2025-07-18/ })
  await expect(result2023.getByRole('button', { name: '核实外院结果' })).toBeVisible()
  await expect(result2025.getByRole('button', { name: '核实外院结果' })).toBeVisible()
  await expect(labPanel.getByRole('button', { name: '核实外院结果' })).toHaveCount(0)
  await shoot(page, 'familialHypercholesterolemia-external', verification)
  await result2023.getByRole('button', { name: '核实外院结果' }).click()
  await expect(result2023).toContainText('已核实')
  await expect(result2025.getByRole('button', { name: '核实外院结果' })).toBeVisible()

  await openWorkspaceTab(page, '诊断')
  const panel = page.getByRole('region', { name: '待确认诊断', exact: true })
  await expect(panel.getByRole('group', { name: /（待排）$/ })).toHaveCount(0)
  const guidance = page.getByRole('region', { name: '专病提示', exact: true })
  const row = guidance.getByRole('group', { name: /（待排）$/ })
  await expect(row).toHaveCount(1)
  await expect(row).toContainText('5.5 mmol/L')
  expect(card.diseaseNameZh).toBeTruthy()
  await expect(row).toContainText(`${card.diseaseNameZh!}（待排）`)
  await expect(row).toContainText(`${packTitle} · 只提示`)
  await expect(row.getByRole('checkbox')).toHaveCount(0)
  await expect(row.getByRole('button', { name: /^忽略/ })).toBeVisible()
  const toggle = guidance.getByRole('button', { name: '专病提示', exact: true })
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(row).toBeHidden()
  await toggle.click()
  await expect(row).toBeVisible()
  await shoot(page, 'familialHypercholesterolemia-rows', guidance)

  await row.getByRole('button', { name: '加入待确认' }).click()
  const draft = panel.getByRole('group', { name: card.diseaseNameZh!.replace('（FH）', ''), exact: true })
  await expect(draft).toContainText('疑似/待查')
  await expect(row).toHaveCount(0)
  await draft.getByRole('button', { name: /^移除/ }).click()
  await expect(row).toBeVisible()

  const dismissed = page.waitForResponse(response => /clinical-prompts\/.+\/dismiss$/.test(new URL(response.url()).pathname) && response.request().method() === 'POST')
  await row.getByRole('button', { name: /^忽略/ }).click()
  await expect(page.getByRole('button', { name: '确认不采纳' })).toHaveCount(0)
  const response = await dismissed
  expect(response.ok()).toBe(true)
  const body = await response.json() as { auditId: string; data: { dismissal: { reasonCode: string } } }
  expect(body.auditId).not.toBe('')
  expect(body.data.dismissal.reasonCode).toBe('recognition-ignored')
  await expect(row).toHaveCount(0)
  const after = await readDsapPacksAndPrompts(page, dsapApp, familialHypercholesterolemia)
  expect(after.prompts.cards.some(item => item.category === 'recognition')).toBe(false)
  await openWorkspaceTab(page, '检验检查')
  await expect(result2025.getByRole('button', { name: '核实外院结果' })).toBeVisible()
})
