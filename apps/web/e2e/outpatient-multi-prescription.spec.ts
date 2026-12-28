import { randomUUID } from 'node:crypto'
import {
  billingQueueSchema,
  confirmDiagnosisResponseSchema,
  diagnosisDraftResponseSchema,
  doctorCaseDetailSchema,
  pharmacyQueueSchema,
} from '@clinmesh/contracts/his'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { syntheticNhsaMedicationProductSnapshot } from '../../server/src/modules/hospital-catalog/index.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { submitPayment } from './billing-payments.fixture.ts'
import { expect, test as base } from './fixtures.ts'
import { addInlineMedication } from './outpatient-inline-order.fixture.ts'
import {
  signChangesetInWorkspace,
  signInitialOutpatientRecordByApi,
  stubOutpatientQualityChatPayload,
} from './outpatient-order-gate.fixture.ts'
import { closeQueue, expectConsultationStarted, openQueue } from './queue-overlay.fixture.ts'
import { currentRoleHeader } from './request-role.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

async function startMultiPrescriptionServer(webRoot: string) {
  return startBrowserServer(webRoot, {
    patientPersonaModel: 'synthetic-persona',
    syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: {
      completeJson: async (input) => {
        const quality = stubOutpatientQualityChatPayload(input)
        if (quality !== undefined) return { model: input.model, content: JSON.stringify(quality) }
        if (input.schemaName !== 'patient_persona') {
          throw new Error(`Unexpected synthetic schema: ${input.schemaName}`)
        }
        return {
          model: input.model,
          content: JSON.stringify({
            ...persona,
            chiefComplaint: '劳力性胸闷伴血压升高两周',
            symptomExperience: '两周来活动后胸闷，既往血压偏高。',
            openingStatement: '医生您好，我最近走路快了胸闷，血压也有点高。',
          }),
        }
      },
    },
  })
}

const test = base.extend<{
  multiRxServer: Awaited<ReturnType<typeof startBrowserServer>>
  outpatientCase: Awaited<ReturnType<typeof startConsultationCase>>
}>({
  multiRxServer: async ({ webRoot }, use) => {
    const server = await startMultiPrescriptionServer(webRoot)
    try { await use(server) } finally { await server.close() }
  },
  outpatientCase: async ({ multiRxServer }, use) => {
    const created = await startConsultationCase(
      multiRxServer.runtime,
      multiRxServer.password,
      multiRxServer.origin,
      { chiefComplaint: '劳力性胸闷伴血压升高两周', temperatureC: 36.6 },
    )
    await use(created)
  },
})

async function signInAs(
  page: import('@playwright/test').Page,
  origin: string,
  path: string,
  email: string,
  password: string,
  viaUi = false,
) {
  await page.context().clearCookies()
  if (viaUi) {
    await page.goto(`${origin}${path}`)
    await page.getByLabel('账户邮箱').fill(email)
    await page.getByLabel('账户密码').fill(password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    return
  }
  const login = await page.request.post(`${origin}/api/auth/sign-in/email`, {
    headers: { origin },
    data: { email, password },
  })
  expect(login.status(), await login.text()).toBe(200)
  await page.goto(`${origin}${path}`)
}

test('门诊西药/中成药混源自动拆方、签发即收费审方、局部退回精准重签与完诊同批演进全链路', async ({
  page,
  multiRxServer: server,
  outpatientCase,
}) => {
  test.setTimeout(180_000)

  // 1. 医生登录并接诊，准备前置首版病历与冠心病+高血压确诊诊断
  await signInAs(page, server.origin, '/consultation', 'doctor@demo.clinmesh.local', server.password)
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(page)
  await closeQueue(page)

  await signInitialOutpatientRecordByApi(page, server.origin, outpatientCase.outpatientCaseId)
  const detailAfterDoc = doctorCaseDetailSchema.parse(
    await (await page.request.get(`${server.origin}/api/his/v1/doctor/cases/${outpatientCase.outpatientCaseId}`)).json(),
  )
  const roleHeader = await currentRoleHeader(page, server.origin)
  const dxDraftRes = await page.request.put(
    `${server.origin}/api/his/v1/encounters/${detailAfterDoc.encounter.id}/diagnosis/draft`,
    {
      headers: { origin: server.origin, 'idempotency-key': randomUUID(), ...roleHeader },
      data: {
        expectedVersions: { [`Encounter/${detailAfterDoc.encounter.id}`]: detailAfterDoc.encounter.versionId },
        input: {
          expectedDraftVersion: 0,
          entries: [
            { catalogItemId: 'diagnosis-coronary-heart-disease', role: 'primary' },
            { catalogItemId: 'diagnosis-hypertension', role: 'secondary' },
          ],
        },
      },
    },
  )
  expect(dxDraftRes.status(), await dxDraftRes.text()).toBe(200)
  const dxDraft = diagnosisDraftResponseSchema.parse(await dxDraftRes.json()).data
  const dxConfirmRes = await page.request.post(
    `${server.origin}/api/his/v1/encounters/${detailAfterDoc.encounter.id}/diagnosis/actions/confirm`,
    {
      headers: { origin: server.origin, 'idempotency-key': randomUUID(), ...roleHeader },
      data: {
        expectedVersions: { [`Encounter/${detailAfterDoc.encounter.id}`]: detailAfterDoc.encounter.versionId },
        input: { expectedDraftVersion: dxDraft.draftVersion },
      },
    },
  )
  expect(dxConfirmRes.status(), await dxConfirmRes.text()).toBe(200)
  confirmDiagnosisResponseSchema.parse(await dxConfirmRes.json())

  await page.reload()
  await openWorkspaceTab(page, '处方')

  // 2. 在同一张 Rp 待签网格内混选 6 味本院药 + 1 味国家参考目录外延药 → 实时预览拆为 3 张（本院 5+1、外延 1）
  const localMeds = [
    '阿司匹林肠溶片',
    '硫酸氢氯吡格雷片',
    '阿托伐他汀钙片',
    '琥珀酸美托洛尔缓释片',
    '苯磺酸氨氯地平片',
    '硝酸甘油片',
  ]
  for (const medName of localMeds) {
    await addInlineMedication(page, { name: medName, query: medName.slice(0, 3), source: 'local' })
  }
  const externalProduct = syntheticNhsaMedicationProductSnapshot[0]!
  await addInlineMedication(page, {
    name: externalProduct.genericName,
    query: externalProduct.genericName.slice(0, 3),
    source: 'reference',
  })

  const splitPreview = page.getByTestId('prescription-split-preview')
  await expect(splitPreview).toContainText('共 7 味药 → 自动拆为 3 张处方：本院 2 张（5+1）、外延 1 张（1）')

  // 3. 统一通过底部签批栏打开核对弹窗，校验分桶摘要后由医生本人确认签发
  const bar = page.locator('[data-changeset-sign-bar="true"]')
  await expect(bar.getByRole('button', { name: '核对处方（7 种药 · 拆 2 张）' })
    .or(bar.getByRole('button', { name: '核对处方（7 种药 · 拆 3 张）' }))).toBeVisible()
  await bar.getByRole('button', { name: /^核对处方/ }).click()
  const dialog = page.getByRole('alertdialog', { name: '签署前核对' })
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('[data-prescription-split-summary="true"]')).toContainText(
    '共 7 味药 → 自动拆为 3 张处方：本院 2 张（5+1）、外延 1 张（1）',
  )
  await expect(dialog.locator('[data-prescription-split-bucket="1/3"]')).toBeVisible()
  await expect(dialog.locator('[data-prescription-split-bucket="2/3"]')).toBeVisible()
  await expect(dialog.locator('[data-prescription-split-bucket="3/3"]')).toBeVisible()
  const signPromise = page.waitForResponse(
    r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/his/v1/clinical-changesets/actions/sign',
  )
  await dialog.getByRole('button', { name: /^签发处方/ }).click()
  expect((await signPromise).status()).toBe(200)
  await expect(dialog).toHaveCount(0)

  // 4. 签后立即展示 3 张独立处方卡（1/3、2/3、3/3 + 外延标识），禁用「无需用药」，提供「补开新处方」入口
  await expect(page.getByText('1/3', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('2/3', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('3/3', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('外延', { exact: true }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: '无需用药', exact: true })).toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByTestId('no-medication-disabled-hint')).toContainText('撤回全部生效处方')
  await expect(page.getByTestId('add-follow-up-prescription-btn')).toBeVisible()

  const detailAfterSign = doctorCaseDetailSchema.parse(
    await (await page.request.get(`${server.origin}/api/his/v1/doctor/cases/${outpatientCase.outpatientCaseId}`)).json(),
  )
  const prescriptions = detailAfterSign.medicationConclusion?.prescriptions ?? []
  expect(prescriptions).toHaveLength(3)
  const rx1 = prescriptions.find(rx => rx.batchSequence === 1)!
  const rx2 = prescriptions.find(rx => rx.batchSequence === 2)!
  const rx3 = prescriptions.find(rx => rx.batchSequence === 3)!
  expect(rx1.category).toBe('western-or-patent')
  expect(rx2.category).toBe('western-or-patent')
  expect(rx3.category).toBe('external')

  // 5. 签发即开放流转（诊中未完诊）：收费员在 /billing 见到 2 笔本院处方收费（无外延收费），完成分张收款
  await signInAs(page, server.origin, '/billing', 'cashier@demo.clinmesh.local', server.password)
  await page.getByRole('combobox', { name: '费用类别', exact: true }).click()
  await page.getByRole('option', { name: '药品费用', exact: true }).click()
  const billingQueue = billingQueueSchema.parse(
    await (await page.request.get(`${server.origin}/api/his/v1/billing/queue?category=medication&status=pending&pageSize=20`)).json(),
  )
  const caseCharges = billingQueue.items.filter(item => item.caseId === outpatientCase.outpatientCaseId)
  expect(caseCharges).toHaveLength(2)
  const rx1Charge = caseCharges.find(item => item.sourceReference === `Prescription/${rx1.id}`)!
  const rx2Charge = caseCharges.find(item => item.sourceReference === `Prescription/${rx2.id}`)!
  await expect(page.locator(`[data-agent-selection="${rx1Charge.chargeItemId}"]`)).toContainText(rx1.number)
  await expect(page.locator(`[data-agent-selection="${rx1Charge.chargeItemId}"]`)).toContainText('同诊 2 项')
  await expect(page.locator(`[data-agent-selection="${rx2Charge.chargeItemId}"]`)).toContainText(rx2.number)

  // 逐张收款（验证两张本院处方独立进入待发药队列）
  for (const charge of [rx1Charge, rx2Charge]) {
    await page.getByRole('tab', { name: '待缴', exact: true }).click()
    await page.locator(`[data-agent-selection="${charge.chargeItemId}"]`).click()
    const result = await submitPayment(page)
    expect(result.outcome).toBe('success')
  }

  // 6. 药师在 /pharmacy 见到同病例 2 条独立处方队列项（1/3、2/3），审发 Rx-1 并退回 Rx-2
  await signInAs(page, server.origin, '/pharmacy', 'pharmacist@demo.clinmesh.local', server.password)
  const pharmQueue = pharmacyQueueSchema.parse(
    await (await page.request.get(`${server.origin}/api/his/v1/pharmacy/queue?status=pending&pageSize=20`)).json(),
  )
  const casePharmItems = pharmQueue.items.filter(item => item.caseId === outpatientCase.outpatientCaseId)
  expect(casePharmItems).toHaveLength(2)
  await expect(page.getByText(rx1.number).first()).toBeVisible()
  await expect(page.getByText(rx2.number).first()).toBeVisible()

  // 选中 Rx-1：审方并完成发药
  await page.getByRole('button', { name: new RegExp(rx1.number) }).click()
  const pharmacyAction = page.getByRole('region', { name: '当前操作', exact: true })
  await page.getByLabel('审核意见', { exact: true }).fill('本院 1/3 处方审核通过')
  await pharmacyAction.getByRole('button', { name: '审核处方', exact: true }).click()
  const reviewResp = page.waitForResponse(
    r => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/actions/review'),
  )
  await pharmacyAction.getByRole('button', { name: '审核通过', exact: true }).click()
  expect((await reviewResp).status()).toBe(200)
  await pharmacyAction.getByRole('button', { name: '审阅发药', exact: true }).click()
  const dispenseResp = page.waitForResponse(
    r => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/actions/dispense'),
  )
  await pharmacyAction.getByRole('button', { name: '确认发药', exact: true }).click()
  expect((await dispenseResp).status()).toBe(200)

  // 选中 Rx-2（2/3）：局部退回给医生
  await page.getByRole('button', { name: new RegExp(`${rx2.number}|选择处方`) }).first().click()
  await page.getByRole('button', { name: '退回医生', exact: true }).click()
  const returnDialog = page.getByRole('dialog', { name: '退回医生', exact: true })
  await expect(returnDialog).toBeVisible()
  await returnDialog.getByLabel('退回理由').fill('请核对硝酸甘油舌下含服剂量与数量')
  const returnResp = page.waitForResponse(
    r => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/actions/return'),
  )
  await returnDialog.getByRole('button', { name: '确认退回', exact: true }).click()
  expect((await returnResp).status()).toBe(200)
  await expect(returnDialog).toHaveCount(0)

  // 7. 医生回到 /consultation「处方」页签：仅见到 Rx-2 退回卡片（带处方号与 2/3），点击「修改后重签」仅回填 Rx-2（1 味药）并重签
  await signInAs(page, server.origin, '/consultation', 'doctor@demo.clinmesh.local', server.password)
  await openQueue(page)
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await closeQueue(page)
  await openWorkspaceTab(page, '处方')

  const returnPanel = page.locator('[data-downstream-returns]')
  await expect(returnPanel).toBeVisible()
  await expect(returnPanel).toContainText(rx2.number)
  await expect(returnPanel).toContainText('2/3')
  await expect(returnPanel).toContainText('请核对硝酸甘油舌下含服剂量与数量')
  await expect(returnPanel).not.toContainText(rx1.number)

  await returnPanel.getByRole('button', { name: '修改后重签', exact: true }).click()
  const pendingDraft = page.getByRole('region', { name: '待签批处方清单', exact: true })
  await expect(pendingDraft).toBeVisible()
  await expect(pendingDraft).toContainText('已选 1 味')
  await expect(pendingDraft).toContainText('硝酸甘油片')
  await expect(pendingDraft).not.toContainText('阿司匹林肠溶片')

  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect(page.locator('[data-downstream-returns] summary')).toContainText('退回历史 (1)')

  // 8. 完成就诊后打开已完诊病例库，验证全部生效处方完整展示且同批拆方无误报增删演进
  await page.locator('[data-completion-trigger]').click()
  const completeDialog = page.getByRole('dialog', { name: '完诊核对', exact: true })
  await expect(completeDialog).toBeVisible()
  const completeResp = page.waitForResponse(
    r => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/actions/complete'),
  )
  await completeDialog.getByRole('button', { name: '签署并完诊', exact: true }).click()
  expect((await completeResp).status()).toBe(200)
  await expect(completeDialog).toHaveCount(0)

  await openQueue(page)
  await page.getByRole('tab', { name: '完诊', exact: true }).click()
  await page.getByRole('button', { name: /^查看病例 / }).click()
  await closeQueue(page)
  await page.getByRole('tab', { name: /诊断与用药/ }).click()

  await expect(page.locator(`[data-completed-prescription-id="${rx1.id}"]`)).toBeVisible()
  await expect(page.locator(`[data-completed-prescription-id="${rx3.id}"]`)).toBeVisible()
  await expect(page.getByText('外延', { exact: true }).first()).toBeVisible()
  // 同批拆方并存的 Rx-1 与 Rx-3（同 batchId）不因同批多张而误报阿司匹林被移除
  await expect(page.getByText('− 移除阿司匹林肠溶片')).toHaveCount(0)
})
