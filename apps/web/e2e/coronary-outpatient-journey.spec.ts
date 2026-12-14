import type { Page } from '@playwright/test'
import { billingQueueSchema, commandResponseSchema, registrationQueueSchema, encounterCompletionResponseSchema, encounterCompletionPreviewSchema } from '@clinmesh/contracts/his'
import { syntheticCaseRegistrationListSchema, startSyntheticCaseResultSchema } from '@clinmesh/contracts/scenario'
import { diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { test, expect } from './fixtures.ts'
import { closeQueue, openQueue, expectConsultationStarted } from './queue-overlay.fixture.ts'
import { signInitialOutpatientRecordInWorkspace, signChangesetInWorkspace } from './outpatient-order-gate.fixture.ts'
import { issueDoctorLaboratoryRequest, readDoctorBillingCase } from './investigation-billing.fixture.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'
import { submitPayment } from './billing-payments.fixture.ts'
import { currentRoleHeader } from './request-role.ts'
import { buildPatientH5Bundle, loginStaffPage } from './outpatient-longitudinal-journey.journey.ts'

const complaint = '最近三个星期上坡或者走快了就胸口发紧，停下来两三分钟就好了。上个月体检说胆固醇偏高。'

async function triage(page: Page, name: string, reason: string) {
  await page.getByRole('button', { name: '选择病例 ' + name, exact: true }).click()
  await page.getByLabel('主诉', { exact: true }).fill(reason)
  await page.getByRole('group', { name: '分诊级别' }).getByRole('button', { name: /三级/ }).click()
  for (const [label, value] of Object.entries({
    '体温（°C）': '36.7', '脉搏（次/分）': '76', '呼吸（次/分）': '17',
    '收缩压（mmHg）': '124', '舒张压（mmHg）': '76', '血氧饱和度（%）': '99',
  })) await page.getByLabel(label, { exact: true }).fill(value)
  await page.getByRole('button', { name: '完成分诊', exact: true }).click()
  await expect(page.getByText('分诊完成', { exact: true })).toBeVisible()
}

async function consult(page: Page, name: string) {
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()
  await page.getByRole('button', { name: '选择病例 ' + name, exact: true }).click()
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(page)
  await closeQueue(page)
}

async function submitPrevisit(phone: Page) {
  await phone.getByText('本人填写', { exact: true }).click()
  await phone.getByLabel('回复').fill(complaint)
  await phone.getByRole('button', { name: '拍照' }).click()
  await phone.getByLabel('拍照').setInputFiles({
    name: 'synthetic.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'),
  })
  await phone.getByRole('button', { name: '上传资料', exact: true }).click()
  await expect(phone.getByText('已上传，等待医生核对。')).toBeVisible()
  await phone.getByRole('button', { name: '返回诊前对话' }).click()
  await expect(phone.getByLabel('回复')).toHaveValue(complaint)
  await phone.getByRole('button', { name: '发送', exact: true }).click()
  await phone.getByRole('button', { name: '现在没有不舒服' }).click()
  await expect(phone.getByText('发作时有多严重，您觉得有几分？')).toBeVisible()
  await phone.getByLabel('不适程度').fill('5')
  await phone.getByRole('button', { name: '发送', exact: true }).click()
  await phone.getByRole('button', { name: '先结束' }).click()
  const summary = phone.getByRole('article')
  await expect(summary.locator('.digest')).toContainText('现在没有不舒服')
  await expect(summary.locator('.digest')).not.toContainText('劳力性胸闷')
  await phone.getByRole('button', { name: '确认交给医生' }).click()
  await expect(phone.getByText('已收到', { exact: true })).toBeVisible()
}

async function signFirstAssessment(doctor: Page) {
  await signInitialOutpatientRecordInWorkspace(doctor, {
    physicalExamination: '双肺呼吸音清，心律齐，未闻及明显杂音。',
    assessment: '劳力性胸闷病因待查，既往体检提示血脂异常，需复查。', disposition: '复查低密度脂蛋白胆固醇。', followUp: '按计划随访及复诊。',
  })
  await openWorkspaceTab(doctor, '诊断')
  await doctor.getByRole('button', { name: '添加诊断', exact: true }).click()
  const diag = doctor.getByRole('dialog', { name: '选择诊断' })
  await diag.getByLabel('搜索疾病目录').fill('血脂异常')
  await diag.getByLabel('搜索疾病目录').press('Enter')
  await diag.getByRole('button', { name: '选择 血脂异常 E78.5', exact: true }).click()
  await diag.getByText('初步', { exact: true }).click()
  await diag.getByRole('button', { name: '加入诊断', exact: true }).click()
  await diag.getByRole('button', { name: '完成选择', exact: true }).click()
  await signChangesetInWorkspace(doctor, { onlyGroupLabels: ['门诊诊断'] })
}

async function signReassessment(doctor: Page) {
  await openWorkspaceTab(doctor, '诊断')
  await doctor.getByRole('button', { name: '修改已确认诊断' }).click()
  await doctor.getByRole('button', { name: '编辑 血脂异常', exact: true }).click()
  const edit = doctor.getByRole('dialog', { name: '编辑诊断' })
  await edit.getByText('确诊', { exact: true }).click()
  await edit.getByLabel('诊断备注').fill('既往体检血脂异常，本次 LDL-C 6.1 mmol/L，确认血脂异常。胸闷原因仍待查。')
  await edit.getByRole('button', { name: '保存修改' }).click()
  await signChangesetInWorkspace(doctor, { expectedGroups: 1 })
  await openWorkspaceTab(doctor, '病历记录')
  await doctor.getByRole('button', { name: '修改病历', exact: true }).click()
  await doctor.getByLabel('辅助检查', { exact: true }).fill('本次 LDL-C 6.1 mmol/L，偏高。')
  await doctor.getByLabel('评估', { exact: true }).fill('血脂异常，劳力性胸闷仍需进一步评估心肌缺血。')
  await doctor.getByLabel('处置', { exact: true }).fill('降脂治疗，尽快完善心血管专科评估，胸闷持续或加重立即急诊。')
  await doctor.getByLabel('处置', { exact: true }).blur()
  await signChangesetInWorkspace(doctor, { expectedGroups: 1 })
}

async function prescribe(doctor: Page) {
  await openWorkspaceTab(doctor, '处方')
  await doctor.getByRole('region', { name: '填写处方', exact: true }).getByRole('button', { name: '添加药品' }).click()
  const picker = doctor.getByRole('dialog', { name: '选择药品', exact: true })
  await expect(picker.getByRole('tab', { name: '本院药房' })).toHaveAttribute('aria-selected', 'true')
  await picker.getByRole('button', { name: '选择 瑞舒伐他汀钙片', exact: true }).click()
  await picker.getByRole('button', { name: '加入处方', exact: true }).click()
  await picker.getByRole('button', { name: '完成选择', exact: true }).click()
  await signChangesetInWorkspace(doctor, {
    expectedGroups: 1, expectedMedication: '瑞舒伐他汀钙片 · 10 mg · 频次 QN · 途径 PO · 数量 1 · 疗程 1 天',
  })
}

test('冠心病黄金案例在同一次门诊完成预问诊、初诊、检验收费、报告复核与签署完诊', async ({ browser, webRoot }, info) => {
  test.setTimeout(180_000)
  const patientRoot = await buildPatientH5Bundle(info.outputPath('cad-h5'))
  const app = await startBrowserServer(webRoot, {
    autoDispatchIntervalMs: 250, isDevelopmentMode: true, patientRoot, trustedOrigins: ['http://localhost'],
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        if (input.schemaName === 'patient_dialogue_reply') return { content: JSON.stringify({ reply: '我父亲52岁时得过心梗。' }), model: input.model }
        if (input.schemaName === 'previsit_intake') {
          const plan = {
            observations: [{ item: 'now', quote: '现在没有不舒服', presence: 'absent' }],
            next: 'severity', question: '发作时有多严重，您觉得有几分？', hints: [],
          }
          return { content: JSON.stringify(input.validate?.(plan) ? plan : {
            observations: [{ item: 'severity', quote: '5分', presence: 'present' }],
            next: 'medication', question: '您最近有服用什么药吗？', hints: ['记不清药名'],
          }), model: input.model }
        }
        return { content: JSON.stringify({ additions: [] }), model: input.model }
      },
    },
  })
  const { origin, password } = app
  const pages: Page[] = []
  const errors: string[] = []
  const open = async (role: string, path: string) => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    pages.push(page)
    page.on('pageerror', error => errors.push(error.message))
    await loginStaffPage(page, origin, path, role + '@demo.clinmesh.local', password)
    return page
  }
  try {
    const admin = await open('admin', '/scenario-data')
    const entry = admin.getByRole('region', { name: '黄金案例' })
    await entry.getByRole('button', { name: '冠心病门诊', exact: true }).click()
    await expect(entry).toContainText('已就绪')
    const desk = await open('registrar', '/registration')
    await expect(desk.getByRole('combobox', { name: '号别' })).toContainText('冠心病专病门诊')
    const candidates = syntheticCaseRegistrationListSchema.parse(await (await desk.request.get(origin + '/api/his/v1/registration/synthetic-cases')).json())
    expect(candidates.items).toHaveLength(1)
    const { name } = candidates.items[0]!
    const registration = desk.waitForResponse(r => r.url().endsWith('/actions/start-outpatient-visit'))
    await desk.getByRole('button', { name: '确认挂号', exact: true }).click()
    const receipt = commandResponseSchema(startSyntheticCaseResultSchema).parse(await (await registration).json()).data
    const { outpatientCaseId: caseId, patientId, encounterId } = receipt
    await desk.getByRole('button', { name: '签发诊前入口', exact: true }).click()
    const phone = await browser.newPage({ viewport: { width: 360, height: 740 }, hasTouch: true })
    pages.push(phone)
    phone.on('pageerror', error => errors.push(error.message))
    await phone.goto(await desk.getByLabel('一次性患者链接').inputValue())
    await submitPrevisit(phone)
    const nurse = await open('triage', '/triage')
    await triage(nurse, name, complaint)
    const doctor = await open('doctor', '/consultation')
    await consult(doctor, name)
    const summary = doctor.getByRole('region', { name: '诊前小结' })
    await expect(summary).toContainText('劳力性胸闷近三周')
    await expect(summary).toContainText('目前无不适')
    await expect(doctor.getByLabel('主诉', { exact: true })).toHaveValue('劳力性胸闷近三周')
    await expect(doctor.getByLabel('现病史', { exact: true })).toHaveValue('患者自述上坡或快走时胸口发紧，停下后两三分钟缓解。发作程度5分，目前无不适。患者自述上个月体检提示胆固醇偏高，待核实。')
    await expect(doctor.getByLabel('体格检查', { exact: true })).toHaveValue(/^分诊生命体征：T /)
    await expect(doctor.getByLabel('评估', { exact: true })).toHaveValue('')
    await expect(summary).toContainText('5分')
    await expect(summary).toContainText('外院资料 · 1 份')
    const readCase = async () => {
      const detail = await readDoctorBillingCase(doctor, { origin, caseId })
      expect(detail).toMatchObject({ caseId, encounter: { id: encounterId }, patient: { id: patientId } })
      return detail
    }
    const completion = async () => {
      const response = await doctor.request.get(origin + '/api/his/v1/encounters/' + encounterId + '/completion')
      return encounterCompletionPreviewSchema.parse(await response.json())
    }
    const expectBlocked = async () => {
      expect(await completion()).toMatchObject({
        encounterId, canComplete: false,
        items: expect.arrayContaining([
          expect.objectContaining({ code: 'required-reports-acknowledged', status: 'incomplete' }),
          expect.objectContaining({ code: 'primary-diagnosis-confirmed', status: 'incomplete' }),
        ]),
      })
      await doctor.getByRole('button', { name: /^完诊核对 \d+\/\d+$/ }).click()
      const action = doctor.getByRole('region', { name: '完诊操作' })
      await expect(action).toContainText('待确认必要报告已阅')
      await expect(action.getByRole('button', { name: '签署并完诊' })).toHaveCount(0)
      await action.getByRole('button', { name: '返回', exact: true }).click()
    }
    const headers = await currentRoleHeader(doctor, origin)
    const response = await doctor.request.get(origin + '/api/his/v1/outpatient/cases/' + caseId + '/disease-packs', { headers })
    expect(diseasePackRuntimeBundleSchema.parse(await response.json()).packs.find(item => item.packId === 'coronary-cad'))
      .toMatchObject({ bindingStatus: 'adopted', bindingSource: 'specialist-visit' })
    const advice = doctor.getByRole('region', { name: '诊疗建议' })
    await expect(advice.getByRole('textbox')).toHaveCount(0)
    await advice.getByRole('button', { name: 'CG95 §1.3.3.1', exact: true }).click()
    const guideline = doctor.getByRole('dialog', { name: '指南依据' })
    await expect(guideline).toContainText('NICE CG95')
    await expect(guideline).toContainText('病例依据')
    await doctor.keyboard.press('Escape')
    await advice.getByRole('button', { name: /带入问诊 · 父母/ }).click()
    const interview = doctor.getByRole('region', { name: '问诊记录', exact: true })
    await expect(interview.getByRole('textbox', { name: '向患者提问' })).toHaveValue(/父母/)
    await interview.getByRole('button', { name: '向患者提问', exact: true }).click()
    await expect(interview).toContainText('我父亲52岁时得过心梗')
    await doctor.getByRole('button', { name: '收起问诊悬浮窗' }).click()
    await expect(doctor.getByLabel('家族史', { exact: true })).toHaveValue(/父亲52岁/)
    await doctor.getByRole('button', { name: '问诊依据 · 家族史' }).click()
    await expect(doctor.getByRole('dialog', { name: '问诊依据 · 家族史' })).toContainText('我父亲52岁时得过心梗')
    await doctor.keyboard.press('Escape')
    await signFirstAssessment(doctor)
    await openWorkspaceTab(doctor, '检验检查')
    const labId = await issueDoctorLaboratoryRequest(doctor, {
      query: '低密度脂蛋白', code: '2000404A', name: '低密度脂蛋白胆固醇测定', priceYuan: '15.00',
    })
    const first = await readCase()
    expect(first.clinicalDocument?.signed).toHaveLength(1)
    expect(first.clinicalDocument?.signed[0]?.content.familyHistory).toContain('父亲52岁')
    expect(first.diagnosis?.confirmation?.entries).toMatchObject([{ role: 'primary', verificationStatus: 'provisional', code: 'E78.5' }])
    const request = first.laboratoryRequests?.requests.find(r => r.id === labId)
    expect(request?.billing?.chargeItemId).toBeTruthy()
    expect(request?.report).toBeUndefined()
    await test.step('待缴费尚未出报告，阻止完诊', expectBlocked)
    const cashier = await open('cashier', '/billing')
    await expect(cashier.getByRole('heading', { name: '门诊收费', exact: true })).toBeVisible()
    const charge = billingQueueSchema.parse(await (await cashier.request.get(
      origin + '/api/his/v1/billing/queue?category=laboratory&status=pending')).json()).items.find(item => item.caseId === caseId)!
    expect(charge.chargeItemId).toBe(request?.billing?.chargeItemId)
    await cashier.locator(`[data-agent-selection="${charge.chargeItemId}"]`).click()
    expect(await submitPayment(cashier)).toMatchObject({ outcome: 'success', amountFen: 1500 })
    await expect(doctor.getByRole('heading', { name: '低密度脂蛋白胆固醇测定 · 检验报告' })).toBeVisible()
    await expect(doctor.getByRole('table').getByText('6.1', { exact: true })).toBeVisible()
    const after = await readCase()
    const result = after.laboratoryRequests!.requests.find(r => r.id === labId)!
    expect(result.status, result.generationError?.code).toBe('reported')
    const report = result.report!
    expect(report.acknowledgement).toBeUndefined()
    expect(report.results).toMatchObject([{ value: 6.1, interpretation: 'high' }])
    await test.step('已打开最新报告，医生尚未确认已阅，阻止完诊', expectBlocked)
    await doctor.getByRole('button', { name: '确认已阅', exact: true }).click()
    await expect.poll(async () => (await readCase()).laboratoryRequests?.requests.find(r => r.id === labId)?.report).toMatchObject({
      diagnosticReportId: report.diagnosticReportId, diagnosticReportVersion: report.diagnosticReportVersion,
      acknowledgement: { id: expect.any(String) },
    })
    expect(await completion()).toMatchObject({
      encounterId, canComplete: false,
      items: expect.arrayContaining([
        expect.objectContaining({ code: 'required-reports-acknowledged', status: 'complete' }),
        expect.objectContaining({ code: 'primary-diagnosis-confirmed', status: 'incomplete' }),
      ]),
    })
    await signReassessment(doctor)
    await prescribe(doctor)
    const reviewed = await readCase()
    expect(reviewed.diagnosis?.confirmation).toMatchObject({
      supersedesConfirmationId: first.diagnosis?.confirmation?.id, revisionNumber: 2,
      entries: [{ role: 'primary', verificationStatus: 'confirmed', code: 'E78.5' }],
    })
    expect(reviewed.clinicalDocument?.signed.find(item => item.revisionNumber === 2)?.content).toMatchObject({
      auxiliaryExamination: '本次 LDL-C 6.1 mmol/L，偏高。', disposition: expect.stringContaining('降脂治疗'),
    })
    expect(reviewed.medicationConclusion?.prescription?.status).toBe('signed')
    expect(await completion()).toMatchObject({ encounterId, canComplete: true })
    await doctor.getByRole('button', { name: /^完诊核对 \d+\/\d+$/ }).click()
    const finished = doctor.waitForResponse(r => r.url().endsWith('/actions/complete'))
    await doctor.getByRole('button', { name: '签署并完诊', exact: true }).click()
    expect(encounterCompletionResponseSchema.parse(await (await finished).json()).data).toMatchObject({ encounterId, status: 'completed' })
    const registrations = await desk.request.get(origin + '/api/his/v1/registrations?page=1&pageSize=20')
    expect(registrationQueueSchema.parse(await registrations.json()).items).toMatchObject([{
      caseId, encounterId, registrationId: receipt.registrationId, patient: { id: patientId },
    }])
    expect(errors).toEqual([])
  } finally {
    await Promise.all(pages.map(page => page.close()))
    await app.close()
  }
})
