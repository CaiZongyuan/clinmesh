import { editClinicalChangesetRequestSchema } from '@clinmesh/contracts/clinical-proposal'
import { finishInpatientDraftSelection } from './inpatient-changeset.fixture.ts'
import { openInpatientDrgTools, openInpatientDisclosure, selectInpatientStage } from './inpatient-ui.ts'
import { inpatientFullCatalogSchema, inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import { inpatientDrgSimulationSchema, inpatientDrgSimulationInputSchema, inpatientMaterialReservationListSchema, type InpatientDrgSimulationInput } from '@clinmesh/contracts/inpatient-drg-simulation'
import { inpatientDrgPayerReviewPreviewSchema, inpatientDrgPayerReviewListSchema } from '@clinmesh/contracts/inpatient-drg-payer'
import { inpatientRecordSchema } from '@clinmesh/contracts/inpatient-record'
import { inpatientSurgeryCatalogSchema, inpatientSurgeryResponseSchema, inpatientSurgerySchema } from '@clinmesh/contracts/inpatient-surgery'
import { archiveDrgBrowserPatient, createDrgBrowserPatient, expect, test } from './inpatient-drg.fixture.ts'
import { runDrgArchiveJourney } from './inpatient-drg-archive.journey.ts'
import { expectStableDrgPolling } from './inpatient-drg-polling.journey.ts'
import { openQueue } from './queue-overlay.fixture.ts'

test('DRG 多行提示在自动核对期间分组与费用结果保持原位', async ({ page, browserApp }) => {
  const s = await createDrgBrowserPatient(page, browserApp)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`${browserApp.origin}/inpatient`)
  await openQueue(page)
  await page.getByRole('button', { name: `查看${s.name}`, exact: true }).click()
  await selectInpatientStage(page, "DRG 预分组")
  await openInpatientDrgTools(page)
  await expectStableDrgPolling(page, page.getByRole('region', { name: "DRG 预分组", exact: true }), s.path)
})

test('归档后只展示冻结结果，隐藏页签中的旧推演不再显示', async ({ page, request, browserApp }) => {
  await runDrgArchiveJourney({ page, request, browserApp, open: async () => { await page.goto(`${browserApp.origin}/inpatient`) } })
})

test('多手术计划仅按医生选择推演主操作，正式事实与首页保持原样', async ({ page, browserApp }) => {
  const s = await createDrgBrowserPatient(page, browserApp, '合成计划主操作患者')
  const catalog = inpatientSurgeryCatalogSchema.parse(await (await s.api.get('/api/his/v1/inpatient/surgery-catalog')).json())
  const procedure = catalog.procedures.find(item => item.coding.code === '00.6600')!
  const requestPlan = async (reason: string) => {
    const clinical = inpatientFullClinicalSchema.parse(await (await s.api.get(`${s.path}/clinical`)).json())
    const result = inpatientSurgeryResponseSchema.parse(await (await s.api.post(`${s.path}/surgeries/request`, {
      encounterVersion: clinical.encounterVersion, procedureId: procedure.id, catalogVersion: procedure.version,
      surgeryType: 'elective', locationId: 'location-catheterization-lab',
      surgeonPractitionerId: 'practitioner-inpatient-doctor', anesthesiaMethod: 'local-infiltration', preopOrderPolicy: 'continue-active',
      plannedFor: '2026-08-24T15:00:00+08:00', reason,
    })).json()).data
    return result.requests.find(item => item.reason === reason)!
  }
  await requestPlan('合成第一个操作计划')
  await page.goto(`${browserApp.origin}/inpatient`)
  await page.getByRole('button', { name: `查看${s.name}`, exact: true }).click()
  await selectInpatientStage(page, "DRG 预分组")
  await openInpatientDrgTools(page)
  const panel = page.getByRole('region', { name: "DRG 预分组", exact: true })
  const projected = panel.getByRole('region', { name: "做完计划手术后", exact: true })
  await expect(projected).toContainText('预计病组 RA25')
  await expect(panel.getByLabel("计划主操作（仅预计）", { exact: true })).toHaveCount(0)
  const second = await requestPlan('合成第二个操作计划')
  await expect(projected).toContainText('无法预分组')
  await expect(panel.getByRole('region', { name: "费用与支付参考", exact: true })).toContainText('RA15')
  await panel.getByLabel("计划主操作（仅预计）", { exact: true }).click()
  const selectedResponse = page.waitForResponse(response => response.url().endsWith(`${s.path}/drg/simulation`)
    && response.request().postDataJSON().input.primarySurgeryRequestId === second.id)
  await page.getByRole('option', { name: `${procedure.coding.code} · ${procedure.coding.display} · ${second.reason}`, exact: true }).click()
  const result = inpatientDrgSimulationSchema.parse(await (await selectedResponse).json())
  expect(result.grouping.formal).toMatchObject({ status: 'grouped', drgCode: 'RA15' })
  expect(result.grouping.projected).toMatchObject({ status: 'grouped', drgCode: 'RA25' })
  await expect(projected).toContainText('预计病组 RA25')
  const surgery = inpatientSurgerySchema.parse(await (await s.api.get(`${s.path}/surgeries`)).json())
  expect(surgery.executions).toEqual([])
  expect(surgery.requests).toHaveLength(2)
  const record = inpatientRecordSchema.parse(await (await s.api.get(`${s.path}/record`)).json())
  expect(record.snapshot.clinical).toMatchObject({ mainProcedureExecutionId: null, operations: [] })
})

test('外部医嘱变化后费用预计仍标记过期，临床签批独立核对当前事实', async ({ page, browserApp }) => {
  const s = await createDrgBrowserPatient(page, browserApp, '合成主动过期患者')
  const catalog = inpatientFullCatalogSchema.parse(await (await s.api.get('/api/his/v1/inpatient/clinical-catalog')).json())
  const service = catalog.services[0]!
  await page.goto(`${browserApp.origin}/inpatient`)
  await page.getByRole('button', { name: `查看${s.name}`, exact: true }).click()
  await page.getByRole('button', { name: '开立医嘱', exact: true }).click()
  await page.getByLabel('医嘱项目', { exact: true }).fill(service.display)
  await page.getByRole('region', { name: '医嘱项目候选', exact: true }).getByRole('button', { name: new RegExp(service.display) }).click()
  await page.getByRole('button', { name: '费用预计', exact: true }).click()
  const estimate = page.getByRole('region', { name: '费用预计', exact: true })
  const issueButton = page.getByRole('dialog', { name: '开立医嘱', exact: true }).getByRole('button', { name: '完成选择', exact: true })
  await expect(issueButton).toBeEnabled()
  const externalOrder = async () => {
    const clinical = inpatientFullClinicalSchema.parse(await (await s.api.get(`${s.path}/clinical`)).json())
    expect((await s.api.post(`${s.path}/orders/issue`, { encounterVersion: clinical.encounterVersion, duration: 'temporary',
      selection: { kind: 'service', serviceId: service.id, serviceVersion: service.version, quantity: 1 } })).status()).toBe(200)
  }
  await externalOrder()
  await expect(estimate.getByRole('alert')).toContainText('评估已过期')
  await expect(issueButton).toBeEnabled()
  // 费用预计继续要求人工重新审阅；临床签批不使用该预计指纹。
  const cycle = page.waitForResponse(response => response.url().endsWith(`${s.path}/drg/simulation`))
  await cycle
  await expect(issueButton).toBeEnabled()
  await estimate.getByRole('button', { name: '重新预计', exact: true }).click()
  await expect(issueButton).toBeEnabled()
  await externalOrder()
  await expect(estimate.getByRole('alert')).toContainText('评估已过期')
  await expect(issueButton).toBeEnabled()
  expect(inpatientFullClinicalSchema.parse(await (await s.api.get(`${s.path}/clinical`)).json()).orders).toHaveLength(2)
  await estimate.getByRole('button', { name: '重新预计', exact: true }).click()
  await expect(issueButton).toBeEnabled()
  await finishInpatientDraftSelection(page, 1)
  await expect.poll(async () => inpatientFullClinicalSchema.parse(await (await s.api.get(`${s.path}/clinical`)).json()).orders.length).toBe(3)
})

test('当前医嘱草稿隔离迟到评估，取消不签发，重新审阅后签发当前草稿', async ({ page, browserApp }) => {
  const s = await createDrgBrowserPatient(page, browserApp)
  const catalog = inpatientFullCatalogSchema.parse(await (await s.api.get('/api/his/v1/inpatient/clinical-catalog')).json())
  const medication = catalog.medications[0]!, service = catalog.services[0]!
  const money = (fen: number) => new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' }).format(fen / 100)
  await page.goto(`${browserApp.origin}/inpatient`)
  await page.getByRole('button', { name: `查看${s.name}`, exact: true }).click()
  await selectInpatientStage(page, "诊断医嘱")
  await page.getByRole('button', { name: '开立医嘱', exact: true }).click()
  await page.getByLabel('医嘱项目', { exact: true }).fill(medication.display)
  await page.getByRole('region', { name: '医嘱项目候选', exact: true }).getByRole('button', { name: `选择${medication.display}`, exact: true }).click()
  let releaseSave!: () => void, saveStarted!: () => void
  const saveHeld = new Promise<void>(resolve => { releaseSave = resolve })
  const saveEntered = new Promise<void>(resolve => { saveStarted = resolve })
  await page.route('**/api/his/v1/clinical-changesets/actions/edit', async route => {
    const { input } = editClinicalChangesetRequestSchema.parse(route.request().postDataJSON())
    if (input.edits.some(edit => edit.operations?.some(operation => operation.kind === 'set' && operation.fieldPath === 'inpatientOrder.doseText' && operation.value === `1${medication.unit}`))) {
      saveStarted()
      await saveHeld
    }
    await route.continue()
  })
  await page.getByLabel('每次剂量', { exact: true }).fill(`1${medication.unit}`)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const inputs: InpatientDrgSimulationInput[] = []
  await page.route(`**${s.path}/drg/simulation`, async route => {
    const input = inpatientDrgSimulationInputSchema.parse(route.request().postDataJSON().input)
    // 患者头部共用该接口轮询；这里只冻结当前医嘱草稿的预计。
    if (input.medications.length === 0 && input.services.length === 0) { await route.continue(); return }
    inputs.push(input)
    const response = await route.fetch()
    inpatientDrgSimulationSchema.parse(await response.json())
    if (input.medications.length > 0) await held
    await route.fulfill({ response }).catch(() => {})
  })
  try {
    await page.getByRole('button', { name: '费用预计', exact: true }).click()
    await saveEntered
    expect(inputs).toHaveLength(0)
    releaseSave()
    await expect.poll(() => inputs.length).toBe(1)
    await page.getByRole('region', { name: `待签批：${medication.display}`, exact: true }).getByRole('button', { name: '丢弃草稿', exact: true }).click()
    await page.getByLabel('医嘱项目', { exact: true }).fill(service.display)
    await page.getByRole('region', { name: '医嘱项目候选', exact: true }).getByRole('button', { name: new RegExp(service.display) }).click()
    await page.getByRole('button', { name: '费用预计', exact: true }).click()
    const simulation = page.getByRole('region', { name: '费用预计', exact: true })
    await expect(simulation).toContainText(`预计总额 ¥0.00 → ${money(service.priceFen)}`)
    release()
    await expect(simulation).toContainText(`预计总额 ¥0.00 → ${money(service.priceFen)}`)
    expect(inputs[0]!.services).toEqual([])
    expect(inputs[0]!.medications[0]).toMatchObject({ doseText: `1${medication.unit}`, doseQuantity: 1 })
    expect(inputs.at(-1)!.medications).toEqual([])
    await expect(simulation).toContainText('支付参考 RA15 · ¥3,000.00')
    await page.getByRole('button', { name: '收起费用预计', exact: true }).click()
    await expect(simulation).toHaveCount(0)
    expect(inpatientFullClinicalSchema.parse(await (await s.api.get(`${s.path}/clinical`)).json()).orders).toHaveLength(0)
    await page.getByRole('button', { name: '费用预计', exact: true }).click()
    const issueButton = page.getByRole('dialog', { name: '开立医嘱', exact: true }).getByRole('button', { name: '完成选择', exact: true })
    await expect(issueButton).toBeEnabled()
    await finishInpatientDraftSelection(page, 1)
    await expect.poll(async () => inpatientFullClinicalSchema.parse(await (await s.api.get(`${s.path}/clinical`)).json()).orders.length).toBe(1)
  } finally {
    releaseSave()
    release()
    await page.unrouteAll({ behavior: 'wait' })
  }
})

test('护理服务数量大于一时按实际数量预计，修改数量重新模拟并签批当前数量', async ({ page, browserApp }) => {
  const s = await createDrgBrowserPatient(page, browserApp, '合成护理数量预计患者')
  const catalog = inpatientFullCatalogSchema.parse(await (await s.api.get('/api/his/v1/inpatient/clinical-catalog')).json())
  const service = catalog.services[0]!
  const money = (fen: number) => new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' }).format(fen / 100)
  const inputs: InpatientDrgSimulationInput[] = []
  await page.route(`**${s.path}/drg/simulation`, async route => {
    const input = inpatientDrgSimulationInputSchema.parse(route.request().postDataJSON().input)
    if (input.services.length > 0) inputs.push(input)
    const response = await route.fetch()
    expect(response.status()).toBe(200)
    inpatientDrgSimulationSchema.parse(await response.json())
    await route.fulfill({ response })
  })
  try {
    await page.goto(`${browserApp.origin}/inpatient`)
    await page.getByRole('button', { name: `查看${s.name}`, exact: true }).click()
    await page.getByRole('button', { name: '开立医嘱', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '开立医嘱', exact: true })
    await dialog.getByLabel('医嘱项目', { exact: true }).fill(service.display)
    await dialog.getByRole('button', { name: `选择${service.display}`, exact: true }).click()
    const row = dialog.getByRole('region', { name: `待签批：${service.display}`, exact: true })
    const quantity = row.getByRole('spinbutton', { name: '每次数量', exact: true })
    await quantity.fill('3')
    await row.getByRole('button', { name: '费用预计', exact: true }).click()
    const estimate = row.getByRole('region', { name: '费用预计', exact: true })
    await expect(estimate).toContainText(`预计总额 ¥0.00 → ${money(service.priceFen * 3)}`)
    expect(inputs[0]).toEqual({ medications: [], services: [{ serviceId: service.id, serviceVersion: service.version, quantity: 3 }] })
    await quantity.fill('5')
    await quantity.press('Tab')
    await expect(estimate).toContainText(`预计总额 ¥0.00 → ${money(service.priceFen * 5)}`)
    expect(inputs.at(-1)).toEqual({ medications: [], services: [{ serviceId: service.id, serviceVersion: service.version, quantity: 5 }] })
    expect(inpatientFullClinicalSchema.parse(await (await s.api.get(`${s.path}/clinical`)).json()).orders).toHaveLength(0)
    await finishInpatientDraftSelection(page, 1)
    await expect.poll(async () => inpatientFullClinicalSchema.parse(await (await s.api.get(`${s.path}/clinical`)).json()).orders.length).toBe(1)
    const clinical = inpatientFullClinicalSchema.parse(await (await s.api.get(`${s.path}/clinical`)).json())
    expect(clinical.orders[0]).toMatchObject({ kind: 'service', catalogItemId: service.id, doseQuantity: 5 })
    expect(clinical.chargesFen).toBe(0)
  } finally { await page.unrouteAll({ behavior: 'wait' }) }
})

test('实际手术显式引用治疗预留并替换，正式费用与预留不重复计入', async ({ page, browserApp }) => {
  const s = await createDrgBrowserPatient(page, browserApp, '合成预留替换患者')
  const catalog = inpatientSurgeryCatalogSchema.parse(await (await s.api.get('/api/his/v1/inpatient/surgery-catalog')).json())
  const procedure = catalog.procedures[0]!, material = catalog.materials.find(item => item.id === 'material-suture') ?? catalog.materials.find(item => item.display === '合成演示缝合材料')!
  const clinical = inpatientFullClinicalSchema.parse(await (await s.api.get(`${s.path}/clinical`)).json())
  const requested = inpatientSurgeryResponseSchema.parse(await (await s.api.post(`${s.path}/surgeries/request`, { encounterVersion: clinical.encounterVersion,
    procedureId: procedure.id, catalogVersion: procedure.version, surgeryType: 'elective', locationId: 'location-catheterization-lab',
    surgeonPractitionerId: 'practitioner-inpatient-doctor', anesthesiaMethod: 'local-infiltration', preopOrderPolicy: 'continue-active',
    plannedFor: '2026-08-24T15:00:00+08:00', reason: '合成预留替换验证' })).json()).data.requests[0]!
  expect((await s.api.post(`${s.path}/material-reservations`, { encounterVersion: clinical.encounterVersion, materialId: material.id, catalogVersion: material.version,
    quantity: 2, requestId: requested.id, reason: '合成明确替换预留' })).status()).toBe(200)
  expect((await s.api.post(`${s.path}/surgeries/confirm-consent`, {
    requestId: requested.id, expectedRequestVersion: requested.version, expectedDiagnosisRevision: clinical.diagnosis.revision,
    signerRole: 'patient', signerName: s.name, patientChoice: 'agree', note: '合成知情同意已签署',
  })).status()).toBe(200)
  await s.api.login('ward-nurse')
  const consent = inpatientSurgerySchema.parse(await (await s.api.get(`${s.path}/surgeries`)).json()).requests[0]!
  expect((await s.api.post(`${s.path}/surgeries/check-preop`, { requestId: requested.id, expectedRequestVersion: consent.version, note: '合成术前核对完成' })).status()).toBe(200)
  await s.api.login('inpatient-doctor')
  await page.goto(`${browserApp.origin}/inpatient`)
  await page.getByRole('button', { name: `查看${s.name}`, exact: true }).click()
  await selectInpatientStage(page, "手术")
  await page.getByRole('button', { name: '整台补录', exact: true }).click()
  const batchDialog = page.getByRole('dialog', { name: '整台补录', exact: true })
  await batchDialog.getByLabel('实际术式', { exact: true }).click()
  await page.getByRole('option', { name: `${procedure.coding.code} · ${procedure.coding.display}`, exact: true }).click()
  await batchDialog.getByLabel('搜索手术耗材', { exact: true }).fill(material.display)
  await batchDialog.getByRole('button', { name: `添加 ${material.display}`, exact: true }).click()
  await batchDialog.getByLabel('替换治疗预留', { exact: true }).click()
  await page.getByRole('option', { name: `${material.display} × 2 · 合成明确替换预留`, exact: true }).click()
  await expect(batchDialog.getByLabel(`${material.display}实际用量`, { exact: true })).toHaveValue('2')
  await expect(batchDialog.getByLabel(`${material.display}实际用量`, { exact: true })).toBeDisabled()
  await expect(batchDialog.getByLabel('补录依据', { exact: true })).toHaveCount(0)
  await batchDialog.getByRole('button', { name: '记录实际手术', exact: true }).click()
  const done = page.getByRole('region', { name: '最终耗材', exact: true })
  await expect(done).toContainText(procedure.coding.code)
  await expect(done).toContainText(procedure.coding.display)
  expect(inpatientMaterialReservationListSchema.parse(await (await s.api.get(`${s.path}/material-reservations`)).json()).reservations[0]!.status).toBe('replaced')
  const simulation = inpatientDrgSimulationSchema.parse(await (await s.api.post(`${s.path}/drg/simulation`, {})).json())
  expect(simulation.reserved.items).toEqual([])
  expect(simulation.formal.items.filter(item => item.kind === 'material')).toHaveLength(1)
})

test('医保办独立复核入口展示服务端预览，取消不写入，响应丢失刷新后仅恢复原回执', async ({ page, browserApp }) => {
  const s = await createDrgBrowserPatient(page, browserApp)
  await archiveDrgBrowserPatient(s)
  await s.api.login('medical-insurance')
  const clinicalReads: string[] = []
  page.on('request', request => { if (/\/clinical(?:-catalog)?$|\/payments$|\/refunds$/.test(new URL(request.url()).pathname)) clinicalReads.push(request.url()) })
  await page.goto(`${browserApp.origin}/inpatient`)
  const select = () => page.getByRole('region', { name: '核定队列', exact: true }).getByRole('button', { name: new RegExp(s.name) }).click()
  await select()
  const panel = page.getByRole('region', { name: '医保办 DRG 复核', exact: true })
  await expect(panel.getByTestId('drg-payer-preview')).toContainText('模拟核定支付 ¥3,000.00')
  await expect(panel.getByRole('region', { name: '归档时的分组与费用', exact: true })).toContainText('归档支付预估 ¥3,000.00')
  await expect(panel.getByTestId('drg-payer-preview')).toContainText('核定减归档预估 ¥0.00')
  const grouping = panel.getByRole('region', { name: "归档分组", exact: true })
  await grouping.getByText('查看分组依据', { exact: true }).click()
  await expect(grouping).toContainText('命中编码 I10.x09')
  await openInpatientDisclosure(panel, '查看归档病例与编码')
  const sources = panel.getByRole('region', { name: "固定病例与编码来源", exact: true })
  await expect(sources).toContainText('主诊断 I10.x09')
  await sources.getByText('查看固定分组输入与来源', { exact: true }).click()
  await expect(sources).toContainText('nhc-icd10-clinical@2022.r4')
  await expect(sources).toContainText('cn-health:nhc-icd10-clinical@2022.r4:diagnosis:12457')
  await expect(page.getByRole('button', { name: "开立医嘱", exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /退款|收款/ })).toHaveCount(0)
  await panel.getByLabel('核定说明', { exact: true }).fill('合成页面支付参数复核')
  await page.getByRole('region', { name: '当前操作', exact: true }).getByRole('button', { name: "审阅模拟核定", exact: true }).click()
  const dialog = page.getByRole('region', { name: '当前操作', exact: true })
    .filter({ has: page.getByRole('button', { name: '提交模拟核定', exact: true }) })
  await expect(panel.getByTestId('drg-payer-preview')).toContainText('核定与归档费用差额 ¥3,000.00')
  await expect(panel.getByTestId('drg-payer-preview')).toContainText('核定减归档预估 ¥0.00')
  await expect(panel.getByRole('region', { name: "固定病例与编码来源", exact: true })).toContainText('主诊断 I10.x09')
  const expectedPreview = inpatientDrgPayerReviewPreviewSchema.parse(await (await s.api.get(s.path + '/drg/payer-review-preview')).json())
  await expect(panel.getByTestId('drg-payer-preview')).toContainText('模拟核定仅供复核；差额不会自动产生收款或退款。')
  await openInpatientDisclosure(panel, '查看核定参数来源')
  const parameters = panel.locator('summary').filter({ hasText: /^查看核定参数来源$/ }).locator('..')
  await expect(parameters).toContainText(expectedPreview.note)
  await expect(parameters).toContainText(expectedPreview.parameterVersion)
  await dialog.getByRole('button', { name: '返回', exact: true }).click()
  expect(inpatientDrgPayerReviewListSchema.parse(await (await s.api.get(`${s.path}/drg/payer-reviews`)).json()).reviews).toHaveLength(0)
  let posts = 0, originalKey: string | undefined
  await page.route(`**${s.path}/drg/payer-review`, async route => {
    posts++
    originalKey = route.request().headers()['idempotency-key']
    expect(route.request().postDataJSON().input.expectedFingerprint).toBe(expectedPreview.fingerprint)
    expect((await route.fetch()).status()).toBe(200)
    await route.abort('failed')
  })
  await page.getByRole('region', { name: '当前操作', exact: true }).getByRole('button', { name: "审阅模拟核定", exact: true }).click()
  await dialog.getByRole('button', { name: '提交模拟核定', exact: true }).click()
  await expect(panel.getByRole('alert')).toContainText('无法连接科灵脉智服务')
  await dialog.getByRole('button', { name: '返回', exact: true }).click()
  await expect(page.getByRole('region', { name: '待确认操作', exact: true })).toBeVisible()
  await page.reload()
  await select()
  const receipt = page.waitForRequest(request => request.url().includes('/command-receipts?'))
  await page.getByRole('button', { name: '恢复原住院操作', exact: true }).click()
  expect(new URL((await receipt).url()).searchParams.get('idempotencyKey')).toBe(originalKey)
  await expect(panel.getByRole('cell', { name: /合成页面支付参数复核/ })).toBeVisible()
  await expect(panel.getByRole('columnheader', { name: '核定减归档预估', exact: true })).toBeVisible()
  await expect(panel.getByRole('columnheader', { name: '归档支付预估', exact: true })).toBeVisible()
  expect(posts).toBe(1)
  const history = inpatientDrgPayerReviewListSchema.parse(await (await s.api.get(`${s.path}/drg/payer-reviews`)).json()).reviews
  expect(history).toHaveLength(1)
  const recorded = history[0]!
  const sourceDetails = panel.locator('details').filter({ has: page.getByText('查看核定来源', { exact: true }) })
  await sourceDetails.getByText('查看核定来源', { exact: true }).click()
  await expect(sourceDetails).not.toContainText(recorded.id)
  await expect(sourceDetails).not.toContainText(recorded.parameterSetId)
  await expect(sourceDetails).not.toContainText(recorded.frozenRulesId)
  await expect(sourceDetails).toContainText('核定时间')
  await expect(sourceDetails).toContainText(recorded.parameterVersion)
  await expect(sourceDetails).toContainText(recorded.frozenRulesVersion)
  await expect(sourceDetails).toContainText(`归档首页修订 ${recorded.recordRevision}`)
  expect(clinicalReads).toEqual([])
})
