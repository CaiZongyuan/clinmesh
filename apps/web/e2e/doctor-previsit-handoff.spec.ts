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
import type { PrevisitOrganization } from '@clinmesh/contracts/previsit-task'
import type { VisitFactWrite } from '@clinmesh/contracts/visit-facts'
import { CLINICAL_EVIDENCE_PORT } from '../../server/src/modules/clinical-evidence/ports.ts'
import { startBrowserServer } from '../../server/tests/browser-server.ts'
import { test, expect } from './fixtures.ts'
import { loginStaffPage } from './outpatient-longitudinal-journey.journey.ts'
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
  readonly buildFacts?: (sessionId: string) => readonly VisitFactWrite[]
  readonly buildOrganization?: (sessionId: string) => PrevisitOrganization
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
  for (const text of spec.messages) {
    const msgRes = await fetch(`${origin}/api/patient-channel/previsit/task`, {
      method: 'POST',
      headers: patientHeaders,
      body: JSON.stringify({ action: 'message', revision, text }),
    })
    expect(msgRes.status, await msgRes.clone().text()).toBe(200)
    const view = (await msgRes.json()) as { revision: number }
    revision = view.revision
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

  let lastFactIds: string[] = []
  const factWrites = spec.buildFacts?.(sessionId) ?? []
  for (const write of factWrites) {
    // Allow placeholder "__PREV_FACT_0__" etc. to reference created factIds for revision tests
    const resolvedChanges = write.changes.map(change => {
      if (change.factId?.startsWith('00000000-0000-4000-8000-00000000000')) {
        const idx = Number(change.factId.slice(-1))
        const targetId = lastFactIds[idx]
        if (targetId) return { ...change, factId: targetId }
      }
      return change
    })
    const orgRes = await fetch(`${origin}/api/previsit/tasks/${registration.registrationId}/organize`, {
      method: 'POST',
      headers: staffHeaders(origin, doctor),
      body: JSON.stringify({ input: { facts: { ...write, changes: resolvedChanges } } }),
    })
    expect(orgRes.status, await orgRes.clone().text()).toBe(200)
    const data = (await orgRes.json()) as { data: { revision: number; factIds: string[] } }
    revision = data.data.revision
    lastFactIds = data.data.factIds
  }

  if (spec.buildOrganization) {
    const orgRes = await fetch(`${origin}/api/previsit/tasks/${registration.registrationId}/organize`, {
      method: 'POST',
      headers: staffHeaders(origin, doctor),
      body: JSON.stringify({ input: { organization: spec.buildOrganization(sessionId) } }),
    })
    expect(orgRes.status, await orgRes.clone().text()).toBe(200)
    const data = (await orgRes.json()) as { data: { revision: number } }
    revision = data.data.revision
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

async function openAndStartConsultation(page: Page, origin: string, password: string, patientName: string) {
  await page.setViewportSize({ width: 1440, height: 900 })
  await loginStaffPage(page, origin, '/consultation', 'doctor@demo.clinmesh.local', password)
  await openQueue(page)
  await page.getByRole('tab', { name: '待诊', exact: true }).click()
  await page.getByRole('button', { name: `选择病例 ${patientName}`, exact: true }).click()
  await page.getByRole('button', { name: '开始首诊', exact: true }).click()
  await expectConsultationStarted(page)
}

const REVISION_PLACEHOLDER_FACT_ID = '00000000-0000-4000-8000-000000000001'

function buildStandardMessages() {
  return [
    '最近两个星期快步走或爬楼梯时胸口发闷，休息三四分钟就好了。',
    '平时没有高血压和糖尿病，也不抽烟，去年体检血脂具体数值记不清了。',
    '我替我妈问一下，她也有过心肌梗死。',
    '说错了，心肌梗死的是我父亲，不是我母亲。偶有反酸，近期睡眠偏浅。',
    '我想知道是否是心脏的问题，能否不长期服药。',
  ] as const
}

function buildStandardFacts(sessionId: string): VisitFactWrite[] {
  const msgs = buildStandardMessages()
  const s = (turn: number, quote: string) => ({ kind: 'patient' as const, sessionId, turn, quote })
  return [
    {
      expectedVersion: 0,
      changes: [
        {
          subject: 'self', concept: 'symptom.chest-discomfort', status: 'present',
          q: {
            trigger: 'exertion', relief: 'rest',
            onset: { min: 2, max: 2, unit: 'week', approx: true },
            episodeDuration: { min: 3, max: 4, unit: 'minute', approx: true },
          },
          time: null, sources: [s(1, '最近两个星期快步走或爬楼梯时胸口发闷，休息三四分钟就好了')],
        },
        {
          subject: 'mother', concept: 'history.myocardial-infarction', status: 'present',
          q: {}, time: null, sources: [s(3, '她也有过心肌梗死')],
        },
        {
          subject: 'self', concept: 'symptom.acid-reflux', status: 'present',
          q: {}, time: null, sources: [s(4, '偶有反酸')],
        },
        {
          subject: 'self', concept: 'symptom.sleep-disturbance', status: 'present',
          q: {}, time: null, sources: [s(4, '近期睡眠偏浅')],
        },
        {
          subject: 'self', concept: 'history.hypertension', status: 'absent',
          q: {}, time: null, sources: [s(2, '没有高血压')],
        },
        {
          subject: 'self', concept: 'history.diabetes', status: 'absent',
          q: {}, time: null, sources: [s(2, '糖尿病')],
        },
        {
          subject: 'self', concept: 'behavior.smoking', status: 'absent',
          q: {}, time: null, sources: [s(2, '不抽烟')],
        },
        {
          subject: 'self', concept: 'history.dyslipidemia', status: 'unknown',
          q: { source: 'checkup' }, time: null, sources: [s(2, '去年体检血脂具体数值记不清了')],
        },
        {
          subject: 'self', concept: 'symptom.chest-discomfort.nocturnal', status: 'not-asked',
          q: {}, time: null, sources: [s(1, msgs[0])],
        },
        {
          subject: 'self', concept: 'symptom.chest-discomfort.at-rest', status: 'not-asked',
          q: {}, time: null, sources: [s(1, msgs[0])],
        },
      ],
    },
    {
      expectedVersion: 1,
      changes: [
        {
          factId: REVISION_PLACEHOLDER_FACT_ID,
          subject: 'father', concept: 'history.myocardial-infarction', status: 'present',
          q: {}, time: null,
          sources: [s(3, '她也有过心肌梗死'), s(4, '说错了，心肌梗死的是我父亲，不是我母亲')],
        },
      ],
    },
  ]
}

test('DR-14 诊前交接区按顺序展示摘要、四态事实、代述与待核验附件，支持原话与更正回查及收起展开', async ({ page, webRoot }) => {
  test.setTimeout(90_000)
  const app = await startBrowserServer(webRoot, { extraEnabledModules: ['clinical-proposal'] })
  try {
    await createConstructedHandoffViaHttp(app, {
      patientName: '林婉清',
      gender: 'female',
      birthDate: '1980-05-12',
      triageComplaint: '活动后胸闷 2 周',
      messages: buildStandardMessages(),
      buildFacts: buildStandardFacts,
      buildOrganization: () => ({
        summary: '自述近 2 周快走或爬楼后前胸闷胀，每次约 3–4 分钟，休息可缓解；偶有反酸，近期睡眠偏浅。',
        proxy: '家属',
        questions: ['是否是心脏的问题', '能否不长期服药'],
      }),
      submitByPatient: true,
      uploadCta: true,
    })

    await openAndStartConsultation(page, app.origin, app.password, '林婉清')

    const handoffRegion = page.getByRole('region', { name: '诊前交接', exact: true })
    await expect(handoffRegion).toBeVisible()
    await expect(handoffRegion).toContainText('患者提交')
    await expect(handoffRegion).toContainText('代述 · 家属')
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

    // 接诊后收起为一行摘要并可再展开
    await handoffRegion.getByRole('button', { name: '收起', exact: true }).click()
    const collapsedBar = handoffRegion.getByRole('button', { name: /诊前交接/ })
    await expect(collapsedBar).toContainText('存在 4')
    await expect(collapsedBar).toContainText('否认 3')
    await expect(collapsedBar).toContainText('不详 1')
    await expect(collapsedBar).toContainText('未问及 2')
    await expect(collapsedBar).toContainText('展开')
    await expect(handoffRegion).not.toContainText('想问医生：')

    await collapsedBar.click()
    await expect(handoffRegion).toContainText('想问医生：')
  } finally {
    await app.close()
  }
})

test('PF-12 医生端诊前交接区：患者未提交即接诊，自动交出并标注“患者未核对”', async ({ page, webRoot }) => {
  test.setTimeout(90_000)
  const app = await startBrowserServer(webRoot, { extraEnabledModules: ['clinical-proposal'] })
  try {
    await createConstructedHandoffViaHttp(app, {
      patientName: '林婉清',
      gender: 'female',
      birthDate: '1980-05-12',
      triageComplaint: '活动后胸闷 2 周',
      messages: buildStandardMessages(),
      buildFacts: buildStandardFacts,
      buildOrganization: () => ({
        summary: '自述近 2 周快走或爬楼后前胸闷胀，每次约 3–4 分钟，休息可缓解；偶有反酸，近期睡眠偏浅。',
        questions: ['是否是心脏的问题', '能否不长期服药'],
      }),
      submitByPatient: false,
      uploadCta: true,
    })

    await openAndStartConsultation(page, app.origin, app.password, '林婉清')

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
  const app = await startBrowserServer(webRoot, { extraEnabledModules: ['clinical-proposal'] })
  try {
    const urgentQuote = '现在胸口压得特别厉害，一身冷汗'
    const messages = [...buildStandardMessages(), urgentQuote]
    await createConstructedHandoffViaHttp(app, {
      patientName: '林婉清',
      gender: 'female',
      birthDate: '1980-05-12',
      triageComplaint: '活动后胸闷 2 周',
      messages,
      buildFacts: buildStandardFacts,
      buildOrganization: sessionId => ({
        summary: '自述近 2 周快走或爬楼后前胸闷胀，每次约 3–4 分钟，休息可缓解；偶有反酸，近期睡眠偏浅。',
        questions: ['是否是心脏的问题', '能否不长期服药'],
        priority: { sessionId, turn: messages.length },
      }),
      submitByPatient: true,
      uploadCta: true,
    })

    await openAndStartConsultation(page, app.origin, app.password, '林婉清')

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
  const app = await startBrowserServer(webRoot, { extraEnabledModules: ['clinical-proposal'] })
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
      messages: rawMessages,
      buildOrganization: () => ({
        questions: [],
        degraded: true,
      }),
      submitByPatient: true,
      uploadCta: true,
    })

    await openAndStartConsultation(page, app.origin, app.password, '林婉清')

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
