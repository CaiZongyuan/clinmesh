import { adoptCoronarySuggestion } from './clinical-pack.ts'
import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { bedsideQuestionnaireStateSchema, clinicalScoreBundleSchema } from '@clinmesh/contracts/clinical-scores'
import {
  clinicalDocumentDraftResponseSchema,
  clinicalDocumentSignPreviewResponseSchema,
  clinicalDocumentSignResponseSchema,
  confirmDiagnosisResponseSchema,
  diagnosisDraftResponseSchema,
  createPatientResponseSchema,
  doctorCaseDetailSchema,
  doctorQueueSchema,
  encounterCompletionResponseSchema,
  issuePrescriptionResponseSchema,
  prescriptionDraftResponseSchema,
  registrationCatalogSchema,
  registrationResponseSchema,
  startVisitResponseSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import { inpatientCommandResponseSchema, inpatientListSchema } from '@clinmesh/contracts/inpatient'
import { inpatientFullClinicalResponseSchema, inpatientFullClinicalSchema } from '@clinmesh/contracts/inpatient-clinical'
import { authoredCasePackSummarySchema, startSyntheticInpatientCaseResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import { startSyntheticCaseResultSchema } from '@clinmesh/contracts/scenario'
import { openBillingDetails } from './billing-payments.fixture.ts'
import { expect, test, type PciBrowserApp } from './inpatient-pci.fixture.ts'
import { previewClinicalChangesetSignResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { reviewInpatientChangeset } from './inpatient-changeset.fixture.ts'
import { openInpatientDisclosure, selectInpatientStage } from './inpatient-ui.ts'
import { currentRoleHeader } from './request-role.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

async function openOutpatientRiskPanel(page: Page) {
  await openWorkspaceTab(page, '诊断')
  const summary = page.getByRole('tabpanel', { name: '诊断', exact: true }).locator('summary').filter({ hasText: '专病风险评估与临床评分' })
  await expect(summary).toBeVisible()
  if (!await summary.evaluate(element => element.parentElement?.hasAttribute('open'))) await summary.click()
}

async function verifyUnknownRiskAnswers(page: Page, readPath: string, reopen: () => Promise<void>) {
  for (const label of ['吸烟状态', '24h 心绞痛次数状态']) {
    await page.getByRole('combobox', { name: label, exact: true }).click()
    await page.getByRole('option', { name: '不详（患者答不清）', exact: true }).click()
  }
  const saved = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().endsWith('/risk-assessment'))
  await page.getByRole('button', { name: '保存风险评估', exact: true }).click()
  expect((await saved).status()).toBe(200)
  const response = await page.request.get(readPath)
  expect(response.status()).toBe(200)
  const state = bedsideQuestionnaireStateSchema.parse(await response.json())
  expect(state.items.find(i => i.code === 'smoking-status')?.presence).toBe('unknown')
  expect(state.items.find(i => i.code === 'angina-episodes-24h')?.presence).toBe('unknown')
  await page.reload()
  await reopen()
  await expect(page.getByRole('combobox', { name: '吸烟状态', exact: true })).toContainText('患者答不清')
  await expect(page.getByRole('combobox', { name: '24h 心绞痛次数状态', exact: true })).toContainText('患者答不清')
  await page.getByRole('combobox', { name: '吸烟状态', exact: true }).click()
  await page.getByRole('option', { name: '既往戒烟', exact: true }).click()
  await page.getByRole('combobox', { name: '24h 心绞痛次数状态', exact: true }).click()
  await page.getByRole('option', { name: '明确次数', exact: true }).click()
  const supplemented = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().endsWith('/risk-assessment'))
  await page.getByRole('button', { name: '保存风险评估', exact: true }).click()
  expect((await supplemented).status()).toBe(200)
}

async function login(page: Page, origin: string, password: string, role: string, targetPath: string) {
  await page.request.post(`${origin}/api/auth/sign-out`, { headers: { origin } })
  const res = await page.request.post(`${origin}/api/auth/sign-in/email`, {
    data: { email: `${role}@demo.clinmesh.local`, password },
    headers: { origin },
  })
  expect(res.status()).toBe(200)
  await page.goto(`${origin}${targetPath}`)
  await expect(page.getByRole('button', { name: '用户菜单' })).toBeVisible()
}

async function prepareRiskSubject(app: PciBrowserApp, kind: 'outpatient' | 'inpatient', index: number) {
  const fixture = app.fixture
  const created = await fixture.request('registrar', '/api/his/v1/patients', {
    name: `合成风险隔离${index}`, gender: 'male', birthDate: '1965-05-10', identifier: `SYN-RISK-${randomUUID()}`,
  }, randomUUID(), {})
  expect(created.status).toBe(200)
  const { patient: subjectPatient } = createPatientResponseSchema.parse(await created.json()).data
  if (kind === 'inpatient') {
    const registered = await fixture.request('registrar', '/api/his/v1/inpatient/admissions', {
      admissionRoute: 'direct', expectedEpoch: 'epoch-1', patientId: subjectPatient.id, patientVersion: subjectPatient.versionId, wardId: 'ward-general', depositFen: 5000,
    })
    expect(registered.status).toBe(200)
    const admission = inpatientCommandResponseSchema.parse(await registered.json()).data.admission
    const received = await fixture.request('ward-nurse', `/api/his/v1/inpatient/admissions/${admission.id}/receive`, {
      bedId: `bed-general-${index}`, encounterVersion: admission.versionId,
    })
    expect(received.status).toBe(200)
    inpatientCommandResponseSchema.parse(await received.json())
    return { id: admission.id, name: subjectPatient.name, path: `/api/his/v1/inpatient/admissions/${admission.id}`, riskPath: `/api/his/v1/inpatient/admissions/${admission.id}/risk-assessment` }
  }
  const catalog = await fixture.read('registrar', '/api/his/v1/catalogs/registration', registrationCatalogSchema)
  const registered = await fixture.request('registrar', '/api/his/v1/registrations/actions/register', {
    departmentId: catalog.departments[0]!.id, locationId: catalog.locations[0]!.id, patientId: subjectPatient.id, visitDate: catalog.virtualDate, visitTypeId: catalog.visitTypes[0]!.id,
  }, randomUUID(), { [`Patient/${subjectPatient.id}`]: subjectPatient.versionId })
  expect(registered.status).toBe(200)
  const registration = registrationResponseSchema.parse(await registered.json()).data
  const triaged = await fixture.request('triage', `/api/his/v1/encounters/${registration.encounterId}/actions/record-triage`, {
    acuityCode: 'level-3', bloodPressure: { diastolicMmHg: 78, systolicMmHg: 128 }, chiefComplaint: '合成风险状态隔离验收',
    oxygenSaturationPct: 98, pulseBpm: 72, respirationBpm: 18, temperatureC: 36.5,
  }, randomUUID(), { [`Encounter/${registration.encounterId}`]: '1', [`Task/${registration.queueTaskId}`]: '1' })
  expect(triaged.status).toBe(200)
  const triage = triageResponseSchema.parse(await triaged.json()).data
  const started = await fixture.request('doctor', `/api/his/v1/encounters/${registration.encounterId}/actions/start-first-visit`, {}, randomUUID(), {
    [`Encounter/${registration.encounterId}`]: triage.encounterVersion, [`Task/${triage.doctorTaskId}`]: '1',
  })
  expect(started.status).toBe(200)
  startVisitResponseSchema.parse(await started.json())
  const queue = await fixture.read('doctor', '/api/his/v1/doctor/queue', doctorQueueSchema)
  const visit = queue.items.find(item => item.encounterId === registration.encounterId)!
  return { id: visit.caseId, name: subjectPatient.name, path: `/api/his/v1/outpatient/cases/${visit.caseId}`, riskPath: `/api/his/v1/encounters/${registration.encounterId}/risk-assessment` }
}

for (const kind of ['outpatient', 'inpatient'] as const) {
  test(`${kind}：床旁不详草稿与保存结果在 A→B→A 切换中隔离`, async ({ page, pciApp }) => {
    const first = await prepareRiskSubject(pciApp, kind, 1)
    const second = await prepareRiskSubject(pciApp, kind, 2)
    const open = async (subject: typeof first) => {
      if (kind === 'outpatient') await page.locator(`[data-agent-selection="${subject.id}"]`).click()
      else await page.getByRole('button', { name: `查看${subject.name}`, exact: true }).click()
      if (kind === 'inpatient') await openInpatientDisclosure(page, '专病风险评估与临床评分')
      else await openOutpatientRiskPanel(page)
      await expect(page.getByRole('combobox', { name: '吸烟状态', exact: true })).toBeEnabled()
    }
    const read = async (subject: typeof first) => {
      const response = await page.request.get(`${pciApp.origin}${subject.path}/bedside-questionnaire`)
      expect(response.status()).toBe(200)
      const state = bedsideQuestionnaireStateSchema.parse(await response.json())
      expect(state.subjectId).toBe(subject.id)
      expect(state.subjectKind).toBe(kind)
      return state
    }
    const choose = async (label: string, value: string) => {
      await page.getByRole('combobox', { name: label, exact: true }).click()
      await page.getByRole('option', { name: value, exact: true }).click()
    }
    const save = async (subject: typeof first) => {
      const response = page.waitForResponse(item => item.request().method() === 'PUT' && new URL(item.url()).pathname === subject.riskPath)
      await page.getByRole('button', { name: '保存风险评估', exact: true }).click()
      expect((await response).status()).toBe(200)
      await expect(page.getByRole('button', { name: '保存风险评估', exact: true })).toBeEnabled()
    }
    await login(page, pciApp.origin, pciApp.password, kind === 'outpatient' ? 'doctor' : 'inpatient-doctor', kind === 'outpatient' ? '/consultation' : '/inpatient')
    await open(first)
    await choose('吸烟状态', '不详（患者答不清）')
    await choose('24h 心绞痛次数状态', '不详（患者答不清）')
    await open(second)
    for (const label of ['吸烟状态', '24h 心绞痛次数状态']) await expect(page.getByRole('combobox', { name: label, exact: true })).toContainText('未记录')
    expect((await read(second)).revision).toBe(0)
    await choose('吸烟状态', '从不吸烟')
    await choose('24h 心绞痛次数状态', '明确次数')
    await save(second)
    const secondSaved = await read(second)
    expect(secondSaved.items.find(item => item.code === 'smoking-status')).toMatchObject({ presence: 'absent', textValue: 'never' })
    expect(secondSaved.items.find(item => item.code === 'angina-episodes-24h')).toMatchObject({ presence: 'absent', numberValue: 0 })
    expect((await read(first)).revision).toBe(0)
    await open(first)
    for (const label of ['吸烟状态', '24h 心绞痛次数状态']) await expect(page.getByRole('combobox', { name: label, exact: true })).toContainText('未记录')
    await choose('吸烟状态', '不详（患者答不清）')
    await choose('24h 心绞痛次数状态', '不详（患者答不清）')
    await save(first)
    for (const code of ['smoking-status', 'angina-episodes-24h']) expect((await read(first)).items.find(item => item.code === code)?.presence).toBe('unknown')
    expect(await read(second)).toEqual(secondSaved)
    await open(second)
    await expect(page.getByRole('combobox', { name: '吸烟状态', exact: true })).toContainText('从不吸烟')
    await expect(page.getByRole('combobox', { name: '24h 心绞痛次数状态', exact: true })).toContainText('明确次数')
    await open(first)
    for (const label of ['吸烟状态', '24h 心绞痛次数状态']) await expect(page.getByRole('combobox', { name: label, exact: true })).toContainText('患者答不清')
    expect(pciApp.modelCalls).toBe(0)
  })
}

test('专病临床内核最小前端入口回归：五例病例包准备、住院体征/风险评分/指南专题/组套预筛/409越权与混合甲乙丙医保明细', async ({ page, pciApp }) => {
  test.setTimeout(120_000)
  const origin = pciApp.origin
  const password = pciApp.password
  const errors: string[] = []
  const modelJobRequests: string[] = []
  page.on('pageerror', err => errors.push(err.message))
  page.on('request', req => {
    if (req.method() === 'POST' && /\/(patient-persona-jobs|generation-jobs|guideline-advice\/request)$/.test(new URL(req.url()).pathname)) {
      modelJobRequests.push(req.url())
    }
  })

  const apiPost = async (path: string, data: unknown, method: 'POST' | 'PUT' = 'POST') =>
    page.request.fetch(`${origin}${path}`, {
      data,
      headers: { 'idempotency-key': randomUUID(), origin, ...(await currentRoleHeader(page, origin)) },
      method,
    })

  // 1. Admin prepares PCI catalog & 5-case Authored Case Pack on `/scenario-data`
  await login(page, origin, password, 'admin', '/scenario-data')
  await page.getByRole('tab', { name: '数据与环境管理', exact: true }).click()
  const prepRegion = page.getByRole('region', { name: 'PCI 演示准备', exact: true })
  await expect(prepRegion).toBeVisible()
  await prepRegion.getByRole('button', { name: '准备 PCI 目录', exact: true }).click()
  await expect(prepRegion.getByRole('status').filter({ hasText: '目录已准备' })).toBeVisible()
  await prepRegion.getByRole('button', { name: '准备专病病例包（5 例）', exact: true }).click()
  await expect(prepRegion.getByRole('status').filter({ hasText: '5/5 已就绪' })).toBeVisible()

  const packSummary = authoredCasePackSummarySchema.parse(
    await (await page.request.get(`${origin}/api/sim/v1/synthetic-cases/authored-pack`)).json(),
  )
  expect(packSummary.readyCount).toBe(5)
  const ipCase = packSummary.cases.find(item => item.draftId === 'cardio-cad-ckd3b-hydration-pci-v1')!.case!
  const opCase = packSummary.cases.find(item => item.draftId === 'renal-t2dm-htn-ckd4-control-v1')!.case!

  // 2. Admit Case ④ (`cardio-cad-ckd3b-hydration-pci-v1`) -> Ward Nurse records vital signs in Web UI -> Inpatient Doctor checks scores, guideline topic, order-set apply & 409 Clinical Override
  await login(page, origin, password, 'registrar', '/registration')
  const startedIpRes = await apiPost(`/api/his/v1/synthetic-cases/${ipCase.caseId}/actions/start-inpatient-visit`, {
    activeBriefRevision: ipCase.activeBriefRevision!,
    expectedCaseRevision: ipCase.revision,
    expectedEpoch: 'epoch-1',
    wardId: 'ward-general',
  })
  expect(startedIpRes.status()).toBe(200)
  const startedIp = startSyntheticInpatientCaseResponseSchema.parse(await startedIpRes.json()).data

  await login(page, origin, password, 'ward-nurse', '/inpatient')
  const listForNurse = inpatientListSchema.parse(await (await page.request.get(`${origin}/api/his/v1/inpatient/admissions`)).json())
  const regAdm = listForNurse.items.find(item => item.id === startedIp.admissionId)!
  expect((await apiPost(`/api/his/v1/inpatient/admissions/${startedIp.admissionId}/receive`, {
     input: { bedId: 'bed-general-1', encounterVersion: regAdm.versionId },
  })).status()).toBe(200)

  await page.reload()
  await page.getByRole('button', { name: new RegExp(regAdm.patientName) }).click()
  await openInpatientDisclosure(page, '护理生命体征')
  await page.getByLabel('体温 (°C)', { exact: true }).fill('36.6')
  await page.getByLabel('心率 (次/分)', { exact: true }).fill('74')
  await page.getByLabel('呼吸 (次/分)', { exact: true }).fill('18')
  await page.getByLabel('血氧 (%)', { exact: true }).fill('98')
  await page.getByLabel('收缩压 (mmHg)', { exact: true }).fill('128')
  await page.getByLabel('舒张压 (mmHg)', { exact: true }).fill('76')
  await page.getByLabel('体重 (kg，选填)', { exact: true }).fill('70')
  await page.getByRole('button', { name: '记录生命体征', exact: true }).click()
  await expect(page.locator('summary').filter({ hasText: '护理生命体征' })).toContainText('70 kg')

  await login(page, origin, password, 'inpatient-doctor', '/inpatient')
  const clinical = inpatientFullClinicalSchema.parse(
    await (await page.request.get(`${origin}/api/his/v1/inpatient/admissions/${startedIp.admissionId}/clinical`)).json(),
  )
  const confirmedIpDiag = await apiPost(`/api/his/v1/inpatient/admissions/${startedIp.admissionId}/diagnoses/confirm`, {
    input: {
      encounterVersion: clinical.encounterVersion,
      entries: [{ admissionCondition: '1', catalogItemId: 'nhsa-diagnosis:nhc-icd10-clinical@2022.r4:I25.103', role: 'primary' }],
      expectedRevision: clinical.diagnosis.revision,
    },
  })
  expect(confirmedIpDiag.status(), await confirmedIpDiag.text()).toBe(200)
  inpatientFullClinicalResponseSchema.parse(await confirmedIpDiag.json())
  await adoptCoronarySuggestion(page, origin, `/api/his/v1/inpatient/admissions/${startedIp.admissionId}`)

  await page.reload()
  await page.getByRole('button', { name: new RegExp(regAdm.patientName) }).click()

  // Clinical risk assessment & score display
  await openInpatientDisclosure(page, '专病风险评估与临床评分')
  await expect(page.getByText('CKD-EPI 2021 估算肾小球滤过率 (eGFR)')).toBeVisible()
  await page.getByRole('combobox', { name: 'Killip 分级', exact: true }).click()
  await page.getByRole('option', { name: 'Killip I', exact: true }).click()
  await page.getByRole('combobox', { name: '吸烟状态', exact: true }).click()
  await page.getByRole('option', { name: '既往戒烟', exact: true }).click()
  await page.getByRole('button', { name: '保存风险评估', exact: true }).click()
  await expect.poll(async () => {
    const res = await page.request.get(`${origin}/api/his/v1/inpatient/admissions/${startedIp.admissionId}/clinical-scores`)
    expect(res.status()).toBe(200)
    return clinicalScoreBundleSchema.parse(await res.json()).riskAssessment.revision
  }).toBe(1)
  await verifyUnknownRiskAnswers(page, `${origin}/api/his/v1/inpatient/admissions/${startedIp.admissionId}/bedside-questionnaire`, async () => {
    await page.getByRole('button', { name: new RegExp(regAdm.patientName) }).click()
    await openInpatientDisclosure(page, '专病风险评估与临床评分')
  })

  // Guideline topic display (zero AI call)
  await openInpatientDisclosure(page, '循证指南专题与参考意见')
  await expect(page.getByRole('combobox', { name: '指南专题', exact: true })).toBeVisible()
  await page.getByRole('combobox', { name: '指南专题', exact: true }).click()
  await page.getByRole('option', { name: '急性胸痛与急性冠脉综合征急诊评估与介入时机', exact: true }).click()
  const topicCard = page.getByLabel('同步原文与客观指标核对', { exact: true })
  await expect(topicCard).toContainText('急性胸痛与急性冠脉综合征急诊评估与介入时机')
  await expect(topicCard).toContainText('当前患者客观指标')

  // Order-set draft apply inside InpatientOrderComposer
  await page.getByRole('button', { name: '开立医嘱', exact: true }).click()
  const composer = page.getByRole('dialog', { name: '开立医嘱', exact: true })
  await expect(composer).toBeVisible()
  await composer.getByRole('combobox', { name: '专病组套', exact: true }).click()
  await page.getByRole('option', { name: '冠心病/PCI 二级预防', exact: true }).click()
  await composer.getByRole('button', { name: '套用专病组套', exact: true }).click()
  await expect(composer.getByRole('status')).toContainText('已读取「冠心病/PCI 二级预防」：加入待签批 5 项')
  await expect(composer.getByRole('region', { name: /^待签批：/ })).toHaveCount(5)
  await page.keyboard.press('Escape')
  await expect(composer).toBeHidden()

  // 409 Clinical Override confirmation on inpatient discharge gate (`DISCHARGE_ANTIPLATELET_MISSING` + `DISCHARGE_STATIN_MISSING`)
  await selectInpatientStage(page, '出院')
  await page.getByLabel('出院处理说明', { exact: true }).fill('患者冠脉情况稳定，拟办理出院门诊衔接')
  const signBar = page.locator('[data-changeset-sign-bar="true"]')
  await signBar.locator('[data-changeset-scope-trigger="true"]').click()
  const selector = page.locator('[data-changeset-group-selector="true"]')
  await expect(selector.getByRole('checkbox', { name: '出院医嘱', exact: true })).toBeVisible()
  for (const checkbox of await selector.getByRole('checkbox').all()) {
    if (await checkbox.getAttribute('aria-label') !== '出院医嘱') await checkbox.uncheck()
  }
  await page.keyboard.press('Escape')
  const previewResponse = page.waitForResponse(response => response.url().endsWith('/clinical-changesets/actions/preview-sign') && response.request().method() === 'POST')
  const { summary, confirm } = await reviewInpatientChangeset(page, 1)
  const preview = previewClinicalChangesetSignResponseSchema.parse(await (await previewResponse).json())
  expect(preview.groups.flatMap(group => group.issues.map(issue => issue.code))).toEqual(expect.arrayContaining(['DISCHARGE_ANTIPLATELET_MISSING', 'DISCHARGE_STATIN_MISSING']))
  await expect(summary).toBeVisible()
  await expect(confirm).toBeDisabled()
  await summary.getByLabel('临床放行原因', { exact: true }).click()
  await page.getByRole('option', { name: '已核实院外检查结果', exact: true }).click()
  await summary.getByLabel('临床放行说明', { exact: true }).fill('院外自带规律双抗与他汀药物，出院当日即转门诊续方')
  await confirm.click()
  await expect(page.getByRole('region', { name: '当前住院患者', exact: true })).toContainText('待出院')

  // 3. Mixed-tier (甲/乙/丙) outpatient prescription insurance breakdown in Cashier `/billing`
  await login(page, origin, password, 'registrar', '/registration')
  const regCat = registrationCatalogSchema.parse(await (await page.request.get(`${origin}/api/his/v1/catalogs/registration`)).json())
  const startedOp = startSyntheticCaseResultSchema.parse((await (await apiPost(
    `/api/his/v1/synthetic-cases/${opCase.caseId}/actions/start-outpatient-visit`,
    {
      activeBriefRevision: opCase.activeBriefRevision!,
      departmentId: regCat.departments[0]!.id,
      expectedCaseRevision: opCase.revision,
      locationId: regCat.locations[0]!.id,
      visitDate: regCat.virtualDate,
      visitTypeId: regCat.visitTypes[0]!.id,
    },
  )).json()).data)

  await login(page, origin, password, 'triage', '/triage')
  const triagedOp = triageResponseSchema.parse(await (await apiPost(
    `/api/his/v1/encounters/${startedOp.encounterId}/actions/record-triage`,
    {
      expectedVersions: { [`Encounter/${startedOp.encounterId}`]: '1', [`Task/${startedOp.queueTaskId}`]: '1' },
      input: {
        acuityCode: 'level-3',
        bloodPressure: { diastolicMmHg: 78, systolicMmHg: 132 },
        chiefComplaint: '高血压合并血脂异常复诊开药',
        oxygenSaturationPct: 98,
        pulseBpm: 72,
        respirationBpm: 18,
        temperatureC: 36.5,
      },
    },
  )).json()).data

  await login(page, origin, password, 'doctor', '/consultation')
  startVisitResponseSchema.parse(await (await apiPost(
    `/api/his/v1/encounters/${startedOp.encounterId}/actions/start-first-visit`,
    {
      expectedVersions: { [`Encounter/${startedOp.encounterId}`]: '2', [`Task/${triagedOp.doctorTaskId}`]: '1' },
      input: {},
    },
  )).json())

  const readOp = async () => doctorCaseDetailSchema.parse(await (await page.request.get(`${origin}/api/his/v1/doctor/cases/${startedOp.outpatientCaseId}`)).json())
  const d1 = await readOp()
  const openOutpatientRisk = async () => {
    await page.locator(`[data-agent-selection="${startedOp.outpatientCaseId}"]`).click()
    await openOutpatientRiskPanel(page)
    await expect(page.getByRole('combobox', { name: '吸烟状态', exact: true })).toBeEnabled()
  }
  await page.reload()
  await openOutpatientRisk()
  await verifyUnknownRiskAnswers(page, `${origin}/api/his/v1/outpatient/cases/${startedOp.outpatientCaseId}/bedside-questionnaire`, openOutpatientRisk)
  const docDraft = clinicalDocumentDraftResponseSchema.parse(await (await apiPost(
    `/api/his/v1/encounters/${startedOp.encounterId}/clinical-document/draft`,
    {
      expectedVersions: { [`Encounter/${startedOp.encounterId}`]: d1.encounter.versionId },
      input: {
        document: {
          assessment: '高血压合并血脂异常，开具甲/乙/丙混合降压调脂处方。',
          chiefComplaint: '高血压合并血脂异常复诊开药。',
          disposition: '规律口服氨氯地平、缬沙坦与依折麦布。',
          followUp: '4 周后复查血压与血脂。',
          historyOfPresentIllness: '既往高血压及血脂异常病史。',
          menstrualHistory: '已绝经。',
          obstetricHistory: '孕2产2。',
          physicalExamination: '神清，血压 132/78 mmHg。',
        },
        expectedDraftVersion: 0,
      },
    },
    'PUT',
  )).json()).data
  const d2 = await readOp()
  const signPrev = clinicalDocumentSignPreviewResponseSchema.parse(await (await apiPost(
    `/api/his/v1/encounters/${startedOp.encounterId}/clinical-document/actions/preview-sign`,
    {
      expectedVersions: { [`Encounter/${startedOp.encounterId}`]: d2.encounter.versionId },
      input: { expectedDraftVersion: docDraft.draftVersion },
    },
  )).json()).data
  const d3 = await readOp()
  clinicalDocumentSignResponseSchema.parse(await (await apiPost(
    `/api/his/v1/encounters/${startedOp.encounterId}/clinical-document/actions/sign`,
    {
      expectedVersions: { [`Encounter/${startedOp.encounterId}`]: d3.encounter.versionId },
      input: { commitToken: signPrev.commitToken, previewId: signPrev.previewId },
    },
  )).json())

  const d4 = await readOp()
  const diagDraft = diagnosisDraftResponseSchema.parse(await (await apiPost(
    `/api/his/v1/encounters/${startedOp.encounterId}/diagnosis/draft`,
    {
      expectedVersions: { [`Encounter/${startedOp.encounterId}`]: d4.encounter.versionId },
      input: {
        entries: [
          { catalogItemId: 'diagnosis-hypertension', role: 'primary' },
          { catalogItemId: 'diagnosis-dyslipidemia', role: 'secondary' },
        ],
        expectedDraftVersion: 0,
      },
    },
    'PUT',
  )).json()).data
  confirmDiagnosisResponseSchema.parse(await (await apiPost(
    `/api/his/v1/encounters/${startedOp.encounterId}/diagnosis/actions/confirm`,
    {
      expectedVersions: { [`Encounter/${startedOp.encounterId}`]: d4.encounter.versionId },
      input: { expectedDraftVersion: diagDraft.draftVersion },
    },
  )).json())

  const d5 = await readOp()
  const rxDraft = prescriptionDraftResponseSchema.parse(await (await apiPost(
    `/api/his/v1/encounters/${startedOp.encounterId}/prescription/draft`,
    {
      expectedVersions: { [`Encounter/${startedOp.encounterId}`]: d5.encounter.versionId },
      input: {
        expectedDraftVersion: 0,
        items: [
          { catalogItemId: 'medication-amlodipine', courseDays: 10, doseText: '5 mg', frequencyCode: 'QD', quantity: 10, routeCode: 'PO' },
          { catalogItemId: 'medication-valsartan', courseDays: 1, doseText: '80 mg', frequencyCode: 'QD', quantity: 1, routeCode: 'PO' },
          { catalogItemId: 'medication-ezetimibe', courseDays: 1, doseText: '10 mg', frequencyCode: 'QD', quantity: 1, routeCode: 'PO' },
        ],
      },
    },
    'PUT',
  )).json()).data
  issuePrescriptionResponseSchema.parse(await (await apiPost(
    `/api/his/v1/encounters/${startedOp.encounterId}/prescription/actions/issue`,
    {
      expectedVersions: { [`Encounter/${startedOp.encounterId}`]: d5.encounter.versionId },
      input: { expectedDraftVersion: rxDraft.draftVersion },
    },
  )).json())

  const d6 = await readOp()
  encounterCompletionResponseSchema.parse(await (await apiPost(
    `/api/his/v1/encounters/${startedOp.encounterId}/actions/complete`,
    {
      expectedVersions: { [`Encounter/${startedOp.encounterId}`]: d6.encounter.versionId },
      input: {},
    },
  )).json())

  await login(page, origin, password, 'cashier', '/billing')
  await page.getByRole('combobox', { name: '费用类别', exact: true }).click()
  await page.getByRole('option', { name: '药品费用', exact: true }).click()
  await page.locator('[data-agent-selection]').first().click()
  await openBillingDetails(page, '医保待遇')
  const insPanel = page.getByRole('region', { name: '患者医保待遇', exact: true })
  await insPanel.getByRole('button', { name: '患者医保待遇', exact: true }).click()
  await insPanel.getByLabel('参保方案', { exact: true }).click()
  await page.getByRole('option', { name: '职工医保 v1', exact: true }).click()
  await insPanel.getByRole('button', { name: '预览医保待遇', exact: true }).click()
  await expect(insPanel).toContainText('先行自付')
  await expect(insPanel).toContainText('目录外 ¥1.00')
  await expect(insPanel).toContainText('先行 ¥0.08')
  await insPanel.getByRole('button', { name: '审阅医保结算', exact: true }).click()
  const confirmDialog = page.getByRole('alertdialog', { name: '确认医保结算', exact: true })
  await expect(confirmDialog).toContainText('患者现金应付')
  await confirmDialog.getByRole('button', { name: '提交医保结算', exact: true }).click()
  await expect(confirmDialog).toHaveCount(0)

  expect(pciApp.modelCalls).toBe(0)
  expect(modelJobRequests).toEqual([])
  expect(errors).toEqual([])
})
