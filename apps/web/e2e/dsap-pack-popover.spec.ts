import { doctorCompletedCaseDetailSchema, doctorCompletedCaseListSchema } from '@clinmesh/contracts/his'
import { expect, openDsapScenario, readDsapPacksAndPrompts, selectDsapPatient, test } from './dsap.fixture.ts'

test.describe.configure({ timeout: 180_000 })

test('门诊双包：关闭一个包并重新启用，接口留下回执与版本，按钮计数随之变化', async ({ page, dsapApp }) => {
  const { epigastricDiabetesRuleOut } = dsapApp.scenarios.cases
  await openDsapScenario(page, dsapApp, epigastricDiabetesRuleOut)
  await selectDsapPatient(page, epigastricDiabetesRuleOut)
  const before = await readDsapPacksAndPrompts(page, dsapApp, epigastricDiabetesRuleOut)
  const active = before.packs.packs.filter(pack => pack.activationStatus === 'active')
  expect(active).toHaveLength(2)

  const button = page.getByRole('button', { name: /^专病包 2$/ })
  await expect(button).toBeVisible()
  await button.click()
  const dialog = page.getByRole('dialog', { name: '专病包' })
  for (const pack of active) {
    const block = dialog.getByRole('region', { name: pack.titleZh })
    await expect(block).toBeVisible()
    await expect(block.getByText(pack.matchedTriggers[0]!.factSummaryZh ?? pack.matchedTriggers[0]!.descriptionZh)).toBeVisible()
  }
  // 不显示关闭人和时间。
  await expect(dialog.getByText(/\d{2}:\d{2} 关闭/)).toHaveCount(0)

  const first = active[0]!
  const firstBlock = dialog.getByRole('region', { name: first.titleZh })
  await firstBlock.getByRole('button', { name: '关闭', exact: true }).click()
  await firstBlock.getByLabel('关闭说明（选填）').fill('本次就诊不需要该专病包')
  const closed = page.waitForResponse(response => response.url().endsWith(`/disease-packs/${first.packId}/toggle`) && response.request().method() === 'POST')
  await firstBlock.getByRole('button', { name: '确认关闭' }).click()
  const closeBody = await (await closed).json() as { auditId: string; data: { manualOverride: string; manualOverrideVersion: number } }
  expect(closeBody.auditId).not.toBe('')
  expect(closeBody.data).toMatchObject({ manualOverride: 'disabled', manualOverrideVersion: 1 })
  await expect(page.getByRole('button', { name: /^专病包 1$/ })).toBeVisible()
  await expect(firstBlock.getByText('已关闭', { exact: true })).toBeVisible()
  const afterClose = await readDsapPacksAndPrompts(page, dsapApp, epigastricDiabetesRuleOut)
  expect(afterClose.packs.packs.find(pack => pack.packId === first.packId)).toMatchObject({ activationStatus: 'inactive', manualOverride: 'disabled' })

  const reenabled = page.waitForResponse(response => response.url().endsWith(`/disease-packs/${first.packId}/toggle`) && response.request().method() === 'POST')
  await firstBlock.getByRole('button', { name: '重新启用' }).click()
  expect(((await (await reenabled).json()) as { data: { manualOverride: string; manualOverrideVersion: number } }).data).toMatchObject({ manualOverride: 'enabled', manualOverrideVersion: 2 })
  await expect(page.getByRole('button', { name: /^专病包 2$/ })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('button', { name: /^专病包 2$/ })).toBeFocused()
})

test('孕妇胸痛：按钮显示超出范围，弹层写明命中的条件', async ({ page, dsapApp }) => {
  const { pregnantChestPain } = dsapApp.scenarios.cases
  await openDsapScenario(page, dsapApp, pregnantChestPain)
  await selectDsapPatient(page, pregnantChestPain)
  const { packs } = await readDsapPacksAndPrompts(page, dsapApp, pregnantChestPain)
  const outOfScope = packs.packs.filter(pack => pack.activationStatus === 'inapplicable')
  expect(outOfScope.length).toBeGreaterThan(0)
  await page.getByRole('button', { name: '专病包 · 超出范围' }).click()
  const dialog = page.getByRole('dialog', { name: '专病包' })
  for (const pack of outOfScope) {
    const block = dialog.getByRole('region', { name: pack.titleZh })
    await expect(block.getByText('超出范围', { exact: true })).toBeVisible()
    await expect(block.getByText(pack.matchedInapplicables[0]!.factSummaryZh ?? pack.matchedInapplicables[0]!.descriptionZh, { exact: false })).toBeVisible()
  }
})

test('回看已完诊病例：只读，显示就诊当时的知识版本，可用最新知识重看', async ({ page, dsapApp }) => {
  const { highRiskNstemi } = dsapApp.scenarios.cases
  const { replayAsOf } = dsapApp.scenarios
  const detail = doctorCompletedCaseDetailSchema.parse({
    caseId: highRiskNstemi.caseId, clinicalDocuments: [], completedAt: replayAsOf,
    encounter: { id: highRiskNstemi.encounterId, status: 'completed', versionId: '1' },
    laboratoryRequests: [],
    patient: { id: highRiskNstemi.patientId, identifier: 'SYNTHETIC-REPLAY', name: highRiskNstemi.patientName, synthetic: true, versionId: '1' },
    timeline: [],
  })
  await page.route('**/api/his/v1/doctor/completed-cases?*', route => route.fulfill({ json: doctorCompletedCaseListSchema.parse({
    items: [{ caseId: detail.caseId, completedAt: detail.completedAt, encounterId: detail.encounter.id, encounterVersion: '1', patient: detail.patient }],
    page: 1, pageSize: 20, total: 1,
  }) }))
  await page.route(`**/api/his/v1/doctor/completed-cases/${detail.caseId}`, route => route.fulfill({ json: detail }))
  await openDsapScenario(page, dsapApp, highRiskNstemi)
  await page.getByRole('tab', { name: '完诊', exact: true }).click()
  await page.getByRole('button', { name: `查看病例 ${highRiskNstemi.patientName}`, exact: true }).click()
  const replay = await readDsapPacksAndPrompts(page, dsapApp, highRiskNstemi, `timing=encounter-open&asOf=${encodeURIComponent(replayAsOf)}&reevaluateWithLatestKnowledge=true`)
  // Other packs may also have knowledge effective by then; t2dm-renal-care only takes effect on 2026-08-01.
  expect(replay.prompts.historicalReplay?.baselineSnapshotVersions).toMatchObject({ 'coronary-cad': '2026.06.v1' })
  expect(replay.prompts.historicalReplay?.baselineSnapshotVersions).not.toHaveProperty('t2dm-renal-care')
  const latestVersion = replay.prompts.historicalReplay!.latestSnapshotVersions['coronary-cad']!

  await page.getByRole('button', { name: /^专病包 \d+$/ }).click()
  const dialog = page.getByRole('dialog', { name: '专病包' })
  await expect(dialog.getByText('就诊当时 2026.06.v1')).toBeVisible()
  await expect(dialog.getByRole('button', { name: '关闭', exact: true })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: /手动启用/ })).toHaveCount(0)
  await dialog.getByRole('button', { name: '用最新知识重看' }).click()
  await expect(dialog.getByText(`最新 ${latestVersion}`)).toBeVisible()
  const changed = (replay.prompts.reevaluateDiffs ?? []).filter(diff => diff.diffStatus !== 'unchanged')
  for (const diff of changed) await expect(dialog.getByText(new RegExp(`(新增|退役|更新)：${diff.summary.slice(0, 8)}`))).toBeVisible()
  await dialog.getByRole('button', { name: '回到当时' }).click()
  await expect(dialog.getByText('就诊当时 2026.06.v1')).toBeVisible()
})

test('门诊切换页签时专病包重取，且不轮询', async ({ page, dsapApp }) => {
  const { epigastricDiabetesRuleOut } = dsapApp.scenarios.cases
  const packsPath = `/api/his/v1/outpatient/cases/${epigastricDiabetesRuleOut.caseId}/disease-packs`
  let reads = 0
  page.on('request', request => { if (request.method() === 'GET' && new URL(request.url()).pathname === packsPath) reads += 1 })
  await openDsapScenario(page, dsapApp, epigastricDiabetesRuleOut)
  await selectDsapPatient(page, epigastricDiabetesRuleOut)
  await expect(page.getByRole('button', { name: /^专病包 \d+$/ })).toBeVisible()
  await expect.poll(() => reads).toBeGreaterThan(0)
  await page.waitForTimeout(500)
  const before = reads
  await page.getByRole('tab', { name: /^处方/ }).click()
  await expect.poll(() => reads, { message: '切换页签后重取' }).toBeGreaterThan(before)
  // 每个已挂载的读取方各重取一次（头部按钮与检验、诊断页各一份），之后静置不再增加。
  await page.waitForTimeout(1_000)
  const settled = reads
  await page.waitForTimeout(6_000)
  expect(reads).toBe(settled)
})
