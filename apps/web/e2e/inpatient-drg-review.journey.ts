import { selectInpatientStage } from './inpatient-ui.ts'
import type { Page } from '@playwright/test'
import { inpatientDetailSchema } from '@clinmesh/contracts/inpatient'
import { inpatientMaterialReservationListSchema } from '@clinmesh/contracts/inpatient-drg-simulation'
import { inpatientDrgRecordChecksSchema, inpatientDrgReviewSchema } from '@clinmesh/contracts/inpatient-drg-review'
import { inpatientMaterialEstimateResponseSchema, inpatientMaterialEstimatesSchema } from '@clinmesh/contracts/inpatient-material-estimate'
import { inpatientPciSelectionResponseSchema } from '@clinmesh/contracts/inpatient-pci-selection'
import { inpatientSurgeryResponseSchema } from '@clinmesh/contracts/inpatient-surgery'
import { cancelAutomaticMaterialEstimate, pciAgentParameters } from '../../server/tests/fixtures/inpatient-drg-agent.ts'
import { expect, loginPciBrowser, type PciBrowserApp } from './inpatient-pci.fixture.ts'
import { openQueue } from './queue-overlay.fixture.ts'

export async function prepareDrgReviewBrowser(app: PciBrowserApp) {
  const f = app.fixture, stay = await f.preparePciAdmission([])
  await cancelAutomaticMaterialEstimate(f, stay)
  const selected = await f.request('inpatient-doctor', `${stay.path}/pci-selection/confirm`, { expectedVersion: 0,
    parameters: { ...pciAgentParameters, requestId: stay.requestId } })
  expect(selected.status).toBe(200); inpatientPciSelectionResponseSchema.parse(await selected.json())
  const initialEstimate = (await f.read('inpatient-doctor', `${stay.path}/material-estimates`, inpatientMaterialEstimatesSchema)).estimates[0]!
  expect((await f.request('inpatient-doctor', `${stay.path}/material-estimates/request`, {
    requestId: stay.requestId, expectedRequestVersion: initialEstimate.requestVersion, expectedVersion: initialEstimate.version, expectedBasisFingerprint: initialEstimate.basisFingerprint,
  })).status).toBe(200)
  await expect.poll(async () => (await f.read('inpatient-doctor', `${stay.path}/material-estimates`, inpatientMaterialEstimatesSchema)).estimates[0]?.status).toBe('succeeded')
  const readyEstimate = (await f.read('inpatient-doctor', `${stay.path}/material-estimates`, inpatientMaterialEstimatesSchema)).estimates[0]!
  const savedResponse = await f.request('inpatient-doctor', `${stay.path}/material-estimates/save`, {
    requestId: stay.requestId,
    expectedVersion: readyEstimate.version,
    expectedDraftRevision: readyEstimate.draft?.revision ?? 0,
    expectedBasisFingerprint: readyEstimate.basisFingerprint,
    analysisId: readyEstimate.analysis?.id ?? null,
    items: readyEstimate.analysis!.items.map(item => ({ materialId: item.materialId, catalogVersion: item.catalogVersion, quantity: item.quantity, reason: '医生确认本次用途与预计数量' })),
    note: '合成浏览器人工术前计划确认',
  })
  expect(savedResponse.status).toBe(200)
  const saved = inpatientMaterialEstimateResponseSchema.parse(await savedResponse.json()).data
  const reservations = await f.read('inpatient-doctor', `${stay.path}/material-reservations`, inpatientMaterialReservationListSchema)
  const reservationSet = reservations.reservationSets.find(set => set.requestId === stay.requestId)!
  const confirmed = await f.request('inpatient-doctor', `${stay.path}/material-estimates/confirm`, {
    requestId: stay.requestId,
    expectedVersion: saved.version,
    expectedDraftRevision: saved.draft!.revision,
    expectedBasisFingerprint: saved.basisFingerprint,
    expectedRequestVersion: saved.requestVersion,
    encounterVersion: reservations.encounterVersion,
    expectedReservationFingerprint: reservationSet.fingerprint,
    reason: '合成浏览器人工术前计划确认',
  })
  expect(confirmed.status).toBe(200); inpatientMaterialEstimateResponseSchema.parse(await confirmed.json())
  const confirmedReservations = (await f.read('inpatient-doctor', `${stay.path}/material-reservations`, inpatientMaterialReservationListSchema))
    .reservations.filter(item => item.requestId === stay.requestId && item.status === 'reserved')
  const executionInput = await f.pciExecutionInput({ ...stay, reservations: confirmedReservations })
  const result = await f.request('inpatient-doctor', `${stay.path}/surgeries/execute`, { ...executionInput,
    materials: executionInput.materials.map(item => item.materialId === 'hospital-material-pci-guidewire'
      ? { materialId: item.materialId, catalogVersion: item.catalogVersion, quantity: 2 } : item) })
  expect(result.status).toBe(200)
  const execution = inpatientSurgeryResponseSchema.parse(await result.json()).data.executions[0]!
  await f.confirmMainProcedure(stay, execution.id)
  const admission = (await f.read('inpatient-doctor', stay.path, inpatientDetailSchema)).admission
  return { stay, execution, admission }
}

export async function runDrgReviewJourney(page: Page, app: PciBrowserApp, prepared: Awaited<ReturnType<typeof prepareDrgReviewBrowser>>, open: () => Promise<void>) {
  await loginPciBrowser(page, app, 'inpatient-doctor')
  await open()
  await openQueue(page)
  await page.getByRole('button', { name: `查看${prepared.admission.patientName}`, exact: true }).click()
  await selectInpatientStage(page, '手术')
  const reviewPanel = page.getByRole('region', { name: '术后核查与责任交接', exact: true })
  await expect(reviewPanel).toBeVisible()
  await expect(page.getByRole('region', { name: '最终耗材', exact: true })).toBeVisible()
  const reviewState = await app.fixture.read('inpatient-doctor', prepared.stay.path + '/drg/review', inpatientDrgReviewSchema)
  const extraUseTodo = reviewState.todos.find(item => item.kind === 'extra-use')!
  expect(extraUseTodo).toMatchObject({ ownerRole: 'inpatient-doctor', plannedQuantity: 1, actualQuantity: 2 })
  const todo = reviewPanel.getByRole('listitem').filter({ has: page.getByRole('heading', { name: extraUseTodo.display, exact: true }) })
    .filter({ hasText: '多用 1' }).first()
  await expect(reviewPanel.getByRole('list', { name: '术后核查清单', exact: true })).toBeVisible()
  await todo.getByRole('button', { name: `修改处理说明 ${extraUseTodo.display}`, exact: true }).click()
  await expect(todo.getByLabel('待办处理说明', { exact: true })).toBeVisible()
  await todo.getByRole('button', { name: '看术中登记', exact: true }).click()
  const sourceDialog = page.getByRole('dialog', { name: extraUseTodo.display, exact: true })
  await expect(sourceDialog).toContainText('实际量：2')
  await page.keyboard.press('Escape')
  await expect(sourceDialog).toBeHidden()
  expect((await app.fixture.request('inpatient-doctor', `${prepared.stay.path}/drg/review/todos/act`, {
    todoId: extraUseTodo.id, expectedTodoVersion: extraUseTodo.version, expectedFingerprint: reviewState.fingerprint!, action: 'in-progress', note: '术者正在核实额外一根导丝用途',
  })).status).toBe(200)
  const state = await app.fixture.read('inpatient-doctor', `${prepared.stay.path}/drg/review`, inpatientDrgReviewSchema)
  expect(state.todos.find(item => item.kind === 'extra-use')).toMatchObject({ status: 'in-progress', ownerRole: 'inpatient-doctor' })
  await page.goto('about:blank')
}

export async function runMedicalRecordsReviewJourney(page: Page, app: PciBrowserApp, open: () => Promise<void>) {
  const prepared = await prepareDrgReviewBrowser(app), f = app.fixture
  delete f.options.drgRulesDirectory
  await f.restart()
  await f.runtime.dispatchPending()
  const checks = await f.read('medical-records', `${prepared.stay.path}/drg/record-checks`, inpatientDrgRecordChecksSchema)
  expect(checks.issues.some(issue => issue.kind === 'grouping-incomplete' && issue.ownerRole === 'medical-records')).toBe(true)
  const requestsBefore = app.modelCalls
  await loginPciBrowser(page, app, 'medical-records')
  await open()
  await openQueue(page)
  await page.getByRole('button', { name: `查看${prepared.admission.patientName}`, exact: true }).click()
  await selectInpatientStage(page, '病案')
  await expect(page.getByRole('tab', { name: 'DRG 预分组', exact: true })).toHaveCount(0)
  await expect(page.getByRole('region', { name: '术后核查与责任交接', exact: true })).toHaveCount(0)
  await expect(page.getByRole('region', { name: '病案 DRG 分组复核', exact: true })).toBeVisible()
  expect(app.modelCalls).toBe(requestsBefore)
  await page.goto('about:blank')
}
