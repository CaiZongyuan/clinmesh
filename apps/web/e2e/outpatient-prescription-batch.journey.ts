import { randomUUID } from 'node:crypto'
import { expect, type Page } from '@playwright/test'
import { clinicalCatalogSchema, doctorCaseDetailSchema, diagnosisDraftResponseSchema, confirmDiagnosisResponseSchema } from '@clinmesh/contracts/his'
import { closeQueue, expectConsultationStarted, openQueue } from './queue-overlay.fixture.ts'
import { signChangesetInWorkspace, signInitialOutpatientRecordAndRefresh } from './outpatient-order-gate.fixture.ts'
import { currentRoleHeader } from './request-role.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

export async function runOutpatientPrescriptionBatchJourney({ page, browserApp, consultationCase, step = async () => {} }: {
  page: Page; browserApp: { origin: string; password: string }; consultationCase: { outpatientCaseId: string }
  step?: (caption: string) => Promise<void>
}) {
  const signPosts: Array<{ key: string | undefined; body: unknown }> = []
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'POST' && path === '/api/his/v1/clinical-changesets/actions/sign') {
      signPosts.push({ key: request.headers()['idempotency-key'], body: request.postDataJSON() })
    }
  })
  // 单轨工作面不再直接调用旧草稿端点
  await page.route(/\/recommendations\/(diagnosis|prescription|laboratory|imaging|pathology)$/, route => route.abort('failed'))
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(page)
  await closeQueue(page)
  await signInitialOutpatientRecordAndRefresh(page, browserApp.origin, consultationCase.outpatientCaseId)
  const readCase = async () => {
    const response = await page.request.get(`${browserApp.origin}/api/his/v1/doctor/cases/${consultationCase.outpatientCaseId}`)
    expect(response.status()).toBe(200)
    return doctorCaseDetailSchema.parse(await response.json())
  }
  const catalog = clinicalCatalogSchema.parse(await (await page.request.get(`${browserApp.origin}/api/his/v1/catalogs/clinical`)).json())
  if (!catalog.prescriptionConclusionSupported) throw new Error('Synthetic prescription catalog missing')
  const medications = ['medication-acetaminophen', 'medication-oseltamivir'].map(id => {
    const item = catalog.medications.find(item => item.id === id)
    if (item === undefined) throw new Error(`Missing synthetic medicine ${id}`)
    return item
  })
  const fever = catalog.diagnoses.find(item => item.code === 'R50.9')!
  const influenza = catalog.diagnoses.find(item => item.id === 'diagnosis-influenza')!
  expect(influenza.code).toBe('J10.1')
  expect(medications[0]!.allowedCombinationIds).toContain(medications[1]!.id)
  expect(medications[1]!.allowedCombinationIds).toContain(medications[0]!.id)
  await openWorkspaceTab(page, '诊断')
  await page.getByRole('button', { name: '添加诊断', exact: true }).click()
  const diagnosis = page.getByRole('dialog', { name: '选择诊断', exact: true })
  await diagnosis.getByRole('button', { name: `选择 ${fever.nameZh} ${fever.code}`, exact: true }).click()
  await diagnosis.getByText('确诊', { exact: true }).click()
  await diagnosis.getByRole('button', { name: '加入诊断', exact: true }).click()
  await diagnosis.getByRole('button', { name: '完成选择', exact: true }).click()
  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect(page.getByRole('region', { name: '诊断列表', exact: true })).toBeVisible()
  await openWorkspaceTab(page, '处方')
  const pending = page.getByRole('region', { name: '待签批处方清单', exact: true })
  await step('01 · 门诊医生：同一弹窗连续加入两种药品，逐药核对用法用量')
  await page.getByRole('button', { name: '添加药品', exact: true }).click()
  const composer = page.getByRole('dialog', { name: '选择药品', exact: true })
  for (const [index, medication] of medications.entries()) {
    await composer.getByRole('button', { name: `选择 ${medication.nameZh}`, exact: true }).click()
    await expect(composer.getByLabel('剂量', { exact: true })).toHaveValue(medication.defaultDoseText)
    await composer.getByRole('button', { name: '加入处方', exact: true }).click()
    await expect(composer).toBeVisible()
    await expect(composer.getByText(`待签批 ${index + 1} 项`, { exact: true })).toBeVisible()
  }
  await step('02 · 同窗已准备两种药品，可回看编辑，各行用法独立保留并落库')
  const pendingRows = page.getByRole('region', { name: '处方待签批清单', exact: true })
  const editor = page.getByRole('dialog', { name: '编辑药品', exact: true })
  const changedDose = medications[0]!.allowedDoseTexts.find(dose => dose !== medications[0]!.defaultDoseText)
  if (changedDose === undefined) throw new Error('The synthetic first medicine needs a second allowed dose')
  await pendingRows.getByRole('button', { name: /^编辑待签批药品 / }).first().click()
  await editor.getByLabel('剂量', { exact: true }).fill(changedDose)
  await pendingRows.getByRole('button', { name: /^编辑待签批药品 / }).nth(1).click()
  await expect(editor.getByLabel('剂量', { exact: true })).toHaveValue(medications[1]!.defaultDoseText)
  await pendingRows.getByRole('button', { name: /^编辑待签批药品 / }).first().click()
  await expect(editor.getByLabel('剂量', { exact: true })).toHaveValue(changedDose)
  await editor.getByRole('button', { name: '保存修改', exact: true }).click()
  await expect(editor).toHaveCount(0)
  await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(2)
  const reopen = async () => {
    await page.reload()
    await openQueue(page)
    await page.getByRole('tab', { name: '在诊', exact: true }).click()
    await page.getByRole('button', { name: /^选择病例 / }).click()
    await closeQueue(page)
    await openWorkspaceTab(page, '处方')
    await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(2)
  }
  await step('03 · 关闭及刷新后服务端待签批变更保留两药及修改后的剂量')
  await reopen()
  await page.getByRole('button', { name: '添加药品', exact: true }).click()
  await pendingRows.getByRole('button', { name: /^编辑待签批药品 / }).first().click()
  await expect(editor.getByLabel('剂量', { exact: true })).toHaveValue(changedDose)
  await editor.getByRole('button', { name: '取消', exact: true }).click()
  await step('04 · 一药适应症不符，签批预演硬性拦截整张处方；两行及全部输入保留')
  const signBar = page.locator('[data-changeset-sign-bar="true"]')
  await openWorkspaceTab(page, '诊断')
  await expect(signBar).toBeVisible()
  await signBar.getByRole('button', { name: '签批 (1)', exact: true }).click()
  const summaryDialog = page.getByRole('alertdialog', { name: /^签批确认（/ })
  await expect(summaryDialog).toBeVisible()
  const medicationFact = (medication: (typeof medications)[number], doseText: string) =>
    `${medication.nameZh} · ${doseText} · 频次 ${medication.defaultFrequencyCode} · 途径 ${medication.defaultRouteCode} · 数量 ${medication.defaultQuantity} · 疗程 ${medication.defaultCourseDays} 天`
  await expect(summaryDialog).toContainText(medicationFact(medications[0]!, changedDose))
  await expect(summaryDialog).toContainText(medicationFact(medications[1]!, medications[1]!.defaultDoseText))
  const blockedRow = summaryDialog.getByRole('listitem').filter({
    has: page.getByText(medicationFact(medications[1]!, medications[1]!.defaultDoseText), { exact: true }),
  }).last()
  await expect(blockedRow.getByRole('listitem')).toHaveCount(1)
  await expect(summaryDialog.getByText('拦截', { exact: true })).toBeVisible()
  await expect(summaryDialog.getByRole('button', { name: '确认签批', exact: true })).toBeDisabled()
  await summaryDialog.getByRole('button', { name: '返回修改', exact: true }).click()
  await expect(summaryDialog).toHaveCount(0)
  await openWorkspaceTab(page, '处方')
  expect((await readCase()).medicationConclusion?.prescription).toBeUndefined()
  await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(2)
  const before = await readCase()
  const savedDiagnosis = await page.request.put(`${browserApp.origin}/api/his/v1/encounters/${before.encounter.id}/diagnosis/draft`, {
    headers: { origin: browserApp.origin, 'idempotency-key': randomUUID(), ...(await currentRoleHeader(page, browserApp.origin)) },
    data: { expectedVersions: { [`Encounter/${before.encounter.id}`]: before.encounter.versionId }, input: { expectedDraftVersion: before.diagnosis?.draftVersion ?? 0, entries: [{ catalogItemId: influenza.id, role: 'primary', note: '合成复核：流感伴呼吸道表现。' }] } },
  })
  expect(savedDiagnosis.status(), await savedDiagnosis.text()).toBe(200)
  const diagnosisDraft = diagnosisDraftResponseSchema.parse(await savedDiagnosis.json()).data
  const changed = await page.request.post(`${browserApp.origin}/api/his/v1/encounters/${before.encounter.id}/diagnosis/actions/confirm`, {
    headers: { origin: browserApp.origin, 'idempotency-key': randomUUID(), ...(await currentRoleHeader(page, browserApp.origin)) },
    data: { expectedVersions: { [`Encounter/${before.encounter.id}`]: before.encounter.versionId }, input: { expectedDraftVersion: diagnosisDraft.draftVersion } },
  })
  expect(changed.status(), await changed.text()).toBe(200)
  expect(confirmDiagnosisResponseSchema.parse(await changed.json()).data.confirmation.entries[0]?.catalogItemId).toBe(influenza.id)
  await step('05 · 公开诊断操作复核流感后，刷新核对原两药，重新签批整张处方')
  await reopen()
  expect((await readCase()).diagnosis?.confirmation?.entries[0]?.catalogItemId).toBe(influenza.id)
  const revisedDose = medications[0]!.defaultDoseText
  await pending.getByRole('button', { name: `编辑 ${medications[0]!.nameZh}`, exact: true }).click()
  await expect(editor.getByLabel('剂量', { exact: true })).toHaveValue(changedDose)
  await editor.getByLabel('剂量', { exact: true }).fill(revisedDose)
  await editor.getByRole('button', { name: '保存修改', exact: true }).click()
  await expect(editor).toHaveCount(0)
  await openWorkspaceTab(page, '诊断')
  await page.route('**/api/his/v1/clinical-changesets/actions/sign', async route => {
    const response = await route.fetch()
    expect(response.status()).toBe(200)
    await route.abort('failed')
  }, { times: 1 })
  await expect(signBar).toBeVisible()
  await signBar.getByRole('button', { name: '签批 (1)', exact: true }).click()
  const inlineConfirm = signBar.getByRole('button', { name: '确认签批', exact: true })
  await expect(inlineConfirm.or(summaryDialog)).toBeVisible()
  const confirmation = await summaryDialog.isVisible() ? summaryDialog : signBar
  await expect(confirmation).toContainText(medicationFact(medications[0]!, revisedDose))
  await expect(confirmation).not.toContainText(medicationFact(medications[0]!, changedDose))
  await expect(confirmation).toContainText(medicationFact(medications[1]!, medications[1]!.defaultDoseText))
  const confirm = await summaryDialog.isVisible()
    ? summaryDialog.getByRole('button', { name: '确认签批', exact: true })
    : inlineConfirm
  const [failedConfirmation] = await Promise.all([
    page.waitForEvent('requestfailed', {
      predicate: request => request.method() === 'POST'
        && new URL(request.url()).pathname.endsWith('/clinical-changesets/actions/sign'),
      timeout: 10_000,
    }),
    confirm.click(),
  ])
  expect(failedConfirmation.failure()?.errorText).toBe('net::ERR_FAILED')
  expect(signPosts).toHaveLength(2)
  await step('06 · 整单已在服务端签批生效但响应丢失；刷新后读取服务端正式结果，无重复开具')
  await page.unroute('**/api/his/v1/clinical-changesets/actions/sign')
  await page.reload()
  await openQueue(page)
  await page.getByRole('tab', { name: '在诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await closeQueue(page)
  await openWorkspaceTab(page, '处方')
  await expect(pending.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(0)
  await expect(signBar).toHaveCount(0)
  expect(signPosts).toHaveLength(2)
  const final = await readCase()
  expect(final.medicationConclusion?.prescription?.items.map(item => item.catalogItemId)).toEqual(medications.map(item => item.id))
  expect(final.medicationConclusion?.prescription?.items[0]?.doseText).toBe(revisedDose)
  expect(final.medicationConclusion?.prescription?.items[1]?.doseText).toBe(medications[1]!.defaultDoseText)
  expect(final.medicationConclusion?.prescription?.status).toBe('signed')
  const records = page.getByRole('region', { name: '药品列表', exact: true })
  for (const medication of medications) await expect(records.getByRole('cell', { name: medication.nameZh, exact: true })).toBeVisible()
  await step('07 · 一张正式处方含两种药品且保留更新剂量；响应丢失后无重复开具')
  expect(errors).toEqual([])
  return {
    posts: signPosts.length,
    originalKey: signPosts[1]!.key,
    prescription: final.medicationConclusion!.prescription!,
    pageErrors: errors,
  }
}
