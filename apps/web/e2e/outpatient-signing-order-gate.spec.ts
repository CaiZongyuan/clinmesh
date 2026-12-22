import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { ingestExternalReportResponseSchema } from '@clinmesh/contracts/external-reports'
import { closureListResponseSchema } from '@clinmesh/contracts/longitudinal-care'
import { practitionerRoleHeader } from '../../server/tests/fixtures/request-role.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  doctorCaseDetailSchema,
  encounterCompletionPreviewSchema,
} from '@clinmesh/contracts/his'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { test as base, expect } from './fixtures.ts'
import { createInvestigationReferenceDatabase } from './investigation-workspace.fixture.ts'
import {
  signChangesetInWorkspace,
  signInitialOutpatientRecordInWorkspace,
  stubOutpatientQualityChatPayload,
} from './outpatient-order-gate.fixture.ts'
import { closeQueue, expectConsultationStarted, openQueue } from './queue-overlay.fixture.ts'
import { investigationCategoryTab, investigationLaboratoryPanel, openWorkspaceTab } from './workspace-tabs.fixture.ts'

const test = base.extend<{ consultationCase: Awaited<ReturnType<typeof startConsultationCase>> }>({
  browserApp: async ({ webRoot }, use) => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-order-gate-e2e-'))
    try {
      const referenceDatabasePath = await createInvestigationReferenceDatabase(directory)
      const app = await startBrowserServer(webRoot, {
        activeReferenceReleaseId: 'investigation-e2e-v1',
        extraEnabledModules: ['clinical-proposal'],
        chatCompletionsProvider: {
          completeJson: async input => {
            const quality = stubOutpatientQualityChatPayload(input)
            if (quality !== undefined) return { content: JSON.stringify(quality), model: input.model }
            if (input.schemaName === 'patient_persona') return { content: JSON.stringify(persona), model: input.model }
            throw new Error(`Unexpected schema: ${input.schemaName}`)
          },
        },
        patientPersonaModel: 'synthetic-persona',
        referenceDatabasePath,
        syntheaProvider: new StubSyntheaProvider(),
      })
      try {
        await use(app)
      } finally {
        await app.close()
      }
    } finally {
      await rm(directory, { force: true, recursive: true })
    }
  },
  consultationCase: async ({ browserApp }, use) => {
    await use(await startConsultationCase(browserApp.runtime, browserApp.password, browserApp.origin))
  },
})

test('W4-7b 合成门诊认领孤儿报告丢失响应后恢复原回执，判定异常并签发外送', async ({ page, browserApp, consultationCase }) => {
  const { patientId, adminCookie } = consultationCase
  const response = await browserApp.runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: adminCookie, origin: browserApp.origin,
      'idempotency-key': randomUUID(), ...practitionerRoleHeader(adminCookie) },
    body: JSON.stringify({ patientId, ingestionChannel: 'diagnostic-report-feed', sourceSystem: 'synthetic-lis',
      fillerReportNo: 'SYN-930', category: 'laboratory', reportStatus: 'final', observations: [], conclusionText: '合成检验' }),
  })
  expect(response.status).toBe(200)
  const receipt = ingestExternalReportResponseSchema.parse(await response.json()).data.receipt!
  expect(receipt.orphanQueued).toBe(true)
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
  const patient = page.getByRole('region', { name: '当前患者', exact: true })
  await expect(patient.getByText('首诊中', { exact: true })).toBeVisible()
  const open = patient.getByRole('button', { name: '检查结果闭环', exact: true })
  await expect(open).toBeHidden()
  await patient.locator('summary').filter({ hasText: /^更多$/ }).click()
  await expect(open).toBeVisible()
  await open.click()
  const dialog = page.getByRole('dialog', { name: '检查结果闭环' })
  const keys: string[] = []
  await page.route('**/longitudinal/closures/claim-orphan', async route => {
    keys.push(route.request().headers()['idempotency-key']!)
    const committed = await route.fetch()
    expect(committed.status()).toBe(200)
    await route.abort('failed')
  })
  const claim = dialog.getByRole('button', { name: /认领报告 SYN-930/ })
  await claim.click()
  const recover = dialog.getByRole('button', { name: '恢复原闭环操作' })
  await expect(recover).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await open.click()
  const lookup = page.waitForResponse(res => res.url().includes('/command-receipts?') && res.status() === 200)
  await recover.click()
  const query = new URL((await lookup).url()).searchParams
  expect(query.get('operationId')).toBe('longitudinal.closure.claim-orphan')
  expect(keys).toEqual([query.get('idempotencyKey')])
  await expect(dialog.getByText('已登记追踪。')).toBeVisible()
  await expect(claim).toHaveCount(0)
  await dialog.getByRole('button', { name: '异常随访' }).click()
  await expect(dialog.getByText(`${receipt.diagnosticReportId} · v1`, { exact: false })).toHaveCount(2)
  await dialog.getByLabel('外送申请单号').fill('SYN-930-EXT')
  await dialog.getByLabel('院外执行机构').fill('合成外院')
  await dialog.getByLabel('检查或操作').fill('合成检验')
  await dialog.getByRole('button', { name: '签发外送申请' }).click()
  await expect(dialog.getByText(/待回申请 1/)).toBeVisible()
  const list = await page.request.get(`${browserApp.origin}/api/his/v1/longitudinal/closures?patientId=${patientId}`)
  const rows = closureListResponseSchema.parse(await list.json()).closures
  expect(rows.map(row => row.kind).sort()).toEqual(['abnormal-followup', 'external-procedure-tracking', 'orphan-unmatched'])
  expect(rows.filter(row => row.reports[0]?.receiptId === receipt.receiptId)).toHaveLength(2)
})

test('前置门诊首版结构化病历正式电子签名与主诊断确认作为开单门禁，并校验签后修订草稿阻断完诊', async ({
  page,
  browserApp,
  consultationCase,
}) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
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

  const readCase = async () => {
    const response = await page.request.get(`${browserApp.origin}/api/his/v1/doctor/cases/${consultationCase.outpatientCaseId}`)
    expect(response.status()).toBe(200)
    return doctorCaseDetailSchema.parse(await response.json())
  }
  const readCompletion = async () => {
    const detail = await readCase()
    const response = await page.request.get(`${browserApp.origin}/api/his/v1/encounters/${detail.encounter.id}/completion`)
    expect(response.status()).toBe(200)
    return encounterCompletionPreviewSchema.parse(await response.json())
  }

  // 1. 验证门诊医生工作台 4 主页签顺序：病历 -> 诊断 -> 检验 -> 处方（问诊记录移至非模态 C1/C2 悬浮窗）
  const tabLabels = await page
    .locator('[data-doctor-region="detail"] [role="tablist"]')
    .first()
    .getByRole('tab', { includeHidden: true })
    .evaluateAll(elements =>
      elements.map(element => ['病历', '诊断', '检验', '处方'].find(label => element.textContent?.includes(label))),
    )
  expect(tabLabels).toEqual(['病历', '诊断', '检验', '处方'])
  await expect(page.locator('[data-consultation-pill]')).toBeVisible()

  // 2. 首版病历未签署前：允许加入检验/功能检查/处方待签批变更，展示「去签署首版病历」引导；单独签批医嘱组时触发前置拦截
  await openWorkspaceTab(page, '检验')
  const laboratory = investigationLaboratoryPanel(page)
  await laboratory.getByRole('button', { name: '添加检验', exact: true }).click()
  const labComposer = page.getByRole('dialog', { name: '选择检验项目', exact: true })
  await labComposer.getByLabel('搜索检验目录', { exact: true }).fill('白细胞')
  await labComposer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
  await labComposer.getByRole('button', { name: '选择 合成白细胞计数 0100101A', exact: true }).click()
  await labComposer.getByRole('button', { name: '加入检验', exact: true }).click()
  await labComposer.getByRole('button', { name: '关闭', exact: true }).click()
  const pendingLab = laboratory.getByRole('region', { name: '待签批检验项目', exact: true })
  await expect(pendingLab).toContainText('合成白细胞计数')
  await expect(pendingLab.getByRole('button', { name: '去签署首版病历', exact: true })).toBeVisible()

  await page.getByRole('tab', { name: /^功能检查/ }).click()
  await page.getByRole('combobox', { name: '功能检查项目', exact: true }).click()
  await page.getByRole('option', { name: '常规十二导联心电图', exact: true }).click()
  await page.getByLabel('检查指征', { exact: true }).fill('合成发热伴胸闷，排查心律异常。')
  await page.getByRole('button', { name: '添加功能检查', exact: true }).click()
  await expect(page.getByRole('button', { name: '去签署首版病历', exact: true })).toBeVisible()
  const pendingExam = page.getByRole('region', { name: '待签批功能检查', exact: true })
  await pendingExam.getByRole('button', { name: '清空待签批', exact: true }).click()
  await expect(pendingExam.getByText('暂无待签批功能检查', { exact: true })).toBeVisible()

  await openWorkspaceTab(page, '处方')
  await page.getByRole('button', { name: '无需用药', exact: true }).click()
  const noMedRegion = page.getByRole('region', { name: '确认无需用药', exact: true })
  await expect(noMedRegion.getByRole('button', { name: '去签署首版病历', exact: true })).toBeVisible()
  await page.locator('[data-agent-section="prescription"] [data-view-switch] button').first().click()
  const medicationEntry = page.locator('[data-agent-section="prescription"]').getByRole('region', { name: '填写处方', exact: true })
  const pendingPrescription = page.getByRole('region', { name: '待签批处方清单', exact: true })
  await medicationEntry.getByRole('button', { name: '添加药品', exact: true }).click()
  const medDialog = page.getByRole('dialog', { name: '选择药品', exact: true })
  await medDialog.getByRole('button', { name: '选择 对乙酰氨基酚片', exact: true }).click()
  await medDialog.getByRole('button', { name: '加入处方', exact: true }).click()
  await medDialog.getByRole('button', { name: '完成选择', exact: true }).click()
  await expect(pendingPrescription).toContainText('对乙酰氨基酚片')
  const jumpToRecord = pendingPrescription.getByRole('button', { name: '去签署首版病历', exact: true })
  await expect(jumpToRecord).toBeVisible()
  await jumpToRecord.click()
  await expect(page.getByRole('tablist', { name: '工作分区' }).getByRole('tab', { name: /^病历/, includeHidden: true })).toHaveAttribute('aria-selected', 'true')

  // 3. 正式电子签署首版结构化病历后：转为「去确认诊断」门禁并支持一键跳转
  await signInitialOutpatientRecordInWorkspace(page, {
    assessment: '合成发热初步评估完成，待确认主诊断后对症处理。',
    chiefComplaint: '合成发热伴头痛一天。',
    disposition: '门诊口服退热药观察。',
    followUp: '高热持续或出现新发症状及时复诊。',
    historyOfPresentIllness: '患者一天前无明显诱因出现发热伴头痛。',
    physicalExamination: '神志清楚，双肺呼吸音清。',
  })
  await expect.poll(async () => (await readCase()).clinicalDocument?.signed.length).toBe(1)

  await openWorkspaceTab(page, '处方')
  await expect(pendingPrescription.getByRole('button', { name: '去签署首版病历', exact: true })).toHaveCount(0)
  const jumpToDiagnosis = pendingPrescription.getByRole('button', { name: '去确认诊断', exact: true })
  await expect(jumpToDiagnosis).toBeVisible()
  await jumpToDiagnosis.click()
  await expect(page.getByRole('tab', { name: /^诊断/, includeHidden: true })).toHaveAttribute('aria-selected', 'true')

  // 4. 确认主诊断后解锁检验检查与处方正式签批
  await page.locator('[data-agent-section="diagnosis"]').getByRole('button', { name: '添加诊断', exact: true }).click()
  const diagnosisDialog = page.getByRole('dialog', { name: '选择诊断', exact: true })
  await diagnosisDialog.getByRole('button', { name: '选择 发热，未特指 R50.9', exact: true }).click()
  await diagnosisDialog.getByRole('combobox', { name: '诊断状态', exact: true }).click()
  await page.getByRole('option', { name: '确诊', exact: true }).click()
  await diagnosisDialog.getByRole('button', { name: '加入诊断', exact: true }).click()
  await diagnosisDialog.getByRole('button', { name: '完成选择', exact: true }).click()
  await signChangesetInWorkspace(page, { onlyGroupLabels: ['诊断'] })
  await expect(page.getByRole('region', { name: '诊断列表', exact: true })).toBeVisible()

  await openWorkspaceTab(page, '检验')
  await investigationCategoryTab(page).click()
  await expect(pendingLab.getByRole('button', { name: '去确认诊断', exact: true })).toHaveCount(0)
  // 清空本次手动检验草稿，测试后续直接完诊门禁
  await pendingLab.getByRole('button', { name: '清空待签批', exact: true }).click()
  await expect(pendingLab.getByText('暂无待签批检验项目', { exact: true })).toBeVisible()

  await openWorkspaceTab(page, '处方')
  await expect(pendingPrescription.getByRole('button', { name: '去确认诊断', exact: true })).toHaveCount(0)
  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect(page.getByRole('region', { name: '药品列表', exact: true })).toBeVisible()
  await expect.poll(async () => (await readCompletion()).canComplete).toBe(true)

  // 5. 开方后点击「补充病历评估/处置/随访」自动写入待签批变更并展开编辑，阻断完诊，支持放弃或签批修订后完诊
  await page.getByRole('button', { name: '补充病历评估/处置/随访', exact: true }).click()
  await expect(page.getByRole('tablist', { name: '工作分区' }).getByRole('tab', { name: /^病历/, includeHidden: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByLabel('处置', { exact: true })).toContainText('已开具门诊处方')
  await expect.poll(async () => (await readCompletion()).canComplete).toBe(false)

  await page.getByRole('button', { name: '放弃修订草稿', exact: true }).click()
  await expect.poll(async () => (await readCompletion()).canComplete).toBe(true)

  await page.getByRole('button', { name: '修改病历', exact: true }).click()
  const auxField = page.getByLabel('辅助检查', { exact: true })
  await auxField.fill('门诊补充记录：生命体征复测平稳。')
  await auxField.blur()
  await expect.poll(async () => (await readCompletion()).canComplete).toBe(false)
  await signChangesetInWorkspace(page, { expectedGroups: 1 })
  await expect.poll(async () => (await readCase()).clinicalDocument?.signed.length).toBe(2)
  await expect.poll(async () => (await readCompletion()).canComplete).toBe(true)

  expect(errors).toEqual([])
})
