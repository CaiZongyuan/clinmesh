import { mkdirSync } from 'node:fs'
import type { Locator, Page } from '@playwright/test'
import { expect, openDsapScenario, readDsapPacksAndPrompts, selectDsapPatient, test } from './dsap.fixture.ts'
import { signChangesetInWorkspace } from './outpatient-order-gate.fixture.ts'
import { investigationCategoryTab, openWorkspaceTab } from './workspace-tabs.fixture.ts'

/*
 * 专病包建议行界面：排雷清单逐项进「待签批检验项目」、外院待核实链接、识别包只提示行。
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

test('排雷清单：逐项进待签批检验项目并标来源与目的，已出结果不再列待开，加入待签批签批后改显已开，外院肌酐可核实', async ({ page, dsapApp }) => {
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

  await openWorkspaceTab(page, '检验')
  // 病例已有待阅报告，首屏先列报告，开单区需展开。
  await page.getByRole('button', { name: /^继续开单/ }).click()
  await investigationCategoryTab(page, '检验', { exact: true }).click()
  const panel = page.getByRole('region', { name: '待签批检验项目', exact: true })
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

  // 只将 D-二聚体加入待签批并在底部签批栏签批：加入后该项从下方待处理排雷行收进摘要头「已入待签 1 项」。
  const quickStrip = panel.locator('[data-inline-quick-strip]')
  if (await quickStrip.count() > 0) {
    await expect(quickStrip.getByRole('button', { name: byId('d-dimer').labelZh, exact: true })).toHaveCount(0)
  }
  await dDimer.getByRole('button', { name: `加入待签批 ${byId('d-dimer').labelZh}`, exact: true }).click()
  await expect(panel.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(1)
  await expect(panel.locator('[data-pack-suggestions]')).toContainText('已入待签 1 项')
  await expect(dDimer).toHaveCount(0)
  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect(dDimer).toHaveCount(0)
  await expect(panel.getByRole('region', { name: '专病包排查已开具' })).toContainText(`${byId('d-dimer').labelZh} · 已开`)
  // 只开了 D-二聚体：另两项仍待开。
  await expect(troponin).toBeVisible()
  await expect(creatinine).toBeVisible()
  // “已开”来自后端排雷项状态，不是前端推断。
  const afterIssue = await readDsapPacksAndPrompts(page, dsapApp, epigastricDiabetesRuleOut)
  const issuedItems = afterIssue.prompts.cards.find(card => card.category === 'rule-out-checklist' && card.packId === 'coronary-cad')!.ruleOutItems
  expect(issuedItems.find(item => item.id === 'd-dimer')!.status).toBe('ordered')

  // 外院肌酐：行内核实链接展示具体数值与日期，核实后保留数值并改显已核实。
  const verified = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/clinical-fact-verifications') && response.request().method() === 'POST')
  await expect(creatinine).toContainText(/\d{4}-\d{2}-\d{2}/)
  await creatinine.getByRole('button', { name: '核实外院结果' }).click()
  const verifiedRes = await verified
  expect(verifiedRes.status()).toBe(200)
  const verifiedBody = await verifiedRes.json() as { auditId: string }
  expect(verifiedBody.auditId).not.toBe('')
  await expect(creatinine.getByRole('button', { name: '核实外院结果' })).toHaveCount(0)
  await expect(creatinine.locator('[data-external-verified]')).toContainText(/\d{4}-\d{2}-\d{2}/)
  await expect(creatinine.locator('[data-external-verified]')).toContainText('外院结果已核实')
  const reported = await readDsapPacksAndPrompts(page, dsapApp, epigastricDiabetesRuleOut, 'timing=report-arrived')
  expect(reported.prompts.cards.filter(card => card.suggestions.some(suggestion => suggestion.actionKind === 'verify-external-fact') && card.summary.includes('血清肌酐'))).toHaveLength(0)

  // 逐项移除排雷行：弹出微浮层（含 4 项一键原因胶囊 + 自定义原因），走自定义原因按排雷项不采纳，行消失并显示已不采纳；整张清单卡不受影响。
  await troponin.getByRole('button', { name: `移除${byId('serial-hs-ctni').labelZh}` }).click()
  const dismissPopover = page.locator('[data-pack-dismiss-popover]')
  await expect(dismissPopover).toBeVisible()
  await expect(dismissPopover.getByRole('button', { name: '临床指征不符', exact: true })).toBeVisible()
  await dismissPopover.getByRole('button', { name: '自定义原因…', exact: true }).click()
  const submit = dismissPopover.getByRole('button', { name: '确认不采纳' })
  await expect(submit).toBeDisabled()
  await dismissPopover.getByLabel('不采纳原因', { exact: true }).click()
  await page.getByRole('option', { name: '经专科综合评估符合个体化诊疗方案' }).click()
  await dismissPopover.getByLabel('医学说明（至少 4 字）').fill('已有院内高敏结果')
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

test('识别包：仅存只提示识别卡时默认折叠为摘要条，展开后一键轻量忽略落审计', async ({ page, dsapApp }) => {
  const { familialHypercholesterolemia } = dsapApp.scenarios.cases
  await page.setViewportSize({ width: 1600, height: 1000 })
  await openDsapScenario(page, dsapApp, familialHypercholesterolemia)
  await selectDsapPatient(page, familialHypercholesterolemia)
  const before = await readDsapPacksAndPrompts(page, dsapApp, familialHypercholesterolemia)
  const card = before.prompts.cards.find(item => item.category === 'recognition')!
  const packTitle = before.packs.packs.find(pack => pack.packId === card.packId)!.titleZh

  // 后端给的建议确诊检查进「待签批检验项目」，仅存只提示识别卡时默认折叠，展开后可见本院未开展详情与可开立项。
  const workup = card.suggestions.filter(suggestion => suggestion.actionKind === 'draft-order')
  expect(workup.length).toBeGreaterThan(0)
  await openWorkspaceTab(page, '检验')
  await investigationCategoryTab(page, '检验', { exact: true }).click()
  const labPanel = page.getByRole('region', { name: '待签批检验项目', exact: true })
  const labPackBar = labPanel.locator('[data-pack-suggestions]')
  await expect(labPackBar).toHaveAttribute('data-pack-suggestions-expanded', 'false')
  // 独立「外院记录核实」区：直接展示每条外院 LDL-C 的具体数值与日期，逐条核实后保留数值并改显已核实；
  // 且不重复渲染在只提示行内。
  const verification = labPanel.getByRole('region', { name: '外院记录核实', exact: true })
  await expect(verification).toBeVisible()
  const result2023 = verification.locator('div').filter({ hasText: /5\.5 mmol\/L.*2023-09-12/ }).last()
  const result2025 = verification.locator('div').filter({ hasText: /5\.8 mmol\/L.*2025-07-18/ }).last()
  await expect(result2023.getByRole('button', { name: '核实外院结果' })).toBeVisible()
  await expect(result2025.getByRole('button', { name: '核实外院结果' })).toBeVisible()
  await shoot(page, 'familialHypercholesterolemia-external-before', verification)
  const verified2023 = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/clinical-fact-verifications') && response.request().method() === 'POST')
  await result2023.getByRole('button', { name: '核实外院结果' }).click()
  expect((await verified2023).status()).toBe(200)
  await expect(verification.locator('[data-external-verified]')).toContainText(/5\.5 mmol\/L.*2023-09-12/)
  await expect(verification.locator('[data-external-verified]')).toContainText('外院结果已核实')
  await expect(result2025.getByRole('button', { name: '核实外院结果' })).toBeVisible()
  await shoot(page, 'familialHypercholesterolemia-external-after', verification)

  await labPackBar.getByRole('button', { name: '展开专病规则提示' }).click()
  const unavailable = workup.filter(item => !item.catalogItemId && item.catalogItemKind !== 'examination')
  expect(unavailable.length).toBeGreaterThan(0)
  for (const item of unavailable) {
    await expect(labPanel.getByRole('group', { name: item.labelZh })).toHaveCount(0)
  }
  await labPanel.getByText('本院未开展 · ' + unavailable.length, { exact: true }).click()
  for (const suggestion of workup) {
    const workupRow = labPanel.getByRole('group', { name: suggestion.labelZh })
    await expect(workupRow).toContainText(`${packTitle} · 只提示`)
    await expect(workupRow.locator('[data-external-verify]')).toHaveCount(0)
    const canStage = suggestion.catalogItemKind === 'laboratory' && suggestion.reviewedService !== undefined
    await expect(workupRow.getByRole('button', { name: `加入待签批 ${suggestion.labelZh}`, exact: true })).toHaveCount(canStage ? 1 : 0)
  }

  await openWorkspaceTab(page, '诊断')
  const panel = page.getByRole('region', { name: '待签批诊断清单', exact: true })
  const dxPackBar = panel.locator('[data-pack-suggestions]')
  await expect(dxPackBar).toHaveAttribute('data-pack-suggestions-expanded', 'false')
  await dxPackBar.getByRole('button', { name: '展开专病规则提示' }).click()
  const row = panel.getByRole('group', { name: /（待排）$/ })
  await expect(row).toHaveCount(1)
  await expect(row).toContainText(card.factSummaryZh!)
  expect(card.diseaseNameZh).toBeTruthy()
  await expect(row).toContainText(`${card.diseaseNameZh!}（待排）`)
  await expect(row).toContainText(`${packTitle} · 只提示`)
  await expect(row.getByRole('checkbox')).toHaveCount(0)
  const ignoreButton = row.getByRole('button', { name: /^忽略/ })
  await expect(ignoreButton).toBeVisible()
  await shoot(page, 'familialHypercholesterolemia-rows', panel)

  // 方案 B：非阻断识别卡 1 键忽略，无需弹层或手填理由，服务端自动写入默认审计。
  const dismissed = page.waitForResponse(response => /clinical-prompts\/.+\/dismiss$/.test(new URL(response.url()).pathname) && response.request().method() === 'POST')
  await ignoreButton.click()
  const dismissRes = await dismissed
  expect(dismissRes.status()).toBe(200)
  const sentBody = dismissRes.request().postDataJSON() as { input: Record<string, unknown> }
  expect(sentBody.input.reasonCode).toBeUndefined()
  expect(sentBody.input.note).toBeUndefined()
  const body = await dismissRes.json() as { auditId: string; data: { dismissal: { note: string; reasonCode: string } } }
  expect(body.auditId).not.toBe('')
  expect(body.data.dismissal).toMatchObject({ note: '已阅识别提示，本次暂不处理', reasonCode: 'clinical-judgement' })
  await expect(panel.getByRole('group', { name: /（待排）$/ })).toHaveCount(0)
  const after = await readDsapPacksAndPrompts(page, dsapApp, familialHypercholesterolemia)
  expect(after.prompts.cards.some(item => item.category === 'recognition')).toBe(false)

  // 忽略识别卡后切回检验页，尚未核实的 2025-07-18 外院结果仍保留在「外院记录核实」区可继续逐条核实。
  await openWorkspaceTab(page, '检验')
  await investigationCategoryTab(page, '检验', { exact: true }).click()
  const afterVerifyRegion = labPanel.getByRole('region', { name: '外院记录核实', exact: true })
  await expect(afterVerifyRegion).toContainText(/5\.8 mmol\/L.*2025-07-18/)
  await expect(afterVerifyRegion.getByRole('button', { name: '核实外院结果' })).toBeVisible()
})
