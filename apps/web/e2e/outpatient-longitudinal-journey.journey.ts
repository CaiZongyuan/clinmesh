import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { expect, type Browser, type Page } from '@playwright/test'
import { planReadOutput } from '@clinmesh/contracts/care-plan'
import { workItemListOutput, workItemMutationOutput } from '@clinmesh/contracts/care-work-item'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { signClinicalChangesetResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  billingCaseSchema,
  clinicalCatalogSchema,
  commandResponseSchema,
  encounterCompletionResponseSchema,
  paymentPreviewResponseSchema,
  paymentResponseSchema,
  scenarioStateSchema,
  sessionContextSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import {
  closureListResponseSchema,
  closureReadResponseSchema,
  returnVisitDataSchema,
  reviewResponseSchema,
} from '@clinmesh/contracts/longitudinal-care'
import { patientResultsSchema } from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { startSyntheticCaseResultSchema } from '@clinmesh/contracts/scenario'
import { verifyPatientEntry } from '../../../scripts/verify/patient-entry.ts'
import { observeStaffScripts } from '../../../scripts/verify/staff-entry-scripts.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { persona, signIn as signInRuntime, StubSyntheaProvider } from '../../server/tests/fixtures/consultation.ts'
import { createFollowupNurseAccountFixture } from '../../server/tests/fixtures/followup-nurse.ts'
import { practitionerRoleHeader } from '../../server/tests/fixtures/request-role.ts'
import { issueDoctorLaboratoryRequest, readDoctorBillingCase } from './investigation-billing.fixture.ts'
import { createInvestigationReferenceDatabase } from './investigation-workspace.fixture.ts'
import { signChangesetInWorkspace, signInitialOutpatientRecordInWorkspace } from './outpatient-order-gate.fixture.ts'
import { closeQueue, expectConsultationStarted, openQueue } from './queue-overlay.fixture.ts'
import { currentRoleHeader } from './request-role.ts'
import { openWorkspaceTab } from './workspace-tabs.fixture.ts'

export interface LongitudinalJourneyServer {
  readonly origin: string
  readonly password: string
  readonly patientRoot: string
  readonly runtime: Awaited<ReturnType<typeof startBrowserServer>>['runtime']
  readonly doctorOrganizationId: string
  readonly followupNurse: {
    readonly email: string
    readonly password: string
    readonly practitionerRoleId: string
    readonly cookie: string
  }
  readonly syntheticCaseId: string
  readonly patientName: string
  readonly patientBirthDate: string
  getModelCalls: () => number
  resetModelCalls: () => void
  close: () => Promise<void>
}

export interface Step1PrevisitResult {
  readonly patientId: string
  readonly caseId: string
  readonly encounterId: string
  readonly registrationId: string
  readonly queueTaskId: string
  readonly patientName: string
  readonly birthDate: string
}

export interface Step2ConsultationResult {
  readonly laboratoryRequestId: string
  readonly serviceRequestId: string
  readonly closureId: string
  readonly scenarioRunId: string
}

export interface Step3ReportResult {
  readonly reportId: string
  readonly reportVersion: string
  readonly advancedVirtualTime: string
}

export interface Step4ReleaseResult {
  readonly closureId: string
  readonly reportId: string
  readonly reportVersion: string
  readonly explanation: string
  readonly nextStep: string
}

export interface Step5CarePlanResult {
  readonly returnCaseId: string
  readonly returnEncounterId: string
  readonly planId: string
  readonly packId: string
  readonly nurseRoleId: string
  readonly goals: readonly string[]
}

export interface Step6DueWorkResult {
  readonly workItemId: string
  readonly advancedVirtualTime: string
  readonly revision: number
}

export interface Step7FollowupDeliveryAndPatientReplyResult {
  readonly workItemId: string
  readonly entryToken: string
  readonly deliveredAt: string
  readonly replyDeadlineAt: string
}

export interface Step8NurseReviewAndResolveResult {
  readonly workItemId: string
  readonly reportedFactCount: number
  readonly resolvedAt: string
}

export async function buildPatientH5Bundle(outDir: string): Promise<string> {
  const previousNodeEnv = process.env.NODE_ENV
  try {
    process.env.NODE_ENV = 'production'
    await build({
      root: fileURLToPath(new URL('../../patient-h5/', import.meta.url)),
      envDir: false,
      logLevel: 'silent',
      build: { outDir, emptyOutDir: true },
    })
    return outDir
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previousNodeEnv
  }
}

export async function startOutpatientLongitudinalJourneyServer(
  webRoot: string,
  patientRoot: string,
): Promise<LongitudinalJourneyServer> {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-longitudinal-journey-'))
  let app: Awaited<ReturnType<typeof startBrowserServer>> | undefined
  let modelCalls = 0
  let setupComplete = false
  try {
    const referenceDatabasePath = await createInvestigationReferenceDatabase(directory)
    app = await startBrowserServer(webRoot, {
      patientRoot,
      trustedOrigins: ['http://localhost'],
      activeReferenceReleaseId: 'investigation-e2e-v1',
      referenceDatabasePath,
      extraEnabledModules: ['clinical-proposal'],
      syntheaProvider: new StubSyntheaProvider(),
      patientPersonaModel: 'synthetic-persona',
      chatCompletionsProvider: {
        completeJson: async input => {
          modelCalls += 1
          if (setupComplete) {
            throw new Error(`主旅程热路径禁止触发模型调用，收到 schemaName=${input.schemaName}`)
          }
          expect(input.schemaName).toBe('patient_persona')
          return { model: input.model, content: JSON.stringify(persona) }
        },
      },
    })

    const { runtime, origin, password } = app
    const adminCookie = await signInRuntime(runtime, 'admin@demo.clinmesh.local', password, origin)
    const adminContext = (await runtime.identity.resolveSessionContext(new Headers({ cookie: adminCookie }))).actor
    const doctorCookie = await signInRuntime(runtime, 'doctor@demo.clinmesh.local', password, origin)
    const doctorActor = sessionContextSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: doctorCookie } })).json(),
    ).actor
    const doctorOrganizationId = doctorActor.organizationId!

    await runtime.scenarioData.enqueueGeneration({
      context: adminContext,
      idempotencyKey: randomUUID(),
      request: {
        moduleMode: 'all',
        modules: [],
        name: '纵向主旅程合成患者',
        population: { age: { maximum: 65, minimum: 18 }, count: 1, gender: 'any' },
        providerId: 'synthea',
        seeds: { clinical: 7331, population: 4242 },
        timeRange: { end: '2026-08-01', start: '2020-01-01' },
        timeZone: 'Asia/Shanghai',
      },
    })
    const generated = await runtime.scenarioData.processNextGenerationJob()
    const syntheticCaseId = generated?.caseIds[0]
    if (syntheticCaseId === undefined) throw new Error('合成病例生成失败')

    await runtime.patientPersona.enqueue({
      caseId: syntheticCaseId,
      context: adminContext,
      idempotencyKey: randomUUID(),
    })
    const personaJob = await runtime.patientPersona.processNext()
    if (personaJob?.status !== 'succeeded') throw new Error('合成患者人设生成失败')

    const nurseFixture = await createFollowupNurseAccountFixture(runtime, {
      adminCookie,
      adminPractitionerRoleId: adminContext.practitionerRoleId,
      departmentId: doctorOrganizationId,
      password,
      suffix: 'journey',
      trustedOrigin: origin,
    })

    setupComplete = true
    modelCalls = 0
    const server = app
    return {
      origin,
      password,
      patientRoot,
      runtime,
      doctorOrganizationId,
      followupNurse: {
        email: nurseFixture.email,
        password: nurseFixture.password,
        practitionerRoleId: nurseFixture.practitionerRoleId,
        cookie: nurseFixture.cookie,
      },
      syntheticCaseId,
      patientName: '张琴',
      patientBirthDate: '1970-01-01',
      getModelCalls: () => modelCalls,
      resetModelCalls: () => { modelCalls = 0 },
      async close() {
        try { await server.close() }
        finally { await rm(directory, { recursive: true, force: true }) }
      },
    }
  } catch (error) {
    try { await app?.close() }
    finally { await rm(directory, { recursive: true, force: true }) }
    throw error
  }
}

async function loginStaffPage(page: Page, origin: string, path: string, email: string, password: string) {
  await page.goto(`${origin}${path}`)
  await page.getByLabel('账户邮箱').fill(email)
  await page.getByLabel('账户密码').fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
}

async function assertTokenNotPersisted(page: Page, token: string) {
  expect(
    await page.evaluate(
      secret => JSON.stringify([window.history.state, sessionStorage, localStorage]).includes(secret),
      token,
    ),
  ).toBe(false)
}

/**
 * 第 1 段：诊前预问诊
 * 挂号员在 `/registration` 挂号并签发 `previsit` 一次性入口 ->
 * 患者移动端上下文（360×740）完成本人填写预设卡与静态病史（含“记不清”记为 `unknown`）->
 * 分诊护士登记生命体征入医生待诊队列。
 */
export async function step1PrevisitIntake(
  browser: Browser,
  server: LongitudinalJourneyServer,
): Promise<Step1PrevisitResult> {
  const registrarContext = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const patientContext = await browser.newContext({ viewport: { width: 360, height: 740 }, hasTouch: true })
  const pageErrors: string[] = []
  try {
    const registrarPage = await registrarContext.newPage()
    registrarPage.on('pageerror', error => pageErrors.push(`registrar: ${error.message}`))
    await loginStaffPage(registrarPage, server.origin, '/registration', 'registrar@demo.clinmesh.local', server.password)

    const queue = registrarPage.getByRole('region', { name: '患者选择', exact: true })
    await expect(queue.getByRole('button', { name: `选择病例 ${server.patientName}`, exact: true })).toBeVisible()
    await queue.getByRole('button', { name: `选择病例 ${server.patientName}`, exact: true }).click()

    const registrationResponsePromise = registrarPage.waitForResponse(
      response => response.request().method() === 'POST'
        && response.url().endsWith('/actions/start-outpatient-visit'),
    )
    await registrarPage.getByRole('button', { name: '确认挂号', exact: true }).click()
    const registrationResponse = await registrationResponsePromise
    expect(registrationResponse.status(), await registrationResponse.text()).toBe(200)
    const started = commandResponseSchema(startSyntheticCaseResultSchema).parse(await registrationResponse.json()).data

    await registrarPage.getByRole('button', { name: '签发诊前入口', exact: true }).click()
    const linkInput = registrarPage.getByLabel('一次性患者链接', { exact: true })
    await expect(linkInput).toBeVisible()
    const previsitUrl = await linkInput.inputValue()
    expect(previsitUrl.startsWith(`${server.origin}/p/previsit#`)).toBe(true)
    const previsitToken = previsitUrl.split('#')[1]!
    expect(previsitToken.length).toBeGreaterThanOrEqual(40)
    await assertTokenNotPersisted(registrarPage, previsitToken)

    const patientPage = await patientContext.newPage()
    patientPage.on('pageerror', error => pageErrors.push(`patient-previsit: ${error.message}`))
    const scripts = observeStaffScripts(server.origin)
    patientPage.on('request', scripts.observe)
    await patientPage.goto(previsitUrl)
    await patientPage.getByRole('button', { name: '本人填写', exact: true }).click()
    await expect(patientPage.locator('form')).toHaveCount(1)
    expect(new URL(patientPage.url()).hash).toBe('')
    await assertTokenNotPersisted(patientPage, previsitToken)
    expect(await patientPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    verifyPatientEntry(server.patientRoot, (await scripts.settled()).map(script => new URL(script).pathname))

    // 1) 主诉（文本）
    await patientPage.locator('input[type=text]').fill('发热伴咳嗽两天')
    await patientPage.getByRole('button', { name: '下一题', exact: true }).click()
    // 2) 起病时间（点“记不清”落盘为 unknown）
    await expect(patientPage.locator('input[type=datetime-local]')).toBeVisible()
    await patientPage.getByRole('button', { name: '记不清', exact: true }).click()
    // 3) 持续时间（单选）
    await patientPage.getByRole('button', { name: '几个小时', exact: true }).click()
    // 4) 严重程度（数字）
    await patientPage.locator('input[type=number]').fill('4')
    await patientPage.getByRole('button', { name: '下一题', exact: true }).click()
    // 5) 伴随症状（多选）
    await patientPage.getByLabel('咳嗽', { exact: true }).check()
    await patientPage.getByRole('button', { name: '下一题', exact: true }).click()
    // 6) 静态病史整屏勾选（家族史勾“记不清”落盘 unknown，既往史勾“住过院”，其余勾“以上都没有”）
    const fieldsets = patientPage.locator('fieldset')
    const fieldsetCount = await fieldsets.count()
    expect(fieldsetCount).toBeGreaterThanOrEqual(5)
    for (let index = 0; index < fieldsetCount; index += 1) {
      const group = fieldsets.nth(index)
      const legend = (await group.locator('legend').innerText()).trim()
      if (legend === '既往史') {
        await group.getByLabel('住过院', { exact: true }).check()
      } else if (legend === '家族史') {
        await group.getByLabel('记不清', { exact: true }).check()
      } else {
        await group.getByLabel('以上都没有', { exact: true }).check()
      }
    }
    await patientPage.getByRole('button', { name: '提交', exact: true }).click()
    await expect(patientPage.getByText('已收到', { exact: true })).toBeVisible()
    await expect(patientPage.locator('form')).toHaveCount(0)

    // 分诊护士经真实 HTTP 记录生命体征，将患者推进至门诊医生待诊队列
    const triageCookie = await signInRuntime(server.runtime, 'triage@demo.clinmesh.local', server.password, server.origin)
    const triaged = await server.runtime.app.request(
      `/api/his/v1/encounters/${encodeURIComponent(started.encounterId)}/actions/record-triage`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: triageCookie,
          'idempotency-key': randomUUID(),
          origin: server.origin,
          ...practitionerRoleHeader(triageCookie),
        },
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${started.encounterId}`]: '1',
            [`Task/${started.queueTaskId}`]: '1',
          },
          input: {
            acuityCode: 'level-3',
            bloodPressure: { diastolicMmHg: 86, systolicMmHg: 138 },
            chiefComplaint: '发热伴咳嗽两天',
            oxygenSaturationPct: 98,
            pulseBpm: 84,
            respirationBpm: 18,
            temperatureC: 37.9,
          },
        }),
      },
    )
    expect(triaged.status, await triaged.clone().text()).toBe(200)
    triageResponseSchema.parse(await triaged.json())
    expect(pageErrors).toEqual([])

    return {
      patientId: started.patientId,
      caseId: started.outpatientCaseId,
      encounterId: started.encounterId,
      registrationId: started.registrationId,
      queueTaskId: started.queueTaskId,
      patientName: server.patientName,
      birthDate: server.patientBirthDate,
    }
  } finally {
    await patientContext.close()
    await registrarContext.close()
  }
}

async function payLaboratoryChargeAsCashier(
  server: LongitudinalJourneyServer,
  caseId: string,
  laboratoryRequestId: string,
): Promise<void> {
  const cashierCookie = await signInRuntime(server.runtime, 'cashier@demo.clinmesh.local', server.password, server.origin)
  const cashierRole = practitionerRoleHeader(cashierCookie)
  const billResponse = await server.runtime.app.request(`/api/his/v1/billing/cases/${encodeURIComponent(caseId)}`, {
    headers: { cookie: cashierCookie, ...cashierRole },
  })
  expect(billResponse.status, await billResponse.clone().text()).toBe(200)
  const bill = billingCaseSchema.parse(await billResponse.json())
  const charge = bill.charges.find(item => item.requestId === laboratoryRequestId)
  if (!charge) throw new Error(`未找到检验申请 ${laboratoryRequestId} 对应的收费单`)

  const expectedVersions = { [`ChargeItem/${charge.chargeItemId}`]: String(charge.chargeVersion) }
  const previewResponse = await server.runtime.app.request('/api/his/v1/payments/actions/preview', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: cashierCookie,
      'idempotency-key': randomUUID(),
      origin: server.origin,
      ...cashierRole,
    },
    body: JSON.stringify({
      expectedVersions,
      input: { caseId, category: 'laboratory', chargeItemId: charge.chargeItemId, simulatorRule: 'success' },
    }),
  })
  expect(previewResponse.status, await previewResponse.clone().text()).toBe(200)
  const preview = paymentPreviewResponseSchema.parse(await previewResponse.json()).data

  const confirmResponse = await server.runtime.app.request(
    `/api/his/v1/payments/${encodeURIComponent(preview.previewId)}/actions/confirm`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cashierCookie,
        'idempotency-key': randomUUID(),
        origin: server.origin,
        ...cashierRole,
      },
      body: JSON.stringify({
        expectedVersions,
        input: { commitToken: preview.commitToken },
      }),
    },
  )
  expect(confirmResponse.status, await confirmResponse.clone().text()).toBe(200)
  expect(paymentResponseSchema.parse(await confirmResponse.json()).data.outcome).toBe('success')
}

/**
 * 第 2 段：接诊签批开单（含在途完诊）
 * 门诊医生登录 `/consultation` 接诊患者 -> 核验诊前已答与待补问（采信前不参与评分）->
 * 经 W3 单轨待签批变更签署病历、诊断、开立合成检验申请与用药结论 ->
 * 缴费放行 -> 检查仍在途时由医生本人完诊，同事务建立 `in-flight-encounter` 闭环，场景运行保持 `active`。
 */
export async function step2ConsultationSignAndInFlightComplete(
  doctorPage: Page,
  server: LongitudinalJourneyServer,
  step1: Step1PrevisitResult,
): Promise<Step2ConsultationResult> {
  await loginStaffPage(doctorPage, server.origin, '/consultation', 'doctor@demo.clinmesh.local', server.password)
  await expect(doctorPage.getByRole('heading', { name: '门诊诊疗', exact: true })).toBeVisible()

  await openQueue(doctorPage)
  await doctorPage.getByRole('tab', { name: '待诊', exact: true }).click()
  await doctorPage.getByRole('button', { name: `选择病例 ${step1.patientName}`, exact: true }).click()
  await doctorPage.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(doctorPage)
  await closeQueue(doctorPage)

  // 核验诊前小结与待补问可见
  const previsitRegion = doctorPage.getByRole('region', { name: '诊前小结', exact: true })
  await expect(previsitRegion).toBeVisible()
  await expect(previsitRegion).toContainText('诊前小结 · 待采信')
  await expect(previsitRegion).toContainText('本人填写')
  const previsitDetails = previsitRegion.locator('details').first()
  if ((await previsitDetails.getAttribute('open')) === null) {
    await previsitDetails.locator('summary').click()
  }
  await expect(previsitRegion).toContainText('发热伴咳嗽两天')
  await expect(previsitRegion).toContainText('住过院')
  await expect(previsitRegion).toContainText('待补问')

  // 核验临床事实总账：诊前“记不清”落盘为 unknown，且所有未采信诊前事实不参与评分/红线
  const ledgerResponse = await doctorPage.request.get(
    `${server.origin}/api/his/v1/outpatient/cases/${encodeURIComponent(step1.caseId)}/clinical-fact-ledger`,
  )
  expect(ledgerResponse.status(), await ledgerResponse.text()).toBe(200)
  const previsitFacts = clinicalFactLedgerSchema
    .parse(await ledgerResponse.json())
    .facts.filter(fact => fact.provenance.sourceSystemId === 'clinmesh-previsit-intake')
  expect(previsitFacts.length).toBeGreaterThan(0)
  expect(previsitFacts.every(fact => fact.eligibleForScoringAndRedLine === false)).toBe(true)
  expect(previsitFacts.find(fact => fact.itemCode.code === 'onset')?.presence).toBe('unknown')
  expect(previsitFacts.find(fact => fact.itemCode.code === 'family-similar')?.presence).toBe('unknown')
  expect(previsitFacts.find(fact => fact.itemCode.code === 'past-hospitalized')?.presence).toBe('present')

  // 1) W3 单轨签署门诊病历
  await signInitialOutpatientRecordInWorkspace(doctorPage, {
    chiefComplaint: '发热伴咳嗽两天。',
    historyOfPresentIllness: '患者诊前自述发热伴咳嗽两天，起病具体时间记不清，今来门诊进一步评估。',
    assessment: '发热待查，已开立白细胞计数，结果待回。',
    disposition: '门诊完善合成白细胞计数检查，结果回报后评估并告知患者。',
    followUp: '检验回报后复核并安排 72 小时免收回诊制定照护计划。',
  })

  // 2) W3 单轨添加并签署主诊断
  const catalogResponse = await doctorPage.request.get(`${server.origin}/api/his/v1/catalogs/clinical`)
  expect(catalogResponse.status(), await catalogResponse.text()).toBe(200)
  const catalog = clinicalCatalogSchema.parse(await catalogResponse.json())
  const primaryDiagnosis = catalog.diagnoses.find(item => item.code === 'R50.9') ?? catalog.diagnoses[0]!
  await openWorkspaceTab(doctorPage, '诊断')
  await doctorPage.getByRole('button', { name: '添加诊断', exact: true }).click()
  const diagnosisComposer = doctorPage.getByRole('dialog', { name: '选择诊断', exact: true })
  await diagnosisComposer.getByRole('button', { name: `选择 ${primaryDiagnosis.nameZh} ${primaryDiagnosis.code}`, exact: true }).click()
  await diagnosisComposer.getByLabel('诊断备注', { exact: true }).fill('合成主诊断，结合待回检验结果进一步随访。')
  await diagnosisComposer.getByRole('button', { name: '加入诊断', exact: true }).click()
  await diagnosisComposer.getByRole('button', { name: '完成选择', exact: true }).click()
  await expect(diagnosisComposer).toHaveCount(0)
  await signChangesetInWorkspace(doctorPage, { onlyGroupLabels: ['门诊诊断'] })

  // 3) W3 单轨开立合成检验申请
  await openWorkspaceTab(doctorPage, '检验检查')
  const laboratoryRequestId = await issueDoctorLaboratoryRequest(doctorPage, {
    query: '白细胞',
    name: '合成白细胞计数',
    code: '0100101A',
  })

  // 4) W3 单轨确认用药结论（无需用药）
  await openWorkspaceTab(doctorPage, '处方')
  await doctorPage.getByRole('button', { name: '无需用药', exact: true }).click()
  await signChangesetInWorkspace(doctorPage, { expectedGroups: 1 })

  // 5) 收费员独立上下文缴费放行（不覆盖医生浏览器会话）
  await payLaboratoryChargeAsCashier(server, step1.caseId, laboratoryRequestId)

  const beforeComplete = await readDoctorBillingCase(doctorPage, { origin: server.origin, caseId: step1.caseId })
  const labRequest = beforeComplete.laboratoryRequests?.requests.find(item => item.id === laboratoryRequestId)
  expect(labRequest).toMatchObject({ status: 'issued', billing: { status: 'paid', remainingFen: 0 } })
  expect(labRequest?.report).toBeUndefined()

  // 6) 刷新后在检查仍在途时由医生本人经真实 UI 完诊
  await doctorPage.reload()
  await expect(doctorPage.getByRole('region', { name: '当前患者' }).getByRole('heading', { name: step1.patientName, exact: true })).toBeVisible()
  const finishTrigger = doctorPage.getByRole('region', { name: '当前操作', exact: true }).getByRole('button', { name: /^完诊 \d+\/\d+$/ })
  await expect(finishTrigger).toBeEnabled()
  await finishTrigger.click()
  const completionAction = doctorPage.getByRole('region', { name: '完诊操作', exact: true })
  const confirmFinish = completionAction.getByRole('button', { name: '确认完诊', exact: true })
  await expect(confirmFinish).toHaveAttribute('data-agent-confirm', /.+/)
  const completeResponsePromise = doctorPage.waitForResponse(
    response => response.request().method() === 'POST'
      && response.url().endsWith(`/encounters/${step1.encounterId}/actions/complete`),
  )
  await confirmFinish.click()
  const completeResponse = await completeResponsePromise
  expect(completeResponse.status(), await completeResponse.text()).toBe(200)
  const completed = encounterCompletionResponseSchema.parse(await completeResponse.json())
  expect(completed.data.encounterId).toBe(step1.encounterId)

  // 核验同事务建立 in-flight-encounter 闭环，且场景运行保持未完成（active）
  const doctorRole = await currentRoleHeader(doctorPage, server.origin)
  const closuresResponse = await doctorPage.request.get(
    `${server.origin}/api/his/v1/longitudinal/closures?patientId=${encodeURIComponent(step1.patientId)}`,
    { headers: doctorRole },
  )
  expect(closuresResponse.status(), await closuresResponse.text()).toBe(200)
  const closure = closureListResponseSchema.parse(await closuresResponse.json()).closures.find(
    item => item.originEncounterId === step1.encounterId && item.kind === 'in-flight-encounter',
  )
  expect(closure).toBeDefined()
  expect(closure!.status).toBe('awaiting-report')
  expect(closure!.pendingRequestIds).toEqual([labRequest!.serviceRequestId])

  const scenarioResponse = await doctorPage.request.get(`${server.origin}/api/sim/v1/scenario-runs/current`)
  expect(scenarioResponse.status(), await scenarioResponse.text()).toBe(200)
  const scenario = scenarioStateSchema.parse(await scenarioResponse.json())
  expect(scenario.status).toBe('active')

  return {
    laboratoryRequestId,
    serviceRequestId: labRequest!.serviceRequestId,
    closureId: closure!.closureId,
    scenarioRunId: scenario.scenarioRunId,
  }
}

/**
 * 第 3 段：Business Clock 跨日快进 + 检查执行出报告
 * 管理员经 `scenario.advance-time` 将虚拟时间快进 1 天（仍位于 72 小时免收回诊窗口与 08:00–20:30 白天窗口内）->
 * 调度医技 outbox（accept -> start -> report）生成 `DiagnosticReport` v1 并推进闭环至 `pending-review`。
 * 同步验证：检查报告已回报但医生未放行前，患者结果接口不暴露任何数值与临床解读。
 */
export async function step3AdvanceClockAndDispatchReport(
  doctorPage: Page,
  server: LongitudinalJourneyServer,
  step1: Step1PrevisitResult,
  step2: Step2ConsultationResult,
): Promise<Step3ReportResult> {
  const adminCookie = await signInRuntime(server.runtime, 'admin@demo.clinmesh.local', server.password, server.origin)
  const adminRole = practitionerRoleHeader(adminCookie)

  const currentResponse = await server.runtime.app.request('/api/sim/v1/scenario-runs/current', {
    headers: { cookie: adminCookie, ...adminRole },
  })
  expect(currentResponse.status).toBe(200)
  const currentScenario = scenarioStateSchema.parse(await currentResponse.json())
  const nextDayIso = new Date(Date.parse(currentScenario.virtualTime) + 24 * 3600_000).toISOString()
  // 将目标时间格式化为东八区（+08:00）次日 09:00，保证落于 08:00–20:30 窗口且距完诊 24h <= 72h
  const nextShanghaiDate = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(nextDayIso))
  const targetVirtualTime = `${nextShanghaiDate}T09:00:00+08:00`

  const advanceResponse = await server.runtime.app.request(
    `/api/sim/v1/scenario-runs/${encodeURIComponent(step2.scenarioRunId)}/actions/advance-time`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': randomUUID(),
        origin: server.origin,
        ...adminRole,
      },
      body: JSON.stringify({
        input: {
          expectedVirtualTime: currentScenario.virtualTime,
          targetVirtualTime,
        },
      }),
    },
  )
  expect(advanceResponse.status, await advanceResponse.clone().text()).toBe(200)

  for (const kind of ['laboratory.accept-request', 'laboratory.start-request', 'laboratory.report-request']) {
    const dispatched = await server.runtime.dispatcher.dispatchOnce({ kinds: [kind] })
    expect(dispatched?.status, kind).toBe('completed')
  }

  const afterReport = await readDoctorBillingCase(doctorPage, { origin: server.origin, caseId: step1.caseId })
  const labRequest = afterReport.laboratoryRequests?.requests.find(item => item.id === step2.laboratoryRequestId)
  expect(labRequest?.status, labRequest?.generationError?.code).toBe('reported')
  const report = labRequest!.report!
  expect(report).toMatchObject({
    diagnosticReportId: expect.stringMatching(/\S/),
    diagnosticReportVersion: '1',
  })

  const doctorRole = await currentRoleHeader(doctorPage, server.origin)
  const closureDetailResponse = await doctorPage.request.get(
    `${server.origin}/api/his/v1/longitudinal/closures/${encodeURIComponent(step2.closureId)}`,
    { headers: doctorRole },
  )
  expect(closureDetailResponse.status(), await closureDetailResponse.text()).toBe(200)
  const closureDetail = closureReadResponseSchema.parse(await closureDetailResponse.json()).closure
  expect(closureDetail.status).toBe('pending-review')
  expect(closureDetail.reviewTasks).toContainEqual(
    expect.objectContaining({
      reportId: report.diagnosticReportId,
      reportVersion: 1,
    }),
  )

  // 安全不变量：报告已回报但医生尚未签批放行前，患者结果接口仅可见进度状态，不暴露数值（11.2）或任何解读
  const preReleaseEntryResponse = await doctorPage.request.post(
    `${server.origin}/api/his/v1/identity/patient-channel/entries`,
    {
      headers: { origin: server.origin, 'idempotency-key': randomUUID(), ...doctorRole },
      data: { input: { scopeKind: 'result', scopeId: `closure/${step2.closureId}` } },
    },
  )
  expect(preReleaseEntryResponse.status(), await preReleaseEntryResponse.text()).toBe(200)
  const preReleaseEntry = issueEntryResponseSchema.parse(await preReleaseEntryResponse.json())
  const preReleaseExchange = await server.runtime.app.request('/api/patient-channel/exchange', {
    method: 'POST',
    headers: { origin: server.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ entryToken: preReleaseEntry.entryToken, birthDate: step1.birthDate }),
  })
  expect(preReleaseExchange.status).toBe(200)
  const patientCookie = preReleaseExchange.headers.get('set-cookie')!.split(';')[0]!
  const patientPageId = preReleaseExchange.headers.get('x-patient-page')!
  const preReleaseResultsResponse = await server.runtime.app.request('/api/patient-channel/results', {
    headers: { cookie: patientCookie, 'x-patient-page': patientPageId },
  })
  expect(preReleaseResultsResponse.status).toBe(200)
  const preReleaseRaw = await preReleaseResultsResponse.text()
  const preReleaseResults = patientResultsSchema.parse(JSON.parse(preReleaseRaw))
  expect(preReleaseResults.releases).toEqual([])
  expect(preReleaseResults.progress).toEqual([{ title: '合成白细胞计数', state: 'received' }])
  expect(preReleaseRaw).not.toContain('11.2')

  return {
    reportId: report.diagnosticReportId,
    reportVersion: report.diagnosticReportVersion,
    advancedVirtualTime: targetVirtualTime,
  }
}

/**
 * 第 4 段：结果复核放行患者并确认
 * 医生经顶栏 `本人事项` 打开 `ClosureReviewDialog` 核对报告 v1 ->
 * 在 `闭环签批` 填写结果说明与下一步、勾选 `需要随访`、保存预演并由本人签批放行 ->
 * 签发 `/p/results#<token>` -> 患者移动端（360×740）核对出生日期、查看已放行说明并点击 `确认已知晓本次说明`。
 */
export async function step4ClosureReviewReleaseAndPatientConfirm(
  browser: Browser,
  doctorPage: Page,
  server: LongitudinalJourneyServer,
  step1: Step1PrevisitResult,
  step2: Step2ConsultationResult,
  step3: Step3ReportResult,
): Promise<Step4ReleaseResult> {
  await doctorPage.reload()
  const bell = doctorPage.getByRole('button', { name: '本人事项 1', exact: true })
  await expect(bell).toBeVisible()
  await bell.click()
  await doctorPage.getByRole('dialog', { name: '本人事项' }).getByRole('button', { name: /报告复核/ }).click()

  const reviewDialog = doctorPage.getByRole('dialog', { name: /报告复核/ })
  await expect(reviewDialog).toContainText(`${step3.reportId} · v${step3.reportVersion}`)
  await expect(reviewDialog).toContainText('11.2')
  const confirmReviewButton = reviewDialog.getByRole('button', { name: '确认本人已核对', exact: true })
  await expect(confirmReviewButton).toHaveAttribute('data-agent-confirm', '')
  const reviewResponsePromise = doctorPage.waitForResponse(
    response => response.request().method() === 'POST' && response.url().endsWith('/actions/review'),
  )
  await confirmReviewButton.click()
  const reviewResponse = await reviewResponsePromise
  expect(reviewResponse.status(), await reviewResponse.text()).toBe(200)
  const reviewed = reviewResponseSchema.parse(await reviewResponse.json()).data
  expect(reviewed).toMatchObject({
    closureId: step2.closureId,
    reportId: step3.reportId,
    reportVersion: Number(step3.reportVersion),
  })
  await expect(bell).toHaveCount(0)

  // 打开闭环签批（若存在多条闭环则选中本次闭环），保存 -> 预演 -> 本人签批放行
  const explanation = '合成白细胞计数偏高（11.2），需要回诊复查并制定长期照护计划。'
  const nextStep = '请于 72 小时内免收回诊，由接诊医生评估并签批随访计划。'
  const approvalTrigger = doctorPage.getByRole('button', { name: /^闭环签批 \d+$/ })
  await expect(approvalTrigger).toBeVisible()
  await approvalTrigger.click()
  const approvalDialog = doctorPage.getByRole('dialog', { name: '闭环签批' })
  const targetClosureButton = approvalDialog.getByRole('button', {
    name: `闭环签批 · ${step1.patientId} · ${step2.closureId}`,
    exact: true,
  })
  if (await targetClosureButton.isVisible()) {
    await targetClosureButton.click()
  }
  await expect(approvalDialog).toContainText(step2.closureId)
  await expect(approvalDialog).toContainText(step3.reportId)
  await approvalDialog.getByLabel('结果说明', { exact: true }).fill(explanation)
  await approvalDialog.getByLabel('下一步', { exact: true }).fill(nextStep)
  // 勾选“需要随访”，使患者确认知晓后闭环停留在 action-scheduled 以便发起 72 小时免收回诊
  await approvalDialog.getByRole('checkbox', { name: '需要随访', exact: true }).click()
  await approvalDialog.getByRole('button', { name: '保存动作组', exact: true }).click()
  const previewButton = approvalDialog.getByRole('button', { name: '预演动作组', exact: true })
  await expect(previewButton).toBeEnabled()
  await previewButton.click()

  const applyButton = approvalDialog.getByRole('button', { name: '本人签批', exact: true })
  await expect(applyButton).toBeEnabled()
  await expect(applyButton).toHaveAttribute('data-agent-confirm', '')
  const applyResponsePromise = doctorPage.waitForResponse(
    response => response.request().method() === 'POST'
      && response.url().endsWith(`/longitudinal/closures/${step2.closureId}/actions/apply`),
  )
  await applyButton.click()
  const applyResponse = await applyResponsePromise
  expect(applyResponse.status(), await applyResponse.text()).toBe(200)
  await expect(approvalDialog).toContainText('等待告知')

  // 签发患者结果入口
  const issueButton = approvalDialog.getByRole('button', { name: '签发患者结果入口', exact: true })
  await expect(issueButton).toHaveAttribute('data-agent-confirm', /.+/)
  await issueButton.click()
  const resultLink = await approvalDialog.getByLabel('一次性患者链接', { exact: true }).inputValue()
  expect(resultLink.startsWith(`${server.origin}/p/results#`)).toBe(true)
  const resultToken = resultLink.split('#')[1]!
  expect(resultToken.length).toBeGreaterThanOrEqual(40)
  await assertTokenNotPersisted(doctorPage, resultToken)

  // 患者移动端上下文（360×740）核对出生日期并确认知晓
  const patientContext = await browser.newContext({ viewport: { width: 360, height: 740 }, hasTouch: true })
  const patientErrors: string[] = []
  try {
    const patientPage = await patientContext.newPage()
    patientPage.on('pageerror', error => patientErrors.push(error.message))
    await patientPage.goto(resultLink)
    expect(new URL(patientPage.url()).hash).toBe('')
    await assertTokenNotPersisted(patientPage, resultToken)
    expect(await patientPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

    // 先验证错误出生日期不能查看结果
    await patientPage.getByLabel('出生日期', { exact: true }).fill('1985-05-05')
    await patientPage.getByRole('button', { name: '核对并查看', exact: true }).click()
    await expect(patientPage.getByRole('status')).toContainText('核对未通过')
    await expect(patientPage.getByRole('article')).toHaveCount(0)

    // 正确出生日期核对通过
    await patientPage.getByLabel('出生日期', { exact: true }).fill(step1.birthDate)
    await patientPage.getByRole('button', { name: '核对并查看', exact: true }).click()
    const card = patientPage.getByRole('article').filter({ hasText: explanation })
    await expect(card).toContainText('第 1 版')
    await expect(card).toContainText(nextStep)
    await card.getByRole('button', { name: '确认已知晓本次说明' }).click()
    await expect(card).toContainText('已确认知晓本次说明')
    await assertTokenNotPersisted(patientPage, resultToken)
    expect(patientErrors).toEqual([])
  } finally {
    await patientContext.close()
  }

  // 核验闭环状态已回写 patient-confirmed 且停留在 action-scheduled
  const doctorRole = await currentRoleHeader(doctorPage, server.origin)
  const closureAfterConfirm = closureReadResponseSchema.parse(
    await (await doctorPage.request.get(
      `${server.origin}/api/his/v1/longitudinal/closures/${encodeURIComponent(step2.closureId)}`,
      { headers: doctorRole },
    )).json(),
  ).closure
  expect(closureAfterConfirm.contact).toBe('patient-confirmed')
  expect(closureAfterConfirm.status).toBe('action-scheduled')

  await doctorPage.keyboard.press('Escape')
  await expect(approvalDialog).toHaveCount(0)

  return {
    closureId: step2.closureId,
    reportId: step3.reportId,
    reportVersion: step3.reportVersion,
    explanation,
    nextStep,
  }
}

/**
 * 第 5 段：照护计划签批
 * 医生从已完诊病例打开 `检查结果闭环` -> 点击 `72 小时免收回诊` 建立在诊复诊病例 ->
 * 在复诊在诊上下文打开 `CarePlanPanel`，采用 `coronary-cad` 专病包、填写个体目标并指定随访护士与科室单元池 ->
 * 保存预演并由本人签批生效 `CarePlan` v1。
 */
export async function step5ReturnVisitAndCarePlanSign(
  doctorPage: Page,
  server: LongitudinalJourneyServer,
  step1: Step1PrevisitResult,
): Promise<Step5CarePlanResult> {
  await doctorPage.reload()
  await openQueue(doctorPage)
  await doctorPage.getByRole('tab', { name: '完诊', exact: true }).click()
  await doctorPage.getByRole('button', { name: `查看病例 ${step1.patientName}`, exact: true }).click()
  await closeQueue(doctorPage)

  await doctorPage.getByRole('button', { name: '检查结果闭环', exact: true }).click()
  const closureDialog = doctorPage.getByRole('dialog', { name: '检查结果闭环', exact: true })
  const returnVisitButton = closureDialog.getByRole('button', { name: '72 小时免收回诊', exact: true })
  await expect(returnVisitButton).toBeVisible()
  const returnVisitResponsePromise = doctorPage.waitForResponse(
    response => response.request().method() === 'POST'
      && response.url().endsWith('/longitudinal/closures/return-visit'),
  )
  await returnVisitButton.click()
  const returnVisitResponse = await returnVisitResponsePromise
  expect(returnVisitResponse.status(), await returnVisitResponse.text()).toBe(200)
  const returnVisit = commandResponseSchema(returnVisitDataSchema).parse(await returnVisitResponse.json()).data
  expect(returnVisit.paymentPolicy).toBe('waived')
  expect(returnVisit.originEncounterId).toBe(step1.encounterId)
  await expect(closureDialog).toContainText('已建回诊病例，请在接诊队列查看。')
  await doctorPage.keyboard.press('Escape')
  await expect(closureDialog).toHaveCount(0)

  // 切回在诊队列选中回诊病例
  await openQueue(doctorPage)
  await doctorPage.getByRole('tab', { name: '在诊', exact: true }).click()
  await doctorPage.getByRole('button', { name: `选择病例 ${step1.patientName}`, exact: true }).click()
  await closeQueue(doctorPage)

  const currentPatient = doctorPage.getByRole('region', { name: '当前患者', exact: true })
  await expect(currentPatient.getByRole('heading', { name: step1.patientName, exact: true })).toBeVisible()
  await currentPatient.locator('summary').filter({ hasText: /^更多$/ }).click()
  await currentPatient.getByRole('button', { name: '照护计划', exact: true }).click()

  const planDialog = doctorPage.getByRole('dialog', { name: '照护计划', exact: true })
  const cadGroup = planDialog.getByRole('group', { name: /冠心病出院与门诊二级预防/ })
  await expect(cadGroup).toBeVisible()

  // 未采用时先由医生本人点击确认采用
  const adoptButton = cadGroup.getByRole('button', { name: '确认采用', exact: true })
  if (await adoptButton.isVisible()) {
    await expect(adoptButton).toHaveAttribute('data-agent-confirm', /.+/)
    await adoptButton.click()
  }
  const addPlanButton = cadGroup.getByRole('button', { name: '加入计划', exact: true })
  await expect(addPlanButton).toBeVisible()
  await addPlanButton.click()
  await expect(addPlanButton).toBeDisabled()

  const goals = [
    '规律监测血压与血脂，按期完成门诊随访',
    '检验复查白细胞恢复正常并核对二级预防用药依从性',
  ]
  await planDialog.getByLabel('个体目标（每行一项）').fill(goals.join('\n'))
  await planDialog.getByLabel('随访护士岗位编号').fill(server.followupNurse.practitionerRoleId)
  const unitPoolButton = planDialog.getByRole('button', { name: '加入科室单元池', exact: true })
  await unitPoolButton.click()
  await expect(planDialog.getByRole('button', { name: '已加入科室单元池', exact: true })).toHaveAttribute('aria-pressed', 'true')

  await planDialog.getByRole('button', { name: '保存并预演', exact: true }).click()
  await expect(planDialog.getByText('预演通过 · 1 份计划将同时生效')).toBeVisible()

  const signPlanButton = planDialog.getByRole('button', { name: '本人签批照护计划', exact: true })
  await expect(signPlanButton).toHaveAttribute('data-agent-responsibility', '')
  await expect(signPlanButton).toHaveAttribute('data-agent-confirm', /.+/)
  const signPlanResponsePromise = doctorPage.waitForResponse(
    response => response.request().method() === 'POST'
      && response.url().endsWith('/clinical-changesets/actions/sign'),
  )
  await signPlanButton.click()
  const signPlanResponse = await signPlanResponsePromise
  expect(signPlanResponse.status(), await signPlanResponse.text()).toBe(200)
  const receipt = signClinicalChangesetResponseSchema.parse(await signPlanResponse.json())
  expect(receipt.data.outcome).toBe('committed')
  const planId = receipt.effects.find(effect => effect.reference.startsWith('CarePlan/'))!.reference.split('/')[1]!
  await expect(planDialog.getByText('计划已生效', { exact: true })).toBeVisible()

  // 核验医生与指派随访护士均可按真实权限读取生效 CarePlan v1，且 FHIR 投影一致
  const doctorRole = await currentRoleHeader(doctorPage, server.origin)
  const doctorPlanResponse = await doctorPage.request.get(
    `${server.origin}/api/his/v1/longitudinal/care-plans/${encodeURIComponent(planId)}`,
    { headers: doctorRole },
  )
  expect(doctorPlanResponse.status(), await doctorPlanResponse.text()).toBe(200)
  const doctorPlan = planReadOutput.parse(await doctorPlanResponse.json()).plan
  expect(doctorPlan).toMatchObject({
    planId,
    patientId: step1.patientId,
    originEncounterId: returnVisit.encounterId,
    packId: 'coronary-cad',
    status: 'active',
    version: 1,
    goals,
    nurseRoleId: server.followupNurse.practitionerRoleId,
    unitPool: true,
  })

  const nursePlanResponse = await server.runtime.app.request(
    `/api/his/v1/longitudinal/care-plans/${encodeURIComponent(planId)}`,
    {
      headers: {
        cookie: server.followupNurse.cookie,
        'x-clinmesh-practitioner-role': server.followupNurse.practitionerRoleId,
      },
    },
  )
  expect(nursePlanResponse.status, await nursePlanResponse.clone().text()).toBe(200)
  expect(planReadOutput.parse(await nursePlanResponse.json()).plan.planId).toBe(planId)

  const fhirCarePlanResponse = await doctorPage.request.get(
    `${server.origin}/fhir/R5/CarePlan/${encodeURIComponent(planId)}`,
    { headers: doctorRole },
  )
  expect(fhirCarePlanResponse.status(), await fhirCarePlanResponse.text()).toBe(200)
  expect(fhirResourceSchema.parse(await fhirCarePlanResponse.json())).toMatchObject({
    resourceType: 'CarePlan',
    id: planId,
    status: 'active',
    intent: 'plan',
    subject: { reference: `Patient/${step1.patientId}` },
  })

  await doctorPage.keyboard.press('Escape')
  await expect(planDialog).toHaveCount(0)

  return {
    returnCaseId: returnVisit.caseId,
    returnEncounterId: returnVisit.encounterId,
    planId,
    packId: 'coronary-cad',
    nurseRoleId: server.followupNurse.practitionerRoleId,
    goals,
  }
}

function formatShanghaiDate(isoOrMs: string | number): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(isoOrMs))
}

/**
 * 第 6 段：随访到期生成工作项
 * 管理员登录 `/scenario-data` 经真实 UI（`scenario.advance-time`）快进 Business Clock 跨过首个随访时点 T+7（落于 08:00–20:30 窗口内）->
 * 断言 `DueWorkScheduler` 生成 `pending-contact` 随访工作项且未交付入口前无回复截止 ->
 * 再次快进 30 分钟触发重复扫描，断言幂等不重复生成工作项。
 */
export async function step6AdvanceClockAndGenerateDueWorkItem(
  browser: Browser,
  server: LongitudinalJourneyServer,
  step1: Step1PrevisitResult,
  step5: Step5CarePlanResult,
): Promise<Step6DueWorkResult> {
  const adminContext = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const adminErrors: string[] = []
  try {
    const adminPage = await adminContext.newPage()
    adminPage.on('pageerror', error => adminErrors.push(error.message))
    await loginStaffPage(adminPage, server.origin, '/scenario-data', 'admin@demo.clinmesh.local', server.password)
    const clockForm = adminPage.getByRole('form', { name: '场景虚拟时间', exact: true })
    await expect(clockForm).toBeVisible()

    const authContextResponse = await adminPage.request.get(`${server.origin}/api/auth/context`)
    expect(authContextResponse.status(), await authContextResponse.text()).toBe(200)
    const adminActor = sessionContextSchema.parse(await authContextResponse.json()).actor

    const currentScenarioResponse = await adminPage.request.get(`${server.origin}/api/sim/v1/scenario-runs/current`)
    expect(currentScenarioResponse.status(), await currentScenarioResponse.text()).toBe(200)
    const currentScenario = scenarioStateSchema.parse(await currentScenarioResponse.json())

    const clockScope = {
      workspaceId: adminActor.workspaceId,
      epoch: adminActor.epoch,
      scenarioRunId: currentScenario.scenarioRunId,
    }

    // 推进至 8 天后 10:00（北京时间），跨越冠心病方案首个随访时点 t-plus-7（offsetDays: 7），且严格落在 08:00–20:30 窗口内、未越过 t-plus-14
    const targetDate = formatShanghaiDate(Date.parse(currentScenario.virtualTime) + 8 * 86_400_000)
    const targetInputValue = `${targetDate} 10:00`
    const targetVirtualTime = `${targetDate}T10:00:00+08:00`

    await clockForm.getByLabel('推进到（北京时间）', { exact: true }).fill(targetInputValue)
    const firstAdvancePromise = adminPage.waitForResponse(
      response => response.request().method() === 'POST'
        && response.url().endsWith(`/scenario-runs/${currentScenario.scenarioRunId}/actions/advance-time`),
    )
    await clockForm.getByRole('button', { name: '推进虚拟时间', exact: true }).click()
    const firstAdvanceResponse = await firstAdvancePromise
    expect(firstAdvanceResponse.status(), await firstAdvanceResponse.text()).toBe(200)
    await expect(clockForm.getByRole('status')).toContainText('已推进')

    await server.runtime.workflow.businessClock.waitForDueWork(clockScope)

    const nurseHeaders = {
      cookie: server.followupNurse.cookie,
      'x-clinmesh-practitioner-role': server.followupNurse.practitionerRoleId,
    }
    const listAfterFirst = await server.runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${encodeURIComponent(step1.patientId)}`,
      { headers: nurseHeaders },
    )
    expect(listAfterFirst.status, await listAfterFirst.clone().text()).toBe(200)
    const firstWorkItems = workItemListOutput.parse(await listAfterFirst.json()).workItems
    expect(firstWorkItems).toHaveLength(1)
    const dueItem = firstWorkItems[0]!
    expect(dueItem).toMatchObject({
      patientId: step1.patientId,
      carePlanId: step5.planId,
      timepointId: 't-plus-7',
      status: 'pending-contact',
      tier: 'routine',
      deliveredAt: null,
      replyDeadlineAt: null,
    })
    expect(dueItem.followupCard.generationMode).toBe('deterministic-structured-card')
    expect(dueItem.followupCard.collectionItems.length).toBeGreaterThan(0)

    // 重复推进 30 分钟（10:30，仍位于 08:00–20:30 窗口且未跨越 t-plus-14）验证 DueWorkScheduler 幂等不重复生成
    await clockForm.getByRole('button', { name: '+30 分钟', exact: true }).click()
    const secondAdvancePromise = adminPage.waitForResponse(
      response => response.request().method() === 'POST'
        && response.url().endsWith(`/scenario-runs/${currentScenario.scenarioRunId}/actions/advance-time`),
    )
    await clockForm.getByRole('button', { name: '推进虚拟时间', exact: true }).click()
    const secondAdvanceResponse = await secondAdvancePromise
    expect(secondAdvanceResponse.status(), await secondAdvanceResponse.text()).toBe(200)

    await server.runtime.workflow.businessClock.waitForDueWork(clockScope)

    const listAfterSecond = await server.runtime.app.request(
      `/api/his/v1/longitudinal/work-items?patientId=${encodeURIComponent(step1.patientId)}`,
      { headers: nurseHeaders },
    )
    expect(listAfterSecond.status, await listAfterSecond.clone().text()).toBe(200)
    const secondWorkItems = workItemListOutput.parse(await listAfterSecond.json()).workItems
    expect(secondWorkItems).toHaveLength(1)
    expect(secondWorkItems[0]).toMatchObject({
      workItemId: dueItem.workItemId,
      status: 'pending-contact',
      deliveredAt: null,
      replyDeadlineAt: null,
    })
    expect(adminErrors).toEqual([])

    return {
      workItemId: dueItem.workItemId,
      advancedVirtualTime: targetVirtualTime,
      revision: dueItem.revision,
    }
  } finally {
    await adminContext.close()
  }
}

/**
 * 第 7 段：护士交付随访入口与患者 H5 回复
 * 随访护士以合成账号登录 `/care-operations`，在 `待联系` 队列认领工作项、签发 `/p/followup#<token>`、
 * 登记人工通知与入口交付（启动回复窗）-> 患者移动端上下文（360×740）核对出生日期、确认 AI 身份并同意、
 * 提交结构化随访卡回复；断言令牌立即从地址栏擦除且不落本地存储。
 */
export async function step7NurseDeliverEntryAndPatientReply(
  browser: Browser,
  nursePage: Page,
  server: LongitudinalJourneyServer,
  step1: Step1PrevisitResult,
  step5: Step5CarePlanResult,
  step6: Step6DueWorkResult,
): Promise<Step7FollowupDeliveryAndPatientReplyResult> {
  await loginStaffPage(
    nursePage,
    server.origin,
    '/care-operations',
    server.followupNurse.email,
    server.followupNurse.password,
  )
  await expect(nursePage).toHaveURL(`${server.origin}/care-operations`)
  await expect(nursePage.getByRole('heading', { level: 1, name: '随访运营台' })).toBeVisible()

  const queue = nursePage.getByRole('region', { name: '随访队列', exact: true })
  await expect(queue.getByText('待联系（未交付入口）', { exact: true })).toBeVisible()
  const patientQueueButton = queue.getByRole('button', { name: new RegExp(step1.patientName) })
  await expect(patientQueueButton).toBeVisible()
  await patientQueueButton.click()

  const detail = nursePage.getByRole('region', { name: '工作项详情与处置', exact: true })
  await expect(detail.getByText(step5.goals[0]!)).toBeVisible()
  await expect(detail.getByText('待联系', { exact: true })).toBeVisible()
  await expect(detail.getByText('入口交付时间', { exact: true })).toHaveCount(0)
  await expect(nursePage.getByRole('status', { name: '当日已处理量', exact: true })).toHaveCount(0)

  // 1) 随访护士本人认领工作项
  const claimButton = detail.getByRole('button', { name: '认领工作项', exact: true })
  await expect(claimButton).toHaveAttribute('data-agent-confirm', '')
  const claimResponsePromise = nursePage.waitForResponse(
    response => response.request().method() === 'POST'
      && response.url().endsWith(`/longitudinal/work-items/${step6.workItemId}/claim`),
  )
  await claimButton.click()
  const claimResponse = await claimResponsePromise
  expect(claimResponse.status(), await claimResponse.text()).toBe(200)
  const claimed = workItemMutationOutput.parse(await claimResponse.json()).data.workItem
  expect(claimed).toMatchObject({
    workItemId: step6.workItemId,
    claimedByRoleId: server.followupNurse.practitionerRoleId,
    status: 'pending-contact',
    deliveredAt: null,
    replyDeadlineAt: null,
  })

  // 2) 签发一次性随访入口 /p/followup#<token>（仅内存展示，绝不写入地址栏或本地存储）
  const entrySlot = detail.locator('[data-slot="care-operations-patient-entry"]')
  const issueButton = entrySlot.getByRole('button', { name: '签发患者随访入口', exact: true })
  await expect(issueButton).toHaveAttribute('data-agent-confirm', '')
  const issueResponsePromise = nursePage.waitForResponse(
    response => response.request().method() === 'POST'
      && response.url().endsWith('/api/his/v1/identity/patient-channel/entries'),
  )
  await issueButton.click()
  const issueResponse = await issueResponsePromise
  expect(issueResponse.status(), await issueResponse.text()).toBe(200)

  const linkInput = entrySlot.getByLabel('一次性随访链接', { exact: true })
  await expect(linkInput).toBeVisible()
  await expect(entrySlot.getByRole('img', { name: '患者随访入口二维码' })).toBeVisible()
  const followupLink = await linkInput.inputValue()
  const escapedOrigin = server.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  expect(followupLink).toMatch(new RegExp(`^${escapedOrigin}/p/followup#[A-Za-z0-9_-]{43}$`))
  const entryToken = followupLink.slice(followupLink.indexOf('#') + 1)
  expect(nursePage.url()).not.toContain(entryToken)
  await assertTokenNotPersisted(nursePage, entryToken)

  // 3) 登记人工通知与入口交付 -> 启动回复窗（写入 deliveredAt 与 replyDeadlineAt）
  const deliveryBasis = '电话核实患者本人并人工告知第 7 天随访入口'
  await detail.getByRole('combobox', { name: '联系结果' }).click()
  await nursePage.getByRole('option', { name: '已交付随访入口', exact: true }).click()
  await detail.getByLabel('交付依据', { exact: true }).fill(deliveryBasis)
  const recordContactButton = detail.getByRole('button', { name: '登记联系记录', exact: true })
  await expect(recordContactButton).toHaveAttribute('data-agent-confirm', '')
  const deliverResponsePromise = nursePage.waitForResponse(
    response => response.request().method() === 'POST'
      && response.url().endsWith(`/longitudinal/work-items/${step6.workItemId}/record-contact`),
  )
  await recordContactButton.click()
  const deliverResponse = await deliverResponsePromise
  expect(deliverResponse.status(), await deliverResponse.text()).toBe(200)
  const delivered = workItemMutationOutput.parse(await deliverResponse.json()).data.workItem
  expect(delivered.status).toBe('awaiting-patient')
  expect(delivered.deliveredAt).toMatch(/\S/)
  expect(delivered.replyDeadlineAt).toMatch(/\S/)
  expect(Date.parse(delivered.replyDeadlineAt!)).toBeGreaterThan(Date.parse(delivered.deliveredAt!))

  const timeline = nursePage.getByRole('complementary', { name: '回复与流转记录', exact: true })
  await expect(timeline.getByText(deliveryBasis).first()).toBeVisible()
  await expect(timeline.getByText('已交付', { exact: true })).toBeVisible()
  await expect(detail.getByText('等待患者回复', { exact: true })).toBeVisible()

  // 4) 患者移动端上下文（360×740）核对出生日期 -> 确认 AI 身份并同意 -> 提交结构化随访卡回复
  const patientContext = await browser.newContext({
    viewport: { width: 360, height: 740 },
    hasTouch: true,
    isMobile: true,
  })
  const patientErrors: string[] = []
  try {
    const patientPage = await patientContext.newPage()
    patientPage.on('pageerror', error => patientErrors.push(error.message))
    await patientPage.goto(followupLink)
    await expect(patientPage.getByLabel('出生日期', { exact: true })).toBeVisible()

    // 令牌立即从地址栏擦除且不落本地存储
    expect(patientPage.url()).toBe(`${server.origin}/p/followup`)
    expect(new URL(patientPage.url()).hash).toBe('')
    await assertTokenNotPersisted(patientPage, entryToken)
    expect(await patientPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

    await patientPage.getByLabel('出生日期', { exact: true }).fill(step1.birthDate)
    await patientPage.getByRole('button', { name: '核对并查看', exact: true }).click()

    // 未同意前展示 AI 随访助手身份，不展示随访提交按钮
    await expect(patientPage.getByRole('heading', { name: 'ClinMesh AI 随访助手' })).toBeVisible()
    await expect(patientPage.getByRole('button', { name: '提交随访回复', exact: true })).toHaveCount(0)

    await patientPage.getByRole('button', { name: '同意并开始随访', exact: true }).click()
    await expect(patientPage.getByText(step5.goals[0]!)).toBeVisible()
    await expect(patientPage.getByRole('button', { name: '提交随访回复', exact: true })).toBeVisible()

    const questionGroups = patientPage.locator('fieldset.question')
    const questionCount = await questionGroups.count()
    expect(questionCount).toBeGreaterThan(0)
    for (let index = 0; index < questionCount; index += 1) {
      const group = questionGroups.nth(index)
      if (index === questionCount - 1) {
        await group.getByRole('button', { name: '记不清', exact: true }).click()
      } else if ((await group.getByRole('button', { name: '没有停药或减量想法', exact: true }).count()) > 0) {
        await group.getByRole('button', { name: '没有停药或减量想法', exact: true }).click()
      } else if ((await group.getByRole('button', { name: '没有', exact: true }).count()) > 0) {
        await group.getByRole('button', { name: '没有', exact: true }).click()
      } else {
        await group.getByRole('button', { name: '按医嘱规律服药', exact: true }).click()
      }
    }

    const replyResponsePromise = patientPage.waitForResponse(
      response => response.request().method() === 'POST'
        && response.url().endsWith('/api/patient-channel/followup/reply'),
    )
    await patientPage.getByRole('button', { name: '提交随访回复', exact: true }).click()
    const replyResponse = await replyResponsePromise
    expect(replyResponse.status(), await replyResponse.text()).toBe(200)
    await expect(patientPage.getByText('本期随访回复已记录')).toBeVisible()
    expect(await patientPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await assertTokenNotPersisted(patientPage, entryToken)
    expect(patientErrors).toEqual([])
  } finally {
    await patientContext.close()
  }

  return {
    workItemId: step6.workItemId,
    entryToken,
    deliveredAt: delivered.deliveredAt!,
    replyDeadlineAt: delivered.replyDeadlineAt!,
  }
}

/**
 * 第 8 段：护士运营台查看原始回复、核验待采信事实与本人处置结案
 * 随访护士在 `/care-operations` 查看患者原始回复，验证对应待采信事实已登记且未采信前不参与评分，
 * 由本人点击 `处置结案`，验证当日已处理量 +1 且内存一次性入口自动清空。
 */
export async function step8NurseInspectReplyVerifyFactsAndResolve(
  nursePage: Page,
  doctorPage: Page,
  server: LongitudinalJourneyServer,
  step1: Step1PrevisitResult,
  step5: Step5CarePlanResult,
  step7: Step7FollowupDeliveryAndPatientReplyResult,
): Promise<Step8NurseReviewAndResolveResult> {
  const detail = nursePage.getByRole('region', { name: '工作项详情与处置', exact: true })
  const timeline = nursePage.getByRole('complementary', { name: '回复与流转记录', exact: true })
  const repliesSlot = timeline.locator('[data-slot="care-operations-patient-replies"]')
  const outreachSlot = timeline.locator('[data-slot="care-operations-outreach-records"]')

  await expect(repliesSlot.getByText('患者随访回复', { exact: true })).toBeVisible({ timeout: 15_000 })
  await expect(repliesSlot.getByText('记不清').first()).toBeVisible()
  await expect(outreachSlot.getByText('患者已读', { exact: true })).toBeVisible()
  await expect(outreachSlot.getByText('患者随访回复', { exact: true })).toBeVisible()
  await expect(timeline).not.toContainText(step7.entryToken)

  // 验证临床事实总账：患者随访回复已登记为 clinmesh-followup-reply 待采信事实，未采信前不参与评分与红线
  const doctorRole = await currentRoleHeader(doctorPage, server.origin)
  const carePlanLedgerResponse = await doctorPage.request.get(
    `${server.origin}/api/his/v1/patients/${encodeURIComponent(step1.patientId)}/clinical-fact-ledger?subjectKind=care-plan&subjectId=${encodeURIComponent(step5.planId)}`,
    { headers: doctorRole },
  )
  expect(carePlanLedgerResponse.status(), await carePlanLedgerResponse.text()).toBe(200)
  const followupFacts = clinicalFactLedgerSchema
    .parse(await carePlanLedgerResponse.json())
    .facts.filter(fact => fact.provenance.sourceSystemId === 'clinmesh-followup-reply')
  expect(followupFacts.length).toBeGreaterThan(0)
  expect(
    followupFacts.every(
      fact => fact.verificationStatus === 'provisional'
        && fact.qualityFlags.includes('reported-unverified')
        && fact.eligibleForScoringAndRedLine === false,
    ),
  ).toBe(true)
  expect(followupFacts.some(fact => fact.presence === 'unknown')).toBe(true)

  // 随访护士本人点击处置结案，核验当日已处理量更新为 1 且清空内存一次性入口
  const resolutionNote = '已核对患者第 7 天随访原始回复并交代门诊复诊计划'
  await detail.getByLabel('结案说明', { exact: true }).fill(resolutionNote)
  const resolveButton = detail.getByRole('button', { name: '处置结案', exact: true })
  await expect(resolveButton).toHaveAttribute('data-agent-confirm', '')
  const resolveResponsePromise = nursePage.waitForResponse(
    response => response.request().method() === 'POST'
      && response.url().endsWith(`/longitudinal/work-items/${step7.workItemId}/resolve`),
  )
  await resolveButton.click()
  const resolveResponse = await resolveResponsePromise
  expect(resolveResponse.status(), await resolveResponse.text()).toBe(200)
  const resolved = workItemMutationOutput.parse(await resolveResponse.json()).data.workItem
  expect(resolved).toMatchObject({
    workItemId: step7.workItemId,
    status: 'resolved',
    resolutionKind: 'manual-resolved',
    resolvedByRoleId: server.followupNurse.practitionerRoleId,
  })
  expect(resolved.resolvedAt).toMatch(/\S/)

  const dailyStatus = nursePage.getByRole('status', { name: '当日已处理量', exact: true })
  await expect(dailyStatus).toBeVisible()
  await expect(dailyStatus).toContainText('1')
  const entrySlot = detail.locator('[data-slot="care-operations-patient-entry"]')
  await expect(entrySlot.getByLabel('一次性随访链接', { exact: true })).toHaveCount(0)

  return {
    workItemId: step7.workItemId,
    reportedFactCount: followupFacts.length,
    resolvedAt: resolved.resolvedAt!,
  }
}
