import { expect, openDsapScenario, selectDsapPatient, test } from './dsap.fixture.ts'

test.describe.configure({ timeout: 180_000 })

test('套用含双抗的组套：药品行下出出血风险提示，不采纳必须填原因并留审计', async ({ page, dsapApp }) => {
  const { highRiskNstemi } = dsapApp.scenarios.cases
  await openDsapScenario(page, dsapApp, highRiskNstemi, [highRiskNstemi])
  await selectDsapPatient(page, highRiskNstemi)
  await page.getByRole('tab', { name: /^处方/ }).click()

  const promptsPath = `/api/his/v1/doctor/cases/${highRiskNstemi.caseId}/clinical-prompts`
  const risk = await (await page.request.get(`${dsapApp.origin}${promptsPath}?timing=order-draft-select&selectedTemplateId=cad-pci-secondary-prevention`)).json() as {
    cards: Array<{ attachTargets?: { catalogItemIds: string[] }; cardId: string; category: string; detail: string }>
  }
  const card = risk.cards.find(item => item.category === 'order-set-risk')!
  expect(card.attachTargets?.catalogItemIds.length).toBeGreaterThan(0)
  await expect(page.locator('[data-order-set-risk]')).toHaveCount(0)

  await page.getByRole('button', { name: '套用组套', exact: true }).click()
  await page.getByRole('button', { name: '套用专病组套', exact: true }).click()
  // 同一张风险卡挂到组套里的每个双抗药品行下（阿司匹林、氯吡格雷各一行），不是单独的卡片区。
  const notes = page.locator('[data-order-set-risk=""]')
  await expect(notes).toHaveCount(card.attachTargets!.catalogItemIds.length)
  await expect(notes.first()).toContainText(card.detail)
  const note = notes.first()

  await note.getByRole('button', { name: '不采纳', exact: true }).click()
  const dismissPopover = page.locator('[data-pack-dismiss-popover]')
  await expect(dismissPopover).toBeVisible()
  await expect(dismissPopover.getByRole('button', { name: '临床指征不符', exact: true })).toBeVisible()
  await dismissPopover.getByRole('button', { name: '自定义原因…', exact: true }).click()
  const confirm = dismissPopover.getByRole('button', { name: '确认不采纳', exact: true })
  await expect(confirm).toBeDisabled()
  await dismissPopover.getByLabel('不采纳原因', { exact: true }).click()
  await page.getByRole('option').first().click()
  await expect(confirm).toBeDisabled()
  await dismissPopover.getByLabel(/医学说明/).fill('已核对既往无出血史并合用质子泵抑制剂')
  const dismissed = page.waitForResponse(response => response.request().method() === 'POST' && response.url().includes('/dismiss'))
  await confirm.click()
  const response = await dismissed
  expect(response.status()).toBe(200)
  const body = await response.json() as { auditId: string; data: { cardId: string; dismissal: { auditId: string; note: string; reasonCode: string } } }
  expect(body.auditId).toBeTruthy()
  expect(body.data.cardId).toBe(card.cardId)
  expect(body.data.dismissal).toMatchObject({ auditId: expect.any(String), note: '已核对既往无出血史并合用质子泵抑制剂' })
  expect(JSON.parse(response.request().postData()!).input).toMatchObject({ reasonCode: body.data.dismissal.reasonCode, timing: 'order-draft-select' })

  await expect(page.locator('[data-order-set-risk="dismissed"]')).toHaveCount(card.attachTargets!.catalogItemIds.length)
  await expect(page.locator('[data-order-set-risk="dismissed"]').first()).toContainText('已核对既往无出血史并合用质子泵抑制剂')
  const after = await (await page.request.get(`${dsapApp.origin}${promptsPath}?timing=order-draft-select&selectedTemplateId=cad-pci-secondary-prevention&includeDismissed=true`)).json() as {
    cards: Array<{ cardId: string; dismissal: { reasonCode: string } | null; status: string }>
  }
  expect(after.cards.find(item => item.cardId === card.cardId)).toMatchObject({ dismissal: { reasonCode: body.data.dismissal.reasonCode }, status: 'dismissed' })
})
