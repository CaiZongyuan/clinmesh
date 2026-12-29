import { historyEvent } from '../../server/tests/fixtures/previsit-turn.ts'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import {
  PRACTITIONER_ROLE_HEADER,
  createPatientResponseSchema,
  doctorQueueSchema,
  registrationCatalogSchema,
  registrationResponseSchema,
  sessionContextSchema,
  triageResponseSchema,
} from '@clinmesh/contracts/his'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import { commandHeaders, createTriagedCase } from '../../server/tests/fixtures/outpatient-workflow-http-helpers.ts'
import { CLINICAL_EVIDENCE_PORT } from '../../server/src/modules/clinical-evidence/ports.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { test, expect } from './fixtures.ts'
import { buildPatientH5Bundle, loginStaffPage } from './outpatient-longitudinal-journey.journey.ts'
import { expectConsultationStarted, openQueue } from './queue-overlay.fixture.ts'

const SHOT_DIR = process.env.CLINMESH_T14_SHOT_DIR

async function maybeShot(page: Page, sceneId: string) {
  if (!SHOT_DIR) return
  mkdirSync(SHOT_DIR, { recursive: true })
  await page.waitForTimeout(250)
  await page.screenshot({ path: join(SHOT_DIR, `impl-${sceneId}-1440x900.png`) })
}

interface HttpSession {
  readonly cookie: string
  readonly practitionerRoleId: string
  readonly workspaceId: string
  readonly epoch: string
}

async function signInHttp(origin: string, email: string, password: string): Promise<HttpSession> {
  const login = await fetch(`${origin}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ email, password }),
  })
  expect(login.status, await login.clone().text()).toBe(200)
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!
  const sessionRes = await fetch(`${origin}/api/auth/context`, { headers: { cookie } })
  expect(sessionRes.status, await sessionRes.clone().text()).toBe(200)
  const body = sessionContextSchema.parse(await sessionRes.json())
  const practitionerRoleId = body.actor.practitionerRoleId ?? ''
  return { cookie, practitionerRoleId, workspaceId: body.actor.workspaceId, epoch: body.actor.epoch }
}

function staffHeaders(origin: string, session: HttpSession, idempotencyKey = randomUUID()) {
  return {
    'content-type': 'application/json',
    origin,
    cookie: session.cookie,
    'idempotency-key': idempotencyKey,
    ...(session.practitionerRoleId ? { [PRACTITIONER_ROLE_HEADER]: session.practitionerRoleId } : {}),
  }
}

interface ConstructedHandoffSpec {
  readonly patientName: string
  readonly gender: 'male' | 'female'
  readonly birthDate: string
  readonly triageComplaint: string
  readonly messages: readonly string[]
  readonly proxy?: string
  readonly outputs: unknown[]
  readonly rawFrom?: number
  readonly submitByPatient: boolean
  readonly uploadCta?: boolean
}

async function createConstructedHandoffViaHttp(
  app: Awaited<ReturnType<typeof startBrowserServer>>,
  spec: ConstructedHandoffSpec,
) {
  const { origin, password } = app
  const registrar = await signInHttp(origin, 'registrar@demo.clinmesh.local', password)
  const triageNurse = await signInHttp(origin, 'triage@demo.clinmesh.local', password)
  const doctor = await signInHttp(origin, 'doctor@demo.clinmesh.local', password)

  const patientRes = await fetch(`${origin}/api/his/v1/patients`, {
    method: 'POST',
    headers: staffHeaders(origin, registrar),
    body: JSON.stringify({
      expectedVersions: {},
      input: {
        birthDate: spec.birthDate,
        gender: spec.gender,
        identifier: `CM-T14-${randomUUID().slice(0, 8)}`,
        name: spec.patientName,
      },
    }),
  })
  expect(patientRes.status, await patientRes.clone().text()).toBe(200)
  const patient = createPatientResponseSchema.parse(await patientRes.json()).data.patient

  const catalogRes = await fetch(`${origin}/api/his/v1/catalogs/registration`, {
    headers: { cookie: registrar.cookie },
  })
  expect(catalogRes.status, await catalogRes.clone().text()).toBe(200)
  const catalog = registrationCatalogSchema.parse(await catalogRes.json())
  const visitDate = catalog.virtualDate
  const regRes = await fetch(`${origin}/api/his/v1/registrations/actions/register`, {
    method: 'POST',
    headers: staffHeaders(origin, registrar),
    body: JSON.stringify({
      expectedVersions: { [`Patient/${patient.id}`]: patient.versionId },
      input: {
        departmentId: 'department-general-medicine',
        locationId: 'location-outpatient',
        patientId: patient.id,
        visitDate,
        visitTypeId: 'visit-general',
      },
    }),
  })
  expect(regRes.status, await regRes.clone().text()).toBe(200)
  const registration = registrationResponseSchema.parse(await regRes.json()).data

  const triageRes = await fetch(`${origin}/api/his/v1/encounters/${registration.encounterId}/actions/record-triage`, {
    method: 'POST',
    headers: staffHeaders(origin, triageNurse),
    body: JSON.stringify({
      expectedVersions: {
        [`Encounter/${registration.encounterId}`]: '1',
        [`Task/${registration.queueTaskId}`]: '1',
      },
      input: {
        acuityCode: 'level-3',
        bloodPressure: { diastolicMmHg: 76, systolicMmHg: 118 },
        chiefComplaint: spec.triageComplaint,
        oxygenSaturationPct: 99,
        pulseBpm: 72,
        respirationBpm: 16,
        temperatureC: 36.5,
      },
    }),
  })
  expect(triageRes.status, await triageRes.clone().text()).toBe(200)
  triageResponseSchema.parse(await triageRes.json())

  const queueRes = await fetch(`${origin}/api/his/v1/doctor/queue?pageSize=20`, {
    headers: { cookie: doctor.cookie },
  })
  expect(queueRes.status).toBe(200)
  const queueItem = doctorQueueSchema.parse(await queueRes.json()).items.find(
    item => item.encounterId === registration.encounterId,
  )
  expect(queueItem).toBeDefined()

  // Issue patient previsit entry & exchange via HTTP
  const entryRes = await fetch(`${origin}/api/his/v1/identity/patient-channel/entries`, {
    method: 'POST',
    headers: staffHeaders(origin, registrar),
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: registration.registrationId } }),
  })
  expect(entryRes.status, await entryRes.clone().text()).toBe(200)
  const { entryToken, data: { sessionId } } = issueEntryResponseSchema.parse(await entryRes.json())

  const exchangeRes = await fetch(`${origin}/api/patient-channel/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ entryToken }),
  })
  expect(exchangeRes.status, await exchangeRes.clone().text()).toBe(200)
  const patientCookie = exchangeRes.headers.get('set-cookie')!.split(';', 1)[0]!
  const patientHeaders = {
    'content-type': 'application/json',
    origin,
    cookie: patientCookie,
    'x-patient-page': sessionId,
  }

  let revision = 0
  if (spec.proxy) {
    // 只有已知代述人的场景额外登记身份。摘要、问题和事实均来自问答。
    const response = await fetch(`${origin}/api/previsit/tasks/${registration.registrationId}/organize`, {
      method: 'POST', headers: staffHeaders(origin, doctor),
      body: JSON.stringify({ input: { organization: { proxy: spec.proxy, questions: [] } } }),
    })
    expect(response.status, await response.clone().text()).toBe(200)
    revision++
  }
  const post = async (input: { action: 'open' } | { action: 'message'; text: string }) => {
    const response = await fetch(`${origin}/api/patient-channel/previsit/task`, {
      method: 'POST', headers: patientHeaders, body: JSON.stringify({ ...input, revision }),
    })
    expect(response.status, await response.clone().text()).toBe(200)
    const view = previsitTaskViewSchema.parse(await response.json())
    revision = view.revision
    return view
  }
  spec.outputs.push(base)
  let view = await post({ action: 'open' })
  for (const [index, text] of spec.messages.entries()) {
    const prior = view.visitFacts.facts.findIndex(item => item.concept === 'history.myocardial-infarction')
    spec.outputs.push(spec.rawFrom !== undefined && index >= spec.rawFrom ? {} : standardOutput(index, prior))
    view = await post({ action: 'message', text })
  }

  if (spec.uploadCta) {
    app.runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT).attachPatientMaterialReader?.(input => (
      input.registrationId === registration.registrationId
        ? {
            title: '外院冠脉 CTA 文字报告',
            institution: '明州市中心医院',
            date: '2026-12-13',
            page: 1,
            finding: '左主干、左前降支、回旋支及右冠状动脉起源及走行正常，管腔通畅，未见明显狭窄。',
            stenosis: 'none-significant' as const,
          }
        : undefined
    ))
    const uploadRes = await fetch(`${origin}/api/patient-channel/documents/material`, {
      method: 'POST',
      headers: { ...patientHeaders, 'idempotency-key': randomUUID() },
    })
    expect(uploadRes.status, await uploadRes.clone().text()).toBe(200)
  }

  if (spec.submitByPatient) {
    const submitRes = await fetch(`${origin}/api/patient-channel/previsit/task`, {
      method: 'POST',
      headers: patientHeaders,
      body: JSON.stringify({ action: 'submit', revision }),
    })
    expect(submitRes.status, await submitRes.clone().text()).toBe(200)
  }

  return { caseId: queueItem!.caseId, patientName: spec.patientName, sessionId }
}

async function openAndStartConsultation(page: Page, origin: string, password: string, patientName: string, pending = false) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await loginStaffPage(page, origin, '/consultation', 'doctor@demo.clinmesh.local', password)
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()
  await page.getByRole('button', { name: `选择病例 ${patientName}`, exact: true }).click()
  if (pending) {
    await expect(page.getByText(/预问诊进行中 · 已完成/)).toHaveCount(2)
    await expect(page.getByText('接诊时自动交出 · 患者未核对')).toBeVisible()
    await maybeShot(page, 'progress')
  }
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(page)
}

const base = {
  reply: '您可以继续说。', changes: [], guides: [], intents: [], needsOnsite: false, gap: null, closure: null, card: null,
}
function controlledServer(webRoot: string, outputs: unknown[], patientRoot?: string) {
  return startBrowserServer(webRoot, {
    extraEnabledModules: ['clinical-proposal'], trustedOrigins: ['http://localhost'],
    ...(patientRoot && { patientRoot }),
    consultationModel: 'controlled-intake',
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        const output = input.schemaName === 'previsit_intake' ? outputs.shift() : {}
        return { model: input.model, content: JSON.stringify(output ?? {}) }
      },
    },
  })
}

function buildStandardMessages() {
  return [
    '最近两个星期快步走或爬楼梯时胸口发闷，休息三四分钟就好了。',
    '平时没有高血压和糖尿病，也不抽烟，去年体检血脂具体数值记不清了。',
    '我替我妈问一下，她也有过心肌梗死。',
    '说错了，心肌梗死的是我父亲，不是我母亲。偶有反酸，近期睡眠偏浅。',
    '我想知道是否是心脏的问题，能否不长期服药。',
  ] as const
}

function standardOutput(index: number, factId: number) {
  const turns = [
    { changes: [
      historyEvent('symptom.chest-discomfort', { q: {
        trigger: '日常活动或体力负荷', relief: 'rest', onset: { min: 2, max: 2, unit: 'week', approx: true },
        episodeDuration: { min: 3, max: 4, unit: 'minute', approx: true },
      } }),
      historyEvent('symptom.chest-discomfort.nocturnal', { status: 'not-asked' }),
      historyEvent('symptom.chest-discomfort.at-rest', { status: 'not-asked' }),
    ] },
    { changes: [
      historyEvent('history.hypertension', { status: 'absent' }), historyEvent('history.diabetes', { status: 'absent' }),
      historyEvent('behavior.smoking', { status: 'absent' }),
      historyEvent('history.dyslipidemia', { status: 'unknown', q: { source: 'checkup' } }),
    ] },
    { changes: [historyEvent('history.myocardial-infarction', { subject: 'mother' })] },
    { changes: [
      historyEvent('history.myocardial-infarction', { factId, subject: 'father', quote: 1 }),
      historyEvent('symptom.acid-reflux', { quote: 2 }), historyEvent('symptom.sleep-disturbance', { quote: 2 }),
    ] },
    { questions: ['是否是心脏的问题', '能否不长期服药'],
      chiefComplaint: '快走或爬楼后胸闷约两周',
      summary: '自述近 2 周快走或爬楼后前胸闷胀，每次约 3–4 分钟，休息可缓解；偶有反酸，近期睡眠偏浅。',
    },
    { needsOnsite: true },
  ]
  return { ...base, ...turns[index] }
}

test('DR-14 诊前交接区按顺序展示摘要、四态事实、代述与待核验附件，支持原话与更正回查及收起展开', async ({ page, webRoot }) => {
  test.setTimeout(90_000)
  const outputs: unknown[] = []
  const app = await controlledServer(webRoot, outputs)
  try {
    await createConstructedHandoffViaHttp(app, {
      patientName: '林婉清',
      gender: 'female',
      birthDate: '1980-05-12',
      triageComplaint: '活动后胸闷 2 周',
      messages: buildStandardMessages(),
      proxy: '家属',
      outputs,
      submitByPatient: true,
      uploadCta: true,
    })

    await openAndStartConsultation(page, app.origin, app.password, '林婉清')

    // 诊前交接默认收起为顶部参考条胶囊，收起态保留计数与待核验徽标
    const previsitTrigger = page.getByRole('button', { name: /诊前交接/ })
    await expect(previsitTrigger).toBeVisible()
    await expect(previsitTrigger).toHaveAttribute('aria-expanded', 'false')
    await expect(previsitTrigger).toContainText('存在 4')
    await expect(previsitTrigger).toContainText('否认 3')
    await expect(previsitTrigger).toContainText('不详 1')
    await expect(previsitTrigger).toContainText('未问及 2')
    await expect(previsitTrigger).toContainText('资料待核验')
    await expect(page.getByRole('region', { name: '诊前交接', exact: true })).toHaveCount(0)

    await previsitTrigger.click()
    const handoffRegion = page.getByRole('region', { name: '诊前交接', exact: true })
    await expect(handoffRegion).toBeVisible()
    await expect(handoffRegion).toContainText('患者提交')
    await expect(handoffRegion).toContainText('代述 · 家属')
    await expect(handoffRegion).toContainText('主诉：快走或爬楼后胸闷约两周')
    await expect(handoffRegion).toContainText('自述近 2 周快走或爬楼后前胸闷胀')
    await expect(handoffRegion).toContainText('想问医生：')
    await expect(handoffRegion).toContainText('是否是心脏的问题；能否不长期服药')

    // 四态分行与代述人标注
    await expect(handoffRegion).toContainText('存在')
    await expect(handoffRegion).toContainText('否认')
    await expect(handoffRegion).toContainText('不详')
    await expect(handoffRegion).toContainText('未问及')
    await expect(handoffRegion.getByRole('button', { name: /父亲.*心肌梗死/ })).toBeVisible()
    await expect(handoffRegion.getByRole('button', { name: /高血压/ })).toBeVisible()
    await expect(handoffRegion.getByRole('button', { name: /血脂异常/ })).toBeVisible()
    await expect(handoffRegion.getByRole('button', { name: /夜间发作/ })).toBeVisible()

    // 附件待核验
    await expect(handoffRegion).toContainText('外院冠脉 CTA 文字报告 · 明州市中心医院 · 12-13')
    await expect(handoffRegion).toContainText('待核验')

    // 确认无旧红条、分诊回执或一键导入现病史按钮
    await expect(handoffRegion).not.toContainText('危险信号')
    await expect(handoffRegion).not.toContainText('分诊台')
    await expect(handoffRegion.getByRole('button', { name: /导入现病史/ })).toHaveCount(0)

    await maybeShot(page, 'handoff')

    // 回查原话与更正记录（点击带更正的亲属心梗事实）
    await handoffRegion.getByRole('button', { name: /父亲.*心肌梗死/ }).click()
    const rawDialog = page.getByRole('dialog', { name: '预问诊原话', exact: true })
    await expect(rawDialog).toBeVisible()
    await expect(rawDialog).toContainText('更正记录')
    await expect(rawDialog).toContainText('说错了，心肌梗死的是我父亲，不是我母亲')
    await expect(rawDialog).toContainText('母亲')
    await maybeShot(page, 'handoff-raw')

    await rawDialog.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(rawDialog).toBeHidden()

    // 点击附件“核验”打开外院资料窗口
    await handoffRegion.getByRole('button', { name: '核验', exact: true }).click()
    const docDialog = page.getByRole('dialog', { name: '外院资料', exact: true })
    await expect(docDialog).toBeVisible()
    await expect(docDialog).toContainText('明州市中心医院')
    await docDialog.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(docDialog).toBeHidden()

    // 接诊后再次点击顶部参考条胶囊收起并可再展开
    await expect(handoffRegion.getByRole('button', { name: '收起', exact: true })).toHaveCount(0)
    await previsitTrigger.click()
    await expect(handoffRegion).toHaveCount(0)
    await expect(previsitTrigger).toHaveAttribute('aria-expanded', 'false')
    await expect(previsitTrigger).toContainText('存在 4')
    await expect(previsitTrigger).toContainText('否认 3')
    await expect(previsitTrigger).toContainText('不详 1')
    await expect(previsitTrigger).toContainText('未问及 2')

    await previsitTrigger.click()
    await expect(handoffRegion).toContainText('想问医生：')
  } finally {
    await app.close()
  }
})

test('PF-12 医生端诊前交接区：患者未提交即接诊，自动交出并标注“患者未核对”', async ({ page, webRoot }) => {
  test.setTimeout(90_000)
  const outputs: unknown[] = []
  const app = await controlledServer(webRoot, outputs)
  try {
    await createConstructedHandoffViaHttp(app, {
      patientName: '林婉清',
      gender: 'female',
      birthDate: '1980-05-12',
      triageComplaint: '活动后胸闷 2 周',
      messages: buildStandardMessages(),
      outputs,
      submitByPatient: false,
      uploadCta: true,
    })

    await openAndStartConsultation(page, app.origin, app.password, '林婉清', true)

    const previsitTrigger = page.getByRole('button', { name: /诊前交接/ })
    await expect(previsitTrigger).toHaveAttribute('aria-expanded', 'false')
    await expect(previsitTrigger).toContainText('患者未核对')
    await previsitTrigger.click()

    const handoffRegion = page.getByRole('region', { name: '诊前交接', exact: true })
    await expect(handoffRegion).toBeVisible()
    await expect(handoffRegion).toContainText('接诊时交出')
    await expect(handoffRegion).toContainText('患者未核对')
    await expect(handoffRegion).toContainText('自述近 2 周快走或爬楼后前胸闷胀')
    await expect(handoffRegion).toContainText('待核验')

    await maybeShot(page, 'handoff-unconfirmed')
  } finally {
    await app.close()
  }
})

test('PF-14 医生端诊前交接区：患者诉持续严重不适时顶部一行显示“优先”含时间与原话，不通知分诊台也不置顶候诊队列', async ({ page, webRoot }) => {
  test.setTimeout(90_000)
  const outputs: unknown[] = []
  const app = await controlledServer(webRoot, outputs)
  try {
    const urgentQuote = '现在胸口压得特别厉害，一身冷汗'
    const messages = [...buildStandardMessages(), urgentQuote]
    await createConstructedHandoffViaHttp(app, {
      patientName: '林婉清',
      gender: 'female',
      birthDate: '1980-05-12',
      triageComplaint: '活动后胸闷 2 周',
      messages,
      outputs,
      submitByPatient: true,
      uploadCta: true,
    })

    await openAndStartConsultation(page, app.origin, app.password, '林婉清')

    const previsitTrigger = page.getByRole('button', { name: /诊前交接/ })
    await expect(previsitTrigger).toHaveAttribute('aria-expanded', 'false')
    await expect(previsitTrigger).toContainText('优先')
    await previsitTrigger.click()

    const handoffRegion = page.getByRole('region', { name: '诊前交接', exact: true })
    await expect(handoffRegion).toBeVisible()
    await expect(handoffRegion).toContainText('优先')
    await expect(handoffRegion).toContainText(urgentQuote)
    await expect(handoffRegion).toContainText('已请其告知现场工作人员')
    await expect(handoffRegion).not.toContainText('危险信号')
    await expect(handoffRegion).not.toContainText('分诊台')
    await expect(handoffRegion).not.toContainText('120')

    // 验证优先行位于接诊摘要上方
    const fullText = (await handoffRegion.textContent()) ?? ''
    expect(fullText.indexOf('优先')).toBeLessThan(fullText.indexOf('自述近 2 周'))

    await maybeShot(page, 'handoff-urgent')
  } finally {
    await app.close()
  }
})

test('PF-10 医生端诊前交接区：未经智能整理时顶部提示并只列患者原话', async ({ page, webRoot }) => {
  test.setTimeout(90_000)
  const outputs: unknown[] = []
  const app = await controlledServer(webRoot, outputs)
  try {
    const rawMessages = [
      '最近两个星期快步走或爬楼梯时胸口发闷，休息几分钟就好了。',
      '发作的时候前胸有点闷胀，三四分钟吧，情绪紧张的时候偶尔也会这样。',
      '平时没有高血压和糖尿病，也不抽烟。',
      '我想知道是不是心脏有问题，能不能不要一直吃药。',
    ]
    await createConstructedHandoffViaHttp(app, {
      patientName: '林婉清',
      gender: 'female',
      birthDate: '1980-05-12',
      triageComplaint: '活动后胸闷 2 周',
      messages: rawMessages, rawFrom: 0,
      outputs,
      submitByPatient: true,
      uploadCta: true,
    })

    await openAndStartConsultation(page, app.origin, app.password, '林婉清')

    const previsitTrigger = page.getByRole('button', { name: /诊前交接/ })
    await expect(previsitTrigger).toHaveAttribute('aria-expanded', 'false')
    await expect(previsitTrigger).toContainText('未经整理')
    await previsitTrigger.click()

    const handoffRegion = page.getByRole('region', { name: '诊前交接', exact: true })
    await expect(handoffRegion).toBeVisible()
    await expect(handoffRegion).toContainText('本次预问诊未经智能整理，以下为患者原话')
    for (const msg of rawMessages) {
      await expect(handoffRegion).toContainText(msg)
    }
    await expect(handoffRegion).not.toContainText('想问医生：')
    await expect(handoffRegion).not.toContainText('未问及')
    await expect(handoffRegion).toContainText('外院冠脉 CTA 文字报告 · 明州市中心医院 · 12-13')
    await expect(handoffRegion).toContainText('待核验')

    await maybeShot(page, 'handoff-degraded')
  } finally {
    await app.close()
  }
})

test('患者为母亲代填并更正亲属病史，核对和接诊回查同版主诉、事实及两轮出处', async ({ page, webRoot }, info) => {
  test.setTimeout(90_000)
  const patientRoot = await buildPatientH5Bundle(info.outputPath('patient'))
  const first = '我替妈妈填，她昨天早晨头晕。还有高血压十年了'
  const correction = '说错了，高血压不是她，是我父亲'
  const history = 'history.hypertension'
  const outputs: unknown[] = [
    { ...base, reply: '您好，请说说这次的情况。' },
    { ...base, speakingFor: 'mother', reply: '还有要补充的吗？', chiefComplaint: '头晕伴高血压史',
      changes: [
        historyEvent('symptom.dizziness', { subject: null, time: '昨天', q: { timing: 'morning' }, quote: 1 }),
        historyEvent(history, { subject: null, q: { years: 10 }, quote: 2 }),
      ] },
  ]
  const app = await controlledServer(webRoot, outputs, patientRoot)
  try {
    const visit = await createTriagedCase(app.runtime, app.password)
    const issued = await app.runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST', headers: commandHeaders(visit.registrarCookie),
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: visit.registration.registrationId } }),
    })
    expect(issued.status).toBe(200)
    const patient = await page.context().newPage()
    await patient.setViewportSize({ width: 390, height: 844 })
    await patient.goto(app.origin + issueEntryResponseSchema.parse(await issued.json()).entryPath)
    await expect(patient.getByText('您好，请说说这次的情况。')).toBeVisible()
    const send = async (text: string) => {
      const replyInput = patient.getByLabel('回复', { exact: true })
      await replyInput.fill(text)
      const result = patient.waitForResponse(res => res.url().endsWith('/previsit/task') && res.request().method() === 'POST')
      await patient.getByRole('form').getByRole('button', { name: '发送' }).click()
      const res = await result
      expect(res.status()).toBe(200)
      await expect(replyInput).toBeEnabled()
      const contentType = res.headers()['content-type'] ?? ''
      if (contentType.includes('text/event-stream')) {
        const snapshot = await patient.evaluate(async () => {
          const state = window.history.state as { page?: string } | null
          const response = await fetch('/api/patient-channel/previsit/task', {
            cache: 'no-store',
            headers: { 'X-Patient-Page': state?.page ?? '' },
          })
          if (!response.ok) throw new Error('读取任务快照失败: ' + response.status)
          return response.json() as Promise<unknown>
        })
        return previsitTaskViewSchema.parse(snapshot)
      }
      return previsitTaskViewSchema.parse(await res.json())
    }
    const view = await send(first)
    const factId = view.visitFacts.facts.findIndex(fact => fact.concept === history)
    outputs.push({ ...base, closure: 'clear', reply: '已更正。',
      chiefComplaint: '昨日晨起头晕', summary: '母亲昨天早晨头晕。',
      changes: [historyEvent(history, { subject: 'father', factId, q: { years: 10 } })] })
    const corrected = await send(correction)
    expect(corrected.visitFacts.version).toBe(2)
    await patient.getByText('看一下，交给医生').click()
    const review = patient.getByRole('dialog')
    await expect(review.getByRole('heading', { name: '您母亲的情况' })).toBeVisible()
    await expect(review.getByRole('button', { name: '昨天头晕，晨起', exact: true })).toBeVisible()
    await expect(review.getByRole('button', { name: /高血压/ })).toHaveCount(1)
    await review.getByRole('button', { name: /父亲高血压，10 年.*已改/ }).click()
    await expect(review.locator('mark')).toHaveText(['还有高血压十年了', correction])
    await review.getByRole('button', { name: '关闭' }).click()
    await review.getByRole('button', { name: '交给医生' }).click()
    await expect(patient.getByText(/已交给医生/)).toBeVisible()
    await patient.close()

    await openAndStartConsultation(page, app.origin, app.password, '周明')
    await page.getByRole('button', { name: /诊前交接/ }).click()
    const region = page.getByRole('region', { name: '诊前交接' })
    await expect(region).toContainText('患者提交')
    await expect(region).toContainText('为母亲代填')
    await expect(region).not.toContainText('代述')
    await expect(region).toContainText('主诉：昨日晨起头晕')
    await expect(region).not.toContainText('头晕伴高血压史')
    await expect(region.getByRole('button', { name: /母亲.*头晕（晨起，昨天）/ })).toBeVisible()
    await region.getByRole('button', { name: /父亲.*高血压（10 年）/ }).click()
    const transcript = page.getByRole('dialog', { name: '预问诊原话' })
    await expect(transcript).toContainText('为母亲代填')
    await expect(transcript).not.toContainText('母亲代述')
    await expect(transcript).toContainText('第 2 轮更正 · v1 → v2')
    await expect(transcript).toContainText('原记录：母亲 · 高血压（10 年）')
    await expect(transcript.locator('mark')).toHaveText(['还有高血压十年了', correction])
  } finally {
    await app.close()
  }
})

for (const mixed of [false, true]) {
  test(mixed ? '末轮未整理时医生只看原话，不展示前轮事实和主诉' : '有亲属阳性事实但无主诉时明确标注未整理', async ({ page, webRoot }) => {
    const outputs: unknown[] = []
    const app = await controlledServer(webRoot, outputs)
    try {
      const messages = mixed ? [...buildStandardMessages(), '刚才还有一句没讲完'] : buildStandardMessages().slice(0, 4)
      await createConstructedHandoffViaHttp(app, {
        patientName: '林婉清', gender: 'female', birthDate: '1980-05-12', triageComplaint: '活动后胸闷 2 周',
        messages, outputs, submitByPatient: true, ...(mixed && { rawFrom: 5 }),
      })
      await openAndStartConsultation(page, app.origin, app.password, '林婉清')
      await page.getByRole('button', { name: /诊前交接/ }).click()
      const region = page.getByRole('region', { name: '诊前交接' })
      if (mixed) {
        await expect(region).toContainText('本次预问诊未经智能整理，以下为患者原话')
        for (const text of messages) await expect(region).toContainText(text)
        await expect(region).not.toContainText('快走或爬楼后胸闷约两周')
        await expect(region.getByRole('button', { name: /心肌梗死/ })).toHaveCount(0)
      } else {
        await expect(region.getByText('主诉：未整理', { exact: true })).toBeVisible()
        await expect(region.getByRole('button', { name: /父亲.*心肌梗死/ })).toBeVisible()
      }
    } finally {
      await app.close()
    }
  })
}
