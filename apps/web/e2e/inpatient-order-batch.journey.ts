import type { Page } from '@playwright/test'
import { inpatientFullCatalogSchema, inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import { readClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { createDrgBrowserPatient, expect } from './inpatient-drg.fixture.ts'
import { reviewInpatientChangeset } from './inpatient-changeset.fixture.ts'
import { openQueue } from './queue-overlay.fixture.ts'

export async function runInpatientOrderBatchJourney(page: Page, app: { origin: string }, subject: Awaited<ReturnType<typeof createDrgBrowserPatient>>, step: (text: string) => Promise<void> = async () => undefined) {
  const catalog = inpatientFullCatalogSchema.parse(await (await subject.api.get('/api/his/v1/inpatient/clinical-catalog')).json())
  const rejected = catalog.medications.find(item => item.id === 'medication-metformin')!, medication = catalog.medications.find(item => item.id === 'medication-amlodipine')!, service = catalog.services[0]!
  expect(rejected).toBeDefined(); expect(medication).toBeDefined()
  const read = async () => inpatientFullClinicalSchema.parse(await (await page.request.get(app.origin + subject.path + '/clinical')).json())
  const changeUrl = `${app.origin}/api/his/v1/clinical-changesets?${new URLSearchParams({ subjectKind: 'inpatient', subjectId: subject.admissionId })}`
  const readChange = async () => readClinicalChangesetResponseSchema.parse(await (await page.request.get(changeUrl)).json()).changeset!
  let posts = 0, originalKey: string | undefined
  await page.goto(`${app.origin}/inpatient`); await openQueue(page); await page.getByRole('button', { name: `查看${subject.name}`, exact: true }).click()
  await expect(page.getByLabel('医嘱项目', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '开立医嘱', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '开立医嘱', exact: true })
  await dialog.getByLabel('医嘱项目', { exact: true }).fill(rejected.display); await dialog.getByRole('button', { name: `选择${rejected.display}`, exact: true }).click()
  await dialog.getByLabel('医嘱项目', { exact: true }).fill(service.display); await dialog.getByRole('button', { name: `选择${service.display}`, exact: true }).click()
  await dialog.getByRole('region', { name: `待签批：${service.display}`, exact: true }).getByRole('group', { name: '医嘱时效', exact: true }).getByRole('button', { name: '长期', exact: true }).click()
  await expect(dialog.getByRole('button', { name: '完成选择', exact: true })).toBeInViewport()
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await dialog.getByRole('button', { name: '完成选择', exact: true }).click()
  await page.getByRole('button', { name: '签批 (2)', exact: true }).click()
  const summary = page.getByRole('alertdialog', { name: '签批确认（2 项）', exact: true })
  const blocked = summary.getByRole('listitem', { name: rejected.display, exact: true })
  await expect(blocked).toContainText(`${rejected.doses[0]!.doseText} · 频次 ${rejected.frequencyCodes[0]} · 途径 ${rejected.defaultRouteCode} · 每次数量 ${rejected.doses[0]!.quantity} · 长期`)
  await expect(summary.getByRole('button', { name: '确认签批', exact: true })).toBeDisabled()
  expect((await read()).orders).toHaveLength(0)
  await step('预演拦截适应证不符的药品，护理草稿同时保留，没有正式开立')
  await summary.getByRole('button', { name: '返回修改', exact: true }).click()
  await page.getByRole('region', { name: `待签批：${rejected.display}`, exact: true }).getByRole('button', { name: '丢弃草稿', exact: true }).click()
  await page.getByRole('button', { name: '开立医嘱', exact: true }).click()
  await dialog.getByLabel('医嘱项目', { exact: true }).fill(medication.display); await dialog.getByRole('button', { name: `选择${medication.display}`, exact: true }).click()
  const corrected = dialog.getByRole('region', { name: `待签批：${medication.display}`, exact: true })
  await corrected.getByLabel('每次剂量', { exact: true }).fill(`1${medication.unit}`)
  await corrected.getByRole('group', { name: '医嘱时效', exact: true }).getByRole('button', { name: '临时', exact: true }).click()
  await dialog.getByRole('button', { name: '完成选择', exact: true }).click()
  await page.reload(); await openQueue(page); await page.getByRole('button', { name: `查看${subject.name}`, exact: true }).click()
  await expect(page.getByRole('region', { name: `待签批：${medication.display}`, exact: true }).getByLabel('每次剂量', { exact: true })).toHaveValue(`1${medication.unit}`)
  await step('修正药品后刷新，两个服务端草稿保留各自剂量与时效')
  await page.route('**/api/his/v1/clinical-changesets/actions/sign', async route => {
    posts++; originalKey = route.request().headers()['idempotency-key']
    const response = await route.fetch(); expect(response.status()).toBe(200); await route.abort('failed')
  }, { times: 1 })
  await page.getByRole('button', { name: '开立医嘱', exact: true }).click()
  await dialog.getByRole('button', { name: '完成选择', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  const { bar, confirm } = await reviewInpatientChangeset(page, 2)
  await expect(summary.getByRole('listitem', { name: medication.display, exact: true })).toContainText(`1${medication.unit} · 频次 ${medication.frequencyCodes[0]} · 途径 ${medication.defaultRouteCode} · 每次数量 1 · 临时`)
  await expect(blocked).toHaveCount(0)
  await expect(confirm).toBeEnabled()
  await confirm.click()
  await expect(summary).toHaveCount(0)
  await expect(bar.getByRole('button', { name: '签批中…', exact: true })).toHaveCount(0)
  await expect.poll(async () => (await read()).orders.length).toBe(2)
  const committed = (await readChange()).groups.filter(group => group.status === 'committed')
  expect(committed).toHaveLength(2); expect(new Set(committed.map(group => group.executionIdempotencyKey)).size).toBe(2)
  await page.reload(); await openQueue(page); await page.getByRole('button', { name: `查看${subject.name}`, exact: true }).click()
  await expect(page.getByRole('region', { name: '待签批医嘱', exact: true })).toHaveCount(0)
  const result = await read(); expect(posts).toBe(1); expect(originalKey).toBeTruthy(); expect(result.orders).toHaveLength(2)
  expect(result.orders.find(order => order.kind === 'medication')).toMatchObject({ catalogItemId: medication.id, doseQuantity: 1, duration: 'temporary' })
  expect(result.orders.find(order => order.kind === 'service')).toMatchObject({ catalogItemId: service.id, duration: 'long' })
  expect(result.orders.every(order => order.state === 'signed')).toBe(true); expect(result.executions).toEqual([]); expect(result.dispenses).toEqual([]); expect(result.chargesFen).toBe(0)
  await expect(page.getByRole('region', { name: '住院医嘱', exact: true }).getByText('已开立', { exact: true })).toHaveCount(2)
  await step('签批响应丢失后读取原变更与正式医嘱，不重复开立；执行、发药与费用尚未发生')
  return { posts, originalKey, orders: result.orders.map(order => ({ id: order.id, display: order.display, state: order.state })), executions: result.executions.length, chargesFen: result.chargesFen }
}
