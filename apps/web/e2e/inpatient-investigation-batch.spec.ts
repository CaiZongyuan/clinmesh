import { inpatientInvestigationCatalogSchema, inpatientInvestigationsSchema } from '@clinmesh/contracts/inpatient-investigations'
import { previewClinicalChangesetSignResponseSchema, readClinicalChangesetResponseSchema, signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { test, expect } from './inpatient-investigation.fixture.ts'
import { prepareInpatientInvestigations } from './inpatient-investigation-batch.journey.ts'
import { finishInpatientDraftSelection } from './inpatient-changeset.fixture.ts'
import { selectInpatientStage } from './inpatient-ui.ts'

test('同类住院检查服务端保存、刷新后签批，丢失签批响应也不重复开单，存储受限仍可退出', async ({ page, browserApp, source }) => {
  const { admission, path } = await prepareInpatientInvestigations(page, browserApp, source)
  const open = async () => {
    await page.goto(`${browserApp.origin}/inpatient`)
    await page.getByRole('button', { name: `查看${admission.patientName}`, exact: true }).click()
    await selectInpatientStage(page, '检查检验')
    await page.getByRole('button', { name: '开立住院检查', exact: true }).click()
    return page.getByRole('dialog', { name: '开立住院检查', exact: true })
  }
  let dialog = await open()
  await dialog.getByRole('button', { name: '选择合成白细胞计数', exact: true }).click()
  await dialog.getByRole('button', { name: '选择合成血红蛋白', exact: true }).click()
  await expect(dialog.getByRole('region', { name: /^待签批：/ })).toHaveCount(2)
  await page.reload(); dialog = await open()
  await expect(dialog.getByRole('region', { name: /^待签批：/ })).toHaveCount(2)
  const posts: string[] = []
  await page.route('**/api/his/v1/clinical-changesets/actions/sign', async route => {
    posts.push(route.request().headers()['idempotency-key']!)
    const response = await route.fetch(); expect(response.status()).toBe(200)
    await route.abort('failed')
  }, { times: 1 })
  await finishInpatientDraftSelection(page, 2)
  expect(posts).toHaveLength(1)
  const read = async () => inpatientInvestigationsSchema.parse(await (await page.request.get(`${browserApp.origin}${path}/investigations`)).json())
  await expect.poll(async () => (await read()).laboratoryRequests.length).toBe(2)
  const changesetUrl = `${browserApp.origin}/api/his/v1/clinical-changesets?${new URLSearchParams({ subjectKind: 'inpatient', subjectId: admission.id })}`
  const before = readClinicalChangesetResponseSchema.parse(await (await page.request.get(changesetUrl)).json()).changeset!
  expect(before.groups.filter(group => group.status === 'committed')).toHaveLength(2)
  const keys = before.groups.map(group => group.executionIdempotencyKey)
  expect(new Set(keys).size).toBe(2)
  await page.reload(); await page.getByRole('button', { name: `查看${admission.patientName}`, exact: true }).click()
  await selectInpatientStage(page, '检查检验')
  await expect(page.getByRole('region', { name: '待签批住院检查', exact: true })).toHaveCount(0)
  const after = readClinicalChangesetResponseSchema.parse(await (await page.request.get(changesetUrl)).json()).changeset!
  expect(after.groups.map(group => group.executionIdempotencyKey)).toEqual(keys)
  const state = await read(); expect(state.laboratoryRequests).toHaveLength(2)
  expect(state.laboratoryRequests.every(request => request.status === 'issued')).toBe(true); expect(state.sent).toEqual([]); expect(posts).toHaveLength(1)
  await page.evaluate(() => { Object.defineProperty(window, 'sessionStorage', { configurable: true, get() { throw new DOMException('Synthetic storage policy', 'SecurityError') } }) })
  await page.getByRole('button', { name: '用户菜单', exact: true }).click()
  await page.getByRole('menuitem', { name: '退出登录', exact: true }).click()
  await expect(page.getByRole('heading', { name: '登录科灵脉智', exact: true })).toBeVisible()
  await expect(page.getByText(admission.patientName, { exact: true })).toHaveCount(0)
  expect((await page.request.get(`${browserApp.origin}/api/auth/context`)).status()).toBe(401)
})

test('目录冲突由签批预演拦截，刷新重选后保留另一项并且不重复生成申请', async ({ page, browserApp, source }) => {
  const { admission, path } = await prepareInpatientInvestigations(page, browserApp, source)
  const catalog = inpatientInvestigationCatalogSchema.parse(await (await page.request.get(`${browserApp.origin}/api/his/v1/inpatient/investigation-catalog`)).json())
  const changed = catalog.items.find(item => item.display === '合成白细胞计数')!
  await page.goto(`${browserApp.origin}/inpatient`); await page.getByRole('button', { name: `查看${admission.patientName}`, exact: true }).click()
  await selectInpatientStage(page, '检查检验'); await page.getByRole('button', { name: '开立住院检查', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '开立住院检查', exact: true })
  await dialog.getByRole('button', { name: '选择合成白细胞计数', exact: true }).click(); await dialog.getByRole('button', { name: '选择合成血红蛋白', exact: true }).click()
  browserApp.runtime.database.driver.prepare("UPDATE hospital_service_catalog SET version=version+1, config_json=json_set(config_json,'$.laboratoryService.version',version+1) WHERE service_id=?").run(changed.id)
  await dialog.getByRole('button', { name: '完成选择', exact: true }).click()
  let release: () => void = () => undefined
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/his/v1/clinical-changesets/actions/preview-sign', async route => { await held; await route.continue() }, { times: 1 })
  const previewResponse = page.waitForResponse(response => response.url().endsWith('/clinical-changesets/actions/preview-sign') && response.request().method() === 'POST')
  await page.getByRole('button', { name: '签批 (2)', exact: true }).click()
  const busy = page.getByRole('button', { name: '校验中…', exact: true })
  try { await expect(busy).toBeDisabled(); await expect(busy).toHaveAttribute('aria-busy', 'true'); await expect(busy.locator('[data-slot="spinner"]')).toBeVisible(); expect(await busy.evaluate(element => getComputedStyle(element).borderTopStyle)).not.toBe('dashed') } finally { release() }
  const preview = previewClinicalChangesetSignResponseSchema.parse(await (await previewResponse).json())
  const summary = page.getByRole('alertdialog', { name: '签批确认（2 项）', exact: true })
  if (preview.degraded) {
    await expect(summary).toContainText('部分安全校验将在签批执行时进行')
    const signed = page.waitForResponse(response => response.url().endsWith('/clinical-changesets/actions/sign') && response.request().method() === 'POST')
    await summary.getByRole('button', { name: '确认签批', exact: true }).click()
    const result = signClinicalChangesetResponseSchema.parse(await (await signed).json()).data
    expect(result.outcome).toBe('partial-attention-required')
    expect(result.changeset.groups.find(group => group.payload.catalogItemId === changed.id)).toMatchObject({ status: 'failed', error: { code: 'INPATIENT_INVESTIGATION_CATALOG_CONFLICT' } })
    await page.getByRole('button', { name: '回到草稿', exact: true }).click()
    await expect(page.getByRole('region', { name: '待处理签批异常', exact: true })).toHaveCount(0)
  } else {
    await expect(summary).toContainText(/目录|版本/)
    await expect(summary.getByRole('button', { name: '确认签批', exact: true })).toBeDisabled()
    await summary.getByRole('button', { name: '返回修改', exact: true }).click()
  }
  expect(inpatientInvestigationsSchema.parse(await (await page.request.get(`${browserApp.origin}${path}/investigations`)).json()).laboratoryRequests).toHaveLength(0)
  await page.getByRole('button', { name: '开立住院检查', exact: true }).click(); await dialog.getByRole('button', { name: '刷新目录', exact: true }).click()
  await expect(dialog.getByRole('button', { name: '刷新目录', exact: true })).toBeEnabled()
  await dialog.getByRole('region', { name: '待签批：合成白细胞计数', exact: true }).getByRole('button', { name: '丢弃草稿', exact: true }).click()
  await dialog.getByRole('button', { name: '选择合成白细胞计数', exact: true }).click()
  await finishInpatientDraftSelection(page, 2)
  const state = inpatientInvestigationsSchema.parse(await (await page.request.get(`${browserApp.origin}${path}/investigations`)).json())
  expect(state.laboratoryRequests).toHaveLength(2); expect(new Set(state.laboratoryRequests.map(request => request.id)).size).toBe(2); expect(state.sent).toEqual([])
})
