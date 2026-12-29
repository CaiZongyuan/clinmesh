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

  // 1. 医生通过真实登录页登录并接诊，准备前置首版病历与冠心病+高血压确诊诊断
  await signInAs(page, server.origin, '/consultation', 'doctor@demo.clinmesh.local', server.password, true)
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

  // 3. 统一通过底部签批栏核对（预演前即按本院/外延精确显示拆 3 张与分源摘要），打开核对弹窗确认后签发
  const bar = page.locator('[data-changeset-sign-bar="true"]')
  await expect(bar.getByRole('button', { name: '核对处方（7 种药 · 拆 3 张）', exact: true })).toBeVisible()
  await expect(bar.locator('[data-changeset-split-pill="true"]')).toContainText('本院 2 张（5+1）、外延 1 张（1）')
  await bar.getByRole('button', { name: '核对处方（7 种药 · 拆 3 张）', exact: true }).click()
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

  // 4. 签后立即展示 3 张独立处方卡（本诊统一 Rp 1、Rp 2、Rp 3 + 外延标识），禁用「无需用药」，提供「补开新处方」入口
  await expect(page.getByText('Rp 1', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('Rp 2', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('Rp 3', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('外延', { exact: true }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: '无需用药', exact: true })).toHaveAttribute('aria-disabled', 'true')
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

  // 5. 签发即开放流转（诊中未完诊）：收费员在 /billing 见到 2 笔本院处方收费（无外延收费），完成合并收款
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

  // 通过「选择多项收费」一次合并收款两张本院处方（验证两张本院处方同步进入待发药队列）
  await page.locator(`[data-agent-selection="${rx1Charge.chargeItemId}"]`).click()
  await page.getByRole('button', { name: '选择多项收费', exact: true }).click()
  const multiDialog = page.getByRole('dialog', { name: '选择多项收费', exact: true })
  await expect(multiDialog).toBeVisible()
  await multiDialog.getByRole('button', { name: '全选本页可收费项目', exact: true }).click()
  await multiDialog.getByRole('button', { name: '预览合并收费', exact: true }).click()
  const multiPreview = multiDialog.getByRole('region', { name: '合并收费预览', exact: true })
  await expect(multiPreview).toContainText(rx1.number)
  await expect(multiPreview).toContainText(rx2.number)
  await multiDialog.getByRole('button', { name: '确认合并收款', exact: true }).click()
  await expect(multiDialog).toHaveCount(0)
  await expect(page.getByRole('alert')).toContainText('合并收款成功')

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

  // 选中 Rx-2（2/3）：局部退回给医生（Rx-1 已发完，药房保留原结果，按处方号精确定位左侧待发药队列中的 Rx-2 项）
  await page.getByRole('listitem').filter({ hasText: rx2.number }).getByRole('button', { name: /^选择处方 / }).click()
  await expect(page.getByText(rx2.number).first()).toBeVisible()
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

  // 7. 医生回到 /consultation「处方」页签：仅见到 Rx-2 退回卡片（带处方号与味数），点击「修改后重签」仅回填 Rx-2（1 味药），修改数量为 2 后重签
  await signInAs(page, server.origin, '/consultation', 'doctor@demo.clinmesh.local', server.password)
  await openQueue(page)
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await closeQueue(page)
  await openWorkspaceTab(page, '处方')

  const returnPanel = page.locator('[data-downstream-returns]')
  await expect(returnPanel).toBeVisible()
  await expect(returnPanel).toContainText(rx2.number)
  await expect(returnPanel).toContainText('1 味药')
  await expect(returnPanel).toContainText('请核对硝酸甘油舌下含服剂量与数量')
  await expect(returnPanel).not.toContainText(rx1.number)

  await returnPanel.getByRole('button', { name: '修改后重签', exact: true }).click()
  const pendingDraft = page.getByRole('region', { name: '待签批处方清单', exact: true })
  await expect(pendingDraft).toBeVisible()
  await expect(pendingDraft).toContainText('已选 1 味')
  await expect(pendingDraft).toContainText('硝酸甘油片')
  await expect(pendingDraft).not.toContainText('阿司匹林肠溶片')

  const editQtyResp = page.waitForResponse(
    r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/his/v1/clinical-changesets/actions/edit',
  )
  await pendingDraft.getByRole('button', { name: '增加 硝酸甘油片 数量', exact: true }).click()
  expect((await editQtyResp).status()).toBe(200)
  await expect(pendingDraft.getByLabel('硝酸甘油片 数量', { exact: true })).toHaveValue('2')

  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect(page.locator('[data-downstream-returns] summary')).toContainText('退回历史 (1)')

  const detailAfterResubmit = doctorCaseDetailSchema.parse(
    await (await page.request.get(`${server.origin}/api/his/v1/doctor/cases/${outpatientCase.outpatientCaseId}`)).json(),
  )
  const replacementRx = (detailAfterResubmit.medicationConclusion?.prescriptions ?? []).find(
    rx => rx.id !== rx1.id && rx.id !== rx2.id && rx.id !== rx3.id && rx.status === 'signed',
  )!
  expect(replacementRx).toBeDefined()
  expect(replacementRx.items[0]?.quantity).toBe(2)

  // 7b. 收费员针对重签生成的新本院处方完成分张单项收款（同步验证合并收费与分张收费两条入口）
  await signInAs(page, server.origin, '/billing', 'cashier@demo.clinmesh.local', server.password)
  await page.getByRole('combobox', { name: '费用类别', exact: true }).click()
  await page.getByRole('option', { name: '药品费用', exact: true }).click()
  const replacementQueue = billingQueueSchema.parse(
    await (await page.request.get(`${server.origin}/api/his/v1/billing/queue?category=medication&status=pending&pageSize=20`)).json(),
  )
  const replacementCharge = replacementQueue.items.find(
    item => item.caseId === outpatientCase.outpatientCaseId && item.sourceReference === `Prescription/${replacementRx.id}`,
  )!
  expect(replacementCharge).toBeDefined()
  await page.locator(`[data-agent-selection="${replacementCharge.chargeItemId}"]`).click()
  expect((await submitPayment(page)).outcome).toBe('success')

  // 8. 医生返回完成就诊并打开已完诊病例库，验证全部生效处方（含修改后数量为 2 的重签处方）完整展示且无误报增删演进
  await signInAs(page, server.origin, '/consultation', 'doctor@demo.clinmesh.local', server.password)
  await openQueue(page)
  await page.getByRole('button', { name: /^选择病例 / }).click()
  await closeQueue(page)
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
  const replacementCard = page.locator(`[data-completed-prescription-id="${replacementRx.id}"]`)
  await expect(replacementCard).toBeVisible()
  await expect(replacementCard).toContainText('2')
  await expect(page.getByText('外延', { exact: true }).first()).toBeVisible()
  // 同批拆方并存的 Rx-1 与 Rx-3 加重签后的替换处方并集含全部 7 味药，不误报任何「− 移除 ...」演进徽标，且正向展示用法用量调整与同批修改历史
  await expect(page.locator('[data-slot="badge"]', { hasText: /^− 移除/ })).toHaveCount(0)
  await expect(page.locator('[data-slot="badge"]', { hasText: /硝酸甘油片：调整用法用量/ })).toBeVisible()
  await page.getByRole('button', { name: '查看修改历史', exact: true }).last().click()
  const historyDialog = page.getByRole('dialog', { name: '处方修改历史', exact: true })
  await expect(historyDialog).toBeVisible()
  await expect(historyDialog).toContainText('同批 3 张处方')
})
