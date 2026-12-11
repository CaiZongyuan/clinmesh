import { test, runOutpatientDiagnosisBatchJourney } from './outpatient-diagnosis-batch.fixture.ts'
import { expect } from '@playwright/test'
import { clinicalCatalogSchema, doctorCaseDetailSchema, saveDiagnosisDraftRequestSchema } from '@clinmesh/contracts/his'
import { closeQueue, expectConsultationStarted, openQueue } from './queue-overlay.fixture.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

for (const width of [1600, 390]) test(`两诊断连续加入、主次调整、整组冲突与刷新后原确认恢复 ${width}px`, async ({ page, browserApp, consultationCase }) => {
  await page.setViewportSize({ width, height: 1000 })
  await runOutpatientDiagnosisBatchJourney({ page, browserApp, consultationCase })
})

test('主诊断被真实服务明确拒绝后解冻，保留备注供修正并用新键确认', async ({ page, browserApp, consultationCase }) => {
  await page.setViewportSize({ width: 1600, height: 1000 })
  await runOutpatientDiagnosisBatchJourney({ page, browserApp, consultationCase, rejection: 'primary' })
})

for (const width of [1600, 390]) test(`正式诊断后直接添加新诊断保留旧组及历史 ${width}px`, async ({ page, browserApp, consultationCase }) => {
  await page.setViewportSize({ width, height: 1000 })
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
  await openWorkspaceTab(page, '诊断')
  const readCase = async () => {
    const response = await page.request.get(`${browserApp.origin}/api/his/v1/doctor/cases/${consultationCase.outpatientCaseId}`)
    expect(response.status()).toBe(200)
    return doctorCaseDetailSchema.parse(await response.json())
  }
  const reopen = async () => {
    await page.reload()
    await openQueue(page)
    await page.getByRole('tab', { name: '在诊', exact: true }).click()
    await page.getByRole('button', { name: /^选择病例 / }).click()
    await closeQueue(page)
    await openWorkspaceTab(page, '诊断')
  }
  const catalog = clinicalCatalogSchema.parse(await (await page.request.get(`${browserApp.origin}/api/his/v1/catalogs/clinical`)).json())
  const [primary, secondary, added] = catalog.diagnoses
  if (primary === undefined || secondary === undefined || added === undefined) throw new Error('Three synthetic diagnoses are required')
  const expected = [
    { catalogItemId: primary.id, role: 'primary', verificationStatus: 'confirmed', note: '合成原主诊断备注' },
    { catalogItemId: secondary.id, role: 'secondary', verificationStatus: 'refuted', note: '合成原次诊断备注' },
  ]
  await page.getByRole('button', { name: '添加诊断', exact: true }).click()
  const composer = page.getByRole('dialog', { name: '选择诊断', exact: true })
  for (const [index, diagnosis] of [primary, secondary].entries()) {
    await composer.getByRole('button', { name: `选择 ${diagnosis.nameZh} ${diagnosis.code}`, exact: true }).click()
    await composer.getByLabel('诊断备注', { exact: true }).fill(expected[index]!.note)
    await composer.getByRole('combobox', { name: '诊断状态', exact: true }).click()
    await page.getByRole('option', { name: index === 0 ? '确诊' : '已排除', exact: true }).click()
    await composer.getByRole('button', { name: '加入诊断', exact: true }).click()
  }
  await composer.getByRole('button', { name: '完成选择', exact: true }).click()
  await page.getByRole('button', { name: /^确认选中诊断/ }).click()
  await expect.poll(async () => (await readCase()).diagnosis?.confirmation?.entries).toMatchObject(expected)
  const original = (await readCase()).diagnosis!.confirmation!
  await reopen()
  await page.getByRole('button', { name: '添加诊断', exact: true }).click()
  await expect(composer.getByText('待确认 2 项 · 最多 8 项', { exact: true })).toBeVisible()
  await expect(composer.getByRole('button', { name: `选择 ${primary.nameZh} ${primary.code}`, exact: true })).toBeDisabled()
  await composer.getByRole('button', { name: `选择 ${added.nameZh} ${added.code}`, exact: true }).click()
  await expect(composer.getByRole('button', { name: '次诊断', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await composer.getByLabel('诊断备注', { exact: true }).fill('合成新增诊断备注')
  await composer.getByRole('button', { name: '加入诊断', exact: true }).click()
  await composer.getByRole('button', { name: '完成选择', exact: true }).click()
  expected.push({ catalogItemId: added.id, role: 'secondary', verificationStatus: 'provisional', note: '合成新增诊断备注' })
  await expect.poll(async () => (await readCase()).diagnosis?.draft?.entries).toMatchObject(expected)
  await page.getByRole('button', { name: /^确认修订诊断/ }).click()
  await expect.poll(async () => (await readCase()).diagnosis?.confirmation?.revisionNumber).toBe(2)
  await reopen()
  const final = await readCase()
  expect(final.diagnosis?.confirmation?.entries).toHaveLength(3)
  expect(final.diagnosis?.confirmation?.entries).toEqual(expect.arrayContaining(expected.map(entry => expect.objectContaining(entry))))
  expect(final.diagnosis?.history?.find(revision => revision.id === original.id)?.entries).toEqual(original.entries)
  const records = page.getByRole('region', { name: '诊断列表', exact: true })
  for (const diagnosis of [primary, secondary, added]) await expect(records.getByRole('cell', { name: diagnosis.nameZh, exact: true })).toBeVisible()
})

test('已自动保存的诊断清空失败保留输入，重试成功并退出重登后不再出现', async ({ page, browserApp, consultationCase }) => {
  await page.route(/\/recommendations\/(diagnosis|prescription|laboratory|imaging|pathology)$/, route => route.abort('failed'))
  const login = async () => {
    await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
    await page.getByLabel('账户密码').fill(browserApp.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
  }
  await page.goto(`${browserApp.origin}/consultation`)
  await login()
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(page)
  await closeQueue(page)
  await openWorkspaceTab(page, '诊断')
  const readCase = async () => doctorCaseDetailSchema.parse(await (await page.request.get(
    `${browserApp.origin}/api/his/v1/doctor/cases/${consultationCase.outpatientCaseId}`,
  )).json())
  await page.getByRole('button', { name: '添加诊断', exact: true }).click()
  const composer = page.getByRole('dialog', { name: '选择诊断', exact: true })
  await composer.getByRole('button', { name: '选择 发热，未特指 R50.9', exact: true }).click()
  await composer.getByLabel('诊断备注', { exact: true }).fill('合成诊断：显式丢弃后不应恢复。')
  await composer.getByRole('button', { name: '加入诊断', exact: true }).click()
  await composer.getByRole('button', { name: '完成选择', exact: true }).click()
  await expect.poll(async () => (await readCase()).diagnosis?.draft?.entries.length).toBe(1)
  await expect(page.getByRole('button', { name: '清空手动草稿', exact: true })).toBeEnabled()
  const detail = await readCase()
  const endpoint = `**/encounters/${detail.encounter.id}/diagnosis/draft`
  await page.route(endpoint, async route => {
    const request = saveDiagnosisDraftRequestSchema.parse(route.request().postDataJSON())
    expect(request.input.entries).toEqual([])
    const response = await route.fetch({ postData: JSON.stringify({ ...request, input: { ...request.input, expectedDraftVersion: 0 } }) })
    expect(response.status()).toBe(409)
    await route.fulfill({ response })
  })
  await page.getByRole('button', { name: '清空手动草稿', exact: true }).click()
  await page.getByRole('button', { name: '确认丢弃', exact: true }).click()
  await expect(page.getByRole('alertdialog')).toContainText('清空失败')
  expect((await readCase()).diagnosis?.draft?.entries).toHaveLength(1)
  await page.getByRole('button', { name: '保留草稿', exact: true }).click()
  const pending = page.getByRole('region', { name: '待确认诊断', exact: true })
  await expect(pending.getByRole('checkbox')).toHaveCount(1)
  await page.unroute(endpoint)
  await page.getByRole('button', { name: '清空手动草稿', exact: true }).click()
  await page.getByRole('button', { name: '确认丢弃', exact: true }).click()
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await expect(pending.getByRole('checkbox')).toHaveCount(0)
  expect((await readCase()).diagnosis?.draft).toBeUndefined()
  await page.getByRole('button', { name: '用户菜单', exact: true }).click()
  await page.getByRole('menuitem', { name: '退出登录', exact: true }).click()
  await login()
  await openQueue(page)
  await page.getByRole('tab', { name: '在诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await closeQueue(page)
  await openWorkspaceTab(page, '诊断')
  await expect(pending.getByRole('checkbox')).toHaveCount(0)
  expect((await readCase()).diagnosis?.draft).toBeUndefined()
})
