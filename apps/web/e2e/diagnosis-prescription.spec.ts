import { openWorkspaceTab } from './workspace-tabs.fixture.ts'
import {
  addInlineDiagnosis,
  addInlineMedication,
  setInlineDiagnosisNote,
  setInlineDiagnosisStatus,
  setInlineMedicationCourseDays,
  setInlineMedicationDose,
  setInlineMedicationFrequency,
  setInlineMedicationQuantity,
} from './outpatient-inline-order.fixture.ts'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { editClinicalChangesetRequestSchema, prescriptionSheetGroupPayloadSchema, readClinicalChangesetResponseSchema, signClinicalChangesetRequestSchema } from '@clinmesh/contracts/clinical-proposal'
import {
  billingCaseSchema,
  billingQueueSchema,
  clinicalCatalogSchema,
  doctorCaseDetailSchema,
  encounterCompletionPreviewSchema,
  encounterCompletionResponseSchema,
  pharmacyQueueSchema,
} from '@clinmesh/contracts/his'
import type { ReferenceMedicationProduct } from '@clinmesh/contracts/reference-data'
import { CLINICAL_PROPOSAL_PORT } from '../../server/src/modules/clinical-proposal/index.ts'
import { IDENTITY_PORT } from '../../server/src/modules/identity/ports.ts'
import { OUTPATIENT_CHANGESET_EXECUTOR_PORT } from '../../server/src/modules/outpatient/ports.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { signInCashier, submitPayment } from './billing-payments.fixture.ts'
import { test as base, expect } from './fixtures.ts'
import { createInvestigationReferenceDatabase } from './investigation-workspace.fixture.ts'
import { signChangesetInWorkspace, signInitialOutpatientRecordAndRefresh, signInitialOutpatientRecordByApi } from './outpatient-order-gate.fixture.ts'
import { closeQueue, expectConsultationStarted, openQueue } from './queue-overlay.fixture.ts'
import { currentRoleHeader } from './request-role.ts'

const products: ReferenceMedicationProduct[] = [10, 20].map(count => ({
  id: `synthetic-acetaminophen-${count}`, code: `synthetic-acetaminophen-${count}`, genericName: '对乙酰氨基酚片',
  approvalNumber: '国药准字H20260001', brandName: '合成退热药', dosageForm: '片剂', manufacturer: '合成制药厂',
  packageDescription: `${count}片/盒`, sourceLocator: `synthetic:browser:acetaminophen:${count}`,
  status: 'active', strength: '500 mg', system: 'https://clinmesh.example.com/medications', version: '1',
}))

const test = base.extend<{ consultationCase: Awaited<ReturnType<typeof startConsultationCase>> }>({
  browserApp: async ({ webRoot }, use) => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-prescription-e2e-'))
    try {
      const referenceDatabasePath = await createInvestigationReferenceDatabase(directory, products)
      const app = await startBrowserServer(webRoot, {
        extraEnabledModules: ['clinical-proposal'],
        activeReferenceReleaseId: 'investigation-e2e-v1', referenceDatabasePath,
        patientPersonaModel: 'synthetic-persona', syntheaProvider: new StubSyntheaProvider(),
        chatCompletionsProvider: { completeJson: async input => {
          if (input.schemaName === 'patient_persona') {
            return { model: input.model, content: JSON.stringify(persona) }
          }
          if (input.schemaName === 'clinical_document_quality' || input.schemaName === 'clinical_document_quality_verification') {
            const payload = z.object({ agentFacts: z.array(z.object({ id: z.string() })), issues: z.array(z.unknown()).optional() }).parse(input.userPayload)
            return {
              model: input.model,
              content: JSON.stringify({
                issues: input.schemaName === 'clinical_document_quality_verification'
                  ? (payload.issues ?? []).map((_, index) => ({ index, supported: true }))
                  : [],
                agentFactChecks: payload.agentFacts.map(fact => ({ id: fact.id, supported: true })),
              }),
            }
          }
          throw new Error(`Unexpected schema: ${input.schemaName}`)
        } },
      })
      try { await use(app) }
      finally { await app.close() }
    } finally { await rm(directory, { recursive: true, force: true }) }
  },
  consultationCase: async ({ browserApp }, use) => {
    await use(await startConsultationCase(browserApp.runtime, browserApp.password, browserApp.origin))
  },
})

for (const width of [1280, 390]) test(`keeps manual diagnosis and prescription issuance available when Agent reads fail at ${width}px`, async ({ page, browserApp, consultationCase }) => {
  const errors: string[] = []
  const signRequests: unknown[] = []
  const editRequests: z.infer<typeof editClinicalChangesetRequestSchema>[] = []
  await page.route(/\/recommendations\/(diagnosis|prescription|laboratory|imaging|pathology)$/, route => route.abort('failed'))
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/his/v1/clinical-changesets/actions/sign') {
      signRequests.push(signClinicalChangesetRequestSchema.parse(request.postDataJSON()))
    }
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/his/v1/clinical-changesets/actions/edit') {
      editRequests.push(editClinicalChangesetRequestSchema.parse(request.postDataJSON()))
    }
  })
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewportSize({ width, height: 900 })
  await page.goto(`${browserApp.origin}/consultation`)
  await page.getByLabel('账户邮箱').fill('doctor@demo.clinmesh.local')
  await page.getByLabel('账户密码').fill(browserApp.password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()

  await page.getByRole('button', { name: /^选择病例 / }).click()
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(page)

  const queueNavigation = page.getByRole('tablist', { name: '门诊诊疗', exact: true })
  await openQueue(page)
  for (const [label, text] of [['在诊', '在诊1'], ['待诊', '待诊'], ['完诊', '完诊']]) {
    await expect(queueNavigation.getByRole('tab', { name: label!, exact: true })).toHaveText(text!)
  }
  const widths = await queueNavigation.getByRole('tab').evaluateAll(elements => elements.map(element => element.getBoundingClientRect().width))
  expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1)
  await closeQueue(page)
  await signInitialOutpatientRecordAndRefresh(page, browserApp.origin, consultationCase.outpatientCaseId)
  const readCase = async () => {
    const response = await page.request.get(`${browserApp.origin}/api/his/v1/doctor/cases/${consultationCase.outpatientCaseId}`)
    expect(response.status()).toBe(200)
    return doctorCaseDetailSchema.parse(await response.json())
  }
  const readChangeset = async () => {
    const response = await page.request.get(`${browserApp.origin}/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=${encodeURIComponent(consultationCase.outpatientCaseId)}`)
    expect(response.status()).toBe(200)
    return readClinicalChangesetResponseSchema.parse(await response.json()).changeset
  }
  const catalog = clinicalCatalogSchema.parse(await (await page.request.get(`${browserApp.origin}/api/his/v1/catalogs/clinical`)).json())
  if (!catalog.prescriptionConclusionSupported) throw new Error('The synthetic case must support independent prescriptions')
  const medication = catalog.medications.find(item => item.id === 'medication-acetaminophen')
  const diagnosis = catalog.diagnoses.find(item => item.code === 'R50.9')
  if (medication === undefined || diagnosis === undefined) throw new Error('The synthetic fixture must provide the fever and acetaminophen pair')

  await openWorkspaceTab(page, '诊断')
  const diagnosisSection = page.locator('[data-agent-section="diagnosis"]')
  const diagnosisEntry = diagnosisSection.getByRole('region', { name: '填写诊断', exact: true })
  const pendingDiagnoses = page.getByRole('region', { name: '待签批诊断清单', exact: true })
  const dxCombobox = diagnosisSection.getByRole('combobox', { name: '添加诊断', exact: true })
  await expect(diagnosisEntry).toBeVisible()
  await expect(dxCombobox).toBeVisible()
  await addInlineDiagnosis(page, {
    query: diagnosis.nameZh,
    name: diagnosis.nameZh,
    code: diagnosis.code,
    note: '合成病例：根据当前问诊与查体确认。',
  })
  const statusTrigger = pendingDiagnoses.getByRole('button', { name: `诊断状态 ${diagnosis.nameZh}`, exact: true })
  await expect(statusTrigger).toContainText('初步诊断')
  const triggerBox = await statusTrigger.boundingBox()
  await statusTrigger.click()
  const statusPopover = page.getByRole('dialog', { name: '切换诊断状态', exact: true })
  const suspectedOption = statusPopover.getByRole('button', { name: '疑似/待查', exact: true })
  await expect(suspectedOption).toBeVisible()
  const suspectedBox = await suspectedOption.boundingBox()
  expect(triggerBox).not.toBeNull()
  expect(suspectedBox).not.toBeNull()
  expect(suspectedBox!.y).toBeGreaterThanOrEqual(triggerBox!.y + triggerBox!.height - 1)
  await statusPopover.getByRole('button', { name: '初步诊断', exact: true }).click()
  await expect(statusPopover).toHaveCount(0)
  await expect(pendingDiagnoses).toContainText(diagnosis.nameZh)
  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  const list = page.getByRole('region', { name: '诊断列表', exact: true })
  await expect(list).toBeVisible()
  expect((await readCase()).diagnosis?.confirmation?.revisionNumber).toBe(1)
  await openWorkspaceTab(page, '处方')
  await expect(page.getByText('主诊断仍为初步', { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: '去确认诊断', exact: true }).click()
  const verify = page.getByRole('dialog', { name: '切换诊断状态', exact: true })
  await expect(verify.getByRole('button', { name: '初步诊断', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await verify.getByRole('button', { name: '初步诊断', exact: true }).click()
  await expect(page.getByRole('button', { name: '去确认诊断' })).toBeFocused()
  await page.getByRole('button', { name: '无需用药', exact: true }).click()
  await expect(page.getByText('主诊断仍为初步', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '开具处方', exact: true }).click()
  await openWorkspaceTab(page, '诊断')
  await expect(pendingDiagnoses).toContainText(diagnosis.nameZh)
  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect(list).toContainText('主诊断')
  await expect(list).toContainText('初步诊断')
  expect((await readCase()).diagnosis?.confirmation?.revisionNumber).toBe(2)
  await page.getByRole('button', { name: /^完诊核对/ }).click()
  const row = page.getByRole('region', { name: '完诊清单' }).getByRole('listitem').filter({ hasText: '主诊断仍为初步' })
  await row.getByRole('button').click()
  await expect(list.locator('[data-primary-verification]')).toBeFocused()
  await list.getByRole('button', { name: `核实主诊断 · ${diagnosis.nameZh}` }).click()
  await expect(page.getByRole('dialog', { name: '切换诊断状态', exact: true })).toBeVisible()
  await setInlineDiagnosisStatus(page, diagnosis.nameZh, '确诊')
  await setInlineDiagnosisNote(page, diagnosis.nameZh, '合成病例：复核后补充诊断说明。')
  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect.poll(async () => (await readCase()).diagnosis?.confirmation?.revisionNumber).toBe(3)
  expect((await readCase()).diagnosis?.confirmation?.entries[0]?.verificationStatus).toBe('confirmed')
  expect((await readCase()).diagnosis?.confirmation?.entries[0]?.note).toBe('合成病例：复核后补充诊断说明。')
  await expect(list.getByRole('cell', { name: '合成病例：复核后补充诊断说明。', exact: true })).toBeVisible()
  await list.getByRole('button', { name: '查看修改历史', exact: true }).click()
  const dxHistoryDialog = page.getByRole('dialog', { name: '诊断修改历史', exact: true })
  await expect(dxHistoryDialog).toBeVisible()
  await expect(dxHistoryDialog.getByRole('region', { name: '诊断版本 3', exact: true })).toContainText('初步诊断 → 确诊')
  await expect(dxHistoryDialog.getByRole('region', { name: '诊断版本 1', exact: true })).toContainText('初次记录')
  await page.keyboard.press('Escape')
  await expect(dxHistoryDialog).toHaveCount(0)
  await expect(list.getByLabel('搜索本次诊断')).toHaveCount(0)
  await expect(list.getByRole('group', { name: '筛选诊断' })).toHaveCount(0)
  expect((await readCase()).diagnosis?.confirmation?.entries).toHaveLength(1)
  await dxCombobox.click()
  const dxListbox = page.getByRole('listbox', { name: '添加诊断', exact: true })
  await expect(dxListbox.getByRole('option', { name: new RegExp(`${diagnosis.nameZh}.*${diagnosis.code}`) })).toBeVisible()
  await dxCombobox.fill('没有匹配项')
  await expect(dxListbox.getByText('没有匹配的诊断记录', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dxListbox).toHaveCount(0)

  await openWorkspaceTab(page, '处方')
  const pendingPrescription = page.getByRole('region', { name: '待签批处方清单', exact: true })
  const medCombobox = pendingPrescription.getByRole('combobox', { name: '搜索并添加药品', exact: true })
  await expect(medCombobox).toBeVisible()
  await expect(pendingPrescription.getByRole('button', { name: '本院药房', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await medCombobox.click()
  const localMedList = page.getByRole('listbox', { name: '搜索并添加药品', exact: true })
  await expect(localMedList.getByRole('option', { name: new RegExp(medication.nameZh) })).toContainText('¥1.20')
  await expect(localMedList.getByRole('option', { name: /磷酸奥司他韦胶囊/ })).toContainText('75 mg · 10粒/盒')
  await page.keyboard.press('Escape')
  await pendingPrescription.getByRole('button', { name: '国家参考目录', exact: true }).click()
  await expect(pendingPrescription.getByRole('button', { name: '国家参考目录', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await addInlineMedication(page, {
    name: medication.nameZh,
    query: medication.nameZh,
    optionMatcher: new RegExp(`${medication.nameZh}.*10片/盒`),
  })
  await expect(pendingPrescription.getByTestId('prescription-split-preview')).toContainText('1 张外延处方')
  await expect(pendingPrescription.getByText('外延药不在本院计费', { exact: true })).toBeVisible()
  await expect(pendingPrescription).toContainText(medication.nameZh)
  await expect(pendingPrescription.getByRole('button', { name: `包装 ${medication.nameZh}`, exact: true })).toContainText('10片/盒')
  await setInlineMedicationDose(page, medication.nameZh, medication.defaultDoseText)
  await setInlineMedicationFrequency(page, medication.nameZh, medication.defaultFrequencyCode)
  await setInlineMedicationCourseDays(page, medication.nameZh, medication.defaultCourseDays)
  await setInlineMedicationQuantity(page, medication.nameZh, medication.defaultQuantity)

  const editPath = '**/clinical-changesets/actions/edit'
  let rejectedSave = false
  await page.route(editPath, route => {
    if (!rejectedSave && route.request().method() === 'POST') {
      rejectedSave = true
      return route.abort('failed')
    }
    return route.continue()
  })
  await pendingPrescription.getByRole('button', { name: `${medication.nameZh} 单次剂量`, exact: true }).click()
  const dosePopover = page.getByRole('dialog', { name: '单次剂量', exact: true })
  const customDoseInput = dosePopover.getByLabel(`${medication.nameZh} 自定义剂量`, { exact: true })
  await expect(customDoseInput).toHaveValue(medication.defaultDoseText)
  await customDoseInput.fill('500 mg（合成新输入）')
  await dosePopover.getByRole('button', { name: '应用', exact: true }).click()
  await expect(dosePopover).toBeVisible()
  await expect(customDoseInput).toHaveValue('500 mg（合成新输入）')
  await expect(dosePopover.getByRole('button', { name: '应用', exact: true })).toBeEnabled()
  expect(rejectedSave).toBe(true)
  await dosePopover.getByRole('button', { name: '应用', exact: true }).click()
  await expect(dosePopover).toHaveCount(0)
  await expect(pendingPrescription).toContainText('500 mg（合成新输入）')
  await expect.poll(async () => {
    const group = (await readChangeset())?.groups.find(item => item.groupKind === 'prescription-sheet' && item.status === 'draft')
    return group === undefined ? undefined : prescriptionSheetGroupPayloadSchema.parse(group.payload).items[0]?.doseText
  }).toBe('500 mg（合成新输入）')
  await page.unroute(editPath)
  await expect(page.getByRole('button', { name: '正式开具处方', exact: true })).toHaveCount(0)

  let releaseDeletion: () => void = () => {}
  let deletionCompleted: () => void = () => {}
  const deletionHeld = new Promise<void>(resolve => { releaseDeletion = resolve })
  const deletionReady = new Promise<void>(resolve => { deletionCompleted = resolve })
  await page.route(editPath, async route => {
    if (route.request().method() !== 'POST') return route.continue()
    const request = editClinicalChangesetRequestSchema.parse(route.request().postDataJSON())
    if (!request.input.edits.some(edit => edit.groupKind === 'prescription-sheet' && edit.action === 'discard-group')) return route.continue()
    const response = await route.fetch()
    expect(response.status()).toBe(200)
    deletionCompleted()
    await deletionHeld
    await route.fulfill({ response })
  })
  try {
    await pendingPrescription.getByRole('button', { name: '删除草稿', exact: true }).click()
    await page.getByRole('alertdialog', { name: '确认删除处方草稿', exact: true }).getByRole('button', { name: '确认删除', exact: true }).click()
    await deletionReady
    // 删除挂起期间确认窗口保留、入口禁用，完成后窗口关闭、入口恢复，可再次添加药品。
    await expect(page.getByRole('alertdialog', { name: '确认删除处方草稿', exact: true })).toBeVisible()
    await expect(medCombobox).toBeDisabled()
    releaseDeletion()
    await expect(page.getByRole('alertdialog')).toHaveCount(0)
    await expect.poll(async () => (await readChangeset())?.groups.some(g => g.groupKind === 'prescription-sheet' && g.status === 'draft') ?? false).toBe(false)
    await expect(pendingPrescription.locator('[data-changeset-row-mode="adopted"]')).toHaveCount(0)
    await expect(medCombobox).toBeEnabled()
    await expect(pendingPrescription.getByText('存在未完成的药品信息，点击对应条目补全后才能开具。', { exact: true })).toHaveCount(0)
  } finally {
    releaseDeletion()
    await page.unroute(editPath)
  }

  await addInlineMedication(page, {
    name: medication.nameZh,
    query: medication.nameZh,
    optionMatcher: new RegExp(`${medication.nameZh}.*20片/盒`),
    source: 'reference',
  })
  await setInlineMedicationDose(page, medication.nameZh, medication.defaultDoseText)
  await setInlineMedicationFrequency(page, medication.nameZh, medication.defaultFrequencyCode)
  await setInlineMedicationCourseDays(page, medication.nameZh, medication.defaultCourseDays)
  await setInlineMedicationQuantity(page, medication.nameZh, medication.defaultQuantity)
  await expect(pendingPrescription).toContainText('500 mg')
  await expect(pendingPrescription).toContainText('20片/盒')
  await signChangesetInWorkspace(page, { expectedGroups: 1, expectedMedication: `对乙酰氨基酚片 · 0.5 g · 频次 PRN · 途径 PO · 数量 ${medication.defaultQuantity} · 疗程 3 天` })
  const medications = page.getByRole('region', { name: '药品列表', exact: true })
  await expect(medications).toBeVisible()
  await expect.poll(async () => (await readCase()).medicationConclusion?.prescriptions?.[0]?.status).toBe('signed')
  await expect(pendingPrescription).toHaveCount(0)
  await expect(page.locator('[data-prescription-status]')).toContainText('开方医生 门诊医生')
  await expect(medications.getByRole('cell', { name: medication.nameZh, exact: true })).toBeVisible()
  await expect(medications).toContainText('500 mg · 20片/盒')
  await expect(medications).toContainText('必要时（PRN）')
  await expect(medications).toContainText('口服（po）')
  await expect(medications).toContainText(medication.defaultDoseText)
  await expect(page.getByLabel('搜索处方药品')).toHaveCount(0)
  await expect(medications.getByText('要改药先撤回处方。', { exact: true })).toBeVisible()
  expect((await readCase()).medicationConclusion?.prescriptions?.[0]?.items).toHaveLength(1)

  await page.reload()
  await openWorkspaceTab(page, '处方')
  await expect(medications).toBeVisible()
  await page.getByRole('button', { name: '撤回处方', exact: true }).click()
  await page.getByRole('alertdialog', { name: '确认撤回处方', exact: true }).getByRole('button', { name: '确认撤回', exact: true }).click()
  await expect.poll(async () => (await readCase()).medicationConclusion?.prescriptionHistory?.[0]?.status).toBe('withdrawn')
  await page.getByRole('button', { name: '无需用药', exact: true }).click()
  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect(page.getByText('已确认无需用药', { exact: true })).toBeVisible()
  expect((await readCase()).medicationConclusion?.prescriptionHistory?.[0]?.items).toHaveLength(1)
  expect((await readCase()).medicationConclusion?.noMedication).toBeDefined()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  expect(signRequests).toHaveLength(5)
  expect(editRequests.length).toBeGreaterThan(0)
  for (const request of editRequests) {
    expect('generation' in request.input).toBe(false)
    expect('inputFingerprint' in request.input).toBe(false)
    expect(request.input.edits.flatMap(edit => edit.operations ?? []).every(operation => !('adoptedFromDraftId' in operation) || operation.adoptedFromDraftId === undefined)).toBe(true)
  }
  expect((await readCase()).medicationConclusion?.prescriptionHistory?.[0]?.items[0]?.catalogItemId).toBe('synthetic-acetaminophen-20')
  expect((await readCase()).medicationConclusion?.prescriptionHistory?.[0]?.items[0]?.referenceProduct).toMatchObject({ id: 'synthetic-acetaminophen-20', packageDescription: '20片/盒' })
  expect(errors).toEqual([])
  await page.getByRole('button', { name: '撤回无需用药', exact: true }).click()
  await page.getByRole('alertdialog', { name: '确认撤回无需用药' }).getByRole('button', { name: '确认撤回' }).click()
  const rxHistory = page.getByRole('region', { name: '处方历史', exact: true })
  await expect(rxHistory).toBeVisible()
  await expect(rxHistory).toContainText('无需用药结论')
  await expect(rxHistory).toContainText('第 1 次开方')
  await expect(rxHistory.getByText('已撤回', { exact: true })).toHaveCount(2)
  await page.getByRole('button', { name: '开具处方', exact: true }).click()
  await expect(pendingPrescription).toBeVisible()
  await addInlineMedication(page, { name: '对乙酰氨基酚片', source: 'local' })
  const remove = pendingPrescription.getByRole('button', { name: '移除 对乙酰氨基酚片', exact: true })
  const before = editRequests.length
  await remove.evaluate(button => { if (button instanceof HTMLElement) { button.click(); button.click() } })
  await expect(remove).toHaveCount(0)
  await page.reload()
  await openWorkspaceTab(page, '处方')
  await expect(pendingPrescription).toBeVisible()
  await expect(remove).toHaveCount(0)
  expect(editRequests.slice(before)).toHaveLength(1)
})

async function signAndCompleteEncounter(page: import('@playwright/test').Page, origin: string, caseId: string) {
  const detail = await signInitialOutpatientRecordByApi(page, origin, caseId, {
    assessment: '合成发热病例诊断与用药结论已记录。',
    chiefComplaint: '合成发热伴头痛一天。',
    disposition: '门诊按医嘱观察与对症处理。',
    followUp: '高热不退或症状加重时及时复诊。',
    historyOfPresentIllness: '一天前出现发热伴头痛，无呼吸困难。',
    menstrualHistory: '患者自述已绝经，年龄记不清。',
    obstetricHistory: '患者自述孕2产2。',
    physicalExamination: '神志清楚，双肺呼吸音清。',
  })
  const encounterRef = `Encounter/${detail.encounter.id}`
  const basePath = `/api/his/v1/encounters/${detail.encounter.id}`
  const completion = encounterCompletionPreviewSchema.parse(await (await page.request.get(`${origin}${basePath}/completion`)).json())
  expect(completion.canComplete).toBe(true)
  expect(completion.items.find(item => item.code === 'medication-conclusion-recorded')?.status).toBe('complete')
  const refreshed = doctorCaseDetailSchema.parse(await (await page.request.get(`${origin}/api/his/v1/doctor/cases/${caseId}`)).json())
  const completeResponse = await page.request.fetch(`${origin}${basePath}/actions/complete`, {
    method: 'POST',
    headers: { origin, 'idempotency-key': randomUUID(), ...(await currentRoleHeader(page, origin)) },
    data: { expectedVersions: { [encounterRef]: refreshed.encounter.versionId }, input: {} },
  })
  expect(completeResponse.status()).toBe(200)
  return encounterCompletionResponseSchema.parse(await completeResponse.json()).data
}

test('completes hospital pharmacy prescription billing and dispensing from default local tab and shows specific indication error', async ({ page, browserApp, consultationCase }) => {
  await page.route(/\/recommendations\/(diagnosis|prescription|laboratory|imaging|pathology)$/, route => route.abort('failed'))
  await page.setViewportSize({ width: 1280, height: 900 })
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
  await signInitialOutpatientRecordAndRefresh(page, browserApp.origin, consultationCase.outpatientCaseId, {
    assessment: '合成发热病例初步评估完成，拟确认诊断并开具退热药。',
    chiefComplaint: '合成发热伴头痛一天。',
    disposition: '门诊按医嘱观察与对症处理。',
    followUp: '高热不退或症状加重时及时复诊。',
    historyOfPresentIllness: '一天前出现发热伴头痛，无呼吸困难。',
    menstrualHistory: '患者自述已绝经，年龄记不清。',
    obstetricHistory: '患者自述孕2产2。',
    physicalExamination: '神志清楚，双肺呼吸音清。',
  })

  // 确认主诊断 R50.9（发热，未特指）
  await openWorkspaceTab(page, '诊断')
  await addInlineDiagnosis(page, { query: '发热', name: '发热，未特指', code: 'R50.9', status: '确诊' })
  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect(page.getByRole('region', { name: '诊断列表', exact: true })).toBeVisible()

  // 处方页：同时加入 R50.9 允许的对乙酰氨基酚片与仅限流感的奥司他韦，构造确定性预演拦截场景。
  await openWorkspaceTab(page, '处方')
  const pendingPrescription = page.getByRole('region', { name: '待签批处方清单', exact: true })
  await expect(pendingPrescription.getByRole('button', { name: '本院药房', exact: true })).toHaveAttribute('aria-pressed', 'true')
  // 多途径本院药品（硝酸甘油片）默认舌下含服（sl），支持行内微弹层切换口服（po），验证后移除
  await addInlineMedication(page, { name: '硝酸甘油片' })
  const nitroRoute = pendingPrescription.getByRole('button', { name: '硝酸甘油片 给药途径', exact: true })
  await expect(nitroRoute).toContainText('舌下含服（sl）')
  await nitroRoute.click()
  const routePopover = page.getByRole('dialog', { name: '给药途径', exact: true })
  await routePopover.getByRole('button', { name: '口服（po）', exact: true }).click()
  await expect(nitroRoute).toContainText('口服（po）')
  await pendingPrescription.getByRole('button', { name: '移除 硝酸甘油片', exact: true }).click()
  await expect(pendingPrescription.getByRole('row', { name: '硝酸甘油片', exact: true })).toHaveCount(0)

  await addInlineMedication(page, { name: '对乙酰氨基酚片' })
  await addInlineMedication(page, { name: '磷酸奥司他韦胶囊' })
  await expect(pendingPrescription).toContainText('对乙酰氨基酚片')
  await expect(pendingPrescription).toContainText('磷酸奥司他韦胶囊')

  // 确定性预演拦截：核对窗口禁用签发按钮；返回草稿后仅标红被拒药行、保留未受影响行并核对味数与无笼统提示。
  const signBar = page.locator('[data-changeset-sign-bar="true"]')
  await signBar.getByRole('button', { name: '核对处方（2 种药）', exact: true }).click()
  const summaryDialog = page.getByRole('alertdialog', { name: '签署前核对' })
  await expect(summaryDialog).toBeVisible()
  await expect(summaryDialog.getByText(/磷酸奥司他韦胶囊 · 75 mg · 频次 BID · 途径 PO · 数量 \d+ · 疗程 \d+ 天/)).toBeVisible()
  await expect(summaryDialog.getByText(/对乙酰氨基酚片 · 0\.5 g · 频次 PRN · 途径 PO · 数量 6 · 疗程 3 天/)).toBeVisible()
  await expect(summaryDialog.getByRole('button', { name: '签发处方（2 种药）', exact: true })).toBeDisabled()
  await summaryDialog.getByRole('button', { name: '返回修改', exact: true }).click()
  await expect(summaryDialog).toHaveCount(0)

  const indicationReason = '诊断「发热，未特指 R50.9」不在这味药的适应证内'
  await expect(pendingPrescription.getByText('1 味药不能开具', { exact: true })).toBeVisible()
  const rejectedRow = pendingPrescription.getByRole('row', { name: '磷酸奥司他韦胶囊', exact: true })
  const allowedRow = pendingPrescription.getByRole('row', { name: '对乙酰氨基酚片', exact: true })
  await expect(rejectedRow.getByText(indicationReason, { exact: true })).toBeVisible()
  await expect(rejectedRow).toHaveClass(/border-destructive/)
  await expect(allowedRow).toBeVisible()
  await expect(allowedRow.getByText(indicationReason, { exact: true })).toHaveCount(0)
  await expect(allowedRow).not.toHaveClass(/border-destructive/)
  await expect(page.getByText('更新或提交未完成，草稿已保留。', { exact: true })).toHaveCount(0)

  // 移除适应证不符的奥司他韦，保留 R50.9 允许的本院药房对乙酰氨基酚片并正式签批
  await pendingPrescription.getByRole('button', { name: '移除 磷酸奥司他韦胶囊', exact: true }).click()
  await expect(pendingPrescription.getByRole('row', { name: '磷酸奥司他韦胶囊', exact: true })).toHaveCount(0)
  await expect(pendingPrescription.getByText('1 味药不能开具', { exact: true })).toHaveCount(0)
  await expect(pendingPrescription).toContainText('对乙酰氨基酚片')
  await signChangesetInWorkspace(page, { expectedGroups: 1, expectedMedication: /对乙酰氨基酚片 · 0.5 g · 频次 PRN · 途径 PO · 数量 6 · 疗程 3 天/ })
  await expect(page.getByRole('region', { name: '药品列表', exact: true })).toBeVisible()
  // 开具不改变就诊版本：不刷新页面，完诊清单计数也随服务端结果更新。
  const issuedCase = doctorCaseDetailSchema.parse(await (await page.request.get(`${browserApp.origin}/api/his/v1/doctor/cases/${consultationCase.outpatientCaseId}`)).json())
  const issuedCompletion = encounterCompletionPreviewSchema.parse(await (await page.request.get(`${browserApp.origin}/api/his/v1/encounters/${issuedCase.encounter.id}/completion`)).json())
  expect(issuedCompletion.items.find(item => item.code === 'medication-conclusion-recorded')?.status).toBe('complete')
  await expect(page.getByRole('button', { name: `完诊核对 ${issuedCompletion.items.filter(item => item.status === 'complete').length}/${issuedCompletion.items.length}`, exact: true })).toBeVisible()

  await signAndCompleteEncounter(page, browserApp.origin, consultationCase.outpatientCaseId)

  // 门诊收费：存在真实金额药品待缴账单并完成收款
  await page.context().clearCookies()
  await signInCashier(page, browserApp)
  const pendingBills = billingQueueSchema.parse(await (await page.request.get(`${browserApp.origin}/api/his/v1/billing/queue?category=medication&status=pending`)).json())
  const medicationBill = pendingBills.items.find(item => item.caseId === consultationCase.outpatientCaseId)
  expect(medicationBill?.amountFen).toBe(720)
  await page.getByRole('combobox', { name: '费用类别', exact: true }).click()
  await page.getByRole('option', { name: '药品费用', exact: true }).click()
  await page.locator(`[data-agent-selection="${medicationBill!.chargeItemId}"]`).click()
  await submitPayment(page)

  // 门诊药房：审核通过并按批次发药
  const pharmacistLogin = await page.request.post(`${browserApp.origin}/api/auth/sign-in/email`, {
    headers: { origin: browserApp.origin },
    data: { email: 'pharmacist@demo.clinmesh.local', password: browserApp.password },
  })
  expect(pharmacistLogin.status()).toBe(200)
  await page.goto(`${browserApp.origin}/pharmacy`)
  await expect(page.getByRole('heading', { name: '发药队列', exact: true })).toBeVisible()
  await expect(page.getByText(/口服（po）/)).toBeVisible()
  const action = page.getByRole('region', { name: '当前操作', exact: true })
  await page.getByLabel('审核意见', { exact: true }).fill('合成药师核对本院药房处方无误')
  await action.getByRole('button', { name: '审核处方', exact: true }).click()
  await action.getByRole('button', { name: '审核通过', exact: true }).click()
  await expect(action.getByRole('button', { name: '审阅发药', exact: true })).toBeEnabled()
  await action.getByRole('button', { name: '审阅发药', exact: true }).click()
  await action.getByRole('button', { name: '确认发药', exact: true }).click()
  await expect(page.getByText('本次发药', { exact: true })).toBeVisible()
  const completedPharmacy = pharmacyQueueSchema.parse(await (await page.request.get(`${browserApp.origin}/api/his/v1/pharmacy/queue?status=completed`)).json())
  expect(completedPharmacy.items.find(item => item.caseId === consultationCase.outpatientCaseId)?.medications[0]).toMatchObject({
    dispensedQuantity: 6,
    remainingQuantity: 0,
  })
})

test('completes encounter with national reference external prescription without creating pending medication charges or pharmacy queue items', async ({ page, browserApp, consultationCase }) => {
  await page.route(/\/recommendations\/(diagnosis|prescription|laboratory|imaging|pathology)$/, route => route.abort('failed'))
  await page.setViewportSize({ width: 1280, height: 900 })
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

  await openWorkspaceTab(page, '诊断')
  await addInlineDiagnosis(page, { query: '发热', name: '发热，未特指', code: 'R50.9', status: '确诊' })
  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect(page.getByRole('region', { name: '诊断列表', exact: true })).toBeVisible()

  await openWorkspaceTab(page, '处方')
  const pendingPrescription = page.getByRole('region', { name: '待签批处方清单', exact: true })
  await expect(pendingPrescription.getByRole('button', { name: '本院药房', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await pendingPrescription.getByRole('button', { name: '国家参考目录', exact: true }).click()
  await expect(pendingPrescription.getByRole('button', { name: '国家参考目录', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await addInlineMedication(page, {
    name: '对乙酰氨基酚片',
    query: '对乙酰氨基酚片',
    optionMatcher: /对乙酰氨基酚片.*10片\/盒/,
  })
  await expect(pendingPrescription.getByTestId('prescription-split-preview')).toContainText('1 张外延处方')
  await expect(pendingPrescription.getByText('外延药不在本院计费', { exact: true })).toBeVisible()
  await setInlineMedicationDose(page, '对乙酰氨基酚片', '500 mg')
  await setInlineMedicationFrequency(page, '对乙酰氨基酚片', 'PRN')
  await setInlineMedicationCourseDays(page, '对乙酰氨基酚片', 3)
  await setInlineMedicationQuantity(page, '对乙酰氨基酚片', 2)

  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect(page.getByText('电子外延处方已开具，不在本院收费或药房发药。', { exact: true })).toBeVisible()

  await signAndCompleteEncounter(page, browserApp.origin, consultationCase.outpatientCaseId)

  // 门诊收费：无 0 元药品待缴账单
  await page.context().clearCookies()
  await signInCashier(page, browserApp)
  const pendingBills = billingQueueSchema.parse(await (await page.request.get(`${browserApp.origin}/api/his/v1/billing/queue?category=medication&status=pending`)).json())
  expect(pendingBills.items.filter(item => item.caseId === consultationCase.outpatientCaseId)).toHaveLength(0)
  const billDetail = billingCaseSchema.parse(await (await page.request.get(`${browserApp.origin}/api/his/v1/billing/cases/${consultationCase.outpatientCaseId}`)).json())
  expect(billDetail.charges.filter(charge => charge.category === 'medication')).toHaveLength(0)

  // 门诊药房：不进入本院药房待发队列
  const pharmacistLogin = await page.request.post(`${browserApp.origin}/api/auth/sign-in/email`, {
    headers: { origin: browserApp.origin },
    data: { email: 'pharmacist@demo.clinmesh.local', password: browserApp.password },
  })
  expect(pharmacistLogin.status()).toBe(200)
  const pharmacyQueue = pharmacyQueueSchema.parse(await (await page.request.get(`${browserApp.origin}/api/his/v1/pharmacy/queue?status=pending`)).json())
  expect(pharmacyQueue.items.filter(item => item.caseId === consultationCase.outpatientCaseId)).toHaveLength(0)
})

test('localizes disallowed prescription row after deterministic execution conflict recovery without generic failure copy', async ({ page, browserApp, consultationCase }) => {
  const proposal = browserApp.runtime.moduleHost.ports.resolve(CLINICAL_PROPOSAL_PORT)
  await page.route(/\/recommendations\/(diagnosis|prescription|laboratory|imaging|pathology)$/, route => route.abort('failed'))
  await page.setViewportSize({ width: 1280, height: 900 })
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
  await signInitialOutpatientRecordAndRefresh(page, browserApp.origin, consultationCase.outpatientCaseId, {
    assessment: '合成病例初诊评估为流感，拟开具奥司他韦与对乙酰氨基酚。',
    chiefComplaint: '合成发热伴咳嗽一天。',
    disposition: '门诊对症抗病毒治疗。',
    followUp: '症状持续加重及时复诊。',
    historyOfPresentIllness: '一天前发热伴咽痛、咳嗽。',
    menstrualHistory: '患者自述已绝经，年龄记不清。',
    obstetricHistory: '患者自述孕2产2。',
    physicalExamination: '神志清楚，双肺呼吸音清。',
  })

  const catalog = clinicalCatalogSchema.parse(await (await page.request.get(`${browserApp.origin}/api/his/v1/catalogs/clinical`)).json())
  const influenza = catalog.diagnoses.find(item => item.code === 'J10.1')
  const fever = catalog.diagnoses.find(item => item.code === 'R50.9')
  if (influenza === undefined || fever === undefined) {
    throw new Error('The synthetic catalog must provide both J10.1 and R50.9 diagnoses')
  }

  // 先确认 J10.1（流感伴呼吸道表现），使对乙酰氨基酚与奥司他韦均通过预演。
  await openWorkspaceTab(page, '诊断')
  await addInlineDiagnosis(page, { query: influenza.nameZh, name: influenza.nameZh, code: influenza.code, status: '确诊' })
  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect(page.getByRole('region', { name: '诊断列表', exact: true })).toContainText(influenza.nameZh)

  // 处方页加入 2 味药：对乙酰氨基酚片（R50.9 允许）+ 磷酸奥司他韦胶囊（仅限流感）
  await openWorkspaceTab(page, '处方')
  const pendingPrescription = page.getByRole('region', { name: '待签批处方清单', exact: true })
  await addInlineMedication(page, { name: '对乙酰氨基酚片' })
  await addInlineMedication(page, { name: '磷酸奥司他韦胶囊' })

  // 预演通过：签发按钮处于可点击状态。
  const signBar = page.locator('[data-changeset-sign-bar="true"]')
  await signBar.getByRole('button', { name: '核对处方（2 种药）', exact: true }).click()
  const summaryDialog = page.getByRole('alertdialog', { name: '签署前核对' })
  await expect(summaryDialog).toBeVisible()
  const signButton = summaryDialog.getByRole('button', { name: '签发处方（2 种药）', exact: true })
  await expect(signButton).toBeEnabled()

  // 确定性注入执行冲突：在签批冻结后、处方执行前将已确认的主诊断切换为 R50.9，使执行阶段稳定命中适应证拦截并进入恢复面板。
  const identity = browserApp.runtime.moduleHost.ports.resolve(IDENTITY_PORT)
  const outpatientExecutor = browserApp.runtime.moduleHost.ports.resolve(OUTPATIENT_CHANGESET_EXECUTOR_PORT)
  const roleHeader = await currentRoleHeader(page, browserApp.origin)
  const cookieHeader = (await page.context().cookies()).map(item => `${item.name}=${item.value}`).join('; ')
  const { actor } = await identity.resolveSessionContext(new Headers({ cookie: cookieHeader, ...roleHeader }), { requirePractitionerRoleHeader: true })
  const currentBeforeSign = doctorCaseDetailSchema.parse(await (await page.request.get(`${browserApp.origin}/api/his/v1/doctor/cases/${consultationCase.outpatientCaseId}`)).json())
  const encounterRef = `Encounter/${currentBeforeSign.encounter.id}`
  const expectedVersions = { [encounterRef]: currentBeforeSign.encounter.versionId }
  let conflictInjected = false
  proposal.setTestHooks?.({
    onAfterFreeze: () => {
      if (conflictInjected) return
      conflictInjected = true
      outpatientExecutor.executeDiagnosisSetGroup({
        context: actor,
        caseId: consultationCase.outpatientCaseId,
        expectedVersions,
        idempotencyKey: randomUUID(),
        payload: {
          items: [{
            rowId: 'dx-conflict-r50',
            catalogItemId: fever.id,
            role: 'primary',
            verificationStatus: 'confirmed',
          }],
        },
      })
    },
  })

  try {
    await signButton.click()
    const recovery = page.locator('[data-changeset-recovery-panel]')
    await expect(recovery).toBeVisible()
    await expect(recovery).toContainText('签批失败')
    await expect(page.getByText('更新或提交未完成，草稿已保留。', { exact: true })).toHaveCount(0)
    expect(conflictInjected).toBe(true)

    await recovery.getByRole('button', { name: '回到草稿', exact: true }).click()
    await expect(recovery).toHaveCount(0)

    // 回到草稿后逐行定位被拒药品与诊断原因，未受影响药品不标红，且不得出现笼统错误提示。
    const indicationReason = `诊断「${fever.nameZh} ${fever.code}」不在这味药的适应证内`
    await expect(pendingPrescription.getByText('1 味药不能开具', { exact: true })).toBeVisible()
    const rejectedRow = pendingPrescription.getByRole('row', { name: '磷酸奥司他韦胶囊', exact: true })
    const allowedRow = pendingPrescription.getByRole('row', { name: '对乙酰氨基酚片', exact: true })
    await expect(rejectedRow.getByText(indicationReason, { exact: true })).toBeVisible()
    await expect(rejectedRow).toHaveClass(/border-destructive/)
    await expect(allowedRow).toBeVisible()
    await expect(allowedRow.getByText(indicationReason, { exact: true })).toHaveCount(0)
    await expect(allowedRow).not.toHaveClass(/border-destructive/)
    await expect(page.getByText('更新或提交未完成，草稿已保留。', { exact: true })).toHaveCount(0)

    // 移除被拒药品后可正常签发未受影响的对乙酰氨基酚片
    await pendingPrescription.getByRole('button', { name: '移除 磷酸奥司他韦胶囊', exact: true }).click()
    await expect(pendingPrescription.getByText('1 味药不能开具', { exact: true })).toHaveCount(0)
    await signChangesetInWorkspace(page, { expectedGroups: 1, expectedMedication: /对乙酰氨基酚片 · 0.5 g · 频次 PRN · 途径 PO · 数量 6 · 疗程 3 天/ })
    await expect(page.getByRole('region', { name: '药品列表', exact: true })).toContainText('对乙酰氨基酚片')
  } finally {
    proposal.setTestHooks?.(undefined)
  }
})

test('supports mild-observation non-medication closure via quick record template, provisional R05/Z71.1 codes, and completion modal confirm-no-medication', async ({ browserApp, consultationCase, page }) => {
  void consultationCase
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewportSize({ width: 1280, height: 900 })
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

  // 1. 确认目录已具备 5 项轻症观察/症状诊断码，并在诊断页直接检索录入 R05 咳嗽（保持初步诊断，不强改确诊）
  const catalog = clinicalCatalogSchema.parse(
    await (await page.request.get(`${browserApp.origin}/api/his/v1/catalogs/clinical`)).json(),
  )
  for (const code of ['Z03.9', 'Z71.1', 'Z71.9', 'R05', 'R51']) {
    expect(catalog.diagnoses.some(item => item.code === code), `missing ${code}`).toBe(true)
  }
  const cough = catalog.diagnoses.find(item => item.code === 'R05')!

  await openWorkspaceTab(page, '病历')
  const recordSection = page.locator('[data-changeset-section="record"]')
  await recordSection.getByLabel('主诉', { exact: true }).fill('偶发干咳 2 天，无发热胸闷。')
  await recordSection.getByLabel('现病史', { exact: true }).fill('2 天前受凉后偶发干咳，无咳痰、无呼吸困难及胸痛。')
  await recordSection.getByLabel('既往史', { exact: true }).fill('既往体健，否认慢性心肺疾病。')
  await recordSection.getByLabel('体格检查', { exact: true }).fill('神志清，咽部轻度充血，双肺呼吸音清。')
  await recordSection.getByLabel('辅助检查', { exact: true }).fill('本次轻症暂未行特殊检查。')
  await recordSection.getByLabel('评估', { exact: true }).fill('轻症咳嗽，考虑自限性上呼吸道刺激，建议居家观察。')

  // 点击病历页「按轻症观察结案」：带入安全网处置/随访模板并同步起草无需用药
  const quickClosureBtn = recordSection.getByRole('button', { name: '按轻症观察结案', exact: true })
  await expect(quickClosureBtn).toBeVisible()
  await quickClosureBtn.click()
  await expect(recordSection.getByLabel('处置', { exact: true })).toHaveValue(/居家观察/)
  await expect(recordSection.getByLabel('随访', { exact: true })).toHaveValue(/红旗预警/)

  // 诊断页添加 R05 咳嗽（保持初步诊断）
  await openWorkspaceTab(page, '诊断')
  await addInlineDiagnosis(page, {
    query: 'R05',
    name: cough.nameZh,
    code: cough.code,
    status: '初步诊断',
  })

  // 通过标准底部签批栏一次按序签署病历 + 初步主诊断 + 无需用药结论
  await signChangesetInWorkspace(page, { expectedGroups: 3 })

  // 完诊核对：初步主诊断在无用药轻症观察路径下显示可完诊，无需改为确诊即可签署完诊
  await page.getByRole('button', { name: /^完诊核对 \d+\/\d+$/ }).click()
  const reviewDialog = page.getByRole('dialog', { name: '完诊核对', exact: true })
  await expect(reviewDialog).toContainText('初步/观察（无用药路径可完诊）')
  const completeBtn = reviewDialog.getByRole('button', { name: '签署并完诊', exact: true })
  await expect(completeBtn).toBeEnabled()
  await completeBtn.click()
  await expect(page.getByText('完诊列表可查')).toBeVisible()
  expect(errors).toEqual([])
})

test('allows one-click confirm-no-medication inside completion modal when record and provisional diagnosis are signed', async ({ browserApp, consultationCase, page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewportSize({ width: 1280, height: 900 })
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

  // 已签首版病历（含处置/随访）
  await signInitialOutpatientRecordAndRefresh(page, browserApp.origin, consultationCase.outpatientCaseId, {
    assessment: '健康咨询，查体未见明显异常。',
    chiefComplaint: '担心近期劳累影响健康前来咨询。',
    disposition: '暂无需药物治疗，建议规律作息与居家观察。',
    followUp: '如出现持续高热、胸闷胸痛或呼吸困难立即返院。',
    historyOfPresentIllness: '无明确发热、胸痛、咳嗽等不适。',
    menstrualHistory: '患者自述已绝经。',
    obstetricHistory: '患者自述孕2产2。',
    physicalExamination: '神志清楚，心肺腹查体未见异常。',
  })

  // 录入 Z71.1 观察诊断（初步诊断）并签署，暂不记录用药结论
  const catalog = clinicalCatalogSchema.parse(
    await (await page.request.get(`${browserApp.origin}/api/his/v1/catalogs/clinical`)).json(),
  )
  const observation = catalog.diagnoses.find(item => item.code === 'Z71.1')!
  await openWorkspaceTab(page, '诊断')
  await addInlineDiagnosis(page, {
    query: 'Z71.1',
    name: observation.nameZh,
    code: observation.code,
    status: '初步诊断',
  })
  await signChangesetInWorkspace(page, { expectedGroups: 1 })

  // 直接点开完诊核对弹窗：在用药结论行旁一键「确认无需用药」，随后直接「签署并完诊」
  await page.getByRole('button', { name: /^完诊核对 \d+\/\d+$/ }).click()
  const reviewDialog = page.getByRole('dialog', { name: '完诊核对', exact: true })
  const confirmNoMedBtn = reviewDialog.getByRole('button', { name: '确认无需用药', exact: true })
  await expect(confirmNoMedBtn).toBeVisible()
  await confirmNoMedBtn.click()
  await expect(reviewDialog).toContainText('初步/观察（无用药路径可完诊）')
  const completeBtn = reviewDialog.getByRole('button', { name: '签署并完诊', exact: true })
  await expect(completeBtn).toBeEnabled()
  await completeBtn.click()
  await expect(page.getByText('完诊列表可查')).toBeVisible()
  expect(errors).toEqual([])
})

test('waits for post-sign case detail and completion version alignment before enabling completion modal', async ({ browserApp, consultationCase, page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewportSize({ width: 1280, height: 900 })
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

  await signInitialOutpatientRecordAndRefresh(page, browserApp.origin, consultationCase.outpatientCaseId, {
    assessment: '健康咨询，查体未见明显异常。',
    chiefComplaint: '担心近期劳累影响健康前来咨询。',
    disposition: '暂无需药物治疗，建议规律作息与居家观察。',
    followUp: '如出现持续高热、胸闷胸痛或呼吸困难立即返院。',
    historyOfPresentIllness: '无明确发热、胸痛、咳嗽等不适。',
    menstrualHistory: '患者自述已绝经。',
    obstetricHistory: '患者自述孕2产2。',
    physicalExamination: '神志清楚，心肺腹查体未见异常。',
  })

  const catalog = clinicalCatalogSchema.parse(
    await (await page.request.get(`${browserApp.origin}/api/his/v1/catalogs/clinical`)).json(),
  )
  const observation = catalog.diagnoses.find(item => item.code === 'Z71.1')!
  await openWorkspaceTab(page, '诊断')
  await addInlineDiagnosis(page, {
    query: 'Z71.1',
    name: observation.nameZh,
    code: observation.code,
    status: '初步诊断',
  })

  // 挂起签批后的病例详情刷新，模拟网络中 GET /doctor/cases/:id 滞后于签批与完诊预检的场景
  let holdPostSignCaseDetail = false
  let notifyCaseDetailHeld!: () => void
  let releaseCaseDetail!: () => void
  const caseDetailHeld = new Promise<void>(resolve => { notifyCaseDetailHeld = resolve })
  const caseDetailGate = new Promise<void>(resolve => { releaseCaseDetail = resolve })

  await page.route('**/api/his/v1/clinical-changesets/actions/sign', async route => {
    holdPostSignCaseDetail = true
    await route.continue()
  })
  await page.route(`**/api/his/v1/doctor/cases/${consultationCase.outpatientCaseId}`, async route => {
    if (route.request().method() === 'GET' && holdPostSignCaseDetail) {
      notifyCaseDetailHeld()
      await caseDetailGate
    }
    await route.continue()
  })

  try {
    await signChangesetInWorkspace(page, { expectedGroups: 1 })
    await caseDetailHeld

    // 签批后的病例详情仍在途时，「完诊核对」按钮必须保持禁用，避免拍下旧快照并在随后误锁弹窗
    const completionTrigger = page.getByRole('button', { name: /^完诊核对/ })
    await expect(completionTrigger).toBeVisible()
    await expect(completionTrigger).toBeDisabled()

    // 放行详情刷新后，版本与签名对齐，弹窗正常展示「确认无需用药」且不出现误锁提示
    holdPostSignCaseDetail = false
    releaseCaseDetail()
    await expect(completionTrigger).toBeEnabled()
    await completionTrigger.click()

    const reviewDialog = page.getByRole('dialog', { name: '完诊核对', exact: true })
    await expect(reviewDialog).toBeVisible()
    await expect(reviewDialog.getByText('完诊条件已变化，请重新核对。')).toHaveCount(0)
    const confirmNoMedBtn = reviewDialog.getByRole('button', { name: '确认无需用药', exact: true })
    await expect(confirmNoMedBtn).toBeVisible()
    await confirmNoMedBtn.click()
    await expect(reviewDialog).toContainText('初步/观察（无用药路径可完诊）')
    const completeBtn = reviewDialog.getByRole('button', { name: '签署并完诊', exact: true })
    await expect(completeBtn).toBeEnabled()
    await completeBtn.click()
    await expect(page.getByText('完诊列表可查')).toBeVisible()
    expect(errors).toEqual([])
  } finally {
    holdPostSignCaseDetail = false
    releaseCaseDetail()
  }
})
