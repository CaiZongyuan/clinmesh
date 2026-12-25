import { recordResponder } from '../../server/tests/fixtures/record-proposal.ts'
import { syntheticGuidelinePdf } from '../../server/tests/fixtures/synthetic-guideline-pdf.ts'
import { issueClinicalAssistGrant } from './inpatient-changeset.fixture.ts'
import { readClinicalChangesetResponseSchema, editClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { z } from 'zod'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GuidelineCorpus } from '../../server/src/infrastructure/sqlite/guideline-corpus.ts'
import { authoredCasePackSummarySchema } from '@clinmesh/contracts/inpatient-pci-data'
import { coronaryTurn } from '../../server/tests/fixtures/previsit-turn.ts'
import { journeyOptions, openRole, workspaces } from '../../../scripts/dev/dev-journey.ts'
import { startHandoff } from '../../../scripts/dev/journey-handoff.ts'
import type { Browser, Page } from '@playwright/test'
import { doctorCaseDetailSchema, billingQueueSchema, commandResponseSchema, registrationQueueSchema, encounterCompletionResponseSchema, encounterCompletionPreviewSchema } from '@clinmesh/contracts/his'
import { syntheticCaseRegistrationListSchema, startSyntheticCaseResultSchema } from '@clinmesh/contracts/scenario'
import { documentReviewResponseSchema, externalDocumentsSchema } from '@clinmesh/contracts/external-documents'
import { diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, startConsultationCase, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { test, expect } from './fixtures.ts'
import { closeQueue, openQueue, expectConsultationStarted } from './queue-overlay.fixture.ts'
import { signInitialOutpatientRecordInWorkspace, signChangesetInWorkspace } from './outpatient-order-gate.fixture.ts'
import { issueDoctorLaboratoryRequest, readDoctorBillingCase } from './investigation-billing.fixture.ts'
import { investigationLaboratoryPanel, openWorkspaceTab } from './workspace-tabs.fixture.ts'
import { submitPayment } from './billing-payments.fixture.ts'
import { currentRoleHeader } from './request-role.ts'
import { buildPatientH5Bundle, loginStaffPage } from './outpatient-longitudinal-journey.journey.ts'

const complaint = '最近三个星期上坡或者走快了就胸口发紧，停下来两三分钟就好了。上个月体检说胆固醇偏高。'

async function assertNoSyntheticLabel(page: Page, stage: string) {
  const text = await page.locator('body').innerText()
  const cleaned = text
    .replaceAll('语音合成', '')
    .replaceAll('ClinMesh 临床仿真医院', '')
    .replaceAll('安康市临床仿真医院', '')
    .replaceAll('ClinMesh Synthetic General Hospital', '')
  expect(cleaned, `页面不应出现“合成/仿真/synthetic/simulated”标注（${stage}）`).not.toMatch(/合成|仿真|synthetic|simulated/i)
}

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

async function dismissPrevisitImportDialog(doctor: Page) {
  const dialog = doctor.getByRole('dialog', { name: '核对并导入诊前自述', exact: true })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '暂不导入', exact: true }).click()
  await expect(dialog).toBeHidden()
}

async function consult(page: Page, name: string) {
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()
  await page.getByRole('button', { name: '选择病例 ' + name, exact: true }).click()
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(page)
  await closeQueue(page)
  await dismissPrevisitImportDialog(page)
}

async function submitPrevisit(phone: Page, correctTime = false) {
  await expect(phone.getByRole('button', { name: '本人填写', exact: true })).toBeVisible()
  await phone.getByLabel('回复').fill(complaint)
  await phone.getByRole('button', { name: '添加资料' }).click()
  await phone.getByLabel('拍照').setInputFiles({
    name: 'synthetic.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'),
  })
  await expect(phone.getByRole('button', { name: 'synthetic.png · 1 页 待医生核对', exact: true })).toBeVisible()
  if (!correctTime) {
    await phone.getByRole('button', { name: '添加资料' }).click()
    await phone.getByRole('button', { name: /提交随身报告/ }).click()
    const cards = phone.getByRole('dialog', { name: '补充资料' }).locator('.doc')
    await expect(cards).toHaveText([/synthetic\.png · 1 页\s*待医生核对$/, /冠脉 CTA 文字报告\s*待医生核对$/])
    await phone.getByRole('button', { name: '关闭' }).click()
  }
  await expect(phone.getByLabel('回复')).toHaveValue(complaint)
  await phone.getByRole('button', { name: '发送', exact: true }).click()
  await expect(phone.getByText('还想告诉医生什么？')).toBeVisible()
  for (const text of ['现在没有不舒服', '5分']) {
    await phone.getByLabel('回复').fill(text)
    await phone.getByRole('button', { name: '发送', exact: true }).click()
    await expect(phone.getByText(text, { exact: true })).toBeVisible()
  }
  await expect(phone.locator('[data-cm-openui-node="ScaleSlider"]')).toHaveCount(0)
  await expect(phone.getByLabel('回复')).toBeEnabled()
  await phone.getByText('查看', {exact:true}).click()
  const summary = phone.getByRole('dialog', { name: '整理的情况' })
  const detail = phone.getByRole('dialog', { name: '核对这一条' })
  await expect(summary).not.toContainText('劳力性胸闷')
  await summary.getByRole('button', { name: '现在没有胸部不适', exact: true }).click()
  await expect(detail.locator('blockquote mark')).toHaveText('现在没有不舒服')
  await detail.getByRole('button', { name: '关闭' }).click()
  if (correctTime) {
    await phone.getByRole('button', {name:'关闭'}).click()
    await phone.getByLabel('回复').fill('两周')
    await phone.getByRole('button', { name: '发送', exact:true }).click()
    await expect(phone.getByLabel('回复')).toBeEnabled()
    await phone.getByText('查看',{exact:true}).click()
    await summary.getByRole('button', { name: /胸部不适，活动累了会出现，2 周，休息后会好转.*已改/ }).click()
    await expect(detail.locator('blockquote mark')).toHaveText([complaint, '两周'])
    await detail.getByRole('button', { name: '关闭' }).click()
  }
  await phone.getByRole('button', { name: '交给医生' }).click()
  await expect(phone.getByText(/已交给医生 · \d\d:\d\d/)).toBeVisible()
}

async function signFirstAssessment(doctor: Page, coronary = false) {
  await signInitialOutpatientRecordInWorkspace(doctor, {
    physicalExamination: '双肺呼吸音清，心律齐，未闻及明显杂音。',
    assessment: '劳力性胸闷病因待查，既往体检提示血脂异常，需复查。', disposition: '复查低密度脂蛋白胆固醇。', followUp: '按计划随访及复诊。',
  })
  await openWorkspaceTab(doctor, '诊断')
  await doctor.getByRole('button', { name: '添加诊断', exact: true }).click()
  const diag = doctor.getByRole('dialog', { name: '选择诊断' })
  const diagnosis = coronary ? '冠状动脉粥样硬化性心脏病' : '血脂异常'
  await diag.getByLabel('搜索疾病目录').fill(diagnosis)
  await diag.getByLabel('搜索疾病目录').press('Enter')
  await diag.getByRole('button', { name: coronary ? '选择 冠状动脉粥样硬化性心脏病 I25.1' : '选择 血脂异常 E78.5', exact: true }).click()
  await expect(diag.getByRole('combobox', { name: '诊断状态', exact: true })).toContainText('初步诊断')
  await diag.getByRole('button', { name: '加入诊断', exact: true }).click()
  await diag.getByRole('button', { name: '完成选择', exact: true }).click()
  await signChangesetInWorkspace(doctor, { onlyGroupLabels: ['门诊诊断'] })
}

async function reviseDiagnosis(doctor: Page, coronary = false) {
  await openWorkspaceTab(doctor, '诊断')
  await doctor.getByRole('button', { name: coronary ? '核实主诊断 · 冠状动脉粥样硬化性心脏病' : '核实主诊断 · 血脂异常', exact: true }).click()
  const edit = doctor.getByRole('dialog', { name: '编辑诊断' })
  await edit.getByRole('combobox', { name: '诊断状态', exact: true }).click()
  await doctor.getByRole('option', { name: '确诊', exact: true }).click()
  await edit.getByLabel('诊断备注').fill(coronary ? '劳力性胸闷休息缓解，核实外院冠脉 CTA 左前降支近中段混合斑块伴重度狭窄，本次 LDL-C 显著升高。' : '既往体检血脂异常，本次 LDL-C 5.2 mmol/L，确认血脂异常。胸闷原因仍待查。')
  await edit.getByRole('button', { name: '保存修改' }).click()
}

async function signReassessment(doctor: Page) {
  await reviseDiagnosis(doctor, true)
  await openWorkspaceTab(doctor, '病历')
  await expect(doctor.getByLabel('辅助检查', { exact: true })).not.toHaveValue(/6\.3/)
  await doctor.getByRole('button', { name: /^全部采纳/ }).click()
  await expect(doctor.getByLabel('辅助检查', { exact: true })).toHaveValue(/6\.3/)
  await doctor.getByLabel('评估', { exact: true }).fill('劳力性胸闷伴已核实外院 CTA 左前降支重度狭窄，诊断冠状动脉粥样硬化性心脏病，合并高胆固醇血症。')
  await doctor.getByLabel('处置', { exact: true }).fill('降脂治疗，尽快心内科评估心肌缺血及后续治疗，胸闷持续或加重立即急诊。')
  await doctor.getByLabel('随访', { exact: true }).fill('一周内心内科复诊，症状加重立即急诊。')
  await doctor.getByLabel('随访', { exact: true }).blur()
  await signChangesetInWorkspace(doctor, { expectedGroups: 2, expectedReviewCount: 1, expectedReportRevision: 2 })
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

function clinicServer(webRoot: string, patientRoot?: string, adviceControl: { fail: boolean; showEvidence?: boolean; record?: Parameters<typeof recordResponder>[0] } = { fail: false }) {
  return startBrowserServer(webRoot, {
    ...(adviceControl.record && { mockResponder: recordResponder(adviceControl.record) }),
    autoDispatchIntervalMs: 250, isDevelopmentMode: true, ...(patientRoot ? { patientRoot } : {}), trustedOrigins: ['http://localhost'],
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        if (adviceControl.record && input.schemaName === 'background_draft') {
          const { reports } = z.object({ reports: z.array(z.object({ summary: z.string() })) }).parse(input.userPayload)
          const report = reports[0]
          return { model: input.model, content: JSON.stringify({
            summaryZh: '核对处置', proposals: report ? [{
              field: 'disposition', value: '复查低密度脂蛋白胆固醇。已查看本次报告。',
              rationale: '依据本次报告', sourceKind: 'report', sourceQuote: report.summary.slice(0, 100),
            }] : [],
          }) }
        }
        if (input.schemaName === 'consultation_history_increment') return { model: input.model, content: JSON.stringify({ changes: [] }) }
        if (input.schemaName === 'doctor_recommendations') {
          const { candidates, verifiedEvidence, visitFacts } = z.object({
            visitFacts: z.object({ facts: z.array(z.object({ sources: z.array(z.object({ kind: z.string(), quote: z.string().optional() })) })) }),
            candidates: z.array(z.object({ id: z.string() })),
            verifiedEvidence: z.array(z.object({ id: z.string(), external: z.boolean(), sourceLabel: z.string(), label: z.string().optional(), value: z.string() })),
          }).parse(input.userPayload)
          const local = verifiedEvidence.filter(item => !item.external)
          // 该旅程先签一条初步诊断，后续本院证据来自检验与心电图。
          const studyResults = local.slice(1)
          if (adviceControl.fail && verifiedEvidence.some(item => item.external)) throw new Error('受控的外院报告采信后更新失败')
          return { model: input.model, content: JSON.stringify({
            judgment: adviceControl.showEvidence && verifiedEvidence.some(item => item.external)
              ? '核验所见：' + verifiedEvidence.find(item => item.external)!.value
              : studyResults.length
              ? studyResults.map(item => (item.label ?? item.sourceLabel) + ' · ' + item.value).join('；')
              : '上坡或快走时胸口发紧，停下两三分钟后缓解，目前无不适。',
            questions: ['发作时是否同时气短', '平时步行多远会发作', '近期发作频率是否变化'],
            missing: ['本次发作持续的时间', '既往服药情况'],
            quote: visitFacts.facts.flatMap(item => item.sources).find(source => source.kind === 'patient')?.quote,
            ...(!candidates.length && { suggestedPackId: 'coronary-cad' }),
            candidateIds: candidates.slice(0, 16).map(item => item.id),
            citedGuidelineIds: [], keyEvidenceIds: verifiedEvidence.slice(0, 3).map(item => item.id),
          }) }
        }
        if (input.schemaName === 'previsit_patient' && Object.hasOwn(input.userPayload as object, 'reply')) return { model: input.model, content: JSON.stringify({ verdict: 'supported' }) }
        if (input.schemaName === 'previsit_patient') return { content: JSON.stringify({ reply: '胸骨中上段压迫发闷约五分钟，阿托伐他汀已经停了。' }), model: input.model }
        if (input.schemaName === 'patient_dialogue_reply') return { content: JSON.stringify({ reply: '我父亲52岁时得过心梗。' }), model: input.model }
        if (input.schemaName === 'previsit_intake') {
          const payload = z.object({ text: z.string() }).parse(input.userPayload)
          const turn = coronaryTurn(input)
          return { model: input.model, content: JSON.stringify({
            ...JSON.parse(turn.content),
            ...(!payload.text && { reply: '您好，请讲这次来门诊的原因。', changes: [] }),
            ...(payload.text === '现在没有不舒服' && { changes: [{
              concept: 'symptom.chest-discomfort', conceptName: null, subject: 'self', history: null,
              now: { basis: '患者明确描述说话时刻的状态', status: 'absent', time: null, q: {}, quote: 0, factId: null },
            }] }),
            summary: '患者自述上坡或快走时胸口发紧，停下后两三分钟缓解。发作程度5分，目前无不适。患者自述上个月体检提示胆固醇偏高，待核实。',
          }) }
        }
        return { content: JSON.stringify({ additions: [] }), model: input.model }
      },
    },
  })
}

async function startGoldenVisit(browser: Browser, app: Awaited<ReturnType<typeof clinicServer>>, pages: Page[], errors: string[], visit: '普通门诊挂号费' | '冠心病专病门诊', openUploads = false) {
  const { origin, password } = app
  const open = async (role: string, path: string) => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    pages.push(page)
    page.on('pageerror', error => errors.push(error.message))
    await loginStaffPage(page, origin, path, role + '@demo.clinmesh.local', password)
    return page
  }
  const admin = await open('admin', '/scenario-data')
  const entry = admin.getByRole('region', { name: '黄金案例' })
  await entry.getByRole('button', { name: '病例一' }).click()
  await entry.getByRole('button', { name: '真人面对面' }).click()
  await entry.getByRole('button', { name: '逐岗核对' }).click()
  await entry.getByRole('button', { name: '开始体验', exact: true }).click()
  await expect(entry).toContainText('已就绪')
  const desk = await open('registrar', '/registration')
  await expect(desk.getByRole('combobox', { name: '号别' })).toContainText('冠心病专病门诊')
  await assertNoSyntheticLabel(desk, '挂号页')
  await desk.getByRole('tab', { name: '建档', exact: true }).click()
  await expect(desk.getByText('新建临时患者档案', { exact: true })).toBeVisible()
  await assertNoSyntheticLabel(desk, '挂号建档页签')
  await desk.getByRole('tab', { name: '待挂号', exact: true }).click()
  const candidates = syntheticCaseRegistrationListSchema.parse(await (await desk.request.get(origin + '/api/his/v1/registration/synthetic-cases')).json())
  expect(candidates.items).toHaveLength(1)
  const { name } = candidates.items[0]!
  for (const [label, option] of [['科室', '心血管内科'], ['就诊地点', '门诊楼 3 层 02 诊室'], ['号别', visit]] as const) {
    await desk.getByRole('combobox', { name: label, exact: true }).click()
    await desk.getByRole('option', { name: option }).click()
  }
  const registration = desk.waitForResponse(r => r.url().endsWith('/actions/start-outpatient-visit'))
  await desk.getByRole('button', { name: '确认挂号', exact: true }).click()
  const receipt = commandResponseSchema(startSyntheticCaseResultSchema).parse(await (await registration).json()).data
  await desk.getByRole('button', { name: '签发诊前入口', exact: true }).click()
  const phone = await browser.newPage({ viewport: { width: 360, height: 740 }, hasTouch: true })
  pages.push(phone)
  phone.on('pageerror', error => errors.push(error.message))
  await phone.goto(await desk.getByLabel('一次性患者链接').inputValue())
  await submitPrevisit(phone)
  const nurse = await open('triage', '/triage')
  await triage(nurse, name, complaint)
  await assertNoSyntheticLabel(nurse, '分诊页')
  const doctor = await open('doctor', '/consultation')
  if (openUploads) {
    await phone.getByRole('button', { name: '补充资料' }).click()
    await expect(phone.getByLabel(/换版.*冠脉 CTA/)).toHaveCount(0)
  }
  await consult(doctor, name)
  return { doctor, phone, admin, desk, receipt, open }
}

async function captureAdvice(doctor: Page, state: 'general' | 'pack' | 'updated' | 'error') {
  expect(doctor.viewportSize()).toEqual({ width: 1440, height: 900 })
  await doctor.screenshot({ path: test.info().outputPath('advice-' + state + '-1440x900.png'), animations: 'disabled' })
}

test('普通号接诊只展示通用建议，医生手动启用专病包才显示鉴别', async ({ browser, webRoot }, info) => {
  const app = await clinicServer(webRoot, await buildPatientH5Bundle(info.outputPath('general-h5')))
  const pages: Page[] = []
  const errors: string[] = []
  try {
    const { doctor } = await startGoldenVisit(browser, app, pages, errors, '普通门诊挂号费')
    const advice = doctor.getByRole('region', { name: '诊疗建议' })
    await expect(doctor.getByRole('button', { name: /诊前交接/ })).toHaveAttribute('aria-expanded', 'false')
    await expect(advice.getByRole('heading')).toHaveText(['关键信息分析', '临床诊断与评估', '检查建议', '治疗与处方建议'])
    const keyInfoToggle = advice.getByTestId('overview-toggle-keyInfo')
    await expect(keyInfoToggle).toHaveAttribute('aria-expanded', 'true')
    await keyInfoToggle.click()
    await expect(keyInfoToggle).toHaveAttribute('aria-expanded', 'false')
    const headerBox = await advice.getByTestId('overview-card-keyInfo').locator('> div').first().boundingBox()
    expect(headerBox).not.toBeNull()
    await doctor.mouse.click(headerBox!.x + headerBox!.width * 0.5, headerBox!.y + headerBox!.height * 0.5)
    await expect(keyInfoToggle).toHaveAttribute('aria-expanded', 'true')
    await doctor.mouse.click(headerBox!.x + 24, headerBox!.y + headerBox!.height * 0.5)
    await expect(keyInfoToggle).toHaveAttribute('aria-expanded', 'false')
    await keyInfoToggle.click()
    await expect(keyInfoToggle).toHaveAttribute('aria-expanded', 'true')
    const cardContainment = await advice.locator('.cm-advice-card').evaluateAll(nodes =>
      nodes.map(node => {
        const style = getComputedStyle(node)
        return { position: style.position, overflow: style.overflow }
      }),
    )
    expect(cardContainment).toEqual([
      { position: 'relative', overflow: 'hidden' },
      { position: 'relative', overflow: 'hidden' },
      { position: 'relative', overflow: 'hidden' },
      { position: 'relative', overflow: 'hidden' },
    ])
    const rail = doctor.getByRole('complementary', { name: '诊疗建议侧栏', exact: true })
    await expect(rail.getByText('可启用：', { exact: false })).toBeVisible()
    await expect(advice.getByRole('button', { name: '为什么这样建议' })).toBeEnabled()
    await captureAdvice(doctor, 'general')
    await rail.getByRole('button', { name: '启用', exact: true }).click()
    await expect(advice.getByRole('heading', { name: '鉴别' })).toBeVisible()
    await expect(rail).not.toContainText('按号别启用')

    // S2：专病伴随条跨诊疗建议与助手对话双页签常驻，支持展开专病评分与只读指南原文抽屉
    await rail.getByTestId('assistant-tab-chat').click()
    await expect(rail.getByTestId('advice-specialty-dock')).toBeVisible()
    await rail.getByTestId('assistant-tab-advice').click()
    await rail.getByTestId('specialty-dock-scores-toggle').click()
    await expect(rail.getByTestId('specialty-dock-scores-body')).toBeVisible()
    await rail.getByTestId('specialty-dock-scores-toggle').click()
    await rail.getByTestId('specialty-dock-guideline-btn').click()
    const guidelineSheet = doctor.getByTestId('outpatient-guideline-sheet')
    await expect(guidelineSheet).toBeVisible()
    const sheetBox = await guidelineSheet.boundingBox()
    expect(sheetBox).not.toBeNull()
    expect(sheetBox!.width).toBeGreaterThanOrEqual(700)
    await doctor.screenshot({ path: info.outputPath('guideline-sheet-1440x900.png'), animations: 'disabled' })
    await doctor.keyboard.press('Escape')
    await expect(guidelineSheet).toBeHidden()
    expect(errors).toEqual([])
  } finally {
    await Promise.all(pages.map(page => page.close()))
    await app.close()
  }
})

async function capturePatientState(phone: Page, state: 'after-upload' | 'closed') {
  const shots = process.env.CLINMESH_REUPLOAD_SHOTS
  if (!shots) return
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await phone.setViewportSize({ width, height })
    await phone.screenshot({ path: join(shots, `patient-${state}-${width}x${height}.png`), animations: 'disabled' })
  }
}

test('PF-03 同一手机接诊后换版，旧窗拒写并刷新到新版，三项复核后建议引用新版', async ({ browser, webRoot }, info) => {
  const app = await clinicServer(webRoot, await buildPatientH5Bundle(info.outputPath('replace-h5')), { fail: false, showEvidence: true })
  const pages: Page[] = []
  const errors: string[] = []
  try {
    const { doctor, phone } = await startGoldenVisit(browser, app, pages, errors, '冠心病专病门诊', true)
    const advice = doctor.getByRole('region', { name: '诊疗建议' })
    const panel = doctor.getByRole('dialog', { name: '外院资料' })
    const first = doctor.waitForRequest(req => req.url().endsWith('/external-documents/review'))
    await verifyCta(doctor, 'adopt', true)
    await expect(advice).toContainText('核验所见')
    await expect(phone.getByLabel('回复')).toHaveCount(0)
    const file = phone.getByLabel(/换版.*冠脉 CTA/)
    await expect(file).toHaveCount(1)
    await capturePatientState(phone, 'after-upload')
    const finding = '右冠近段见局限性钙化灶。'
    const report = await phone.evaluate(text => {
      const canvas = document.createElement('canvas')
      canvas.width = 1200
      canvas.height = 430
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = 'white'
      ctx.fillRect(0, 0, 1200, 430)
      ctx.fillStyle = '#262626'
      ctx.font = 'bold 36px serif'
      ctx.fillText('冠状动脉 CTA 检查报告', 375, 80)
      ctx.font = '28px serif'
      ctx.fillText('合成影像中心     2026-08-20', 50, 158)
      ctx.fillText('检查所见：' + text, 50, 245)
      ctx.fillText('诊断意见：右冠近段钙化。', 50, 315)
      return canvas.toDataURL().split(',')[1]!
    }, finding)
    const upload = phone.waitForResponse(r => r.url().endsWith('/patient-channel/documents') && r.request().method() === 'POST')
    await file.setInputFiles({ name: 'CTA.png', mimeType: 'image/png', buffer: Buffer.from(report, 'base64') })
    expect((await upload).status()).toBe(200)
    const old = await first
    const conflict = await doctor.request.post(old.url(), {
      headers: { origin: app.origin, ...await currentRoleHeader(doctor, app.origin), 'idempotency-key': randomUUID() },
      data: old.postDataJSON(),
    })
    expect(conflict.status()).toBe(409)
    expect(await conflict.text()).toContain('请刷新资料列表')
    await expect(panel.getByRole('alert')).toContainText('请刷新')
    await expect(panel.getByRole('button', { name: '核实并采信所见' })).toHaveCount(0)
    await expect(advice).toContainText('有新资料')
    await expect(advice).toContainText('第 2 版待核验')
    await expect(advice).not.toContainText('核验所见')
    await panel.getByRole('button', { name: '刷新' }).click()
    await expect(panel).toContainText('第 2 版 · 待核验')
    await expect(panel).toContainText('已撤回')
    const checks = panel.getByRole('checkbox')
    await expect(checks).toHaveCount(3)
    await expect(panel.getByRole('checkbox', { checked: true })).toHaveCount(0)
    await panel.getByLabel('姓名、性别、年龄一致').click()
    await panel.getByLabel('检查日期与机构可辨认').click()
    const accept = panel.getByRole('button', { name: '采信', exact: true })
    await expect(accept).toBeDisabled()
    const rect = await panel.boundingBox()
    const notice = await advice.getByText('有新资料', { exact: true }).boundingBox()
    expect(rect!.x + rect!.width).toBeLessThanOrEqual(notice!.x)
    await expect(doctor.getByRole('button', { name: '外院资料', exact: true })).toContainText('外院资料 · 2 份')
    if (process.env.CLINMESH_REUPLOAD_SHOTS) await doctor.screenshot({ path: join(process.env.CLINMESH_REUPLOAD_SHOTS, 'doctor-cta-new-1440x900.png'), animations: 'disabled' })
    await panel.getByLabel('结论与所见一致').click()
    await panel.getByText('录入所见', { exact: true }).click()
    await panel.getByLabel('报告机构').fill('合成影像中心')
    await panel.getByLabel('报告日期').fill('2026-08-20')
    await panel.getByLabel('报告所见', { exact: true }).fill(finding)
    await accept.click()
    await expect(panel).toContainText('已核实采信')
    await panel.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(advice).not.toContainText('有新资料')
    await expect(advice).toContainText(finding)
    expect(errors).toEqual([])
  } finally {
    await Promise.all(pages.map(page => page.close()))
    await app.close()
  }
})

test('DR-12 PF-04 冠心病黄金案例在同一次门诊完成预问诊，收起临床助手后独立完成初诊、检验收费、报告复核与签署完诊', async ({ browser, webRoot }, info) => {
  test.setTimeout(180_000)
  const patientRoot = await buildPatientH5Bundle(info.outputPath('cad-h5'))
  const app = await clinicServer(webRoot, patientRoot)
  const { origin } = app
  const pages: Page[] = []
  const errors: string[] = []
  try {
    const { doctor, phone, admin, desk, receipt, open } = await startGoldenVisit(browser, app, pages, errors, '冠心病专病门诊')
    await assertNoSyntheticLabel(doctor, '医生站')
    const { outpatientCaseId: caseId, patientId, encounterId } = receipt
    const handoffTrigger = doctor.getByRole('button', { name: /诊前交接/ })
    await expect(handoffTrigger).toHaveAttribute('aria-expanded', 'false')
    await handoffTrigger.click()
    const handoff = doctor.getByRole('region', { name: '诊前交接' })
    await expect(handoff).toContainText('患者提交')
    await expect(handoff).toContainText('胸部不适（劳力诱发，3 周，休息缓解）')
    await expect(handoff).toContainText('存在')
    await expect(doctor.getByLabel('主诉', { exact: true })).toHaveValue('劳力性胸闷近三周')
    await expect(doctor.getByLabel('现病史', { exact: true })).toHaveValue('患者自述上坡或快走时胸口发紧，停下后两三分钟缓解。发作程度5分，目前无不适。患者自述上个月体检提示胆固醇偏高，待核实。')
    await expect(doctor.getByLabel('体格检查', { exact: true })).toHaveValue(/^分诊生命体征：T /)
    await expect(doctor.getByLabel('评估', { exact: true })).toHaveValue('')
    await handoff.getByRole('button', { name: '原话', exact: true }).click()
    const rawDialog = doctor.getByRole('dialog', { name: '预问诊原话', exact: true })
    await expect(rawDialog).toContainText('现在没有不舒服')
    await expect(rawDialog).toContainText('5分')
    await rawDialog.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(doctor.getByRole('button', { name: '外院资料', exact: true })).toContainText('外院资料 · 2 份')
    await handoff.getByRole('button', { name: '收起', exact: true }).click()
    await expect(doctor.getByRole('complementary', { name: '诊疗建议侧栏', exact: true })).toContainText('按号别启用')
    await captureAdvice(doctor, 'pack')
    await verifyCta(doctor)
    await reviewCtaHistory(doctor)
    await expect(doctor.getByLabel('主诉', { exact: true })).toHaveValue('劳力性胸闷近三周')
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
      await expect(action).toContainText('待查看必要报告')
      await expect(action.getByRole('button', { name: '签署并完诊' })).toHaveCount(0)
      await action.getByRole('button', { name: '返回', exact: true }).click()
    }
    const headers = await currentRoleHeader(doctor, origin)
    const response = await doctor.request.get(origin + '/api/his/v1/outpatient/cases/' + caseId + '/disease-packs', { headers })
    expect(diseasePackRuntimeBundleSchema.parse(await response.json()).packs.find(item => item.packId === 'coronary-cad'))
      .toMatchObject({ bindingStatus: 'adopted', bindingSource: 'specialist-visit' })
    const advice = doctor.getByRole('region', { name: '诊疗建议' })
    await expect(advice.getByRole('textbox')).toHaveCount(0)
    await expect(advice).toBeVisible()
    await expect(advice.getByTestId('advice-followup-questions')).toBeVisible()
    const rail = doctor.getByRole('complementary', { name: '诊疗建议侧栏', exact: true })
    await expect(rail).toContainText('按号别启用')
    await rail.getByRole('button', { name: '收起临床助手', exact: true }).click()
    await expect(rail).toBeHidden()
    await doctor.getByRole('button', { name: '展开问诊记录' }).click()
    const interview = doctor.getByRole('complementary', { name: '诊室问诊悬浮窗' })
    await interview.getByRole('button', { name: 'AI 患者', exact: true }).click()
    await interview.getByRole('button', { name: '确认切换' }).click()
    await expect(interview.getByRole('button', { name: 'AI 患者', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await interview.getByRole('textbox', { name: '向患者提问' }).fill('父母或直系亲属有没有早发冠心病或心肌梗死病史？')
    await interview.getByRole('button', { name: '向患者提问', exact: true }).click()
    await expect(interview).toContainText('我父亲52岁时得过心梗')
    await doctor.getByRole('button', { name: '收起问诊悬浮窗' }).click()
    await doctor.getByRole('button', { name: '家族史', exact: true }).click()
    await doctor.getByLabel('家族史', { exact: true }).fill('父亲52岁时曾患心肌梗死。')
    await doctor.getByLabel('家族史', { exact: true }).blur()
    await signFirstAssessment(doctor, true)
    await openWorkspaceTab(doctor, '检验')
    const labId = await issueDoctorLaboratoryRequest(doctor, {
      query: '低密度脂蛋白', code: '2000404A', name: '低密度脂蛋白胆固醇测定', priceYuan: '15.00',
    })
    const first = await readCase()
    expect(first.clinicalDocument?.signed).toHaveLength(1)
    expect(first.clinicalDocument?.signed[0]?.content.familyHistory).toContain('父亲52岁')
    expect(first.diagnosis?.confirmation?.entries).toMatchObject([{ role: 'primary', verificationStatus: 'provisional', code: 'I25.1' }])
    const request = first.laboratoryRequests?.requests.find(r => r.id === labId)
    expect(request?.billing?.chargeItemId).toBeTruthy()
    expect(request?.report).toBeUndefined()
    await test.step('待缴费尚未出报告，阻止完诊', expectBlocked)
    const cashier = await open('cashier', '/billing')
    await expect(cashier.getByRole('heading', { name: '门诊收费', exact: true })).toBeVisible()
    await assertNoSyntheticLabel(cashier, '收费页')
    const charge = billingQueueSchema.parse(await (await cashier.request.get(
      origin + '/api/his/v1/billing/queue?category=laboratory&status=pending')).json()).items.find(item => item.caseId === caseId)!
    expect(charge.chargeItemId).toBe(request?.billing?.chargeItemId)
    await cashier.locator(`[data-agent-selection="${charge.chargeItemId}"]`).click()
    expect(await submitPayment(cashier)).toMatchObject({ outcome: 'success', amountFen: 1500 })
    await expect(doctor.getByRole('region', { name: '报告 1 份 · 待查看 1', exact: true })).toBeVisible()
    await expect(rail).toBeHidden()
    const after = await readCase()
    const result = after.laboratoryRequests!.requests.find(r => r.id === labId)!
    expect(result.status, result.generationError?.code).toBe('reported')
    const report = result.report!
    expect(report.acknowledgement).toBeUndefined()
    expect(report.results).toMatchObject([{ value: 5.2, interpretation: 'high' }])
    expect(after.sameVisitReportViews).toEqual([])
    await expect(doctor.getByRole('button', { name: '确认已阅', exact: true })).toHaveCount(0)
    await doctor.getByRole('button', { name: '阅读：低密度脂蛋白胆固醇测定' }).click()
    const reader = doctor.getByRole('dialog', { name: '本次报告' })
    await expect(reader.getByRole('table').getByText('5.2', { exact: true })).toBeVisible()
    await assertNoSyntheticLabel(doctor, '报告阅读')
    await expect(reader.getByRole('button', { name: '核对病历' })).toBeVisible()
    await reader.getByRole('button', { name: '关闭阅读窗口' }).click()
    expect((await readCase()).sameVisitReportViews).toEqual([{ reportId: report.diagnosticReportId, version: report.diagnosticReportVersion }])
    expect((await completion()).items.find(item => item.code === 'required-reports-acknowledged')?.status).toBe('complete')
    await openWorkspaceTab(doctor, '病历')
    const assessment = doctor.getByLabel('评估', { exact: true })
    const initialEdit = doctor.waitForResponse(r => r.url().endsWith('/clinical-changesets/actions/edit'))
    await assessment.fill('结合首版报告复评。')
    await assessment.blur()
    expect((await initialEdit).status()).toBe(200)
    await openWorkspaceTab(doctor, '检验')
    const corrected = await admin.request.post(origin + '/api/his/v1/laboratory-requests/' + labId +
      '/reports/' + report.diagnosticReportId + '/actions/correct', {
      headers: { origin, 'idempotency-key': randomUUID(), ...await currentRoleHeader(admin, origin) },
      data: { expectedVersions: { ['DiagnosticReport/' + report.diagnosticReportId]: report.diagnosticReportVersion },
        input: { expectedRequestVersion: result.version, reason: '合成复查更正', conclusion: '复查 LDL-C 偏高',
          results: report.results.map(({ code }) => ({ code, value: 6.3 })) } },
    })
    expect(corrected.status(), await corrected.text()).toBe(200)
    await expect(doctor.getByRole('region', { name: '报告 1 份 · 待查看 1' })).toBeVisible()
    await doctor.getByRole('button', { name: '阅读：低密度脂蛋白胆固醇测定' }).click()
    await expect(reader.getByRole('article', { name: '当前报告全文' })).toContainText('6.3')
    await expect(reader.getByRole('button', { name: '打开报告：低密度脂蛋白胆固醇测定' })).toContainText('已查看待复核')
    await expect(reader.getByRole('article', { name: '当前报告全文' })).toContainText('已查看待复核')
    await expect(reader.getByRole('button', { name: '核对病历' })).toBeVisible()
    await reader.getByRole('button', { name: '关闭阅读窗口' }).click()
    const rechecked = await readCase()
    expect(rechecked.sameVisitReportViews).toHaveLength(2)
    expect(rechecked.laboratoryRequests!.requests[0]!.report!.acknowledgement).toBeUndefined()
    await openWorkspaceTab(doctor, '病历')
    const review = doctor.locator('[data-clinical-document-field="assessment"] [data-record-decision="review"]')
    await doctor.getByRole('button', { name: '待核对 1' }).click()
    await expect(review).toBeFocused()
    await expect(review.getByRole('button', { name: /报告 v2/ })).toBeVisible()
    await review.getByRole('button', { name: '确认保留' }).click()
    await expect(review).toHaveCount(0)
    await expect(assessment).toHaveValue('结合首版报告复评。')
    await signReassessment(doctor)
    expect((await readCase()).laboratoryRequests?.requests[0]?.report?.acknowledgement).toBeDefined()
    await prescribe(doctor)
    const reviewed = await readCase()
    expect(reviewed.diagnosis?.confirmation).toMatchObject({
      supersedesConfirmationId: first.diagnosis?.confirmation?.id, revisionNumber: 2,
      entries: [{ role: 'primary', verificationStatus: 'confirmed', code: 'I25.1' }],
    })
    expect(reviewed.clinicalDocument?.signed.find(item => item.revisionNumber === 2)?.content).toMatchObject({
      auxiliaryExamination: expect.stringMatching(/6\.3/), disposition: expect.stringContaining('降脂治疗'),
    })
    expect(reviewed.medicationConclusion?.prescription?.status).toBe('signed')
    await expect(rail).toBeHidden()
    expect(await completion()).toMatchObject({ encounterId, canComplete: true })
    await doctor.getByRole('button', { name: /^完诊核对 \d+\/\d+$/ }).click()
    const finished = doctor.waitForResponse(r => r.url().endsWith('/actions/complete'))
    await doctor.getByRole('button', { name: '签署并完诊', exact: true }).click()
    expect(encounterCompletionResponseSchema.parse(await (await finished).json()).data).toMatchObject({ encounterId, status: 'completed' })
    await expect(phone.getByRole('heading', { name: '本次就诊已结束' })).toBeVisible()
    await expect(phone.getByRole('status')).toHaveText('本次就诊已结束')
    await expect(phone.getByRole('button', { name: '补充资料' })).toHaveCount(0)
    await capturePatientState(phone, 'closed')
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

test('患者局部更正后自动交接，心电图和检验均主动查看才整理到同一病历，临床建议仍待选择', async ({ browser, webRoot }, info) => {
  test.setTimeout(180_000)
  const app = await clinicServer(webRoot, await buildPatientH5Bundle(info.outputPath('review-h5')))
  const { origin, password } = app
  const pages: Page[] = []
  try {
    const options = journeyOptions(['--headless', '--port=' + new URL(origin).port])
    const team = await Promise.all(workspaces.slice(0, 5).map(job => openRole(browser, options, job, password)))
    pages.push(...team.map(item => item.page))
    const admin = team[0]!.page
    const registrar = team[1]!.page
    const doctor = team[3]!.page
    await doctor.setViewportSize({ width: 1440, height: 900 })
    let ready!: (page: Page) => void
    const phone = new Promise<Page>(resolve => { ready = resolve })
    const handoff = startHandoff(browser, team, origin, page => { pages.push(page); ready(page) })
    await handoff.ready
    const receipt = registrar.waitForResponse(r => r.url().endsWith('/actions/start-outpatient-visit'))
    await admin.getByRole('button', { name: '开始体验', exact: true }).click()
    const { outpatientCaseId: caseId, patientId, encounterId } = commandResponseSchema(startSyntheticCaseResultSchema).parse(await (await receipt).json()).data
    await submitPrevisit(await phone, true)
    // 初诊暂不支持复诊身份核对与补件。仅在医生端列表模拟同份外院资料入库新版本。
    await doctor.route('**/doctor/cases/' + caseId + '/external-documents', async route => {
      const response = await route.fetch()
      const { documents } = externalDocumentsSchema.parse(await response.json())
      await route.fulfill({ response, json: externalDocumentsSchema.parse({
        documents: documents.map(doc => ({ ...doc, version: doc.version + 1 })),
      }) })
    })
    await doctor.locator(`[data-agent-selection="${caseId}"]`).click()
    await doctor.getByRole('button', { name: '开始首诊', exact: true }).click()
    await dismissPrevisitImportDialog(doctor)
    await expect(doctor.getByLabel('主诉', { exact: true })).toHaveValue(/劳力性胸闷.*两周/)
    const advice = doctor.getByRole('region', { name: '诊疗建议' })
    await expect(advice).toBeVisible()
    const handwritten = '体检原单待患者补交。'
    await signFirstAssessment(doctor)
    await orderAndReadReports(doctor, handwritten)
    await expect(doctor.getByLabel('辅助检查', { exact: true })).toHaveValue(handwritten)
    await doctor.getByRole('button', { name: /^全部采纳/ }).click()
    // 新版使用候选行的操作状态表达待医生选择。
    await expect(advice.getByRole('button', { name: '本次忽略', exact: true }).first()).toBeEnabled()
    await expect(advice.getByText('已加入', { exact: true })).toHaveCount(0)
    const findings = doctor.getByLabel('辅助检查', { exact: true })
    await expect(findings).toHaveValue(/心电图[\s\S]*5\.2/)
    await expect(findings).not.toHaveValue(/暂无辅助检查/)
    const assessment = doctor.getByLabel('评估', { exact: true })
    await assessment.fill('单凭静息心电图未见明显异常不能排除冠脉病变，结合 LDL-C 5.2 mmol/L 需进一步评估。')
    await doctor.getByLabel('处置', { exact: true }).fill('调整饮食结构，安排心内科进一步评估。')
    await doctor.getByLabel('随访', { exact: true }).fill('两周内复诊，症状变化及时就诊。')
    await doctor.getByLabel('随访', { exact: true }).blur()
    const before = await readDoctorBillingCase(doctor, { origin, caseId })
    expect(before.clinicalDocument?.signed).toHaveLength(1)
    await reviseDiagnosis(doctor)
    await signChangesetInWorkspace(doctor, { expectedGroups: 2, expectedReviewCount: 2 })
    const after = await readDoctorBillingCase(doctor, { origin, caseId })
    expect(after).toMatchObject({ patient: { id: patientId }, encounter: { id: encounterId } })
    expect(after.clinicalDocument?.signed.find(item => item.revisionNumber === 2)?.content).toMatchObject({
      auxiliaryExamination: expect.stringMatching(/体检原单待患者补交。[\s\S]*心电图[\s\S]*5\.2/),
      assessment: expect.stringContaining('单凭静息'),
      disposition: '调整饮食结构，安排心内科进一步评估。',
      followUp: '两周内复诊，症状变化及时就诊。',
    })
  } finally {
    await Promise.all(pages.map(page => page.close()))
    await app.close()
  }
})

async function addLab(doctor: Page, keyword: string, item: string) {
  const laboratory = investigationLaboratoryPanel(doctor)
  await laboratory.getByRole('button', { name: '添加检验', exact: true }).click()
  const composer = doctor.getByRole('dialog', { name: '选择检验项目', exact: true })
  await composer.getByLabel('搜索检验目录', { exact: true }).fill(keyword)
  await composer.getByRole('button', { name: '执行检验目录搜索', exact: true }).click()
  await composer.getByRole('button', { name: '选择 ' + item, exact: true }).click()
  await composer.getByRole('button', { name: '加入检验', exact: true }).click()
  await composer.getByRole('button', { name: '关闭', exact: true }).click()
}

async function orderAndReadReports(doctor: Page, handwritten?: string) {
  const advice = doctor.getByRole('region', { name: '诊疗建议' })
  await openWorkspaceTab(doctor, '检验')
  await addLab(doctor, '低密度脂蛋白', '低密度脂蛋白胆固醇测定 2000404A')
  await doctor.getByRole('tab', { name: /^功能检查/ }).click()
  await doctor.getByLabel('检查指征', { exact: true }).fill('胸部不适评估')
  await doctor.getByRole('button', { name: '添加功能检查', exact: true }).click()
  await signChangesetInWorkspace(doctor, { expectedGroups: 2 })
  // 新版按报告原始名称展示结果，实际回报为十二导联心电图。
  await expect(advice.getByText('十二导联心电图 · 窦性心律（76 次/分）')).toBeVisible()
  await expect(advice.getByText('低密度脂蛋白胆固醇 (LDL-C) · 5.2 mmol/L')).toBeVisible()
  await expect(advice.getByRole('heading', { name: '关键信息分析 有更新' })).toBeVisible()
  await expect(advice.getByRole('heading', { name: '鉴别' })).toBeVisible()
  await expect(advice.locator('time[title^="第 "]')).toHaveAttribute('title', /^第 (?:[2-9]|\d{2,}) 版$/)
  if (handwritten) {
    await expect(advice.getByText('有新资料', { exact: true })).toBeVisible()
    await captureAdvice(doctor, 'updated')
    await openWorkspaceTab(doctor, '病历')
    await expect(doctor.getByRole('button', { name: '评估复签需更新' })).toBeVisible()
    const field = doctor.getByLabel('辅助检查', { exact: true })
    await field.fill(handwritten)
    await field.blur()
    await openWorkspaceTab(doctor, '检验')
  }
  await expect(advice.getByText('低密度脂蛋白胆固醇测定 · 第 1 版待查看', { exact: true })).toBeVisible()
  await advice.getByRole('button', { name: '阅读本院报告：低密度脂蛋白胆固醇测定' }).click()
  const reader = doctor.getByRole('dialog', { name: '本次报告' })
  await expect(reader.getByRole('article', { name: '当前报告全文' })).toContainText('5.2')
  await reader.getByRole('button', { name: '关闭阅读窗口' }).click()
  await expect(advice.getByText('低密度脂蛋白胆固醇测定 · 第 1 版已查看待复核', { exact: true })).toBeVisible()
  await expect(advice.getByText('常规十二导联心电图 · 第 1 版待查看', { exact: true })).toBeVisible()
  await doctor.getByRole('button', { name: '阅读：低密度脂蛋白胆固醇测定' }).click()
  for (const [name, text] of [['低密度脂蛋白胆固醇测定', '5.2'], ['常规十二导联心电图', '心室率']] as const) {
    await reader.getByRole('button', { name: '打开报告：' + name }).click()
    await expect(reader.getByRole('article', { name: '当前报告全文' })).toContainText(text)
    await expect(reader.getByRole('checkbox')).toHaveCount(0)
    if (text === '5.2') await expect(reader.getByRole('button', { name: '核对病历' })).toHaveCount(0)
  }
  await expect(reader.getByRole('button', { name: '核对病历' })).toBeVisible()
  await reader.getByRole('button', { name: '核对病历' }).click()
}

async function verifyCta(doctor: Page, decision: 'adopt' | 'ignore' = 'adopt', keepOpen = false) {
  await doctor.getByRole('button', { name: '外院资料', exact: true }).click()
  const panel = doctor.getByRole('dialog', { name: '外院资料' })
  await expect(panel.getByText(/^上传于 \d{4}年\d+月\d+日 \d{1,2}:\d{2}/).first()).toBeVisible()
  await doctor.screenshot({ path: test.info().outputPath('W8.png'), animations: 'disabled' })
  await panel.locator('section').filter({ hasText: '文字报告' }).getByRole('button', { name: '查看原件' }).click()
  await expect(panel.getByRole('article', { name: '外院检查报告单' })).toBeVisible()
  await expect(panel.getByText(/报告所见 · 第/)).toBeVisible()
  const comparison = panel.getByRole('table', { name: '核对外院资料' })
  await expect(comparison.getByRole('row')).toHaveCount(6)
  await expect(comparison).not.toContainText('未提供')
  await expect(panel).not.toContainText('患者编号')
  await expect(panel).not.toContainText('事务')
  await doctor.screenshot({ path: test.info().outputPath('核验.png'), animations: 'disabled' })
  if (decision === 'adopt') {
    const checkboxes = panel.getByRole('checkbox')
    const count = await checkboxes.count()
    for (let index = 0; index < count; index++) {
      await checkboxes.nth(index).click()
    }
    await panel.getByRole('button', { name: '核实并采信所见' }).click()
    await expect(panel.getByText(/已采信 · /)).toBeVisible()
    await assertNoSyntheticLabel(doctor, '外院资料')
  } else {
    await panel.getByRole('button', { name: '忽略所见' }).click()
    await expect(panel.getByText('已忽略，未采信所见。')).toBeVisible()
    await expect(panel.getByText(/已采信 · /)).toHaveCount(0)
    await assertNoSyntheticLabel(doctor, '外院资料（忽略）')
  }
  if (!keepOpen) await panel.getByRole('button', { name: '关闭', exact: true }).click()
}

async function reviewCtaHistory(doctor: Page) {
  const advice = doctor.getByRole('region', { name: '诊疗建议' })
  await expect(advice).toBeVisible()
  await expect(advice.getByRole('button', { name: '诊疗回顾' })).toHaveCount(0)
  await expect(advice.getByRole('button', { name: /查看演变|查证完整快照/ })).toHaveCount(0)
  await doctor.getByRole('button', { name: '诊疗回顾', exact: true }).click()
  const history = doctor.getByRole('dialog', { name: '诊疗回顾' })
  await history.getByRole('tab', { name: /建议与依据/ }).click()
  await expect(history).toContainText('左前降支近中段钙化伴非钙化混合斑块')
  await history.getByRole('button', { name: /第 1 版/ }).click()
  await expect(history).toContainText('当时尚无已采信的外院报告或本院已回报客观结果。')
  await expect(history).not.toContainText('左前降支近中段钙化伴非钙化混合斑块')
  await history.getByRole('button', { name: '关闭', exact: true }).click()
}

async function openDoctorExercise(doctor: Page, app: { origin: string; password: string }) {
  await doctor.setViewportSize({ width: 1440, height: 900 })
  await loginStaffPage(doctor, app.origin, '/consultation', 'doctor@demo.clinmesh.local', app.password)
  await doctor.getByRole('button', { name: '选择黄金案例' }).click()
  const entry = doctor.getByRole('region', { name: '黄金案例' })
  await expect(entry.getByRole('button', { name: /病例一/ })).toHaveAttribute('aria-pressed', 'true')
  for (const name of ['AI 患者', '自动交接']) {
    await expect(entry.getByRole('button', { name, exact: true })).toHaveAttribute('aria-pressed', 'true')
  }
  return entry
}

test('未完成预问诊时浏览器返回，切换病例后按新选择的 AI 模式重新体验', async ({ page, webRoot }, info) => {
  const app = await clinicServer(webRoot, await buildPatientH5Bundle(info.outputPath('restart-h5')))
  try {
    const entry = await openDoctorExercise(page, app)
    const open = page.getByRole('button', { name: '选择黄金案例' })
    await entry.getByRole('button', { name: '开始体验' }).click()
    await expect(page.getByLabel('回复', { exact: true })).toBeVisible()
    const number = page.getByText(/门诊号 CM-OP-/)
    const firstNumber = await number.innerText()
    await page.goBack()
    await open.click()
    await entry.getByRole('button', { name: /病例二/ }).click()
    await entry.getByRole('button', { name: '开始体验' }).click()
    await expect(page.getByLabel('回复', { exact: true })).toBeVisible()
    await expect(number).toBeVisible()
    await expect(number).not.toHaveText(firstNumber)
    await page.goBack()
    await open.click()
    await entry.getByRole('button', { name: 'AI 自动完成预问诊' }).click()
    await entry.getByRole('button', { name: '重新体验' }).click()
    const prepare = page.waitForRequest(request => request.url().endsWith('/golden-pack/prepare'))
    await page.getByRole('button', { name: '结束并重新开始' }).click()
    expect((await prepare).postDataJSON()).toMatchObject({
      input: { restart: true, selection: { draftId: 'chest-b', previsitMode: 'ai' } },
    })
    await expect(entry).toBeHidden()
    await expect(page.getByRole('button', { name: '开始首诊' })).toBeVisible()
    await expect(page).toHaveURL(/\/consultation/)
  } finally {
    await app.close()
  }
})

test('医生补选显示项目与依据，手工开单后同步标记，处方数量随规则给药推算', async ({ page: doctor, webRoot }) => {
  const app = await clinicServer(webRoot)
  try {
    const entry = await openDoctorExercise(doctor, app)
    await entry.getByRole('button', { name: 'AI 自动完成预问诊', exact: true }).click()
    await entry.getByRole('button', { name: '开始体验' }).click()
    await doctor.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expectConsultationStarted(doctor)
    await dismissPrevisitImportDialog(doctor)
    const advice = doctor.getByRole('region', { name: '诊疗建议' })
    const troponin = advice.getByRole('article').filter({ hasText: '高敏心肌肌钙蛋白 I' }).first()
    await expect(advice.getByRole('button', { name: / · 鉴别 · .*I25\.1/ }).first()).toBeVisible()
    await expect(advice.getByRole('button', { name: /#manifest|#orderSets/ })).toHaveCount(0)
    await openWorkspaceTab(doctor, '诊断')
    const source = doctor.locator('[data-source*="#manifest/"]').first()
    await expect(source).toContainText(' · 鉴别 · ')
    await expect(source).not.toContainText('#manifest/')
    await doctor.screenshot({ path: test.info().outputPath('W12.png'), animations: 'disabled' })
    await troponin.getByRole('combobox', { name: '选择项目' }).click()
    const project = doctor.getByRole('option', { name: /高敏心肌肌钙蛋白I测定 · ¥[\d.]+$/ })
    await expect(project).toBeVisible()
    await doctor.screenshot({ path: test.info().outputPath('W13.png'), animations: 'disabled' })
    await project.click()
    await troponin.getByRole('combobox', { name: '选择检验指征' }).click()
    await doctor.getByRole('option', { name: '临床评估' }).click()
    await openWorkspaceTab(doctor, '病历')
    await signFirstAssessment(doctor, true)
    await openWorkspaceTab(doctor, '检验')
    await addLab(doctor, '肌钙蛋白', '高敏心肌肌钙蛋白I测定 2100404B')
    await expect(troponin.getByText('已加入')).toBeVisible()
    await expect(troponin.getByRole('combobox')).toHaveCount(0)
    await expect(troponin.getByRole('button', { name: '加入', exact: true })).toHaveCount(0)
    await troponin.scrollIntoViewIfNeeded()
    await doctor.screenshot({ path: test.info().outputPath('W15.png'), animations: 'disabled' })
    await signChangesetInWorkspace(doctor, { expectedGroups: 1 })
    await expect(troponin.getByText('已开立')).toBeVisible()
    await openWorkspaceTab(doctor, '处方')
    await doctor.getByRole('button', { name: '添加药品' }).click()
    const picker = doctor.getByRole('dialog', { name: '选择药品' })
    await picker.getByRole('button', { name: '选择 阿托伐他汀钙片', exact: true }).click()
    const quantity = picker.getByLabel('数量', { exact: true })
    await expect(quantity).toHaveValue('2')
    await picker.getByRole('combobox', { name: '疗程' }).click()
    await doctor.getByRole('option', { name: '14 天', exact: true }).click()
    await expect(quantity).toHaveValue('28')
    await doctor.screenshot({ path: test.info().outputPath('W19.png'), animations: 'disabled' })
    await picker.getByLabel('剂量', { exact: true }).fill('10 mg')
    await expect(quantity).toHaveValue('14')
    await picker.getByRole('combobox', { name: '频次' }).click()
    await doctor.getByRole('option', { name: /BID/ }).click()
    await expect(quantity).toHaveValue('28')
    await quantity.fill('30')
    await picker.getByLabel('剂量', { exact: true }).fill('20 mg')
    await expect(quantity).toHaveValue('30')
    await picker.getByRole('button', { name: '选择 硝酸甘油片', exact: true }).click()
    await expect(quantity).toHaveValue('1')
    await picker.getByRole('button', { name: '加入处方' }).click()
    await picker.getByRole('button', { name: '完成选择' }).click()
    await doctor.getByRole('button', { name: '编辑 硝酸甘油片' }).click()
    const edit = doctor.getByRole('dialog', { name: '编辑药品' })
    const save = edit.getByRole('button', { name: '保存修改' })
    await edit.getByLabel('数量', { exact: true }).fill('10')
    await expect(save).toBeDisabled()
    await edit.getByLabel('数量', { exact: true }).fill('8')
    await expect(save).toBeEnabled()
    await doctor.screenshot({ path: test.info().outputPath('W19-PRN.png'), animations: 'disabled' })
    await save.click()
    await expect(edit).toHaveCount(0)
  } finally {
    await doctor.close()
    await app.close()
  }
})

test('医生独立启动默认黄金案例，核实外院资料并在同次就诊复核两份报告后完诊', async ({ page: doctor, webRoot }) => {
  test.setTimeout(120_000)
  const record = { subjectId: '', expectedRev: 0, value: '按计划随访及复诊。一周内门诊复查。' }
  const adviceControl = { fail: true, record }
  await doctor.addInitScript(() => localStorage.setItem('clinmesh.llm-settings:v1', JSON.stringify({
    mockMode: true, provider: 'openai-compatible', baseUrl: '', showLiveThinking: true,
    assistant: { modelId: 'clinmesh-mock', reasoningEffort: 'low', thinkingMode: 'auto', localProviderId: null },
    patient: { modelId: 'clinmesh-mock', reasoningEffort: 'off', thinkingMode: 'auto', localProviderId: null },
  })))
  const app = await clinicServer(webRoot, undefined, adviceControl)
  try {
    const entry = await openDoctorExercise(doctor, app)
    await entry.getByRole('button', { name: 'AI 自动完成预问诊', exact: true }).click()
    const prepared = doctor.waitForResponse(async r => r.url().includes('/golden-pack?') && r.ok()
      && !!authoredCasePackSummarySchema.parse(await r.json()).handoff)
    await entry.getByRole('button', { name: '开始体验' }).click()
    const { handoff } = authoredCasePackSummarySchema.parse(await (await prepared).json())
    expect(handoff).toMatchObject({ stage: 'doctor', registrationId: expect.any(String), encounterId: expect.any(String) })
    await doctor.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expectConsultationStarted(doctor)
    await dismissPrevisitImportDialog(doctor)
    const handoffTrigger = doctor.getByRole('button', { name: /诊前交接/ })
    await expect(handoffTrigger).toHaveAttribute('aria-expanded', 'false')
    await handoffTrigger.click()
    const handoffPanel = doctor.getByRole('region', { name: '诊前交接' })
    await expect(doctor.getByRole('button', { name: '外院资料', exact: true })).toContainText('外院资料 · 1 份')
    await expect(handoffPanel).toContainText('患者提交')
    await expect(handoffPanel).toContainText('胸')
    await expect(handoffPanel).not.toContainText('AI 患者 · 合成原答')
    await handoffPanel.getByRole('button', { name: '收起', exact: true }).click()
    await expect(doctor.getByLabel('体格检查', { exact: true })).toHaveValue(/^分诊生命体征：T /)
    await expect(doctor.getByLabel('主诉', { exact: true })).toHaveValue('劳力性胸闷近三周')
    const advice = doctor.getByRole('region', { name: '诊疗建议' })
    await expect(advice.getByRole('heading', { name: '鉴别' })).toBeVisible()
    await verifyCta(doctor)
    await openWorkspaceTab(doctor, '检验')
    await expect(advice.getByRole('status', { name: '建议生成' })).toContainText('更新未完成，以下为')
    await expect(advice.getByText('上坡或快走时胸口发紧，停下两三分钟后缓解，目前无不适。')).toBeVisible()
    await expect(advice.getByRole('heading', { name: '鉴别' })).toBeVisible()
    await captureAdvice(doctor, 'error')
    adviceControl.fail = false
    await advice.getByRole('button', { name: '重试', exact: true }).click()
    await expect(advice.locator('time[title^="第 "]')).toHaveAttribute('title', /^第 (?:[2-9]|\d{2,}) 版$/)
    await reviewCtaHistory(doctor)
    await openWorkspaceTab(doctor, '病历')
    await signFirstAssessment(doctor, true)
    await orderAndReadReports(doctor)
    record.subjectId = z.string().min(1).parse(handoff?.outpatientCaseId)
    const read = async () => readClinicalChangesetResponseSchema.parse(await (await doctor.request.get(
      app.origin + '/api/his/v1/clinical-changesets?subjectKind=outpatient&subjectId=' + record.subjectId,
    )).json()).changeset!
    const refresh = await doctor.request.post(app.origin + '/api/his/v1/doctor/cases/' + record.subjectId + '/ambient-trigger/retry', {
      headers: { origin: app.origin, 'idempotency-key': randomUUID(), ...await currentRoleHeader(doctor, app.origin) }, data: {},
    })
    expect(refresh.status(), await refresh.text()).toBe(200)
    await expect(doctor.getByRole('button', { name: '全部采纳 3' })).toBeVisible()
    record.expectedRev = (await read()).rev
    await doctor.getByRole('button', { name: '助手对话', exact: true }).click()
    await doctor.getByLabel('向临床助手提问').fill('请更新病历随访安排。')
    await doctor.getByRole('button', { name: '发送临床助手消息', exact: true }).click()
    const row = doctor.locator('[data-changeset-field="clinicalNote.followUp"]')
    await row.hover()
    await expect(row.getByRole('button', { name: '采纳', exact: true })).toBeVisible()
    const all = doctor.getByRole('button', { name: '全部采纳 4' })
    await all.scrollIntoViewIfNeeded()
    await expect(all).toBeInViewport()
    await all.click()
    await expect(doctor.getByLabel('随访', { exact: true })).toHaveValue(record.value)
    await doctor.getByRole('button', { name: '诊疗建议', exact: true }).click()
    const saved = await read()
    expect(saved.rev).toBe(record.expectedRev + 2)
    expect(saved.groups.find(group => group.groupKind === 'clinical-note' && group.status === 'draft')?.fieldOrigins).toMatchObject({
      'clinicalNote.followUp': { sourceKind: 'assistant-chat', adoptionMode: 'ai-adopted' },
      'clinicalNote.disposition': { sourceKind: 'ambient-trigger', adoptionMode: 'ai-adopted' },
      'clinicalNote.auxiliaryExamination': { sourceKind: 'report-summary', adoptionMode: 'ai-adopted' },
    })
    const findings = doctor.getByLabel('辅助检查', { exact: true })
    await expect(findings).toHaveValue(/心电图[\s\S]*5\.2/)
    const assessment = doctor.getByLabel('评估', { exact: true })
    await expect(assessment).toHaveValue(/劳力性胸闷病因待查/)
    await assessment.fill('劳力性胸闷结合外院 CTA 左前降支重度狭窄，诊断冠状动脉粥样硬化性心脏病。')
    await doctor.getByLabel('处置', { exact: true }).fill('降脂治疗并尽快评估心肌缺血，症状加重立即急诊。')
    await doctor.getByLabel('随访', { exact: true }).fill('一周内心内科复诊，症状加重立即急诊。')
    await doctor.getByLabel('随访', { exact: true }).blur()
    await reviseDiagnosis(doctor, true)
    const adviceAt = await advice.locator('time[datetime]').first().getAttribute('datetime')
    await signChangesetInWorkspace(doctor, { expectedGroups: 2, expectedReviewCount: 2 })
    const visit = doctorCaseDetailSchema.parse(await (await doctor.request.get(
      app.origin + '/api/his/v1/doctor/cases/' + handoff!.outpatientCaseId,
    )).json())
    expect(visit.clinicalDocument!.signed.at(-1)!.originSnapshot?.fieldOrigins).toMatchObject({
      'clinicalNote.followUp': { sourceKind: 'assistant-chat', adoptionMode: 'ai-edited' },
      'clinicalNote.disposition': { sourceKind: 'ambient-trigger', adoptionMode: 'ai-edited' },
      'clinicalNote.auxiliaryExamination': { sourceKind: 'report-summary', adoptionMode: 'ai-adopted' },
      'clinicalNote.assessment': { sourceKind: 'doctor-edit', adoptionMode: 'manual' },
    })
    const reports = [...visit.laboratoryRequests!.requests, ...visit.examinationRequests!.requests]
      .flatMap(item => item.report ? [Date.parse(item.report.issuedAt)] : [])
    expect(reports).toHaveLength(2)
    expect(Date.parse(adviceAt!)).toBeGreaterThanOrEqual(Math.max(...reports))
    expect(Date.parse(visit.clinicalDocument!.signed.at(-1)!.signedAt)).toBeGreaterThanOrEqual(Date.parse(adviceAt!))
    await prescribe(doctor)
    await doctor.getByRole('button', { name: /^完诊核对 \d+\/\d+$/ }).click()
    const finished = doctor.waitForResponse(r => r.url().endsWith('/actions/complete'))
    await doctor.getByRole('button', { name: '签署并完诊', exact: true }).click()
    expect(encounterCompletionResponseSchema.parse(await (await finished).json()).data).toMatchObject({ encounterId: handoff?.encounterId, status: 'completed' })
    await expect(doctor.getByText('完诊列表可查')).toBeVisible()
    await expect(doctor.getByRole('tablist', { name: '工作分区' }).getByRole('tab', { name: '病历', exact: true })).toBeVisible()
    await expect(doctor.getByRole('tablist', { name: '工作分区' })).not.toContainText(/待办 \d+ 项/)
    await doctor.screenshot({ path: test.info().outputPath('W20.png'), animations: 'disabled' })
    await openQueue(doctor)
    await doctor.getByRole('tab', { name: '完诊', exact: true }).click()
    const loaded = doctor.waitForResponse(response => response.url().endsWith('/doctor/completed-cases/' + visit.caseId))
    await doctor.getByRole('button', { name: '查看病例 ' + visit.patient.name, exact: true }).click()
    expect((await loaded).status()).toBe(200)
    await expect(doctor.getByRole('region', { name: '已完诊病例详情' })).toBeVisible()
    await doctor.screenshot({ path: test.info().outputPath('completed.png'), animations: 'disabled' })
  } finally {
    await doctor.close()
    await app.close()
  }
})

test('医生恢复未挂号演练并结束，自动交接时独立签发真人入口并忽略未采信所见', async ({ browser, page: doctor, webRoot }, info) => {
  test.setTimeout(120_000)
  const app = await clinicServer(webRoot, await buildPatientH5Bundle(info.outputPath('human-h5')))
  const phone = await browser.newPage({ viewport: { width: 360, height: 740 }, hasTouch: true })
  try {
    const entry = await openDoctorExercise(doctor, app)
    // 在病例二上发起逐岗核对演练（未挂号），再在病例一上发起自动交接演练：两例互不干扰（T06 跨病例隔离）
    await entry.getByRole('button', { name: /病例二/ }).click()
    await entry.getByRole('button', { name: '逐岗核对' }).click()
    await entry.getByRole('button', { name: '开始体验' }).click()
    await expect(entry).toContainText('等待挂号员')
    await entry.getByRole('button', { name: /病例一/ }).click()
    await entry.getByRole('button', { name: '真人面对面' }).click()
    await entry.getByRole('button', { name: '自动交接' }).click()
    await entry.getByRole('button', { name: '亲自体验预问诊（默认）', exact: true }).click()
    await entry.getByRole('button', { name: '开始体验' }).click()
    await expect(doctor).toHaveURL(/\/p\/previsit/)
    await submitPrevisit(doctor)
    await doctor.goto(app.origin + '/consultation')
    await doctor.getByRole('button', { name: '选择黄金案例' }).click()
    const freshEntry = doctor.getByRole('region', { name: '黄金案例' })
    await freshEntry.getByRole('button', { name: /病例二/ }).click()
    const resumeManualDialog = doctor.getByRole('dialog')
    await expect(resumeManualDialog).toContainText('等待挂号员')
    await resumeManualDialog.getByRole('button', { name: '继续上次', exact: true }).click()
    await expect(freshEntry).toContainText('等待挂号员')
    await freshEntry.getByRole('button', { name: '结束演练' }).click()
    await expect(freshEntry).toContainText('已结束演练')
    await doctor.keyboard.press('Escape')
    await doctor.getByRole('button', { name: '开始首诊', exact: true }).click()
    await dismissPrevisitImportDialog(doctor)
    await doctor.getByRole('button', { name: /诊前交接/ }).click()
    const handoffReview = doctor.getByRole('region', { name: '诊前交接' })
    await expect(handoffReview).toContainText('胸部不适（劳力诱发，3 周，休息缓解）')
    await expect(handoffReview).toContainText('待核验')
    await verifyCta(doctor, 'ignore')
    const advice = doctor.getByRole('region', { name: '诊疗建议' })
    await expect(advice.getByRole('button', { name: '诊疗回顾' })).toHaveCount(0)
    await doctor.getByRole('button', { name: '诊疗回顾', exact: true }).click()
    const reviewDialog = doctor.getByRole('dialog', { name: '诊疗回顾' })
    await reviewDialog.getByRole('tab', { name: /建议与依据/ }).click()
    await expect(reviewDialog).toContainText('当时尚无已采信的外院报告或本院已回报客观结果。')
  } finally {
    await Promise.all([phone.close(), doctor.close()])
    await app.close()
  }
})

test('诊断页在评分懒加载块与专病包提示同帧挂载时不折叠添加诊断入口', async ({ page: doctor, webRoot }) => {
  const app = await startBrowserServer(webRoot, {
    patientPersonaModel: 'synthetic-persona',
    syntheaProvider: new StubSyntheaProvider(),
    chatCompletionsProvider: {
      completeJson: async () => ({ model: 'synthetic-persona', content: JSON.stringify(persona) }),
    },
  })
  try {
    await startConsultationCase(app.runtime, app.password, app.origin, {
      chiefComplaint: '劳力性胸闷两周',
      temperatureC: 36.6,
    })
    await doctor.setViewportSize({ width: 1440, height: 900 })
    await loginStaffPage(doctor, app.origin, '/consultation', 'doctor@demo.clinmesh.local', app.password)
    await openQueue(doctor)
    await doctor.getByRole('tab', { name: '待诊', exact: true }).click()
    await doctor.getByRole('button', { name: /^选择病例 / }).click()
    await doctor.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expectConsultationStarted(doctor)
    await closeQueue(doctor)

    let releaseScoresChunk!: () => void
    const scoresChunkHeld = new Promise<void>(resolve => { releaseScoresChunk = resolve })
    let scoresChunkRequested!: () => void
    const scoresChunkArrived = new Promise<void>(resolve => { scoresChunkRequested = resolve })
    await doctor.route('**/assets/clinical-scores-panel*.js', async (route) => {
      scoresChunkRequested()
      await scoresChunkHeld
      await route.continue()
    })

    await openWorkspaceTab(doctor, '诊断')
    const addDiagnosis = doctor.getByRole('button', { name: '添加诊断', exact: true })
    await expect(addDiagnosis).toBeVisible()
    await scoresChunkArrived

    // 模拟真实竞态：专病包提示在临床评分懒加载 <details> 挂载同一布局帧更新诊断工作区内部文本。
    await doctor.evaluate(() => {
      const panel = document.querySelector('[data-agent-section="diagnosis"]')
      const pendingText = panel?.querySelector('[data-doctor-order-workspace] [data-order-pending] p')
      if (!panel || !pendingText) throw new Error('Missing diagnosis workspace DOM nodes')
      const observer = new MutationObserver(() => {
        if (panel.querySelector('details.clinmesh-inpatient-disclosure')) {
          pendingText.textContent = '暂无待签批诊断（专病包同步完成）'
          observer.disconnect()
        }
      })
      observer.observe(panel, { childList: true, subtree: true })
    })

    releaseScoresChunk()
    await expect(doctor.getByText('专病风险评估与临床评分')).toBeVisible()
    await expect(addDiagnosis).toBeVisible()
    const box = await addDiagnosis.boundingBox()
    expect(box?.height ?? 0).toBeGreaterThan(0)
  } finally {
    await app.close()
  }
})

async function startSecondCase(doctor: Page, app: Awaited<ReturnType<typeof clinicServer>>) {
  const entry = await openDoctorExercise(doctor, app)
  await entry.getByRole('button', { name: /病例二/ }).click()
  await entry.getByRole('button', { name: 'AI 自动完成预问诊', exact: true }).click()
  const prepared = doctor.waitForResponse(async r => r.url().includes('/golden-pack?') && r.ok()
    && !!authoredCasePackSummarySchema.parse(await r.json()).handoff)
  await entry.getByRole('button', { name: '开始体验' }).click()
  const { handoff } = authoredCasePackSummarySchema.parse(await (await prepared).json())
  await doctor.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(doctor)
  await dismissPrevisitImportDialog(doctor)
  if (!handoff?.outpatientCaseId || !handoff.encounterId) throw new Error('病例二未完成交接')
  return { outpatientCaseId: handoff.outpatientCaseId, encounterId: handoff.encounterId }
}

test('dx 与 mid-dx 医生核实主诊断并为排除项关联已采信的依据', async ({ page: doctor, webRoot }) => {
  const app = await clinicServer(webRoot)
  try {
    const handoff = await startSecondCase(doctor, app)
    await verifyCta(doctor)
    await signInitialOutpatientRecordInWorkspace(doctor, {
      assessment: '胸部不适原因待查。', disposition: '', followUp: '',
    })
    const subject = { subjectKind: 'outpatient', subjectId: handoff.outpatientCaseId }
    const path = app.origin + '/api/his/v1/clinical-changesets'
    const current = readClinicalChangesetResponseSchema.parse(await (await doctor.request.get(
      path + '?subjectKind=outpatient&subjectId=' + subject.subjectId,
    )).json())
    const edit = await doctor.request.post(path + '/actions/edit', {
      headers: { origin: app.origin, 'idempotency-key': randomUUID(), ...await currentRoleHeader(doctor, app.origin) },
      data: { input: { ...subject, expectedRev: current.changeset?.rev ?? 0, edits: [{
        groupKind: 'diagnosis-set', operations: [
          { rowId: 'dx-cad', catalogItemId: 'diagnosis-coronary-heart-disease', role: 'secondary' },
          { rowId: 'dx-pain', catalogItemId: 'diagnosis-chest-pain', role: 'primary' },
        ].map(row => ({ kind: 'upsert-row', fieldPath: 'diagnosis.items', rowId: row.rowId, value: { ...row, verificationStatus: 'provisional' } })),
      }] } },
    })
    expect(edit.status(), await edit.text()).toBe(200)
    const { rev } = editClinicalChangesetResponseSchema.parse(await edit.json()).data.changeset
    const token = await issueClinicalAssistGrant(app)
    const proposed = await doctor.request.post(path + '/actions/propose', {
      headers: { origin: app.origin, 'idempotency-key': randomUUID(), authorization: 'Bearer ' + token },
      data: { input: { ...subject, expectedRev: rev, turnId: 'dx-review', proposals: [{
        groupKind: 'diagnosis-set', entries: [
          { draftId: 'check-cad', fieldPath: 'diagnosis.items[dx-cad].verificationStatus', operation: 'set',
            rowId: 'dx-cad', value: 'refuted', rationale: '外院冠脉 CTA 文字报告' },
          { draftId: 'add-dx', fieldPath: 'diagnosis.items', operation: 'list-add', rowId: 'dx-other',
            value: { rowId: 'dx-other', catalogItemId: 'diagnosis-dyslipidemia', role: 'secondary', verificationStatus: 'provisional' },
            rationale: '结合诊前病史复核' },
        ],
      }] } },
    })
    expect(proposed.status(), await proposed.text()).toBe(200)
    await openWorkspaceTab(doctor, '诊断')
    const table = doctor.getByRole('region', { name: '待签批诊断清单' })
    await expect(table.getByText('改为 已排除')).toBeVisible()
    const duplicate = table.locator('[data-changeset-row-mode="agent-add"]').filter({ hasText: '冠状动脉粥样硬化性心脏病' }).filter({ hasNotText: '改为 已排除' })
    if (await duplicate.count()) {
      await duplicate.getByRole('button', { name: '忽略' }).click()
      await expect(duplicate).toHaveCount(0)
    }
    await doctor.screenshot({ path: test.info().outputPath('mid-dx-1440x900.png'), animations: 'disabled' })
    await table.getByRole('button', { name: '采纳', exact: true }).click()
    await table.locator('[data-changeset-row-mode="agent-add"]').filter({ hasText: '结合诊前病史复核' }).getByRole('button', { name: '加入', exact: true }).click()
    const dialog = doctor.getByRole('dialog', { name: '编辑诊断' })
    await table.getByRole('button', { name: '编辑 胸痛', exact: true }).click()
    await dialog.getByRole('combobox', { name: '诊断状态', exact: true }).click()
    await doctor.getByRole('option', { name: '确诊', exact: true }).click()
    await dialog.getByRole('button', { name: /现病史 v1/ }).click()
    await dialog.getByRole('button', { name: '保存修改' }).click()
    await table.getByRole('button', { name: '编辑 冠状动脉粥样硬化性心脏病' }).click()
    await dialog.getByRole('button', { name: /CTA.*v1/ }).click()
    await dialog.getByRole('button', { name: '保存修改' }).click()
    await expect(table.getByRole('button', { name: /CTA.*v1/ })).toBeVisible()
    await expect(table.getByText('已排除', { exact: true })).toBeVisible()
    await doctor.screenshot({ path: test.info().outputPath('dx-1440x900.png'), animations: 'disabled' })
    await signChangesetInWorkspace(doctor, { onlyGroupLabels: ['门诊诊断'] })
    await expect(doctor.getByRole('region', { name: '诊断列表' }).getByRole('button', { name: /CTA.*v1/ })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('DR-12 病例二收栏后核验阴性 CTA、复核心电图，以胸痛为主诊断并排除冠心病后完诊', async ({ page: doctor, webRoot }) => {
  const app = await clinicServer(webRoot)
  try {
    const handoff = await startSecondCase(doctor, app)
    const rail = doctor.getByRole('complementary', { name: '诊疗建议侧栏' })
    await rail.getByRole('button', { name: '收起临床助手' }).click()
    await expect(rail).toBeHidden()
    const reviewed = doctor.waitForResponse(r => r.url().endsWith('/external-documents/review'))
    await verifyCta(doctor, 'adopt', true)
    const cta = documentReviewResponseSchema.parse(await (await reviewed).json()).data
    expect(cta).toMatchObject({ decision: 'verify-and-adopt', factId: expect.any(String) })
    const panel = doctor.getByRole('dialog', { name: '外院资料' })
    await expect(panel).toContainText('未见明显狭窄')
    await panel.getByRole('button', { name: '关闭', exact: true }).click()
    await signInitialOutpatientRecordInWorkspace(doctor, {
      assessment: '胸部不适原因待查。', disposition: '完善心电图和肌钙蛋白检查。', followUp: '',
    })
    await openWorkspaceTab(doctor, '诊断')
    const picker = doctor.getByRole('dialog', { name: '选择诊断' })
    await doctor.getByRole('button', { name: '添加诊断', exact: true }).click()
    const search = picker.getByLabel('搜索疾病目录')
    await search.fill('胸痛')
    await search.press('Enter')
    await picker.getByRole('button', { name: '选择 胸痛 R07.4', exact: true }).click()
    await expect(picker.getByRole('combobox', { name: '诊断状态', exact: true })).toContainText('初步诊断')
    await picker.getByRole('button', { name: '加入诊断' }).click()
    await picker.getByRole('button', { name: '完成选择' }).click()
    await signChangesetInWorkspace(doctor, { onlyGroupLabels: ['门诊诊断'] })
    await openWorkspaceTab(doctor, '检验')
    await addLab(doctor, '肌钙蛋白', '高敏心肌肌钙蛋白I测定 2100404B')
    await doctor.getByRole('tab', { name: /^功能检查/ }).click()
    await doctor.getByLabel('检查指征', { exact: true }).fill('胸部不适评估')
    await doctor.getByRole('button', { name: '添加功能检查', exact: true }).click()
    await signChangesetInWorkspace(doctor, { expectedGroups: 2 })
    await doctor.getByRole('button', { name: '阅读：常规十二导联心电图' }).click()
    const reader = doctor.getByRole('dialog', { name: '本次报告' })
    await expect(reader.getByRole('article', { name: '当前报告全文' })).toContainText('心室率')
    for (const lead of ['前壁导联组 ST-T', '下壁导联组 ST-T']) {
      const row = reader.getByRole('row').filter({ hasText: lead })
      await expect(row).toContainText('未见明显')
      await expect(row).not.toContainText('（异常）')
    }
    await reader.getByRole('button', { name: '打开报告：高敏心肌肌钙蛋白I测定' }).click()
    await expect(reader.getByRole('article', { name: '当前报告全文' })).toContainText('肌钙蛋白')
    await expect(reader.getByRole('button', { name: '核对病历' })).toBeVisible()
    await reader.getByRole('button', { name: '核对病历' }).click()
    await doctor.getByRole('button', { name: /^全部采纳/ }).click()
    await expect(doctor.getByLabel('辅助检查', { exact: true })).toHaveValue(/心电图/)
    await doctor.getByLabel('评估', { exact: true }).fill('胸痛，结合外院冠脉 CTA 与本院心电图排除冠心病。')
    await doctor.getByLabel('处置', { exact: true }).fill('暂无需用药，观察症状变化。')
    await doctor.getByLabel('随访', { exact: true }).fill('一周内复诊，胸痛持续或加重立即急诊。')
    await doctor.getByLabel('随访', { exact: true }).blur()
    await openWorkspaceTab(doctor, '诊断')
    await doctor.getByRole('button', { name: '核实主诊断 · 胸痛', exact: true }).click()
    const edit = doctor.getByRole('dialog', { name: '编辑诊断' })
    await edit.getByRole('combobox', { name: '诊断状态', exact: true }).click()
  await doctor.getByRole('option', { name: '确诊', exact: true }).click()
    await edit.getByRole('button', { name: /现病史 v1/ }).click()
    await edit.getByRole('button', { name: '保存修改' }).click()
    const table = doctor.getByRole('region', { name: '待签批诊断清单' })
    const candidate = table.locator('[data-changeset-row-mode="agent-add"]').filter({ hasText: '冠状动脉粥样硬化性心脏病' })
    await candidate.getByRole('button', { name: '加入', exact: true }).click()
    await table.getByRole('button', { name: '编辑 冠状动脉粥样硬化性心脏病' }).click()
    await edit.getByRole('combobox', { name: '诊断状态', exact: true }).click()
    await doctor.getByRole('option', { name: '已排除', exact: true }).click()
    await edit.getByRole('button', { name: /CTA.*v1/ }).click()
    await edit.getByRole('button', { name: /心电图 v1/ }).click()
    await edit.getByRole('button', { name: '保存修改' }).click()
    await expect(table.getByText('已排除', { exact: true })).toBeVisible()
    await signChangesetInWorkspace(doctor, { expectedGroups: 2, expectedReviewCount: 2 })
    await openWorkspaceTab(doctor, '处方')
    await doctor.getByRole('button', { name: '无需用药', exact: true }).click()
    await signChangesetInWorkspace(doctor, { expectedGroups: 1 })
    await expect(doctor.getByText('已确认无需用药', { exact: true })).toBeVisible()
    await expect(rail).toBeHidden()
    await doctor.getByRole('button', { name: /^完诊核对 \d+\/\d+$/ }).click()
    const finished = doctor.waitForResponse(r => r.url().endsWith('/actions/complete'))
    await doctor.getByRole('button', { name: '签署并完诊', exact: true }).click()
    expect(encounterCompletionResponseSchema.parse(await (await finished).json()).data).toMatchObject({ encounterId: handoff.encounterId, status: 'completed' })
    const detail = await readDoctorBillingCase(doctor, { origin: app.origin, caseId: handoff.outpatientCaseId })
    expect(detail.encounter.status).toBe('completed')
    const report = detail.examinationRequests!.requests[0]!.report!
    expect(detail.laboratoryRequests?.requests[0]?.report?.acknowledgement).toBeDefined()
    expect(detail.clinicalDocument?.signed.find(item => item.revisionNumber === 2)?.content.assessment).toContain('排除冠心病')
    expect(report.acknowledgement).toBeDefined()
    expect(detail.medicationConclusion?.noMedication).toBeDefined()
    expect(detail.diagnosis?.confirmation?.entries).toMatchObject([
      { code: 'R07.4', role: 'primary', verificationStatus: 'confirmed' },
      { code: 'I25.1', role: 'secondary', verificationStatus: 'refuted', evidence: [
        { kind: 'external', documentId: cta.documentId, version: cta.version, factId: cta.factId },
        { kind: 'report', reportId: report.diagnosticReportId, version: report.diagnosticReportVersion },
      ] },
    ])
    await expect(rail).toBeHidden()
    await expect(doctor.getByRole('button', { name: '展开临床助手' })).toBeVisible()
    const polls: string[] = []
    doctor.on('request', request => {
      if (request.url().endsWith('/external-documents')) polls.push(request.url())
    })
    await doctor.getByRole('button', { name: '诊疗回顾', exact: true }).click()
    await expect(doctor.getByRole('dialog', { name: '诊疗回顾' })).toContainText('外院采信依据')
    await doctor.clock.install()
    await doctor.clock.runFor(16_000)
    expect(polls).toEqual([])
  } finally {
    await app.close()
  }
})

test('右栏补齐跨检验检查的两行后一次加入，仍分开签批', async ({ page: doctor, webRoot }) => {
  const app = await clinicServer(webRoot)
  try {
    const entry = await openDoctorExercise(doctor, app)
    await entry.getByRole('button', { name: 'AI 自动完成预问诊', exact: true }).click()
    await entry.getByRole('button', { name: '开始体验' }).click()
    await doctor.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expectConsultationStarted(doctor)
    await dismissPrevisitImportDialog(doctor)
    await expect(doctor.getByRole('button', { name: '月经史', exact: true })).toHaveCount(0)
    await expect(doctor.getByRole('button', { name: '孕产史', exact: true })).toHaveCount(0)
    const advice = doctor.getByRole('region', { name: '诊疗建议' })
    const exam = advice.getByRole('article').filter({ hasText: '常规 12 导联心电图' }).first()
    const lab = advice.getByRole('article').filter({ hasText: '高敏心肌肌钙蛋白 I' }).first()
    await exam.getByRole('combobox', { name: '选择项目' }).click()
    await doctor.getByRole('option', { name: /心电图/ }).first().click()
    await lab.getByRole('combobox', { name: '选择项目' }).click()
    await doctor.getByRole('option', { name: /高敏心肌肌钙蛋白I测定/ }).click()
    await expect(lab.getByRole('button', { name: '加入', exact: true })).toBeDisabled()
    await lab.getByRole('combobox', { name: '选择检验指征' }).click()
    await doctor.getByRole('option', { name: '临床评估' }).click()
    const all = advice.getByRole('button', { name: '全部加入 2', exact: true })
    await all.scrollIntoViewIfNeeded()
    await doctor.screenshot({ path: test.info().outputPath('批量加入.png'), animations: 'disabled' })
    await all.click()
    await expect(exam.getByText('已加入', { exact: true })).toBeVisible()
    await expect(lab.getByText('已加入', { exact: true })).toBeVisible()
    await expect(all).toHaveCount(0)
  } finally {
    await doctor.close()
    await app.close()
  }
})

test('指南原文抽屉经真实后端原件 PDF 端点直渲物理页并校验安全响应头与关闭卸载', async ({ page: doctor, webRoot }) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'clinmesh-e2e-pdf-'))
  const pdfBytes = Buffer.from(syntheticGuidelinePdf([
    ['Cover page'],
    ['Intro page'],
    ['Page 3 ACS guideline recommendation'],
  ]))
  const pdfHash = createHash('sha256').update(pdfBytes).digest('hex')
  const guidelineDbPath = join(tempDir, 'clinmesh-guidelines.sqlite')
  const pdfRoot = join(tempDir, 'guidelines')
  mkdirSync(join(pdfRoot, 'cache'), { recursive: true })
  writeFileSync(join(pdfRoot, 'cache', `${pdfHash}.pdf`), pdfBytes)
  const corpus = new GuidelineCorpus({ databasePath: guidelineDbPath })
  try {
    corpus.importDocuments([{
      source: {
        id: 'synthetic-acs-pdf',
        title: '中国急性冠脉综合征临床指南',
        publisher: '中华医学会心血管病学分会',
        documentType: 'guideline',
        version: '2026',
        url: 'https://example.org/guidelines/acs-2026.pdf',
        scope: '成人急性冠脉综合征',
        format: 'pdf',
        sha256: pdfHash,
        status: 'active',
        population: 'adult',
        specialty: 'cardiology',
        license: { id: 'CC0-1.0', url: 'https://example.org/license', usage: 'open' },
        topics: [{ terms: ['急性冠脉综合征', 'ACS'], diagnosisQueries: ['急性冠脉综合征'] }],
      },
      passages: [{
        locator: 'PDF 物理第 3 页；提取文本第 1–4 行',
        text: '建议无禁忌证的急性冠脉综合征患者尽早接受阿司匹林抗血小板治疗。',
      }],
    }])
  } finally {
    corpus.close()
  }

  const app = await startBrowserServer(webRoot, {
    autoDispatchIntervalMs: 250,
    guidelineDatabasePath: guidelineDbPath,
    guidelinePdfRoots: [pdfRoot],
    isDevelopmentMode: true,
    trustedOrigins: ['http://localhost'],
  })
  try {
    // 仅重写专题列表指向合成 PDF 来源；PDF 二进制读取直连真实后端端点以验证 Cookie、岗位头与安全响应头。
    await doctor.route('**/api/his/v1/doctor/cases/*/guideline-topics*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          encounterId: 'enc-e2e-pdf',
          evaluatedAt: '2026-12-24T09:00:00+08:00',
          items: [{
            topic: {
              id: 'acs-chest-pain',
              fingerprint: pdfHash,
              specialty: 'cardiology',
              version: '2026.1',
              titleZh: '急性冠脉综合征 / 胸痛评估',
              titleEn: 'ACS / Chest Pain',
            },
            status: 'available',
            degradedReason: null,
            navigation: '胸痛首诊评估路径',
            population: 'adult',
            missingSources: [],
            patientIndicators: [],
            missingPatientInputs: [],
            guidelines: [{
              id: 'g-e2e-pdf-1',
              sourceId: 'synthetic-acs-pdf',
              pageNumber: 3,
              pdfAvailable: true,
              title: '中国急性冠脉综合征临床指南',
              version: '2026',
              documentType: 'guideline',
              url: 'https://example.org/guidelines/acs-2026.pdf',
              locator: 'PDF 物理第 3 页；提取文本第 1–4 行',
              scope: '成人急性冠脉综合征',
              publisher: '中华医学会心血管病学分会',
              sourceHash: pdfHash,
              text: '建议无禁忌证的急性冠脉综合征患者尽早接受阿司匹林抗血小板治疗。',
            }],
            limitations: ['仅作临床参考，最终由接诊医生结合临床判断。'],
          }],
        }),
      })
    })

    const entry = await openDoctorExercise(doctor, app)
    await entry.getByRole('button', { name: 'AI 自动完成预问诊', exact: true }).click()
    await entry.getByRole('button', { name: '开始体验' }).click()
    await doctor.getByRole('button', { name: '开始首诊', exact: true }).click()
    await expectConsultationStarted(doctor)

    const pdfResponsePromise = doctor.waitForResponse(response =>
      response.url().includes('/guideline-sources/synthetic-acs-pdf/pdf') && response.request().method() === 'GET')
    await doctor.getByRole('button', { name: '指南原文', exact: true }).click()
    const pdfResponse = await pdfResponsePromise
    expect(pdfResponse.status()).toBe(200)
    expect(pdfResponse.headers()['content-type']).toBe('application/pdf')
    expect(pdfResponse.headers()['content-disposition']).toBe('inline')
    expect(pdfResponse.headers()['cache-control']).toBe('private, no-store')
    expect(pdfResponse.headers()['x-content-type-options']).toBe('nosniff')

    const sheet = doctor.getByTestId('outpatient-guideline-sheet')
    await expect(sheet).toBeVisible()

    const iframe = sheet.getByTestId('guideline-pdf-iframe-g-e2e-pdf-1')
    await expect(iframe).toBeVisible()
    await expect(iframe).toHaveAttribute('src', /^blob:.*#page=3$/)
    await expect(iframe).toHaveAttribute('referrerpolicy', 'no-referrer')
    await expect(iframe).toHaveAttribute('data-agent-hidden', '')

    // 切回文本摘录 -> 彻底卸载 iframe
    await sheet.getByTestId('guideline-view-reading-g-e2e-pdf-1').click()
    await expect(iframe).toHaveCount(0)
    await expect(sheet.getByTestId('guideline-passage-body-g-e2e-pdf-1')).toContainText('阿司匹林抗血小板治疗')

    // 切回原件版面 -> 重新拉取并挂载 iframe
    await sheet.getByTestId('guideline-view-pdf-g-e2e-pdf-1').click()
    await expect(iframe).toBeVisible()

    // 关闭抽屉 -> 彻底卸载 iframe
    await doctor.keyboard.press('Escape')
    await expect(sheet).toBeHidden()
    await expect(doctor.locator('iframe[data-testid="guideline-pdf-iframe-g-e2e-pdf-1"]')).toHaveCount(0)
  } finally {
    await doctor.close()
    await app.close()
    try {
      rmSync(tempDir, { recursive: true, force: true })
    } catch { /* ignore transient Windows handle release */ }
  }
})
