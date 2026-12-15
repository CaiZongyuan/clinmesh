import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentCapabilityGrantSchema, agentClientSchema } from '@clinmesh/contracts/agent'
import {
  apiErrorSchema,
  createPatientResponseSchema,
  doctorCaseDetailSchema,
  doctorQueueSchema,
  registrationQueueSchema,
  registrationResponseSchema,
  triageQueueSchema,
} from '@clinmesh/contracts/his'
import {
  patientSessionSchema,
  previsitIntakeViewSchema,
} from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { previsitSummarySchema } from '@clinmesh/contracts/previsit-summary'
import { afterEach, describe, expect, it } from 'vitest'
import { backupDatabase, expectedSchemaVersion, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'
import { screenPlaceholderRedFlags } from '../src/modules/outpatient/domain/previsit.ts'
import type { createClinMeshRuntime } from '../src/runtime.ts'
import {
  commandHeaders,
  createRegisteredCase,
  createTriagedCase,
  signIn,
} from './fixtures/outpatient-workflow-http-helpers.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

describe('二维码预问诊全链路外壳 (previsit-qr-shell)', () => {
  const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
  const tempDirs: string[] = []

  afterEach(async () => {
    while (runtimes.length > 0) {
      await runtimes.pop()!.close()
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  async function createPrevisitRuntime(options: {
    previewMode?: boolean
    patientRoot?: string
    patientPublicOrigin?: string
    trustedOrigins?: string[]
  } = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'clinmesh-previsit-qr-'))
    tempDirs.push(dir)
    const databasePath = join(dir, 'clinmesh.sqlite')
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath,
      demoPassword: password,
      migrationMode: 'apply',
      previewMode: options.previewMode ?? false,
      skipPreviewDemoBootstrap: true,
      skipStartupExamVerification: true,
      trustedOrigins: options.trustedOrigins ?? ['http://localhost'],
      ...(options.patientPublicOrigin !== undefined ? { patientPublicOrigin: options.patientPublicOrigin } : {}),
      ...(options.patientRoot !== undefined ? { patientRoot: options.patientRoot } : {}),
    })
    runtimes.push(runtime)
    return { databasePath, dir, password, runtime }
  }

  async function issueEntry(
    runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
    cookie: string,
    registrationId: string,
  ) {
    return runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST',
      headers: commandHeaders(cookie),
      body: JSON.stringify({
        input: {
          scopeKind: 'previsit',
          scopeId: registrationId,
        },
      }),
    })
  }

  async function exchangeEntry(
    runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
    entryToken: string,
    origin: string | null = 'http://localhost',
  ) {
    return runtime.app.request('/api/patient-channel/exchange', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(origin !== null ? { origin } : {}),
      },
      body: JSON.stringify({ entryToken }),
    })
  }

  function extractPatientCookie(response: Response): string {
    const setCookieHeader = response.headers.get('set-cookie') ?? ''
    const match = setCookieHeader.match(/cm_patient=([^;]+)/)
    expect(match?.[1]).toBeTruthy()
    expect(setCookieHeader).toContain('HttpOnly')
    expect(setCookieHeader).toContain('SameSite=Strict')
    expect(setCookieHeader).toContain('Path=/api/patient-channel')
    return `cm_patient=${match![1]}`
  }

  it('校验签发权限、公网/局域网链接生成并拒绝越权岗位、跨科医生与 Agent 授权', async () => {
    const { password, runtime } = await createPrevisitRuntime({
      previewMode: true,
      trustedOrigins: ['http://localhost', 'http://192.168.10.24:51888'],
    })

    const regCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', password)
    const legacyDoctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)
    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const linhaiCookie = await signIn(runtime, 'linhai@demo.clinmesh.local', password)

    const generalCase = await createRegisteredCase(runtime, password)

    const cardioPatientRes = await runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: commandHeaders(regCookie),
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1970-02-02',
          gender: 'male',
          identifier: `CM-CARDIO-${randomUUID()}`,
          name: '心内科张伟',
        },
      }),
    })
    const cardioPatient = createPatientResponseSchema.parse(await cardioPatientRes.json()).data.patient
    const cardioRegRes = await runtime.app.request('/api/his/v1/registrations/actions/register', {
      method: 'POST',
      headers: commandHeaders(regCookie),
      body: JSON.stringify({
        expectedVersions: { [`Patient/${cardioPatient.id}`]: cardioPatient.versionId },
        input: {
          departmentId: 'department-cardiology',
          locationId: 'location-outpatient',
          patientId: cardioPatient.id,
          visitDate: '2026-08-24',
          visitTypeId: 'visit-general',
        },
      }),
    })
    const cardioReg = registrationResponseSchema.parse(await cardioRegRes.json()).data

    // 1. 挂号员签发：自动带出局域网可扫 entryUrl
    const byRegistrar = await issueEntry(runtime, regCookie, generalCase.registration.registrationId)
    expect(byRegistrar.status).toBe(200)
    expect(byRegistrar.headers.get('cache-control')).toBe('no-store')
    const issued = issueEntryResponseSchema.parse(await byRegistrar.json())
    expect(issued.entryToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(issued.entryPath).toBe(`/p/previsit#${issued.entryToken}`)
    expect(issued.entryUrl).toBe(`http://192.168.10.24:51888/p/previsit#${issued.entryToken}`)

    expect((await issueEntry(runtime, triageCookie, generalCase.registration.registrationId)).status).toBe(200)
    expect((await issueEntry(runtime, legacyDoctorCookie, generalCase.registration.registrationId)).status).toBe(200)

    // 2. 越权岗位拒绝
    const byCashier = await issueEntry(runtime, cashierCookie, generalCase.registration.registrationId)
    expect(byCashier.status).toBe(403)
    expect(apiErrorSchema.parse(await byCashier.json()).error.code).toBe('PATIENT_CHANNEL_SCOPE_DENIED')

    const byAdmin = await issueEntry(runtime, adminCookie, generalCase.registration.registrationId)
    expect(byAdmin.status).toBe(403)

    // 3. 跨科医生拒绝，同科医生放行
    const selectEndoRes = await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: commandHeaders(linhaiCookie),
      body: JSON.stringify({ practitionerRoleId: 'practitioner-role-preview-endo-opd' }),
    })
    expect(selectEndoRes.status).toBe(200)
    expect((await issueEntry(runtime, linhaiCookie, cardioReg.registrationId)).status).toBe(403)

    const selectCardioRes = await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: commandHeaders(linhaiCookie),
      body: JSON.stringify({ practitionerRoleId: 'practitioner-role-preview-cardio-opd' }),
    })
    expect(selectCardioRes.status).toBe(200)
    expect((await issueEntry(runtime, linhaiCookie, cardioReg.registrationId)).status).toBe(200)

    // 4. Agent Capability Grant 拒绝签发
    const selectAdminRes = await runtime.app.request('/api/auth/role', {
      method: 'POST',
      headers: commandHeaders(adminCookie),
      body: JSON.stringify({ practitionerRoleId: 'practitioner-role-administrator' }),
    })
    expect(selectAdminRes.status).toBe(200)
    const clientRes = await runtime.app.request('/api/agent/v1/clients', {
      method: 'POST',
      headers: commandHeaders(adminCookie),
      body: JSON.stringify({ name: 'Previsit Probe Agent' }),
    })
    expect(clientRes.status, await clientRes.clone().text()).toBe(200)
    const client = agentClientSchema.parse(await clientRes.json())
    const grantRes = await runtime.app.request('/api/agent/v1/grants', {
      method: 'POST',
      headers: commandHeaders(adminCookie),
      body: JSON.stringify({
        agentClientId: client.agentClientId,
        operationIds: ['doctor.queue.list'],
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
        ttlSeconds: 3600,
      }),
    })
    expect(grantRes.status, await grantRes.clone().text()).toBe(200)
    const grant = agentCapabilityGrantSchema.parse(await grantRes.json())
    const byAgent = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${grant.token}`,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
      },
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: generalCase.registration.registrationId } }),
    })
    expect(byAgent.status).toBe(403)
  })

  it('全链路：一次性兑换、脱敏上下文零 PHI、乐观锁、提前提交、红旗分诊与候诊队列置顶、接诊自动绑定与 7 项草稿产出', async () => {
    const { password, runtime } = await createPrevisitRuntime()
    const regCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', password)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)

    // 先挂普通患者 A，再挂触发红旗的患者 B -> 检验队列自动置顶 B
    const caseA = await createRegisteredCase(runtime, password)
    const caseB = await createRegisteredCase(runtime, password)

    // 为患者 B 签发二维码并兑换
    const issued = issueEntryResponseSchema.parse(
      await (await issueEntry(runtime, regCookie, caseB.registration.registrationId)).json(),
    )
    expect(issued.entryToken).toBeTruthy()

    // 不可信 Origin 拒绝兑换
    expect((await exchangeEntry(runtime, issued.entryToken!, 'https://evil.example')).status).toBe(403)

    // 首次兑换成功
    const exchanged = await exchangeEntry(runtime, issued.entryToken!)
    expect(exchanged.status).toBe(200)
    const sessionData = patientSessionSchema.parse(await exchanged.json())
    expect(sessionData.scopeKind).toBe('previsit')
    const patientCookie = extractPatientCookie(exchanged)
    const pageId = exchanged.headers.get('x-patient-page')!
    expect(pageId).toBeTruthy()

    // 二次兑换旧令牌立即 401
    expect((await exchangeEntry(runtime, issued.entryToken!)).status).toBe(401)

    // 读取初始视图：含脱敏上下文（科室/年龄段/性别/初复诊），严禁泄露患者姓名或出生日期
    const initialRes = await runtime.app.request('/api/patient-channel/previsit', {
      headers: { cookie: patientCookie, 'x-patient-page': pageId },
    })
    expect(initialRes.status).toBe(200)
    const rawInitialText = await initialRes.text()
    expect(rawInitialText).not.toContain(caseB.patient.name)
    expect(rawInitialText).not.toContain(caseB.patient.birthDate)
    const initialView = previsitIntakeViewSchema.parse(JSON.parse(rawInitialText))
    expect(initialView.context.departmentId).toBe('department-general-medicine')
    expect(initialView.context.departmentNameZh).toBe('全科医学科')
    expect(initialView.context.visitKind).toBe('initial')
    expect(initialView.revision).toBe(0)

    // 禁止篡改作用域参数
    const tampered = await runtime.app.request('/api/patient-channel/previsit?patientId=other', {
      headers: { cookie: patientCookie, 'x-patient-page': pageId },
    })
    expect(tampered.status).toBe(403)

    // 提前提交（含红旗：持续胸痛）
    const submitRes = await runtime.app.request('/api/patient-channel/previsit', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: patientCookie,
        origin: 'http://localhost',
        'x-patient-page': pageId,
      },
      body: JSON.stringify({
        action: 'submit',
        expectedRevision: 0,
        respondent: 'family',
        content: {
          kind: 'placeholder-v1',
          chiefComplaint: '持续胸痛伴胸闷 2 小时',
          submittedEarly: true,
        },
      }),
    })
    expect(submitRes.status).toBe(200)
    const submittedView = previsitIntakeViewSchema.parse(await submitRes.json())
    expect(submittedView.status).toBe('submitted')
    expect(submittedView.revision).toBe(1)
    expect(submittedView.redFlags).toEqual(expect.arrayContaining(['胸痛', '胸闷']))

    // 过时版本号返回 409 冲突
    const conflictRes = await runtime.app.request('/api/patient-channel/previsit', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: patientCookie,
        origin: 'http://localhost',
        'x-patient-page': pageId,
      },
      body: JSON.stringify({
        action: 'submit',
        expectedRevision: 0,
        respondent: 'family',
        content: { kind: 'placeholder-v1', chiefComplaint: '重复旧版本' },
      }),
    })
    expect(conflictRes.status).toBe(409)

    // 挂号记录与分诊队列均可见红旗徽章，且分诊待办队列自动把红旗患者 B 置顶排在 A 之前！
    const regQueue = registrationQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/registrations?page=1&pageSize=20', {
        headers: { cookie: regCookie },
      })).json(),
    )
    const caseBRegItem = regQueue.items.find(i => i.registrationId === caseB.registration.registrationId)!
    expect(caseBRegItem.previsit?.hasRedFlags).toBe(true)
    const caseBId = caseBRegItem.caseId

    const triageQueue = triageQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/triage/queue?status=pending&page=1&pageSize=20', {
        headers: { cookie: triageCookie },
      })).json(),
    )
    expect(triageQueue.items[0]?.caseId).toBe(caseBId)
    expect(triageQueue.items[0]?.previsit?.hasRedFlags).toBe(true)

    // 完成 A 和 B 的分诊，检查医生候诊队列自动把红旗患者 B 置顶排在 A 之前！
    for (const c of [caseA, caseB]) {
      const triageRes = await runtime.app.request(`/api/his/v1/encounters/${c.registration.encounterId}/actions/record-triage`, {
        method: 'POST',
        headers: commandHeaders(triageCookie),
        body: JSON.stringify({
          expectedVersions: {
            [`Encounter/${c.registration.encounterId}`]: '1',
            [`Task/${c.registration.queueTaskId}`]: '1',
          },
          input: {
            acuityCode: 'level-2',
            bloodPressure: { diastolicMmHg: 82, systolicMmHg: 132 },
            chiefComplaint: '分诊主诉',
            oxygenSaturationPct: 98,
            pulseBpm: 88,
            respirationBpm: 18,
            temperatureC: 36.8,
          },
        }),
      })
      expect(triageRes.status).toBe(200)
    }

    const waitingQueue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue?view=waiting&page=1&pageSize=20', {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    expect(waitingQueue.items[0]?.caseId).toBe(caseBId)
    expect(waitingQueue.items[0]?.previsit?.hasRedFlags).toBe(true)

    // 接诊前医生不可读预问诊小结（409）
    const preAcceptSummary = await runtime.app.request(`/api/his/v1/doctor/cases/${caseBId}/previsit`, {
      headers: { cookie: doctorCookie },
    })
    expect(preAcceptSummary.status).toBe(409)

    // 医生开始首诊 -> 自动绑定并锁死患者端 H5 写入
    const caseBWaiting = waitingQueue.items[0]!
    const startRes = await runtime.app.request(`/api/his/v1/encounters/${caseBWaiting.encounterId}/actions/start-first-visit`, {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${caseBWaiting.encounterId}`]: caseBWaiting.encounterVersion,
          [`Task/${caseBWaiting.taskId}`]: caseBWaiting.taskVersion,
        },
        input: {},
      }),
    })
    expect(startRes.status).toBe(200)

    // 接诊后患者旧 Cookie 读取与提交均失效（401）
    expect((await runtime.app.request('/api/patient-channel/previsit', {
      headers: { cookie: patientCookie, 'x-patient-page': pageId },
    })).status).toBe(401)

    // 医生接诊后可读取完整诊前小结（含开场白、待补问、仅 7 项白名单草稿且无脑补阴性）
    const summaryRes = await runtime.app.request(`/api/his/v1/doctor/cases/${caseBId}/previsit`, {
      headers: { cookie: doctorCookie },
    })
    expect(summaryRes.status).toBe(200)
    const summary = previsitSummarySchema.parse(await summaryRes.json())
    expect(summary.sessions).toHaveLength(1)
    const session = summary.sessions[0]!
    expect(session.status).toBe('bound')
    expect(session.respondent).toBe('family')
    expect(session.redFlags).toEqual(expect.arrayContaining(['胸痛', '胸闷']))
    expect(session.openingPrompt).toContain('持续胸痛伴胸闷 2 小时')
    expect(session.pendingFollowUps.some(item => item.reason === 'submitted-early')).toBe(true)
    expect(session.clinicalDraft.chiefComplaint).toBe('患者诊前自述：持续胸痛伴胸闷 2 小时')
    expect(session.clinicalDraft.historyOfPresentIllness).toBeUndefined()
    expect(session.clinicalDraft.allergyHistory).toBeUndefined()
    expect(session.clinicalDraft.priorMedicalHistory).toBeUndefined()

    const detail = doctorCaseDetailSchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseBId}`, {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    expect(detail.previsit?.status).toBe('bound')
  })

  it('/p/* 静态外壳安全头、缺失不回退职工页，且重发新码立即作废旧码', async () => {
    const patientDir = await mkdtemp(join(tmpdir(), 'clinmesh-patient-dist-'))
    tempDirs.push(patientDir)
    await writeFile(join(patientDir, 'index.html'), '<!doctype html><title>Patient Shell</title>', 'utf8')

    const { password, runtime } = await createPrevisitRuntime({ patientRoot: patientDir })
    const pageRes = await runtime.app.request('/p/previsit')
    expect(pageRes.status).toBe(200)
    expect(await pageRes.text()).toContain('Patient Shell')
    expect(pageRes.headers.get('cache-control')).toBe('no-store')
    expect(pageRes.headers.get('referrer-policy')).toBe('no-referrer')
    expect(pageRes.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")

    // 缺失资源不回退 SPA
    expect((await runtime.app.request('/p/assets/missing.js')).status).toBe(404)

    // 重发新码立即作废旧码
    const triaged = await createTriagedCase(runtime, password)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const first = issueEntryResponseSchema.parse(
      await (await issueEntry(runtime, doctorCookie, triaged.registration.registrationId)).json(),
    )
    const second = issueEntryResponseSchema.parse(
      await (await issueEntry(runtime, doctorCookie, triaged.registration.registrationId)).json(),
    )
    expect((await exchangeEntry(runtime, first.entryToken!)).status).toBe(401)
    expect((await exchangeEntry(runtime, second.entryToken!)).status).toBe(200)
  })

  it('CLINMESH_PATIENT_PUBLIC_ORIGIN 自动纳入可信 Origin、否定表述不误报红旗、重签清除旧红旗排序且 db:restore 撤销会话', async () => {
    // 1. 否定表述红旗筛查：否认/无/不伴不误报，转折肯定仍命中
    expect(screenPlaceholderRedFlags({
      kind: 'placeholder-v1',
      chiefComplaint: '轻度乏力 2 天，否认胸痛、呼吸困难、晕厥，无黑便',
    })).toEqual([])
    expect(screenPlaceholderRedFlags({
      kind: 'placeholder-v1',
      chiefComplaint: '无发热但持续胸痛 2 小时，不伴晕厥',
    })).toEqual(['胸痛'])
    expect(screenPlaceholderRedFlags({
      kind: 'placeholder-v1',
      chiefComplaint: '胸痛无缓解，伴呼吸困难',
    })).toEqual(['胸痛', '呼吸困难'])

    // 2. patientPublicOrigin 未显式重复写进 trustedOrigins 时，患者 POST 兑换与提交仍通过 CSRF 校验
    const patientOrigin = 'https://previsit.hospital.example'
    const { databasePath, dir, password, runtime } = await createPrevisitRuntime({
      patientPublicOrigin: patientOrigin,
      trustedOrigins: ['http://localhost'],
    })
    const regCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', password)

    const caseA = await createRegisteredCase(runtime, password)
    const caseB = await createRegisteredCase(runtime, password)

    const issued1 = issueEntryResponseSchema.parse(
      await (await issueEntry(runtime, regCookie, caseB.registration.registrationId)).json(),
    )
    expect(issued1.entryUrl).toBe(`${patientOrigin}/p/previsit#${issued1.entryToken}`)

    const exchanged1 = await exchangeEntry(runtime, issued1.entryToken!, patientOrigin)
    expect(exchanged1.status).toBe(200)
    const cookie1 = extractPatientCookie(exchanged1)
    const page1 = exchanged1.headers.get('x-patient-page')!

    const submitRedFlag = await runtime.app.request('/api/patient-channel/previsit', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cookie1,
        origin: patientOrigin,
        'x-patient-page': page1,
      },
      body: JSON.stringify({
        action: 'submit',
        expectedRevision: 0,
        respondent: 'self',
        content: { kind: 'placeholder-v1', chiefComplaint: '突发剧烈胸痛' },
      }),
    })
    expect(submitRedFlag.status).toBe(200)

    // 红旗时 B 在待分诊队列置顶
    const regQueue = registrationQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/registrations?page=1&pageSize=20', {
        headers: { cookie: regCookie },
      })).json(),
    )
    const caseAId = regQueue.items.find(i => i.registrationId === caseA.registration.registrationId)!.caseId
    const caseBId = regQueue.items.find(i => i.registrationId === caseB.registration.registrationId)!.caseId
    const triageBeforeReissue = triageQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/triage/queue?status=pending&page=1&pageSize=20', {
        headers: { cookie: triageCookie },
      })).json(),
    )
    expect(triageBeforeReissue.items[0]?.caseId).toBe(caseBId)

    // 3. 重签新码并提交无红旗（含否定表述）后，待分诊队列按最新会话取消 B 的红旗置顶
    const issued2 = issueEntryResponseSchema.parse(
      await (await issueEntry(runtime, regCookie, caseB.registration.registrationId)).json(),
    )
    const exchanged2 = await exchangeEntry(runtime, issued2.entryToken!, patientOrigin)
    expect(exchanged2.status).toBe(200)
    const cookie2 = extractPatientCookie(exchanged2)
    const page2 = exchanged2.headers.get('x-patient-page')!
    const submitCleared = await runtime.app.request('/api/patient-channel/previsit', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cookie2,
        origin: patientOrigin,
        'x-patient-page': page2,
      },
      body: JSON.stringify({
        action: 'submit',
        expectedRevision: 0,
        respondent: 'self',
        content: { kind: 'placeholder-v1', chiefComplaint: '仅咽痛 1 天，否认胸痛、呼吸困难' },
      }),
    })
    expect(submitCleared.status).toBe(200)
    expect(previsitIntakeViewSchema.parse(await submitCleared.json()).redFlags).toEqual([])

    const triageAfterReissue = triageQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/triage/queue?status=pending&page=1&pageSize=20', {
        headers: { cookie: triageCookie },
      })).json(),
    )
    expect(triageAfterReissue.items[0]?.caseId).toBe(caseAId)
    expect(triageAfterReissue.items.find(i => i.caseId === caseBId)?.previsit?.hasRedFlags).toBe(false)

    // 4. db:restore 自动撤销已备份的活跃患者通道会话
    const backupPath = join(dir, 'backup.sqlite')
    const restoredPath = join(dir, 'restored.sqlite')
    await backupDatabase(runtime.database, backupPath)
    await restoreDatabase({
      authorityDatabasePath: databasePath,
      backupPath,
      busyTimeoutMs: 5_000,
      destinationPath: restoredPath,
      expectedSchemaVersion: expectedSchemaVersion(),
    })
    const restoredRuntime = await createTestClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: restoredPath,
      demoPassword: password,
      migrationMode: 'apply',
      patientPublicOrigin: patientOrigin,
      previewMode: false,
      skipPreviewDemoBootstrap: true,
      skipStartupExamVerification: true,
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(restoredRuntime)
    const afterRestoreRes = await restoredRuntime.app.request('/api/patient-channel/previsit', {
      headers: { cookie: cookie2, 'x-patient-page': page2 },
    })
    expect(afterRestoreRes.status).toBe(401)
  })
})
