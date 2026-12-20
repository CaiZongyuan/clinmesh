import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { crc32, deflateSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentCapabilityGrantSchema, agentClientSchema } from '@clinmesh/contracts/agent'
import {
  LLM_RUNTIME_HEADERS,
  syncActiveLlmProviderResponseSchema,
} from '@clinmesh/contracts/agent-sessions'
import Database from 'better-sqlite3'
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
  previsitAssistResponseSchema,
  previsitIntakeViewSchema,
} from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { previsitSummarySchema } from '@clinmesh/contracts/previsit-summary'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { JsonChatCompletionsProvider } from '../src/infrastructure/ai/openai-chat-completions.ts'
import { backupDatabase, expectedSchemaVersion, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'
import {
  buildPrevisitArtifacts,
  screenPlaceholderRedFlags,
} from '../src/modules/outpatient/domain/previsit.ts'
import type { createClinMeshRuntime } from '../src/runtime.ts'
import {
  commandHeaders,
  createRegisteredCase,
  createTriagedCase,
  signIn,
} from './fixtures/outpatient-workflow-http-helpers.ts'
import { readVisionReply } from '../src/infrastructure/ai/previsit-vision-result.ts'
import { parsePrevisitRecognition } from '../src/modules/outpatient/domain/previsit-ai.ts'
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
    previsitTrialEntry?: boolean
    trustedOrigins?: string[]
    ai?: Parameters<typeof createClinMeshRuntime>[0]['ai']
    previsitVision?: Parameters<typeof createClinMeshRuntime>[0]['previsitVision']
    chatCompletionsProvider?: JsonChatCompletionsProvider
    previsitWorkbenchOnly?: boolean
    llmAllowPrivateHosts?: string[]
    localProviders?: Parameters<typeof createClinMeshRuntime>[0]['localProviders']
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
      ...(options.previsitTrialEntry !== undefined ? { previsitTrialEntry: options.previsitTrialEntry } : {}),
      ...(options.previsitVision === undefined ? {} : { previsitVision: options.previsitVision }),
      ...(options.ai === undefined ? {} : { ai: options.ai }),
      ...(options.chatCompletionsProvider !== undefined ? { chatCompletionsProvider: options.chatCompletionsProvider } : {}),
      previsitWorkbenchOnly: options.previsitWorkbenchOnly === true,
      ...(options.llmAllowPrivateHosts !== undefined ? { llmAllowPrivateHosts: options.llmAllowPrivateHosts } : {}),
      ...(options.localProviders !== undefined ? { localProviders: options.localProviders } : {}),
    })
    runtimes.push(runtime)
    return { databasePath, dir, password, runtime }
  }

  async function issueEntry(
    runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
    cookie: string,
    registrationId: string,
    extraHeaders: Record<string, string> = {},
  ) {
    return runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
      method: 'POST',
      headers: {
        ...commandHeaders(cookie),
        ...extraHeaders,
      },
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

  it('全链路：一次性兑换、脱敏上下文零 PHI、乐观锁、提前提交、严格按挂号/分诊顺序排队（无红旗插队）、接诊自动绑定与 7 项草稿产出', async () => {
    const { password, runtime } = await createPrevisitRuntime()
    const regCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', password)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)

    // 先挂患者 A，再挂填写胸痛主诉的患者 B -> 预问诊红旗机制已取消，队列严格按到达顺序与分诊分级排序，不插队置顶 B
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
    expect(submittedView.redFlags).toEqual([])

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

    // 挂号记录与分诊队列展示中性预问诊状态（hasRedFlags=false），待分诊队列严格按挂号到达顺序排列（A 在 B 前）
    const regQueue = registrationQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/registrations?page=1&pageSize=20', {
        headers: { cookie: regCookie },
      })).json(),
    )
    const caseARegItem = regQueue.items.find(i => i.registrationId === caseA.registration.registrationId)!
    const caseBRegItem = regQueue.items.find(i => i.registrationId === caseB.registration.registrationId)!
    expect(caseBRegItem.previsit?.hasRedFlags).toBe(false)
    expect(caseBRegItem.previsit?.status).toBe('submitted')
    const caseAId = caseARegItem.caseId
    const caseBId = caseBRegItem.caseId

    const triageQueue = triageQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/triage/queue?status=pending&page=1&pageSize=20', {
        headers: { cookie: triageCookie },
      })).json(),
    )
    expect(triageQueue.items[0]?.caseId).toBe(caseAId)
    expect(triageQueue.items.find(item => item.caseId === caseBId)?.previsit?.hasRedFlags).toBe(false)

    // 完成 A 和 B 的同级分诊，检查医生候诊队列仍保持 A 在 B 前（不因预问诊插队）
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
    expect(waitingQueue.items[0]?.caseId).toBe(caseAId)
    const caseBWaiting = waitingQueue.items.find(item => item.caseId === caseBId)!
    expect(caseBWaiting.previsit?.hasRedFlags).toBe(false)

    // 接诊前医生不可读预问诊小结（409）
    const preAcceptSummary = await runtime.app.request(`/api/his/v1/doctor/cases/${caseBId}/previsit`, {
      headers: { cookie: doctorCookie },
    })
    expect(preAcceptSummary.status).toBe(409)
    const readDoctorChat = () => runtime.app.request('/api/agents/previsit/' + pageId, {
      headers: { cookie: doctorCookie },
    })
    expect((await readDoctorChat()).status).toBe(404)

    // 医生开始首诊 -> 自动绑定并锁死患者端 H5 写入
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
    expect(await (await readDoctorChat()).json()).toMatchObject({ status: 'bound', turns: [], calls: [] })
    const session = summary.sessions[0]!
    expect(session.status).toBe('bound')
    expect(session.respondent).toBe('family')
    expect(session.redFlags).toEqual([])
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

  it('CLINMESH_PATIENT_PUBLIC_ORIGIN 自动纳入可信 Origin、预问诊不再触发红旗筛查且 db:restore 撤销会话', async () => {
    // 1. 红旗筛查已全面停用，任何文本均返回空数组
    expect(screenPlaceholderRedFlags({
      kind: 'placeholder-v1',
      chiefComplaint: '轻度乏力 2 天，否认胸痛、呼吸困难、晕厥，无黑便',
    })).toEqual([])
    expect(screenPlaceholderRedFlags({
      kind: 'placeholder-v1',
      chiefComplaint: '无发热但持续胸痛 2 小时，不伴晕厥',
    })).toEqual([])
    expect(screenPlaceholderRedFlags({
      kind: 'placeholder-v1',
      chiefComplaint: '胸痛无缓解，伴呼吸困难',
    })).toEqual([])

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

    const submitFirst = await runtime.app.request('/api/patient-channel/previsit', {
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
    expect(submitFirst.status).toBe(200)
    expect(previsitIntakeViewSchema.parse(await submitFirst.json()).redFlags).toEqual([])

    // 取消红旗插队后，待分诊队列严格保持先挂号者 A 在前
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
    expect(triageBeforeReissue.items[0]?.caseId).toBe(caseAId)
    expect(triageBeforeReissue.items.find(i => i.caseId === caseBId)?.previsit?.hasRedFlags).toBe(false)

    // 3. 重签新码并重新提交，队列顺序与最新会话状态保持一致
    const issued2 = issueEntryResponseSchema.parse(
      await (await issueEntry(runtime, regCookie, caseB.registration.registrationId)).json(),
    )
    const exchanged2 = await exchangeEntry(runtime, issued2.entryToken!, patientOrigin)
    expect(exchanged2.status).toBe(200)
    const cookie2 = extractPatientCookie(exchanged2)
    const page2 = exchanged2.headers.get('x-patient-page')!
    const submitSecond = await runtime.app.request('/api/patient-channel/previsit', {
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
    expect(submitSecond.status).toBe(200)
    expect(previsitIntakeViewSchema.parse(await submitSecond.json()).redFlags).toEqual([])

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

  it('visual-v1 临床编排：严禁脑补未作答阴性项、区分明确否认与提前提交，并支持复诊极速路径（无红旗输出）', () => {
    const cardioContext = {
      departmentId: 'department-cardiology',
      departmentNameZh: '心血管内科',
      departmentNameEn: 'Cardiology',
      visitKind: 'initial' as const,
      ageBand: 'adult' as const,
      sex: 'male' as const,
    }

    // 1. 提前交卷时未填过敏与慢病 -> 严禁脑补阴性，写入待补问
    const earlyArtifacts = buildPrevisitArtifacts(
      'self',
      {
        kind: 'visual-v1',
        selectedComplaints: ['chest_pain'],
        selectedBodyParts: ['chest_center', 'right_arm'],
        selectedQualities: [],
        selectedFollowUps: [],
        deniedFollowUpGroups: [],
        allergyStatus: 'unanswered',
        selectedAllergies: [],
        chronicStatus: 'unanswered',
        selectedChronic: [],
        dynamicFollowUpAnswers: [],
        dynamicDeniedSummaries: [],
        agentFindings: [],
        matchedDiseasePacks: [],
        revisitNeeds: [],
        revisitRedFlags: [],
        lastCompletedStep: 2,
        submittedEarly: true,
      },
      cardioContext,
    )
    expect(earlyArtifacts.redFlags).toEqual([])
    expect(earlyArtifacts.clinicalDraft.chiefComplaint).toContain('胸骨后 / 心前区、右肩 / 右臂 / 右手')
    expect(earlyArtifacts.clinicalDraft.allergyHistory).toBeUndefined()
    expect(earlyArtifacts.clinicalDraft.priorMedicalHistory).toBeUndefined()
    expect(earlyArtifacts.pendingFollowUps.some(item => item.id === 'allergy-history' && item.reason === 'submitted-early')).toBe(true)

    // 2. 完整作答含明确否认分组、家族史、过敏与红旗 -> 仅写入明确否认项与 7 项白名单字段
    const fullArtifacts = buildPrevisitArtifacts(
      'family',
      {
        kind: 'visual-v1',
        selectedComplaints: ['chest_pain'],
        selectedBodyParts: ['chest_center', 'left_arm'],
        severityScore: 7,
        duration: '2 ~ 3 天',
        timing: '活动/走路后加重',
        selectedQualities: ['squeezing'],
        selectedFollowUps: ['sweat', 'fam_cad'],
        deniedFollowUpGroups: ['cardio_trigger'],
        allergyStatus: 'none-known',
        selectedAllergies: [],
        chronicStatus: 'reported',
        selectedChronic: ['高血压', '高血脂'],
        preVisitMedication: '已按时服降压/降脂药',
        dynamicFollowUpAnswers: [],
        dynamicDeniedSummaries: [],
        agentFindings: [],
        matchedDiseasePacks: [],
        revisitNeeds: [],
        revisitRedFlags: [],
        lastCompletedStep: 5,
      },
      cardioContext,
    )
    expect(fullArtifacts.redFlags).toEqual([])
    expect(fullArtifacts.clinicalDraft.chiefComplaint).toBe('患者诊前自述：胸骨后 / 心前区、左肩 / 左臂 / 左手 胸痛 / 胸口发紧（2 ~ 3 天）')
    expect(fullArtifacts.clinicalDraft.historyOfPresentIllness).toContain('明确否认：劳累诱发、向左肩臂放射及静息持续剧痛')
    expect(fullArtifacts.clinicalDraft.allergyHistory).toBe('患者诊前自述：无已知药物过敏')
    expect(fullArtifacts.clinicalDraft.priorMedicalHistory).toBe('患者诊前自述：既往慢病史：高血压、高血脂；来院前用药：已按时服降压/降脂药')
    expect(fullArtifacts.clinicalDraft.familyHistory).toBe('患者诊前自述：父母或亲属年轻时得过心梗 / 高血脂')
    expect(fullArtifacts.openingPrompt).toContain('胸骨后 / 心前区')

    // 3. 慢病复诊极速路径
    const revisitArtifacts = buildPrevisitArtifacts(
      'self',
      {
        kind: 'visual-v1',
        selectedComplaints: [],
        selectedBodyParts: [],
        selectedQualities: [],
        selectedFollowUps: [],
        deniedFollowUpGroups: [],
        allergyStatus: 'unanswered',
        selectedAllergies: [],
        chronicStatus: 'unanswered',
        selectedChronic: [],
        dynamicFollowUpAnswers: [],
        dynamicDeniedSummaries: [],
        agentFindings: [],
        matchedDiseasePacks: [],
        revisitChange: '总体平稳，无明显不适',
        revisitAdherence: '每天按时规律服药',
        revisitNeeds: ['继续开原处方药'],
        revisitRedFlags: [],
      },
      { ...cardioContext, visitKind: 'revisit' },
    )
    expect(revisitArtifacts.redFlags).toEqual([])
    expect(revisitArtifacts.clinicalDraft.chiefComplaint).toBe('患者诊前自述：慢病复诊（继续开原处方药）')
    expect(revisitArtifacts.clinicalDraft.historyOfPresentIllness).toContain('每天按时规律服药')
  })

  it('HTTP 端到端支持 visual-v1 提交、医生接诊绑定及结构化草稿回流', async () => {
    const patientOrigin = 'http://patient.local'
    const { runtime, password } = await createPrevisitRuntime({ patientPublicOrigin: patientOrigin })
    const regCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)

    const triaged = await createTriagedCase(runtime, password)
    const issued = issueEntryResponseSchema.parse(
      await (await issueEntry(runtime, regCookie, triaged.registration.registrationId)).json(),
    )
    const exchanged = await exchangeEntry(runtime, issued.entryToken!, patientOrigin)
    expect(exchanged.status).toBe(200)
    const patientCookie = extractPatientCookie(exchanged)
    const pageId = exchanged.headers.get('x-patient-page')!

    // 无模型配置时 /assist 无感走规则兜底
    const ruleAssistRes = await runtime.app.request('/api/patient-channel/previsit/assist', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: patientCookie,
        origin: patientOrigin,
        'x-patient-page': pageId,
      },
      body: JSON.stringify({
        mode: 'followups',
        respondent: 'self',
        selectedComplaints: ['abd_pain'],
        selectedBodyParts: ['ruq'],
      }),
    })
    expect(ruleAssistRes.status).toBe(200)
    const ruleAssist = previsitAssistResponseSchema.parse(await ruleAssistRes.json())
    expect(ruleAssist.source).toBe('rules')
    expect(ruleAssist.groups?.[0]?.id).toBe('gi_ruq_trigger')

    const postRes = await runtime.app.request('/api/patient-channel/previsit', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: patientCookie,
        origin: patientOrigin,
        'x-patient-page': pageId,
      },
      body: JSON.stringify({
        action: 'submit',
        expectedRevision: 0,
        respondent: 'self',
        content: {
          kind: 'visual-v1',
          selectedComplaints: ['abd_pain'],
          selectedBodyParts: ['ruq'],
          severityScore: 6,
          duration: '半天 ~ 1 天',
          timing: '吃油腻/饭后加重',
          selectedQualities: ['colicky'],
          selectedFollowUps: ['fatty_food', 'fever_jaundice'],
          deniedFollowUpGroups: [],
          dynamicFollowUpAnswers: [{ id: 'ai_posture', label: '右侧卧位时右上腹更胀' }],
          dynamicDeniedSummaries: [],
          allergyStatus: 'reported',
          selectedAllergies: ['青霉素类'],
          chronicStatus: 'none',
          selectedChronic: [],
          preVisitMedication: '未自行服药',
          revisitNeeds: [],
          revisitRedFlags: [],
          lastCompletedStep: 5,
        },
      }),
    })
    expect(postRes.status).toBe(200)
    const view = previsitIntakeViewSchema.parse(await postRes.json())
    expect(view.content?.kind).toBe('visual-v1')
    expect(view.redFlags).toEqual([])

    const waitingQueue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue?view=waiting&page=1&pageSize=20', {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    const waitingItem = waitingQueue.items[0]!
    const startRes = await runtime.app.request(`/api/his/v1/encounters/${waitingItem.encounterId}/actions/start-first-visit`, {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${waitingItem.encounterId}`]: waitingItem.encounterVersion,
          [`Task/${waitingItem.taskId}`]: waitingItem.taskVersion,
        },
        input: {},
      }),
    })
    expect(startRes.status).toBe(200)

    const summaryRes = await runtime.app.request(`/api/his/v1/doctor/cases/${waitingItem.caseId}/previsit`, {
      headers: { cookie: doctorCookie },
    })
    expect(summaryRes.status).toBe(200)
    const summary = previsitSummarySchema.parse(await summaryRes.json())
    expect(summary.sessions[0]?.clinicalDraft.chiefComplaint).toContain('右上腹')
    expect(summary.sessions[0]?.clinicalDraft.historyOfPresentIllness).toContain('右侧卧位时右上腹更胀')
    expect(summary.sessions[0]?.clinicalDraft.allergyHistory).toBe('患者诊前自述：对青霉素类过敏')
    expect(summary.sessions[0]?.clinicalDraft.priorMedicalHistory).toContain('否认常见慢性病史')
  })

  it('/api/patient-channel/previsit/assist 复用 ClinMesh 模型通道、脱敏入参、按结构校验并在异常时自动降级规则引擎', async () => {
    const patientOrigin = 'http://patient.local'
    let llmBehavior: 'ok-followups' | 'ok-interject' | 'unsafe-diagnosis' | 'throw' = 'ok-followups'
    const capturedPayloads: unknown[] = []

    const syntheticProvider: JsonChatCompletionsProvider = {
      completeJson: async (input) => {
        capturedPayloads.push(input.userPayload)
        if (llmBehavior === 'throw') {
          throw new Error('upstream provider unavailable')
        }
        let payload: unknown
        if (llmBehavior === 'ok-followups') {
          payload = {
            groups: [
              {
                id: 'effort_relief',
                title: 'AI 动态追问：发作与缓解规律',
                denyLabel: '以上都没有（明确否认）',
                deniedSummary: '体位变化及深呼吸诱发',
                options: [
                  {
                    id: 'deep_breath',
                    title: '深吸气或按压胸口时更痛',
                    desc: '帮医生区分胸壁肌肉与内脏来源',
                    familyHistory: false,
                  },
                ],
              },
            ],
          }
          expect(input.validate?.(payload)).toBe(true)
        } else if (llmBehavior === 'ok-interject') {
          payload = {
            explanation: '「压榨感」就像胸口压着石头一样发闷发紧，已帮您记下昨晚伴出冷汗。',
            capturedNote: '昨晚爬楼梯后出冷汗',
          }
          expect(input.validate?.(payload)).toBe(true)
        } else {
          // 内容由提示词引导，校验结构
          payload = {
            explanation: '高度怀疑为急性心肌梗死，建议服用阿司匹林和硝酸甘油。',
            capturedNote: '胸痛',
          }
          expect(input.validate?.(payload)).toBe(true)
        }
        return { content: JSON.stringify(payload), model: 'synthetic-test' }
      },
    }

    const { runtime, password } = await createPrevisitRuntime({
      patientPublicOrigin: patientOrigin,
      chatCompletionsProvider: syntheticProvider,
    })
    const regCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const triaged = await createTriagedCase(runtime, password)
    const issued = issueEntryResponseSchema.parse(
      await (await issueEntry(runtime, regCookie, triaged.registration.registrationId)).json(),
    )
    const exchanged = await exchangeEntry(runtime, issued.entryToken!, patientOrigin)
    const patientCookie = extractPatientCookie(exchanged)
    const pageId = exchanged.headers.get('x-patient-page')!

    const postAssist = (body: Record<string, unknown>) => runtime.app.request('/api/patient-channel/previsit/assist', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: patientCookie,
        origin: patientOrigin,
        'x-patient-page': pageId,
      },
      body: JSON.stringify(body),
    })

    // 1. 合法 LLM 动态追问 -> 返回 source='llm'，控制在 2 组以内且不含红旗分组，入参不含姓名或患者 ID
    const llmFollowRes = await postAssist({
      mode: 'followups',
      respondent: 'self',
      selectedComplaints: ['chest_pain'],
      selectedBodyParts: ['chest_center'],
      severityScore: 6,
    })
    expect(llmFollowRes.status, await llmFollowRes.clone().text()).toBe(200)
    const llmFollow = previsitAssistResponseSchema.parse(await llmFollowRes.json())
    expect(llmFollow.source).toBe('llm')
    expect(llmFollow.groups?.length).toBeLessThanOrEqual(2)
    expect(llmFollow.groups?.[0]?.id).toBe('ai_effort_relief')
    expect(llmFollow.redFlags).toEqual([])
    expect(JSON.stringify(capturedPayloads[0])).not.toContain('patientId')

    // 2. 合法 LLM 非线性插话解释 -> 返回 source='llm' 并抽取客观补充
    llmBehavior = 'ok-interject'
    const llmInterjectRes = await postAssist({
      mode: 'interject',
      respondent: 'self',
      selectedComplaints: ['chest_pain'],
      selectedBodyParts: ['chest_center'],
      message: '什么是压榨感？我昨晚爬楼梯还出了冷汗',
    })
    expect(llmInterjectRes.status).toBe(200)
    const llmInterject = previsitAssistResponseSchema.parse(await llmInterjectRes.json())
    expect(llmInterject.source).toBe('llm')
    expect(llmInterject.capturedNote).toBe('昨晚爬楼梯后出冷汗')

          // 内容由提示词引导，校验结构
    llmBehavior = 'unsafe-diagnosis'
    const unsafeRes = await postAssist({
      mode: 'interject',
      respondent: 'self',
      selectedComplaints: ['chest_pain'],
      selectedBodyParts: ['chest_center'],
      message: '我是不是得心梗了，要不要先吃药？',
    })
    expect(unsafeRes.status).toBe(200)
    const unsafeFallback = previsitAssistResponseSchema.parse(await unsafeRes.json())
    expect(unsafeFallback.source).toBe('llm')
    expect(unsafeFallback.explanation).toContain('阿司匹林')

    // 4. LLM 故障/超时 -> 不报错、不卡壳，自动退回规则引擎
    llmBehavior = 'throw'
    const faultRes = await postAssist({
      mode: 'followups',
      respondent: 'self',
      selectedComplaints: ['chest_pain'],
      selectedBodyParts: ['chest_center'],
    })
    expect(faultRes.status).toBe(200)
    const faultFallback = previsitAssistResponseSchema.parse(await faultRes.json())
    expect(faultFallback.source).toBe('rules')
    expect((faultFallback.groups?.length ?? 0) > 0).toBe(true)

    // 5. 拒绝作用域覆盖注入
    const overrideRes = await postAssist({
      mode: 'followups',
      respondent: 'self',
      patientId: 'forged-patient',
    })
    expect(overrideRes.status).toBe(403)
  })

  it('模型可主动收尾，空字段不能绕过重复校验，冲突核对不调用模型', async () => {
    const prompts: string[] = []
    const validations: boolean[] = []
    const { runtime } = await createPrevisitRuntime({
      previsitTrialEntry: true,
      chatCompletionsProvider: {
        async completeJson(input) {
          const text = (input.userPayload as { latestUserMessage: string }).latestUserMessage
          prompts.push(text)
          const response = {
            action: 'ask', questionTool: 'ask_free_text', assistantMessage: '还有其他不适吗？',
            clinicalFocus: '', capturedNote: '', keepCurrentWidgets: false, widgets: [],
            interpretation: { intent: 'answer', nextField: '', facts: [] },
          }
          if (text === '左耳') {
            validations.push(Boolean(input.validate?.({ ...response, assistantMessage: '您主要想看哪方面不舒服？' })))
          }
          if (text === '今天就聊到这儿吧') {
            response.action = 'complete'
            response.questionTool = 'none'
            response.assistantMessage = '好的，请核对后提交。'
            response.interpretation.intent = 'finish'
          }
          validations.push(Boolean(input.validate?.(response)))
          return { model: 'synthetic', content: JSON.stringify(response) }
        },
      },
    })
    const headers = { origin: 'http://localhost', 'content-type': 'application/json' }
    const issued = await runtime.app.request('/api/patient-channel/previsit/trial', {
      method: 'POST', headers, body: JSON.stringify({ profile: 'cardiology' }),
    })
    const exchanged = await exchangeEntry(runtime, (await issued.json() as { entryToken: string }).entryToken)
    const send = async (latestUserMessage: string, turnNumber: number, selectedComplaints: string[] = []) => {
      const response = await runtime.app.request('/api/patient-channel/previsit/assist', {
        method: 'POST', headers: { ...headers, cookie: exchanged.headers.get('set-cookie')!.split(';')[0]!, 'x-patient-page': exchanged.headers.get('x-patient-page')! },
        body: JSON.stringify({ mode: 'turn', respondent: 'self', latestUserMessage, turnNumber, selectedComplaints }),
      })
      return previsitAssistResponseSchema.parse(await response.json())
    }
    expect((await send('耳鸣', 1)).widgets?.[0]?.title).toBe('本次就诊重点')
    await send('耳鸣或听力下降', 2)
    await send('左耳', 3, ['ear_hearing'])
    expect((await send('右耳', 4)).widgets?.[0]?.id).toBe('verify_fact')
    expect(await send('今天就聊到这儿吧', 5)).toMatchObject({ action: 'complete', source: 'llm' })
    expect(prompts).toEqual(['耳鸣或听力下降', '左耳', '今天就聊到这儿吧'])
    expect(validations).toEqual([true, false, true, true])
  })

  it('Agent 动态轮次 mode="turn" 遵循对话为主克制出组件、支持中途精简问答与离线通俗答疑', async () => {
    const patientOrigin = 'http://192.168.1.92:51888'
    let llmMode: 'off' | 'ok-sputum' | 'pure-chat' | 'ok-interject-q' | 'unsafe' = 'off'
    const capturedRequiredKeys: Array<readonly string[]> = []

    const syntheticProvider: JsonChatCompletionsProvider = {
      completeJson: async (input) => {
        capturedRequiredKeys.push((input.jsonSchema.required as string[] | undefined) ?? [])
        if (llmMode === 'off') throw new Error('fallback to smart rules')
        if (llmMode === 'ok-interject-q') {
          const userMsg = (input.userPayload as { latestUserMessage?: string }).latestUserMessage ?? ''
          const interjectPayload = userMsg.includes('过敏')
            ? {
                assistantMessage: '药物过敏指吃药或输液后起皮疹、瘙痒或喘憋等反应，如青霉素、头孢等。',
                capturedNote: '',
                keepCurrentWidgets: true,
              }
            : {
                assistantMessage: '常见慢病包括高血压、糖尿病、冠心病、高血脂、哮喘等长期需要服药或复查的疾病；如果有就点对应选项。',
                capturedNote: '',
                keepCurrentWidgets: true,
              }
          expect(input.schemaName).toBe('previsit_intake_assist')
          expect(input.jsonSchema.required).toEqual(['assistantMessage', 'capturedNote', 'keepCurrentWidgets'])
          expect(input.validate?.(interjectPayload)).toBe(true)
          return { content: JSON.stringify(interjectPayload), model: 'synthetic-interject' }
        }
        if (llmMode === 'unsafe') {
          const unsafePayload = {
            action: 'ask',
            assistantMessage: '高度怀疑为急性心肌梗死，建议立刻服用阿司匹林。',
            clinicalFocus: '诊断建议',
            keepCurrentWidgets: false,
            capturedNote: '',
            positiveFindings: [],
            deniedFindings: [],
            inferredDuration: '',
            widgets: [],
          }
          expect(input.validate?.(unsafePayload)).toBe(true)
          return { content: JSON.stringify(unsafePayload), model: 'synthetic-test' }
        }
        if (llmMode === 'pure-chat') {
          const chatPayload = {
            action: 'ask',
            assistantMessage: '收到，平时爬楼时胸口发紧会更明显吗？直接回复我就行。',
            clinicalFocus: '自然对话追问',
            keepCurrentWidgets: false,
            capturedNote: '偶发胸口发紧',
            positiveFindings: [],
            deniedFindings: [],
            inferredDuration: '',
            widgets: [],
          }
          expect(input.validate?.(chatPayload)).toBe(true)
          return { content: JSON.stringify(chatPayload), model: 'synthetic-chat' }
        }
        const okPayload = {
          action: 'ask',
          assistantMessage: '收到发烧和咳嗽。如果有咳痰，帮我点一下最接近的颜色：',
          clinicalFocus: '痰液性状色卡',
          keepCurrentWidgets: false,
          capturedNote: '咳嗽伴发烧两天',
          positiveFindings: ['发热伴咳嗽'],
          deniedFindings: [],
          inferredDuration: '2 ~ 3 天',
          widgets: [
            {
              kind: 'swatch_select',
              id: 'ai_sputum',
              title: '痰液颜色最接近哪种？',
              hint: '',
              defaultView: '',
              scaleType: '',
              min: 0,
              max: 0,
              step: 0,
              unit: '',
              defaultValue: 0,
              multi: false,
              layout: 'cards',
              denyLabel: '干咳无痰',
              deniedSummary: '黄脓痰及咯血',
              durationOptions: [],
              timingOptions: [],
              options: [
                { id: 'clear', title: '清稀白痰', desc: '常见病毒或气道刺激', swatch: 'clear', familyHistory: false },
                { id: 'blood', title: '痰中带血或咯血', desc: '重要呼吸道线索', swatch: 'red', familyHistory: false },
              ],
            },
          ],
        }
        expect(input.validate?.(okPayload)).toBe(true)
        return { content: JSON.stringify(okPayload), model: 'synthetic-agent' }
      },
    }

    const { runtime, password } = await createPrevisitRuntime({
      patientPublicOrigin: patientOrigin,
      chatCompletionsProvider: syntheticProvider,
    })
    const regCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    async function newSession() {
      const triaged = await createTriagedCase(runtime, password)
      const issued = issueEntryResponseSchema.parse(
        await (await issueEntry(runtime, regCookie, triaged.registration.registrationId)).json(),
      )
      const exchanged = await exchangeEntry(runtime, issued.entryToken!, patientOrigin)
      return { cookie: extractPatientCookie(exchanged), 'x-patient-page': exchanged.headers.get('x-patient-page')! }
    }
    let sessionHeaders = await newSession()
    const postTurn = (body: Record<string, unknown>) => runtime.app.request('/api/patient-channel/previsit/assist', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...sessionHeaders,
        origin: patientOrigin,
      },
      body: JSON.stringify({
        mode: 'turn',
        respondent: 'self',
        turnNumber: 1,
        transcript: [],
        askedWidgetKinds: [],
        agentFindings: [],
        allergyStatus: 'unanswered',
        chronicStatus: 'unanswered',
        ...body,
      }),
    })

    // 1. 血压偏高患者（无局部痛）-> 每轮克制仅下发 1 个单选轻量 choice_cards（<=4 项），绝不下发 body_atlas 或疼痛滑块
    const bpRes = await postTurn({
      selectedComplaints: ['bp_high'],
      latestUserMessage: '体检发现血压 156/98，不痛不晕',
    })
    expect(bpRes.status, await bpRes.clone().text()).toBe(200)
    const bpTurn = previsitAssistResponseSchema.parse(await bpRes.json())
    expect(bpTurn.action).toBe('ask')
    expect(bpTurn.widgets?.map(w => w.kind)).toEqual(['choice_cards'])
    expect(bpTurn.widgets?.[0]?.kind === 'choice_cards' && !bpTurn.widgets[0].multi && bpTurn.widgets[0].layout === 'capsules').toBe(true)
    expect(bpTurn.widgets?.[0]?.kind === 'choice_cards' && bpTurn.widgets[0].options.length).toBeLessThanOrEqual(4)
    expect(bpTurn.widgets?.some(w => w.kind === 'body_atlas' || w.kind === 'scale_slider')).toBe(false)

    // 2. 胸痛患者（未说具体部位）-> 首轮恢复正面人体定位图（body_atlas），方便点选胸口与肩臂放射部位
    const chestRes = await postTurn({
      selectedComplaints: ['chest_pain'],
      latestUserMessage: '爬楼胸口发紧 2 周',
    })
    const chestTurn = previsitAssistResponseSchema.parse(await chestRes.json())
    expect(chestTurn.widgets?.map(w => w.kind)).toEqual(['body_atlas'])
    expect(chestTurn.widgets?.[0]?.id).toBe('chest_atlas')
    expect(chestTurn.widgets?.[0]?.kind === 'body_atlas' && chestTurn.widgets[0].defaultView).toBe('front')

    // 3. 已明确说“右上腹”+拉肚子 -> 跳过位置定位，下发轻量大便性状单选 choice_cards；笼统“肚子痛”问腹部位置选项
    sessionHeaders = await newSession()
    const giRes = await postTurn({
      selectedComplaints: [],
      latestUserMessage: '拉肚子两天，右上腹隐隐作痛',
    })
    const giTurn = previsitAssistResponseSchema.parse(await giRes.json())
    expect(giTurn.widgets?.map(w => w.kind)).toEqual(['choice_cards'])
    expect(giTurn.widgets?.[0]?.id).toBe('stool_char')

    const vagueAbdRes = await postTurn({
      selectedComplaints: [],
      latestUserMessage: '肚子痛了一上午',
    })
    const vagueAbdTurn = previsitAssistResponseSchema.parse(await vagueAbdRes.json())
    expect(vagueAbdTurn.widgets?.map(w => w.kind)).toEqual(['choice_cards'])
    expect(vagueAbdTurn.widgets?.[0]?.id).toBe('abdomen_loc')

    // 4. 保留痰液色卡，缺少选项的普通是非问句补上快捷回复
    llmMode = 'ok-sputum'
    const llmTurnRes = await postTurn({
      selectedComplaints: [],
      latestUserMessage: '咳嗽发烧两天了',
    })
    expect(llmTurnRes.status).toBe(200)
    const llmTurn = previsitAssistResponseSchema.parse(await llmTurnRes.json())
    expect(llmTurn.source).toBe('llm')
    expect(llmTurn.widgets?.map(w => w.kind)).toEqual(['swatch_select'])
    expect(llmTurn.factPatch?.capturedNote).toBe('咳嗽伴发烧两天')

    llmMode = 'pure-chat'
    const pureChatRes = await postTurn({
      selectedComplaints: [],
      latestUserMessage: '最近胸口偶尔发紧',
    })
    expect(pureChatRes.status).toBe(200)
    const pureChatTurn = previsitAssistResponseSchema.parse(await pureChatRes.json())
    expect(pureChatTurn.source).toBe('llm')
    expect(pureChatTurn.action).toBe('ask')
    expect(pureChatTurn.widgets).toMatchObject([{
      kind: 'choice_cards', multi: false, options: [{ title: '是的' }, { title: '不是' }, { title: '说不清' }],
    }])

          // 内容由提示词引导，校验结构
    llmMode = 'unsafe'
    const unsafeTurnRes = await postTurn({
      selectedComplaints: ['chest_pain'],
      latestUserMessage: '胸痛，我担心是心梗',
    })
    const unsafeTurn = previsitAssistResponseSchema.parse(await unsafeTurnRes.json())
    expect(unsafeTurn.source).toBe('llm')
    expect(unsafeTurn.assistantMessage).toContain('阿司匹林')

    // 6. 模型在第 5、8 轮都可继续追问
    llmMode = 'pure-chat'
    const midContinueRes = await postTurn({
      turnNumber: 5,
      latestUserMessage: '平时很少活动',
    })
    expect(previsitAssistResponseSchema.parse(await midContinueRes.json()).action).toBe('ask')

    llmMode = 'ok-sputum'
    const ceilingRes = await postTurn({
      turnNumber: 8,
      latestUserMessage: '都说完了',
    })
    const ceilingTurn = previsitAssistResponseSchema.parse(await ceilingRes.json())
    expect(ceilingTurn.action).toBe('ask')
    expect(ceilingTurn.widgets?.map(w => w.kind)).toEqual(['swatch_select'])

    // 7. 中途插话提问“慢病有哪些”：模型在线时走超轻 3 字段 schema（仍统一记入 previsit_intake_assist 账本），离线时走通俗规则问答，绝不重复机械模板或污染病情摘要
    llmMode = 'ok-interject-q'
    const llmAskRes = await postTurn({
      turnNumber: 3,
      isInterjection: true,
      latestUserMessage: '慢病有哪些',
    })
    expect(llmAskRes.status).toBe(200)
    const llmAsk = previsitAssistResponseSchema.parse(await llmAskRes.json())
    expect(llmAsk.source).toBe('llm')
    expect(llmAsk.keepCurrentWidgets).toBe(true)
    expect(llmAsk.assistantMessage).toContain('高血压')
    expect(llmAsk.factPatch?.capturedNote).toBeUndefined()
    expect(capturedRequiredKeys).toContainEqual(['assistantMessage', 'capturedNote', 'keepCurrentWidgets'])

    // 同轮连续追问另一个问题（“什么是过敏”）：taskId 互不冲突，绝不复读上一题缓存回复
    const llmAsk2Res = await postTurn({
      turnNumber: 3,
      isInterjection: true,
      latestUserMessage: '什么是过敏',
    })
    expect(llmAsk2Res.status).toBe(200)
    const llmAsk2 = previsitAssistResponseSchema.parse(await llmAsk2Res.json())
    expect(llmAsk2.source).toBe('llm')
    expect(llmAsk2.assistantMessage).toContain('青霉素')
    expect(llmAsk2.assistantMessage).not.toBe(llmAsk.assistantMessage)

    llmMode = 'off'
    const ruleAskRes = await postTurn({
      turnNumber: 3,
      isInterjection: true,
      latestUserMessage: '慢病有哪些',
    })
    expect(ruleAskRes.status).toBe(200)
    const ruleAsk = previsitAssistResponseSchema.parse(await ruleAskRes.json())
    expect(ruleAsk.source).toBe('rules')
    expect(ruleAsk.keepCurrentWidgets).toBe(true)
    expect(ruleAsk.assistantMessage).toContain('高血压')
    expect(ruleAsk.assistantMessage).not.toContain('顺手记入诊前补充说明')
    expect(ruleAsk.factPatch?.capturedNote).toBeUndefined()
  })

  it('中途插话按句预览，患者端断开后停止推理，不继续发出卡片或摘要', async () => {
    const origin = 'http://patient.local'
    const aborted = vi.fn()
    const { runtime, password } = await createPrevisitRuntime({
      patientPublicOrigin: origin,
      chatCompletionsProvider: {
        async completeJson(input) {
          input.onTextDelta?.('{"assistantMessage":"这是指气不够用。还没说完')
          return new Promise<never>((_resolve, reject) => {
            input.signal!.addEventListener('abort', () => {
              aborted()
              reject(input.signal!.reason)
            }, { once: true })
          })
        },
      },
    })
    const registrar = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const visit = await createRegisteredCase(runtime, password)
    const issued = issueEntryResponseSchema.parse(await (await issueEntry(runtime, registrar, visit.registration.registrationId)).json())
    const exchanged = await exchangeEntry(runtime, issued.entryToken!, origin)
    const response = await runtime.app.request('/api/patient-channel/previsit/assist', {
      method: 'POST',
      headers: {
        origin, cookie: extractPatientCookie(exchanged), 'content-type': 'application/json',
        accept: 'text/event-stream', 'x-patient-page': exchanged.headers.get('x-patient-page')!,
      },
      body: JSON.stringify({ mode: 'turn', respondent: 'self', turnNumber: 1, isInterjection: true, latestUserMessage: '气短是什么？' }),
    })
    const reader = response.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: {"type":"preview","text":"这是指气不够用。"}\n\n')
    await reader.cancel()
    expect(aborted).toHaveBeenCalledOnce()
  })

  it('采集包只提供上下文，模型可自由追问、选卡和收尾，失败时保留原规则', async () => {
    const origin = 'http://192.168.1.93:51888'
    const payloads: unknown[] = []
    const schemas: unknown[] = []
    const { runtime, password } = await createPrevisitRuntime({
      patientPublicOrigin: origin,
      chatCompletionsProvider: {
        completeJson: async input => {
          payloads.push(input.userPayload)
          schemas.push(input.jsonSchema)
          if (payloads.length === 4) throw new Error('provider unavailable')
          const reply = {
            action: payloads.length === 3 ? 'complete' : 'ask',
            assistantMessage: ['方便说说是单侧还是双侧吗？', '声音通常在什么时候最明显？', '已记录，请核对后提交。'][payloads.length - 1],
            clinicalFocus: '当前主诉', keepCurrentWidgets: false,
            positiveFindings: [], deniedFindings: [], capturedNote: '', inferredDuration: '',
            widgets: payloads.length === 2 ? [{
              id: 'when', kind: 'choice_cards', title: '声音最明显的时候', hint: '', defaultView: '', scaleType: '',
              min: 0, max: 0, step: 1, unit: '', defaultValue: 0, multi: false, layout: 'capsules',
              denyLabel: '', deniedSummary: '', durationOptions: [], timingOptions: [],
              options: ['安静时', '运动后'].map((title, i) => ({ title, id: 'time_' + i, desc: '', swatch: '', familyHistory: false })),
            }] : [],
          }
          return { content: JSON.stringify(reply), model: 'synthetic' }
        },
      },
    })
    const registrar = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const visit = await createRegisteredCase(runtime, password)
    const issued = issueEntryResponseSchema.parse(await (await issueEntry(runtime, registrar, visit.registration.registrationId)).json())
    const exchanged = await exchangeEntry(runtime, issued.entryToken!, origin)
    const headers = {
      origin, cookie: extractPatientCookie(exchanged), 'content-type': 'application/json',
      'x-patient-page': exchanged.headers.get('x-patient-page')!,
    }
    const turn = async (turnNumber: number, latestUserMessage: string) => {
      const response = await runtime.app.request('/api/patient-channel/previsit/assist', {
        method: 'POST', headers,
        body: JSON.stringify({
          mode: 'turn', respondent: 'self', turnNumber, selectedComplaints: ['ear_hearing'],
          freeNote: '耳鸣', latestUserMessage, askedWidgetKinds: turnNumber === 3 ? ['choice_cards'] : [],
        }),
      })
      expect(response.status).toBe(200)
      return previsitAssistResponseSchema.parse(await response.json())
    }
    const first = await turn(1, '耳鸣')
    expect(schemas[0]).toMatchObject({ properties: { action: { enum: ['ask', 'complete'] } } })
    expect(first).toMatchObject({ source: 'llm', assistantMessage: '方便说说是单侧还是双侧吗？', widgets: [{ options: [{ title: '左耳' }, { title: '右耳' }, { title: '双耳' }, { title: '说不清' }] }] })
    expect(payloads[0]).toMatchObject({
      patientBackground: {
        matchedDiseasePacks: [
          { packId: 'hearing-loss-tinnitus', suggestedQuestions: expect.arrayContaining([expect.objectContaining({ code: 'ear_sleep' })]) },
        ],
      },
    })
    expect(payloads[0]).not.toHaveProperty('missingRecordFields')
    expect(payloads[0]).not.toHaveProperty('maxTurns')
    expect(JSON.stringify(first)).not.toContain('hearing-loss-tinnitus')
    const second = await turn(2, '只有左侧')
    expect(schemas[1]).toMatchObject({ properties: { action: { enum: ['ask', 'complete'] } } })
    expect(second).toMatchObject({
      source: 'llm', action: 'ask',
      widgets: [{ kind: 'choice_cards', title: '声音最明显的时候', options: [{ title: '安静时' }, { title: '运动后' }] }],
    })
    expect(await turn(3, '安静时')).toMatchObject({ source: 'rules', action: 'ask', widgets: [{ id: 'tail_pre_med' }] })
    expect(await turn(1, '耳鸣')).toMatchObject({
      source: 'rules',
      widgets: [{ kind: 'choice_cards', id: 'ask_onset', multi: false, layout: 'capsules' }],
    })
    const admin = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const read = (cookie: string, suffix = '') => runtime.app.request('/api/agents/previsit' + suffix, { headers: { cookie } })
    expect((await read(registrar)).status).toBe(403)
    const list = await read(admin)
    expect(list.status).toBe(200)
    const [{ sessionId }] = await list.json()
    expect(await (await read(admin, '?q=' + encodeURIComponent('只有左侧'))).json()).toHaveLength(1)
    expect(await (await read(admin, '?q=unrelated')).json()).toEqual([])
    expect((await read(registrar, '/' + sessionId)).status).toBe(403)
    const detail = await (await read(admin, '/' + sessionId)).json()
    expect(detail.turns.map((t: { source: string }) => t.source)).toEqual(['llm', 'llm', 'rules', 'rules'])
    expect(detail.turns[1].patient).toBe('只有左侧')
    expect(detail.turns[0].trace).toMatchObject({
      skills: expect.arrayContaining(['chief-complaint', 'patient-communication']),
      reads: expect.arrayContaining(['get_visit_context', 'get_missing_fields']),
      interaction: 'ask_ear_side', callIds: [detail.calls[0].id],
    })
    expect(detail.turns[1].trace.interaction).toBe('ask_choice')
    expect(detail.turns[2].trace.interaction).toBe('ask_choice')
    expect(detail.turns[0].trace.patientState.facts).toContainEqual(expect.objectContaining({ field: '耳鸣', quote: '耳鸣', turn: 1 }))
    expect(detail.turns[1].trace.patientState.facts).toContainEqual(expect.objectContaining({ field: '患耳侧别', value: '左耳', quote: '只有左侧', turn: 2 }))
    expect(detail.calls[3].status).toBe('ERROR')
    const path = '/' + sessionId + '/' + detail.calls[0].id
    expect((await read(registrar, path)).status).toBe(403)
    const snapshot = await (await read(admin, path)).json()
    expect(snapshot.modelCall.included[1].content).toContain('耳鸣')
    expect(snapshot.modelCall.model).toBe('synthetic')
    expect(JSON.stringify(snapshot)).not.toContain(issued.entryToken!)

  })

  it('实时候诊排队进度（完全按分诊分级与到达顺序，不因预问诊插队）与专病包+既往史联动（手机零泄露、医生端展示协同专病包）', async () => {
    const patientOrigin = 'http://192.168.1.93:51888'
    const { runtime, password } = await createPrevisitRuntime({ patientPublicOrigin: patientOrigin })
    const regCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const triageCookie = await signIn(runtime, 'triage@demo.clinmesh.local', password)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)

    // 注册两位同科患者 A 和 B 并完成分诊进入候诊队列
    const caseA = await createRegisteredCase(runtime, password)
    const caseB = await createRegisteredCase(runtime, password)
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
            acuityCode: 'level-3',
            bloodPressure: { diastolicMmHg: 80, systolicMmHg: 128 },
            chiefComplaint: '活动后胸闷伴多年血脂升高',
            oxygenSaturationPct: 98,
            pulseBpm: 80,
            respirationBpm: 18,
            temperatureC: 36.7,
          },
        }),
      })
      expect(triageRes.status).toBe(200)
    }

    // 患者 B 扫码进入：应看到实时候诊排队进度（前方 1 人、约等 8 分钟、候诊号、零 PHI）
    const issuedB = issueEntryResponseSchema.parse(
      await (await issueEntry(runtime, regCookie, caseB.registration.registrationId)).json(),
    )
    const exB = await exchangeEntry(runtime, issuedB.entryToken!, patientOrigin)
    const cookieB = extractPatientCookie(exB)
    const pageB = exB.headers.get('x-patient-page')!

    const viewBRes = await runtime.app.request('/api/patient-channel/previsit', {
      headers: { cookie: cookieB, 'x-patient-page': pageB },
    })
    expect(viewBRes.status).toBe(200)
    const viewB = previsitIntakeViewSchema.parse(await viewBRes.json())
    expect(viewB.queue?.stage).toBe('awaiting-doctor')
    expect(viewB.queue?.aheadCount).toBe(1)
    expect(viewB.queue?.estimatedWaitMinutes).toBe(8)
    expect(viewB.queue?.priorityElevated).toBe(false)
    expect(viewB.queue?.queueNumber).toMatch(/^\d{3} 号$/)

    // 患者 B 走胸痛第 2 轮 -> 服务端接入冠心病专病包（coronary-cad），自动把阿司匹林/家族史带入轻量选项
    const turn2Res = await runtime.app.request('/api/patient-channel/previsit/assist', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cookieB,
        origin: patientOrigin,
        'x-patient-page': pageB,
      },
      body: JSON.stringify({
        mode: 'turn',
        respondent: 'self',
        selectedComplaints: ['chest_pain'],
        selectedBodyParts: ['chest_center'],
        duration: '1 周以上',
        timing: '活动/走路后加重',
        turnNumber: 3,
        transcript: [{ role: 'user', text: '爬楼胸口发紧，多年高血脂' }],
        askedWidgetKinds: ['choice_cards'],
        agentFindings: [],
        allergyStatus: 'unanswered',
        chronicStatus: 'unanswered',
        latestUserMessage: '快走 / 爬楼诱发',
      }),
    })
    expect(turn2Res.status).toBe(200)
    const turn2 = previsitAssistResponseSchema.parse(await turn2Res.json())
    const choiceWidget = turn2.widgets?.find(w => w.kind === 'choice_cards')
    expect(choiceWidget?.kind).toBe('choice_cards')
    if (choiceWidget?.kind === 'choice_cards') {
      expect(choiceWidget.options.some(opt => opt.packCode === 'aspirin-used-last-7-days' || opt.packCode === 'family-history-premature-cad')).toBe(true)
    }

    // 患者 B 提交胸痛预问诊 -> 不再因预问诊红旗插队置顶（保持 aheadCount=1, priorityElevated=false），且手机端不泄露 matchedDiseasePacks
    const submitBRes = await runtime.app.request('/api/patient-channel/previsit', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cookieB,
        origin: patientOrigin,
        'x-patient-page': pageB,
      },
      body: JSON.stringify({
        action: 'submit',
        expectedRevision: 0,
        respondent: 'self',
        content: {
          kind: 'visual-v1',
          selectedComplaints: ['chest_pain'],
          selectedBodyParts: ['chest_center'],
          freeNote: '活动后胸痛伴大汗淋漓，外院血脂升高多年',
          allergyStatus: 'unanswered',
          chronicStatus: 'unanswered',
        },
      }),
    })
    expect(submitBRes.status).toBe(200)
    const submittedViewB = previsitIntakeViewSchema.parse(await submitBRes.json())
    expect(submittedViewB.redFlags).toEqual([])
    expect(submittedViewB.queue?.priorityElevated).toBe(false)
    expect(submittedViewB.queue?.aheadCount).toBe(1)
    expect(submittedViewB.queue?.estimatedWaitMinutes).toBe(8)
    expect(submittedViewB.content?.kind === 'visual-v1' ? submittedViewB.content.matchedDiseasePacks : []).toEqual([])

    // 医生候诊队列仍保持先到者 A 在 B 之前；医生接诊 B 后读到的诊前小结包含服务端匹配的专病包
    const waitingQueue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue?view=waiting&page=1&pageSize=20', {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    expect(waitingQueue.items[0]?.encounterId).toBe(caseA.registration.encounterId)
    const caseBWaiting = waitingQueue.items.find(item => item.encounterId === caseB.registration.encounterId)!
    expect(caseBWaiting.previsit?.hasRedFlags).toBe(false)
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

    const doctorSummary = previsitSummarySchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${caseBWaiting.caseId}/previsit`, {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    const doctorContent = doctorSummary.sessions[0]?.content
    expect(doctorSummary.sessions[0]?.summary).toContain('协同专病包')
    expect(doctorContent && typeof doctorContent === 'object' && 'matchedDiseasePacks' in doctorContent).toBe(true)
  })

  it('拒绝截断回复，仅校验完整正文，不返回推理内容', () => {
    const parse = vi.fn((raw: string) => parsePrevisitRecognition(raw, 'lab-report'))
    const text = '{"items":[{"name":"血红蛋白","value":"137 g/L"}]}'
    expect(readVisionReply({ stopReason: 'length', content: [{ type: 'text', text }] }, parse))
      .toEqual({ status: 'unavailable', reason: 'length' })
    expect(parse).not.toHaveBeenCalled()
    expect(readVisionReply({
      stopReason: 'stop', content: [{ type: 'thinking', thinking: 'internal' }, { type: 'text', text }],
    }, parse)).toMatchObject({ status: 'recognized', text: '报告摘录：血红蛋白 137 g/L' })
    expect(parse).toHaveBeenCalledWith(text)
    expect(readVisionReply({
      stopReason: 'stop', content: [{ type: 'text', text: text.slice(0, 21) }, { type: 'text', text: text.slice(21) }],
    }, parse)).toMatchObject({ status: 'recognized', text: '报告摘录：血红蛋白 137 g/L' })
    expect(readVisionReply({
      stopReason: 'stop', content: [{ type: 'text', text: '```json\n' }, { type: 'text', text }, { type: 'text', text: '\n```' }],
    }, parse)).toMatchObject({ status: 'recognized', text: '报告摘录：血红蛋白 137 g/L' })
    expect(readVisionReply({
      stopReason: 'stop', content: [{ type: 'toolCall', id: 'tc1', name: 'x', arguments: {} } as never],
    }, parse)).toEqual({ status: 'unavailable' })
  })

  it('化验单可提取完整数字和常用单位，跳过不可靠行，忽略额外字段', () => {
    const parse = (items: unknown[]) => parsePrevisitRecognition(JSON.stringify({ items }), 'lab-report')?.text
    const lab = { name: '白细胞', value: '4.4', unit: '×10⁹/L' }
    expect(parse([lab, { name: '血红蛋白', value: '143g/L' }, { name: '淋巴细胞', value: '看不清' }, lab]))
      .toBe('报告摘录：白细胞 4.4 ×10⁹/L；血红蛋白 143g/L')
    expect(parse([{ name: '中性粒细胞', value: '3.24 × 10^9/L' }, { name: '压积', value: '0.136% ↓' }]))
      .toBe('报告摘录：中性粒细胞 3.24 × 10^9/L；压积 0.136% ↓')
    expect(parse([lab, { name: '姓名', value: '测试' }])).toContain('白细胞')
    expect(parse([lab, { name: '建议服用阿司匹林', value: '10 mg' }])).toContain('白细胞')
    expect(parse([lab, { name: '其他', value: '13800000000' }])).toContain('白细胞')
    expect(parse([{ name: '其他', value: '未显示' }])).toBeUndefined()
    expect(parse([{ ...lab, unit: '3.5-9.5' }])).toBeUndefined()
    expect(parse([{ name: '白细胞', value: '4.4 3.5-9.5' }])).toBeUndefined()
    expect(parsePrevisitRecognition('```json\n{"items":[{"name":"血糖","value":"5.4 mmol/L"}]}\n```', 'lab-report')?.text)
      .toBe('报告摘录：血糖 5.4 mmol/L')
  })

  it('识别结果限于药品名称规格和报告数值，规格异常时保留药名', () => {
    const extract = (name: string, value: string) => parsePrevisitRecognition(
      JSON.stringify({ items: [{ name, value }] }), 'medication-box',
    )?.text
    expect(extract('合成口服液', '10 mL×6支')).toBe('药盒摘录：合成口服液 10 mL×6支')
    expect(extract('合成片', '睡前吃两片')).toBeDefined()
    expect(extract('合成片', '一次2片一日3次')).toBeDefined()
    expect(extract('出生日期', '2000年1月1日')).toBeDefined()
    expect(extract('饭后服用', '1片')).toBeDefined()
  })

  it('无需逐图登记即可发送新报告或药盒，无需确认，拒绝损坏、其他类别和 PDF', async () => {
    function uint(n: number) {
      const value = Buffer.alloc(4)
      value.writeUInt32BE(n)
      return value
    }
    function chunk(kind: string, content: Buffer) {
      const body = Buffer.concat([Buffer.from(kind), content])
      return Buffer.concat([uint(content.length), body, uint(crc32(body))])
    }
    // Generate a blank synthetic PNG in memory with a marker that must not reach the provider.
    const bytes = new Uint8Array(Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      chunk('IHDR', Buffer.concat([uint(1), uint(1), Buffer.from([8, 0, 0, 0, 0])])),
      chunk('tEXt', Buffer.from('Label\0private-marker')),
      chunk('IDAT', deflateSync(Buffer.from([0, 255]))),
      chunk('IEND', Buffer.alloc(0)),
    ]))
    const { runtime, password } = await createPrevisitRuntime({
      ai: {
        apiKey: 'offline', baseUrl: 'https://vision.invalid/v1', briefModel: 'brief-only', investigationModel: 'shared-investigation',
        timeoutMs: 15_000, maxResponseBytes: 131072,
        previsitVision: { enabled: true },
      },
    })
    const cookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const triaged = await createTriagedCase(runtime, password)
    const issued = issueEntryResponseSchema.parse(await (await issueEntry(runtime, cookie, triaged.registration.registrationId)).json())
    const exchanged = await exchangeEntry(runtime, issued.entryToken!)
    const headers = { cookie: extractPatientCookie(exchanged), origin: 'http://localhost', 'x-patient-page': exchanged.headers.get('x-patient-page')! }
    const path = '/api/patient-channel/previsit/attachments'
    async function upload(kind: string, data = bytes) {
      const form = new FormData()
      form.append('kind', kind)
      form.append('file', new File([data], 'private-label.png'))
      const res = await runtime.app.request(path, { method: 'POST', headers, body: form })
      const view = previsitIntakeViewSchema.parse(await res.json())
      const ids = view.attachments.filter(ref => ref.kind !== 'other' && ref.mimeType !== 'application/pdf').map(ref => ref.attachmentId)
      expect(res.headers.get('x-previsit-vision-ids')).toBe(ids.join(','))
      return view.attachments.at(-1)!.attachmentId
    }
    const medication = await upload('report-or-medication')
    const damaged = await upload('lab-report', bytes.slice(0, 12))
    const other = await upload('other')
    const pdf = await upload('lab-report', new TextEncoder().encode('%PDF-1.4'))
    const approved = await upload('lab-report')
    const preview = (id: string) => runtime.app.request(`${path}/${id}`, { headers })
    const recognize = (attachmentId: string, extra = {}) => runtime.app.request(`${path}/recognize`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ attachmentId, expectedRevision: 5, ...extra }),
    })
    let deleteDuringRequest = false
    let answer = '{"items":[{"name":"左耳听阈","value":"45 dB HL"}]}'
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      if (deleteDuringRequest) {
        await runtime.app.request(`${path}/${approved}`, { method: 'DELETE', headers })
      }
      const chunk = { id: 'mock', model: 'mock-vision', choices: [
        { index: 0, delta: { role: 'assistant', content: answer }, finish_reason: 'stop' },
      ], usage: answer === 'not JSON' ? { prompt_tokens: 8 } : { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 } }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    })
    try {
      for (const id of [other, pdf]) {
        expect((await preview(id)).headers.has('x-previsit-vision')).toBe(false)
        expect((await recognize(id)).status).toBe(400)
      }
      expect((await preview(medication)).headers.get('x-previsit-vision')).toBe('allowed')
      expect(await (await recognize(damaged)).json()).toEqual({ status: 'unavailable' })
      expect((await recognize(randomUUID())).status).toBe(404)
      expect((await recognize(approved, { consent: false })).status).toBe(400)
      expect((await recognize(approved, { classification: 'synthetic' })).status).toBe(400)
      expect((await recognize(approved, { expectedRevision: 0 })).status).toBe(409)
      expect((await preview(approved)).headers.get('x-previsit-vision')).toBe('allowed')
      expect(transport).not.toHaveBeenCalled()
      const response = await recognize(approved)
      expect(await response.json()).toMatchObject({ status: 'recognized', text: '报告摘录：左耳听阈 45 dB HL' })
      expect(transport).toHaveBeenCalledTimes(1)
      const body = String(transport.mock.calls[0]?.[1]?.body)
      expect(body).toMatch(/"max_(?:completion_)?tokens":2048/u)
      expect(body).toContain('data:image/png;base64,')
      expect(JSON.parse(body).model).toBe('shared-investigation')
      const encoded = /data:image\/png;base64,([a-zA-Z0-9+/=]+)/u.exec(body)?.[1]
      expect(Buffer.from(encoded!, 'base64').includes('private-marker')).toBe(false)
      expect(body).not.toContain('private-label')
      expect(body).not.toContain(approved)
      answer = '{"kind":"medication-box","items":[{"drugName":"合成片","strength":"10 mg"}]}'
      expect(await (await recognize(medication)).json()).toEqual({ status: 'recognized', text: '药盒摘录：合成片 10 mg' })
      const combinedRequest = String(transport.mock.calls[1]?.[1]?.body)
      expect(combinedRequest).toContain('drugName')
      expect(combinedRequest).toContain('检验用 lab')
      for (const unsafe of ['{"items":[]}', '{"items":[{"name":"手机","value":"13800000000"}]}', 'not JSON']) {
        answer = unsafe
        expect(await (await recognize(approved)).json()).toEqual(unsafe.includes('手机')
          ? { status: 'unavailable', reason: 'no-readable-items' } : { status: 'unavailable' })
      }
      const attempts = runtime.database.driver.prepare("SELECT record_json FROM model_usage_attempt WHERE feature = 'previsit_intake_assist'").all()
      expect(attempts).toHaveLength(5)
      expect(JSON.stringify(attempts)).toContain('completionTokens')
      const partial = runtime.database.driver.prepare(
        "SELECT json_extract(record_json, '$.usage.outputTokens') AS output FROM model_usage_attempt WHERE json_extract(record_json, '$.usage.raw.promptTokens') = 8 AND json_extract(record_json, '$.usage.totalTokens') IS NULL",
      ).all()
      expect(partial).toEqual([{ output: null }])
      expect(JSON.stringify(attempts)).not.toMatch(/base64|iVBOR|private-label|左耳听阈/)
      const view = previsitIntakeViewSchema.parse(await (await runtime.app.request('/api/patient-channel/previsit', { headers })).json())
      expect(view.revision).toBe(5)
      expect(JSON.stringify(view)).not.toContain('左耳听阈')
      // Explicit retry uses the existing upload and revision, including after an unreadable reply.
      answer = '{"items":[{"name":"左耳听阈","result":"45 dB HL","extra":1},{"name":"右耳","value":null}]}'
      expect(await (await recognize(approved)).json()).toMatchObject({ status: 'recognized', text: '报告摘录：左耳听阈 45 dB HL' })
      expect(transport).toHaveBeenCalledTimes(6)
      deleteDuringRequest = true
      answer = '{"items":[{"name":"左耳听阈","value":"45 dB HL"}]}'
      const stale = await recognize(approved)
      expect(stale.status).toBe(409)
      expect(await stale.text()).not.toContain('左耳听阈')
      const events = runtime.database.driver.prepare(
        "SELECT outcome FROM audit_log WHERE operation = 'outpatient.previsit.attachment.recognize' ORDER BY sequence",
      ).all()
      expect(events).toEqual(['failed', 'success', 'success', 'failed', 'failed', 'failed', 'success', 'failed'].map(outcome => ({ outcome })))
    } finally {
      transport.mockRestore()
    }
  }, 30_000)

  it('预问诊附件上传、魔数校验防伪造、患者删除与接诊后医生端鉴权预览（零像素入 SQLite）', async () => {
    const patientOrigin = 'http://192.168.1.94:51888'
    const { runtime, password } = await createPrevisitRuntime({ patientPublicOrigin: patientOrigin })
    const regCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const cashierCookie = await signIn(runtime, 'cashier@demo.clinmesh.local', password)

    const triaged = await createTriagedCase(runtime, password)
    const issued = issueEntryResponseSchema.parse(
      await (await issueEntry(runtime, regCookie, triaged.registration.registrationId)).json(),
    )
    const exchanged = await exchangeEntry(runtime, issued.entryToken!, patientOrigin)
    const patientCookie = extractPatientCookie(exchanged)
    const pageId = exchanged.headers.get('x-patient-page')!

    // 1. 拒绝伪装成图片的 HTML/文本文件（魔数校验）与不支持的患处照片分类
    const fakeForm = new FormData()
    fakeForm.append('file', new File(['<html><script>alert(1)</script></html>'], 'evil.jpg', { type: 'image/jpeg' }))
    fakeForm.append('kind', 'lab-report')
    const fakeRes = await runtime.app.request('/api/patient-channel/previsit/attachments', {
      method: 'POST',
      headers: { cookie: patientCookie, origin: patientOrigin, 'x-patient-page': pageId },
      body: fakeForm,
    })
    expect(fakeRes.status).toBe(400)

    const validPng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ])
    const disallowedKindForm = new FormData()
    disallowedKindForm.append('file', new File([validPng], 'rash.png', { type: 'image/png' }))
    disallowedKindForm.append('kind', 'symptom-photo')
    const disallowedKindRes = await runtime.app.request('/api/patient-channel/previsit/attachments', {
      method: 'POST',
      headers: { cookie: patientCookie, origin: patientOrigin, 'x-patient-page': pageId },
      body: disallowedKindForm,
    })
    expect(disallowedKindRes.status).toBe(400)

    // 2. 上传合法 PNG（药盒照片）与合法 PDF（外院报告）
    const pngForm = new FormData()
    pngForm.append('file', new File([validPng], 'statin-box.png', { type: 'image/png' }))
    pngForm.append('kind', 'medication-box')
    pngForm.append('label', '药盒 · 阿托伐他汀')
    const uploadPngRes = await runtime.app.request('/api/patient-channel/previsit/attachments', {
      method: 'POST',
      headers: { cookie: patientCookie, origin: patientOrigin, 'x-patient-page': pageId },
      body: pngForm,
    })
    expect(uploadPngRes.status, await uploadPngRes.clone().text()).toBe(200)
    const viewAfterPng = previsitIntakeViewSchema.parse(await uploadPngRes.json())
    expect(viewAfterPng.revision).toBe(1)
    expect(viewAfterPng.attachments).toHaveLength(1)
    const pngAttachment = viewAfterPng.attachments[0]!
    expect(pngAttachment.kind).toBe('medication-box')
    expect(pngAttachment.mimeType).toBe('image/png')
    expect(pngAttachment.sizeBytes).toBe(validPng.byteLength)

    const validPdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a])
    const pdfForm = new FormData()
    pdfForm.append('file', new File([validPdf], 'lab.pdf', { type: 'application/pdf' }))
    pdfForm.append('kind', 'lab-report')
    const uploadPdfRes = await runtime.app.request('/api/patient-channel/previsit/attachments', {
      method: 'POST',
      headers: { cookie: patientCookie, origin: patientOrigin, 'x-patient-page': pageId },
      body: pdfForm,
    })
    expect(uploadPdfRes.status).toBe(200)
    const viewAfterPdf = previsitIntakeViewSchema.parse(await uploadPdfRes.json())
    expect(viewAfterPdf.revision).toBe(2)
    expect(viewAfterPdf.attachments).toHaveLength(2)
    const pdfAttachment = viewAfterPdf.attachments[1]!

    // 3. 患者本人读取附件（带严格安全头）并删除 PDF 附件
    const patientGetRes = await runtime.app.request(`/api/patient-channel/previsit/attachments/${pngAttachment.attachmentId}`, {
      headers: { cookie: patientCookie, 'x-patient-page': pageId },
    })
    expect(patientGetRes.status).toBe(200)
    expect(patientGetRes.headers.has('x-previsit-vision')).toBe(false)
    const disabledVision = await runtime.app.request('/api/patient-channel/previsit/attachments/recognize', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: patientCookie, origin: patientOrigin, 'x-patient-page': pageId },
      body: JSON.stringify({ attachmentId: pngAttachment.attachmentId, expectedRevision: 2, consent: true }),
    })
    expect(disabledVision.status).toBe(400)
    expect(patientGetRes.headers.get('content-type')).toBe('image/png')
    expect(patientGetRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(patientGetRes.headers.get('content-security-policy')).toContain('sandbox')
    expect(new Uint8Array(await patientGetRes.arrayBuffer())).toEqual(validPng)

    const delPdfRes = await runtime.app.request(`/api/patient-channel/previsit/attachments/${pdfAttachment.attachmentId}`, {
      method: 'DELETE',
      headers: { cookie: patientCookie, origin: patientOrigin, 'x-patient-page': pageId },
    })
    expect(delPdfRes.status).toBe(200)
    const viewAfterDel = previsitIntakeViewSchema.parse(await delPdfRes.json())
    expect(viewAfterDel.revision).toBe(3)
    expect(viewAfterDel.attachments.map(a => a.attachmentId)).toEqual([pngAttachment.attachmentId])

    // 4. 患者使用最新 revision 提交预问诊 -> 保留已上传附件
    const submitRes = await runtime.app.request('/api/patient-channel/previsit', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: patientCookie,
        origin: patientOrigin,
        'x-patient-page': pageId,
      },
      body: JSON.stringify({
        action: 'submit',
        expectedRevision: viewAfterDel.revision,
        respondent: 'self',
        content: {
          kind: 'visual-v1',
          selectedComplaints: ['chest_pain'],
          freeNote: '附药盒照片',
          allergyStatus: 'none-known',
          chronicStatus: 'unanswered',
        },
      }),
    })
    expect(submitRes.status).toBe(200)
    const submittedView = previsitIntakeViewSchema.parse(await submitRes.json())
    expect(submittedView.attachments.map(a => a.attachmentId)).toEqual([pngAttachment.attachmentId])

    // 5. 未接诊前医生不能读附件（409），收费员永远 403；开始首诊后医生可安全读取原图
    const waitingQueue = doctorQueueSchema.parse(
      await (await runtime.app.request('/api/his/v1/doctor/queue?view=waiting&page=1&pageSize=20', {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    const waiting = waitingQueue.items.find(item => item.encounterId === triaged.registration.encounterId)!

    const beforeConsultRes = await runtime.app.request(
      `/api/his/v1/doctor/cases/${waiting.caseId}/previsit/attachments/${pngAttachment.attachmentId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(beforeConsultRes.status).toBe(409)

    const cashierRes = await runtime.app.request(
      `/api/his/v1/doctor/cases/${waiting.caseId}/previsit/attachments/${pngAttachment.attachmentId}`,
      { headers: { cookie: cashierCookie } },
    )
    expect(cashierRes.status).toBe(403)

    const startRes = await runtime.app.request(`/api/his/v1/encounters/${waiting.encounterId}/actions/start-first-visit`, {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${waiting.encounterId}`]: waiting.encounterVersion,
          [`Task/${waiting.taskId}`]: waiting.taskVersion,
        },
        input: {},
      }),
    })
    expect(startRes.status).toBe(200)

    const doctorSummary = previsitSummarySchema.parse(
      await (await runtime.app.request(`/api/his/v1/doctor/cases/${waiting.caseId}/previsit`, {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    expect(doctorSummary.sessions[0]?.attachments).toHaveLength(1)

    const doctorFileRes = await runtime.app.request(
      `/api/his/v1/doctor/cases/${waiting.caseId}/previsit/attachments/${pngAttachment.attachmentId}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorFileRes.status).toBe(200)
    expect(doctorFileRes.headers.get('content-type')).toBe('image/png')
    expect(doctorFileRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(new Uint8Array(await doctorFileRes.arrayBuffer())).toEqual(validPng)
  })

  it('统一 ClinMesh 模型入口：QR BYOK 绑定、/api/agents/providers/active 实时切换、Mock 规则降级与安全护栏', async () => {
    const patientOrigin = 'http://patient.local'
    const secretApiKey = 'sk-previsit-unified-secret-999'
    const upstreamCalls: Array<{ readonly authHeader?: string; readonly model: string }> = []
    const patientReply = '收到您胸口发闷的情况，请问活动或爬楼时症状会更明显吗？直接回复我就行。'
    const receivedTools: string[][] = []
    const receipts: string[] = []
    let releaseFirstSentence!: () => void
    const hold = new Promise<void>(resolve => { releaseFirstSentence = resolve })
    let unsafe = false
    const fakeUpstream = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      req.on('end', async () => {
        if ((req.url ?? '').includes('/chat/completions')) {
          const parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            model?: unknown
            tools?: { function: { name: string } }[]
            messages: { role: string; content: string; tool_call_id?: string }[]
          }
          const planning = Boolean(parsedBody.tools?.length)
          if (planning) receivedTools.push(parsedBody.tools!.map(tool => tool.function.name))
          else receipts.push(parsedBody.messages.at(-1)?.tool_call_id ?? '')
          const requestedModel = typeof parsedBody.model === 'string' ? parsedBody.model : 'unknown'
          upstreamCalls.push({
            ...(typeof req.headers.authorization === 'string' ? { authHeader: req.headers.authorization } : {}),
            model: requestedModel,
          })
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          const send = (content: string) => res.write(`data: ${JSON.stringify({
            id: 'chatcmpl_previsit_1', object: 'chat.completion.chunk', created: 1, model: requestedModel,
            choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
          })}\n\n`)
          if (unsafe) {
            send('{"action":"ask","assistantMessage":"不可发布的旧格式内容。","capturedNote":"内部字段"}')
          } else if (planning) {
            send('内部计划不向患者展示。')
            res.write(`data: ${JSON.stringify({
              id: 'chatcmpl_previsit_1', object: 'chat.completion.chunk', created: 1, model: requestedModel,
              choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_activity', type: 'function',
                function: { name: 'ask_choice', arguments: JSON.stringify({ title: '活动后是否加重', options: ['活动后加重', '变化不大', '说不清'] }) } }] }, finish_reason: null }],
            })}\n\n`)
          } else if (requestedModel === 'unified-byok-b') {
            const end = patientReply.indexOf('？') + 1
            send(patientReply.slice(0, end))
            await hold
            send(patientReply.slice(end))
          } else {
            send(patientReply)
          }
          res.write(`data: ${JSON.stringify({
            id: 'chatcmpl_previsit_1',
            object: 'chat.completion.chunk',
            created: 1,
            model: requestedModel,
            choices: [{ index: 0, delta: {}, finish_reason: planning && !unsafe ? 'tool_calls' : 'stop' }],
            usage: { prompt_tokens: 24, completion_tokens: 18, total_tokens: 42 },
          })}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        res.writeHead(404)
        res.end('Not Found')
      })
    })
    await new Promise<void>(resolve => fakeUpstream.listen(0, '127.0.0.1', resolve))
    const addr = fakeUpstream.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0
    const upstreamBaseUrl = `http://127.0.0.1:${port}/v1`

    try {
      const { databasePath, password, runtime } = await createPrevisitRuntime({
        patientPublicOrigin: patientOrigin,
        llmAllowPrivateHosts: ['127.0.0.1'],
        localProviders: { enabled: false },
      })
      const regCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
      const triaged = await createTriagedCase(runtime, password)

      // 1. 签发预问诊二维码时携带 ClinMesh BYOK 请求头 -> 仅绑定到服务端内存，响应与数据库零密钥泄漏
      const issueRes = await issueEntry(runtime, regCookie, triaged.registration.registrationId, {
        [LLM_RUNTIME_HEADERS.mode]: 'live',
        [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
        [LLM_RUNTIME_HEADERS.baseUrl]: upstreamBaseUrl,
        [LLM_RUNTIME_HEADERS.modelId]: 'unified-byok-a',
        [LLM_RUNTIME_HEADERS.apiKey]: secretApiKey,
      })
      expect(issueRes.status).toBe(200)
      const issueBodyText = await issueRes.text()
      expect(issueBodyText).not.toContain(secretApiKey)
      const issued = issueEntryResponseSchema.parse(JSON.parse(issueBodyText))

      const exchanged = await exchangeEntry(runtime, issued.entryToken!, patientOrigin)
      expect(exchanged.status).toBe(200)
      const patientCookie = extractPatientCookie(exchanged)
      const pageId = exchanged.headers.get('x-patient-page')!

      const postAssistTurn = (body: Record<string, unknown>, accept = 'application/json') => runtime.app.request('/api/patient-channel/previsit/assist', {
        method: 'POST',
        headers: {
          accept,
          'content-type': 'application/json',
          cookie: patientCookie,
          origin: patientOrigin,
          'x-patient-page': pageId,
        },
        body: JSON.stringify({
          mode: 'turn',
          respondent: 'self',
          turnNumber: 1,
          transcript: [],
          askedWidgetKinds: [],
          agentFindings: [],
          allergyStatus: 'unanswered',
          chronicStatus: 'unanswered',
          ...body,
        }),
      })

      const turn1Res = await postAssistTurn({
        selectedComplaints: ['chest_pain'],
        latestUserMessage: '这两天胸口偶尔发闷',
      })
      expect(turn1Res.status).toBe(200)
      const turn1Text = await turn1Res.text()
      expect(turn1Text).not.toContain(secretApiKey)
      const turn1 = previsitAssistResponseSchema.parse(JSON.parse(turn1Text))
      expect(turn1.source).toBe('llm')
      expect(turn1.action).toBe('ask')
      expect(turn1.assistantMessage).toBe(patientReply)
      expect(turn1.widgets).toMatchObject([{ kind: 'choice_cards', title: '活动后是否加重' }])
      expect(receivedTools[0]).toEqual(expect.arrayContaining(['record_facts', 'get_disease_pack', 'ask_choice', 'ask_multi_choice', 'finish_intake']))
      expect(receivedTools[0]).not.toContain('ask_yes_no')
      expect(receivedTools[0]).not.toContain('get_missing_fields')
      expect(receivedTools[0]).not.toContain('get_patient_context')
      expect(receipts).toEqual(['call_activity'])
      expect(upstreamCalls).toEqual([
        { authHeader: `Bearer ${secretApiKey}`, model: 'unified-byok-a' },
        { authHeader: `Bearer ${secretApiKey}`, model: 'unified-byok-a' },
      ])

      const sqlite = new Database(databasePath, { readonly: true })
      try {
        const previsitRows = sqlite.prepare('SELECT content_json, summary, clinical_draft_json FROM previsit_intake_session').all()
        const auditRows = sqlite.prepare('SELECT * FROM audit_log').all()
        const usageRows = sqlite.prepare('SELECT * FROM model_usage_attempt').all()
        expect(JSON.stringify(previsitRows)).not.toContain(secretApiKey)
        expect(JSON.stringify(auditRows)).not.toContain(secretApiKey)
        expect(JSON.stringify(usageRows)).not.toContain(secretApiKey)
      } finally {
        sqlite.close()
      }

      // 2. 通过 /api/agents/providers/active 切换工作台模型 -> 已签发的预问诊会话立即生效（无需重扫二维码）
      const switchLiveRes = await runtime.app.request('/api/agents/providers/active', {
        method: 'POST',
        headers: {
          ...commandHeaders(regCookie),
          [LLM_RUNTIME_HEADERS.mode]: 'live',
          [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
          [LLM_RUNTIME_HEADERS.baseUrl]: upstreamBaseUrl,
          [LLM_RUNTIME_HEADERS.modelId]: 'unified-byok-b',
          [LLM_RUNTIME_HEADERS.apiKey]: secretApiKey,
        },
        body: JSON.stringify({}),
      })
      expect(switchLiveRes.status).toBe(200)
      expect(switchLiveRes.headers.get('cache-control')).toBe('no-store')
      expect(syncActiveLlmProviderResponseSchema.parse(await switchLiveRes.json())).toEqual({
        synced: true,
        mode: 'live',
        provider: 'openai-compatible',
        modelId: 'unified-byok-b',
      })

      const turn2Res = await postAssistTurn({
        turnNumber: 2,
        selectedComplaints: ['chest_pain'],
        latestUserMessage: '爬楼的时候更明显一些',
      }, 'text/event-stream')
      expect(turn2Res.status).toBe(200)
      expect(turn2Res.headers.get('content-type')).toContain('text/event-stream')
      expect(turn2Res.headers.get('cache-control')).toContain('no-store')
      const reader = turn2Res.body!.pipeThrough(new TextDecoderStream()).getReader()
      const first = await reader.read()
      expect(first.value).toBe('data: {"type":"preview","text":"收到您胸口发闷的情况，请问活动或爬楼时症状会更明显吗？"}\n\n')
      releaseFirstSentence()
      let rest = ''
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += chunk.value
      expect(rest).not.toContain(secretApiKey)
      const frames = rest.trim().split('\n\n').map(line => JSON.parse(line.slice(6)))
      expect(frames[0]).toEqual({ type: 'preview', text: turn1.assistantMessage })
      expect(frames.at(-1)).toEqual({ type: 'final', response: turn1 })
      expect(upstreamCalls).toEqual([
        { authHeader: `Bearer ${secretApiKey}`, model: 'unified-byok-a' },
        { authHeader: `Bearer ${secretApiKey}`, model: 'unified-byok-a' },
        { authHeader: `Bearer ${secretApiKey}`, model: 'unified-byok-b' },
        { authHeader: `Bearer ${secretApiKey}`, model: 'unified-byok-b' },
      ])

      // 规划阶段的旧格式失败回复不能泄露到患者预览。
      unsafe = true
      const rejected = await postAssistTurn({ latestUserMessage: '我胸闷' }, 'text/event-stream')
      const rejectedText = await rejected.text()
      expect(rejectedText).not.toContain('不可发布的旧格式内容')
      expect(rejectedText).not.toContain('内部字段')
      expect(JSON.parse(rejectedText.trim().split('\n').at(-1)!.slice(6))).toMatchObject({ type: 'final', response: { source: 'rules' } })
      expect(upstreamCalls).toHaveLength(5)

      // 3. 切换至 Mock 模式 -> 预问诊不请求上游，干净降级至规则引擎 (source: 'rules')
      const switchMockRes = await runtime.app.request('/api/agents/providers/active', {
        method: 'POST',
        headers: {
          ...commandHeaders(regCookie),
          [LLM_RUNTIME_HEADERS.mode]: 'mock',
          [LLM_RUNTIME_HEADERS.provider]: 'mock',
          [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
        },
        body: JSON.stringify({}),
      })
      expect(switchMockRes.status).toBe(200)
      expect(syncActiveLlmProviderResponseSchema.parse(await switchMockRes.json())).toEqual({
        synced: true,
        mode: 'mock',
        provider: 'mock',
        modelId: 'mock-clinmesh-v1',
      })

      const mockTurnRes = await postAssistTurn({
        turnNumber: 3,
        selectedComplaints: ['chest_pain'],
        latestUserMessage: '休息一会儿能缓解',
      })
      expect(mockTurnRes.status).toBe(200)
      const mockTurn = previsitAssistResponseSchema.parse(await mockTurnRes.json())
      expect(mockTurn.source).toBe('rules')
      expect(upstreamCalls).toHaveLength(5)

      // 4. 清空工作台配置 -> 覆盖旧二维码会话绑定，继续安全走规则引擎
      const clearRes = await runtime.app.request('/api/agents/providers/active', {
        method: 'POST',
        headers: commandHeaders(regCookie),
        body: JSON.stringify({}),
      })
      expect(clearRes.status).toBe(200)
      expect(syncActiveLlmProviderResponseSchema.parse(await clearRes.json())).toEqual({
        synced: true,
        mode: 'unconfigured',
        provider: null,
        modelId: null,
      })

      const unconfiguredTurnRes = await postAssistTurn({
        turnNumber: 3,
        selectedComplaints: ['chest_pain'],
        latestUserMessage: '还是偶尔发闷',
      })
      expect(unconfiguredTurnRes.status).toBe(200)
      const unconfiguredTurn = previsitAssistResponseSchema.parse(await unconfiguredTurnRes.json())
      expect(unconfiguredTurn.source).toBe('rules')
      expect(upstreamCalls).toHaveLength(5)

      // 5. 安全护栏：localProviders 关闭时拒绝 local (403)；SSRF 内网地址拒绝 (400)
      const localForbiddenRes = await runtime.app.request('/api/agents/providers/active', {
        method: 'POST',
        headers: {
          ...commandHeaders(regCookie),
          [LLM_RUNTIME_HEADERS.mode]: 'local',
          [LLM_RUNTIME_HEADERS.localProvider]: 'claude:local',
        },
        body: JSON.stringify({}),
      })
      expect(localForbiddenRes.status).toBe(403)
      expect(apiErrorSchema.parse(await localForbiddenRes.json()).error.code).toBe('AGENT_SESSION_FORBIDDEN')

      const ssrfBlockedRes = await runtime.app.request('/api/agents/providers/active', {
        method: 'POST',
        headers: {
          ...commandHeaders(regCookie),
          [LLM_RUNTIME_HEADERS.mode]: 'live',
          [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
          [LLM_RUNTIME_HEADERS.baseUrl]: 'http://169.254.169.254/v1',
          [LLM_RUNTIME_HEADERS.modelId]: 'gpt-4.1-mini',
          [LLM_RUNTIME_HEADERS.apiKey]: 'sk-test-ssrf-12345678',
        },
        body: JSON.stringify({}),
      })
      expect(ssrfBlockedRes.status).toBe(400)
      expect(apiErrorSchema.parse(await ssrfBlockedRes.json()).error.code).toBe('LLM_SSRF_BLOCKED')
    } finally {
      releaseFirstSentence()
      await new Promise<void>(resolve => fakeUpstream.close(() => resolve()))
    }
  })

  it('预问诊对话和图片识别随同一模型切换，Mock 下均不外发', async () => {
    const uint = (value: number) => Buffer.from([value >>> 24 & 255, value >>> 16 & 255, value >>> 8 & 255, value & 255])
    const chunk = (kind: string, content: Buffer) => {
      const body = Buffer.concat([Buffer.from(kind), content])
      return Buffer.concat([uint(content.length), body, uint(crc32(body))])
    }
    const bytes = new Uint8Array(Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      chunk('IHDR', Buffer.concat([uint(1), uint(1), Buffer.from([8, 0, 0, 0, 0])])),
      chunk('tEXt', Buffer.from('Label\0private-marker')),
      chunk('IDAT', deflateSync(Buffer.from([0, 255]))),
      chunk('IEND', Buffer.alloc(0)),
    ]))
    const secretApiKey = 'sk-previsit-vision-secret-777'
    const upstreamRequests: Array<{ readonly authHeader?: string; readonly model: string; readonly rawBody: string }> = []
    const answer = '{"items":[{"name":"白细胞","value":"6.2 ×10^9/L"}]}'

    const dialogue = '请问活动或爬楼时症状会更明显吗？'
    const fakeUpstream = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', item => chunks.push(Buffer.isBuffer(item) ? item : Buffer.from(item)))
      req.on('end', () => {
        if ((req.url ?? '').includes('/chat/completions')) {
          const rawBody = Buffer.concat(chunks).toString('utf8')
          const parsedBody = JSON.parse(rawBody) as { model?: unknown }
          const requestedModel = typeof parsedBody.model === 'string' ? parsedBody.model : 'unknown'
          upstreamRequests.push({
            ...(typeof req.headers.authorization === 'string' ? { authHeader: req.headers.authorization } : {}),
            model: requestedModel,
            rawBody,
          })
          if (requestedModel === 'unavailable-id') {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { code: '1211', message: 'private-upstream-error' } }))
            return
          }
          const selecting = Array.isArray((parsedBody as { tools?: unknown }).tools)
          const delta = selecting
            ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_activity', type: 'function',
                function: { name: 'ask_choice', arguments: JSON.stringify({ title: '活动后是否加重', options: ['活动后加重', '变化不大', '说不清'] }) } }] }
            : { role: 'assistant', content: rawBody.includes('data:image/') ? answer : dialogue }
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(`data: ${JSON.stringify({
            id: 'chatcmpl_vision_1',
            model: requestedModel,
            choices: [{ index: 0, delta, finish_reason: selecting ? 'tool_calls' : 'stop' }],
            usage: { prompt_tokens: 16, completion_tokens: 12, total_tokens: 28 },
          })}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        res.writeHead(404)
        res.end('Not Found')
      })
    })
    await new Promise<void>(resolve => fakeUpstream.listen(0, '127.0.0.1', resolve))
    const addr = fakeUpstream.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0
    const upstreamBaseUrl = `http://127.0.0.1:${port}/v1`

    try {
      const initial = await createPrevisitRuntime({
        llmAllowPrivateHosts: ['127.0.0.1'],
        localProviders: { enabled: false },
        previsitVision: { enabled: true },
        previsitWorkbenchOnly: true,
        ai: { apiKey: 'synthetic', baseUrl: upstreamBaseUrl, briefModel: 'must-not-run', investigationModel: 'must-not-run', timeoutMs: 500, maxResponseBytes: 65536 },
      })
      const { databasePath, password } = initial
      let runtime = initial.runtime
      async function restart() {
        runtimes.pop()
        await runtime.close()
        runtime = await createTestClinMeshRuntime({
          authBaseUrl: 'http://localhost',
          authSecret: 'test-auth-secret-with-at-least-32-characters',
          cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
          databasePath, demoPassword: password, migrationMode: 'apply',
          skipPreviewDemoBootstrap: true, skipStartupExamVerification: true,
          trustedOrigins: ['http://localhost'], llmAllowPrivateHosts: ['127.0.0.1'],
          localProviders: { enabled: false }, previsitVision: { enabled: true },
        })
        runtimes.push(runtime)
      }
      const regCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
      const triaged = await createTriagedCase(runtime, password)

      const issueRes = await issueEntry(runtime, regCookie, triaged.registration.registrationId)
      const actor = await runtime.app.request('/api/auth/context', { headers: { cookie: regCookie } })
      const { user } = await actor.json() as { user: { id: string } }
      async function restoreProvider(modelId: string, userId = user.id) {
        return runtime.app.request('/api/agents/providers/active', {
          method: 'POST',
          headers: {
            ...commandHeaders(regCookie),
            'x-clinmesh-restore-workspace': 'workspace-demo',
            'x-clinmesh-restore-user': userId,
            [LLM_RUNTIME_HEADERS.mode]: 'live',
            [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
            [LLM_RUNTIME_HEADERS.baseUrl]: upstreamBaseUrl,
            [LLM_RUNTIME_HEADERS.modelId]: modelId,
            [LLM_RUNTIME_HEADERS.apiKey]: secretApiKey,
          },
          body: JSON.stringify({}),
        })
      }
      expect(issueRes.status).toBe(200)
      const issued = issueEntryResponseSchema.parse(await issueRes.json())
      const exchanged = await exchangeEntry(runtime, issued.entryToken!)
      const headers = {
        cookie: extractPatientCookie(exchanged),
        origin: 'http://localhost',
        'x-patient-page': exchanged.headers.get('x-patient-page')!,
      }
      const path = '/api/patient-channel/previsit/attachments'
      const upload = async (kind: string) => {
        const form = new FormData()
        form.append('kind', kind)
        form.append('file', new File([bytes], 'private-label.png'))
        const res = await runtime.app.request(path, { method: 'POST', headers, body: form })
        return previsitIntakeViewSchema.parse(await res.json()).attachments.at(-1)!.attachmentId
      }

      const ask = async () => {
        const res = await runtime.app.request('/api/patient-channel/previsit/assist', {
          method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            mode: 'turn', respondent: 'self', turnNumber: 1, transcript: [], askedWidgetKinds: [], agentFindings: [],
            allergyStatus: 'unanswered', chronicStatus: 'unanswered', selectedComplaints: ['chest_pain'],
            latestUserMessage: '这两天胸口偶尔发闷',
          }),
        })
        return previsitAssistResponseSchema.parse(await res.json()).source
      }
      const unapprovedId = await upload('other')
      const approvedId = await upload('lab-report')
      const preview = (id: string) => runtime.app.request(`${path}/${id}`, { headers })
      const recognize = (attachmentId: string) => runtime.app.request(`${path}/recognize`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ attachmentId, consent: true, expectedRevision: 2 }),
      })

      // 1. 仅限报告和药盒图片
      expect((await preview(unapprovedId)).headers.has('x-previsit-vision')).toBe(false)
      expect((await recognize(unapprovedId)).status).toBe(400)
      expect((await preview(approvedId)).headers.get('x-previsit-vision')).toBe('allowed')

      // 重启后既有患者会话未绑定模型，工作台恢复配置后可继续使用。
      expect(await (await recognize(approvedId)).json()).toEqual({ status: 'unavailable', reason: 'no-model' })
      expect(upstreamRequests).toHaveLength(0)
      expect(await ask()).toBe('rules')
      expect(upstreamRequests).toHaveLength(0)
      expect((await restoreProvider('wrong-account', 'other')).status).toBe(403)
      expect((await restoreProvider('unified-vision-a')).status).toBe(200)

      // 2. 新图片经 ClinMesh BYOK 通路识别，重编码清除私密块且记录用量
      const rec1Res = await recognize(approvedId)
      expect(rec1Res.status).toBe(200)
      expect(await rec1Res.json()).toMatchObject({ status: 'recognized', text: '报告摘录：白细胞 6.2 ×10^9/L' })
      expect(upstreamRequests).toHaveLength(1)
      expect(upstreamRequests[0]?.authHeader).toBe(`Bearer ${secretApiKey}`)
      expect(upstreamRequests[0]?.model).toBe('unified-vision-a')
      expect(upstreamRequests[0]?.rawBody).toMatch(/"max_(?:completion_)?tokens":2048/u)
      expect(upstreamRequests[0]?.rawBody).toContain('data:image/png;base64,')
      const encoded1 = /data:image\/png;base64,([a-zA-Z0-9+/=]+)/u.exec(upstreamRequests[0]!.rawBody)?.[1]
      expect(Buffer.from(encoded1!, 'base64').includes('private-marker')).toBe(false)
      expect(upstreamRequests[0]?.rawBody).not.toContain('private-label')
      expect(upstreamRequests[0]?.rawBody).not.toContain(approvedId)

      expect(await ask()).toBe('llm')
      expect(upstreamRequests[1]?.model).toBe('unified-vision-a')
      expect(upstreamRequests[1]?.rawBody).not.toContain('data:image/')

      // 3. /api/agents/providers/active 热切换模型后，已上传附件直接走新模型
      const switchRes = await runtime.app.request('/api/agents/providers/active', {
        method: 'POST',
        headers: {
          ...commandHeaders(regCookie),
          [LLM_RUNTIME_HEADERS.mode]: 'live',
          [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
          [LLM_RUNTIME_HEADERS.baseUrl]: upstreamBaseUrl,
          [LLM_RUNTIME_HEADERS.modelId]: 'unified-vision-b',
          [LLM_RUNTIME_HEADERS.apiKey]: secretApiKey,
        },
        body: JSON.stringify({}),
      })
      expect(switchRes.status).toBe(200)

      // The patient must be able to continue without any workbench traffic after a restart.
      await restart()
      const rec2Res = await recognize(approvedId)
      expect(rec2Res.status).toBe(200)
      await restoreProvider('stale-tab')
      expect(await rec2Res.json()).toMatchObject({ status: 'recognized', text: '报告摘录：白细胞 6.2 ×10^9/L' })
      expect(await ask()).toBe('llm')
      expect(upstreamRequests.map(req => req.model)).toEqual([
        'unified-vision-a', 'unified-vision-a', 'unified-vision-a', 'unified-vision-b', 'unified-vision-b', 'unified-vision-b',
      ])

      const missingModel = await runtime.app.request('/api/agents/providers/active', {
        method: 'POST',
        headers: {
          ...commandHeaders(regCookie),
          [LLM_RUNTIME_HEADERS.mode]: 'live',
          [LLM_RUNTIME_HEADERS.provider]: 'openai-compatible',
          [LLM_RUNTIME_HEADERS.baseUrl]: upstreamBaseUrl,
          [LLM_RUNTIME_HEADERS.modelId]: 'unavailable-id',
          [LLM_RUNTIME_HEADERS.apiKey]: secretApiKey,
        },
        body: JSON.stringify({}),
      })
      expect(missingModel.status).toBe(200)
      expect(await (await recognize(approvedId)).json()).toEqual({ status: 'unavailable', reason: 'model-not-found' })
      expect(upstreamRequests).toHaveLength(7)

      // 4. Mock 模式下图片识别返回 unavailable，不向外部发请求
      const mockSwitchRes = await runtime.app.request('/api/agents/providers/active', {
        method: 'POST',
        headers: {
          ...commandHeaders(regCookie),
          [LLM_RUNTIME_HEADERS.mode]: 'mock',
          [LLM_RUNTIME_HEADERS.provider]: 'mock',
          [LLM_RUNTIME_HEADERS.modelId]: 'mock-clinmesh-v1',
        },
        body: JSON.stringify({}),
      })
      expect(mockSwitchRes.status).toBe(200)
      await restart()
      const mockRecRes = await recognize(approvedId)
      expect(mockRecRes.status).toBe(200)
      expect(await mockRecRes.json()).toEqual({ status: 'unavailable', reason: 'no-model' })
      expect(await ask()).toBe('rules')
      expect(upstreamRequests).toHaveLength(7)

      // 5. 密钥与图片/原文不落库
      const sqlite = new Database(databasePath, { readonly: true })
      try {
        const usageRows = sqlite.prepare("SELECT record_json FROM model_usage_attempt WHERE feature = 'previsit_intake_assist'").all()
        const auditRows = sqlite.prepare("SELECT * FROM audit_log WHERE operation = 'outpatient.previsit.attachment.recognize'").all()
        expect(usageRows).toHaveLength(upstreamRequests.length)
        expect(JSON.stringify(usageRows)).not.toContain(secretApiKey)
        expect(JSON.stringify(usageRows)).not.toMatch(/base64|iVBOR|private-label|白细胞/)
        expect(JSON.stringify(auditRows)).not.toContain(secretApiKey)
      } finally {
        sqlite.close()
      }
    } finally {
      await new Promise<void>(resolve => fakeUpstream.close(() => resolve()))
    }
  }, 30_000)

  it('免挂号 5 槽位 FIFO 试诊池：关闭时拒绝，开启后同浏览器 5 槽位并发隔离、第 6 次覆盖最早槽位并清理附件、零写入业务库与候诊队列', async () => {
    // 1. 默认运行时关闭试诊入口
    const { runtime: disabledRuntime } = await createPrevisitRuntime()
    const disabledRes = await disabledRuntime.app.request('/api/patient-channel/previsit/trial', {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(disabledRes.status).toBe(403)

    // 2. 开启 previsitTrialEntry 后，允许签发最多 5 个并发试诊槽位
    const { dir, databasePath, password, runtime } = await createPrevisitRuntime({
      previsitTrialEntry: true,
    })

    const countDbRows = () => {
      const sqlite = new Database(databasePath, { readonly: true })
      try {
        const regCount = (sqlite.prepare('SELECT COUNT(*) AS cnt FROM registration').get() as { cnt: number }).cnt
        const caseCount = (sqlite.prepare('SELECT COUNT(*) AS cnt FROM outpatient_case').get() as { cnt: number }).cnt
        const channelCount = (sqlite.prepare('SELECT COUNT(*) AS cnt FROM patient_channel_session').get() as { cnt: number }).cnt
        const intakeCount = (sqlite.prepare('SELECT COUNT(*) AS cnt FROM previsit_intake_session').get() as { cnt: number }).cnt
        const auditCount = (sqlite.prepare("SELECT COUNT(*) AS cnt FROM audit_log WHERE operation LIKE 'outpatient.previsit.%' OR operation LIKE 'identity.patient-channel.%'").get() as { cnt: number }).cnt
        return { regCount, caseCount, channelCount, intakeCount, auditCount }
      } finally {
        sqlite.close()
      }
    }
    const baselineCounts = countDbRows()

    // 拒绝非法 scope override 字段与未知科室 profile
    expect((await runtime.app.request('/api/patient-channel/previsit/trial', {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ departmentId: 'department-cardiology' }),
    })).status).toBe(403)
    expect((await runtime.app.request('/api/patient-channel/previsit/trial?workspaceId=other', {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })).status).toBe(403)
    expect((await runtime.app.request('/api/patient-channel/previsit/trial', {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'unknown-dept' }),
    })).status).toBe(400)

    interface ActiveTrialSlot {
      readonly slotNumber: number
      readonly cookiePair: string
      readonly pageId: string
      readonly sessionId: string
    }
    const profiles = ['ent', 'cardiology', 'general', 'gastroenterology', 'endocrinology'] as const
    const activeSlots: ActiveTrialSlot[] = []

    const issueAndExchangeTrial = async (profile?: (typeof profiles)[number]): Promise<ActiveTrialSlot> => {
      const issueRes = await runtime.app.request('/api/patient-channel/previsit/trial', {
        method: 'POST',
        headers: { origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify(profile === undefined ? {} : { profile }),
      })
      expect(issueRes.status).toBe(200)
      const issued = await issueRes.json() as {
        entryToken: string
        slotNumber: number
        activeCount: number
        maxSlots: number
        sessionId: string
      }
      expect(issued.maxSlots).toBe(5)
      const exRes = await exchangeEntry(runtime, issued.entryToken)
      expect(exRes.status).toBe(200)
      const setCookie = exRes.headers.get('set-cookie') ?? ''
      expect(setCookie).toContain('HttpOnly')
      expect(setCookie).toContain('SameSite=Strict')
      const cookieMatch = setCookie.match(/(cm_patient_t_\d+=[^;]+)/)
      expect(cookieMatch?.[1]).toBeTruthy()
      const pageId = exRes.headers.get('x-patient-page') ?? ''
      expect(pageId).toBe(issued.sessionId)
      return { slotNumber: issued.slotNumber, cookiePair: cookieMatch![1]!, pageId, sessionId: issued.sessionId }
    }

    for (const profile of profiles) {
      activeSlots.push(await issueAndExchangeTrial(profile))
    }
    expect(activeSlots.map(s => s.slotNumber)).toEqual([1, 2, 3, 4, 5])

    // 上传临时附件到槽位 1，验证淘汰时自动清理；同时校验组合 Cookie 头的同浏览器 5 槽并发读取与真实院内 QR 会话共存
    const combinedTrialCookieHeader = activeSlots.map(s => s.cookiePair).join('; ')
    const form = new FormData()
    form.append('file', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])], { type: 'image/png' }), 'trial-report.png')
    form.append('kind', 'lab-report')
    const uploadSlot1Res = await runtime.app.request('/api/patient-channel/previsit/attachments', {
      method: 'POST',
      headers: {
        origin: 'http://localhost',
        cookie: combinedTrialCookieHeader,
        'x-patient-page': activeSlots[0]!.pageId,
      },
      body: form,
    })
    expect(uploadSlot1Res.status).toBe(200)
    const slot1UploadedView = previsitIntakeViewSchema.parse(await uploadSlot1Res.json())
    expect(slot1UploadedView.attachments).toHaveLength(1)
    const slot1AttachmentId = slot1UploadedView.attachments[0]!.attachmentId
    const slot1AttachmentFile = join(dir, 'previsit-attachments', activeSlots[0]!.sessionId, `${slot1AttachmentId}.png`)
    expect(existsSync(slot1AttachmentFile)).toBe(true)
    expect((await runtime.app.request(`/api/patient-channel/previsit/attachments/${slot1AttachmentId}`, {
      headers: { cookie: combinedTrialCookieHeader, 'x-patient-page': activeSlots[0]!.pageId },
    })).status).toBe(200)

    // 槽位 2 走 AI turn 与保存提交全流程
    const turn2Res = await runtime.app.request('/api/patient-channel/previsit/assist', {
      method: 'POST',
      headers: {
        origin: 'http://localhost',
        'content-type': 'application/json',
        cookie: combinedTrialCookieHeader,
        'x-patient-page': activeSlots[1]!.pageId,
      },
      body: JSON.stringify({
        mode: 'turn',
        respondent: 'self',
        selectedComplaints: ['chest_pain'],
        turnNumber: 1,
        latestUserMessage: '胸痛半天',
      }),
    })
    expect(turn2Res.status).toBe(200)
    const submit2Res = await runtime.app.request('/api/patient-channel/previsit', {
      method: 'POST',
      headers: {
        origin: 'http://localhost',
        'content-type': 'application/json',
        cookie: combinedTrialCookieHeader,
        'x-patient-page': activeSlots[1]!.pageId,
      },
      body: JSON.stringify({
        action: 'submit',
        expectedRevision: 0,
        respondent: 'self',
        content: { kind: 'visual-v1', selectedComplaints: ['chest_pain'], freeNote: '胸骨后压榨感' },
      }),
    })
    expect(submit2Res.status).toBe(200)
    const submittedView2 = previsitIntakeViewSchema.parse(await submit2Res.json())
    expect(submittedView2.status).toBe('submitted')
    expect(submittedView2.trial).toMatchObject({ slotNumber: 2, activeCount: 5, maxSlots: 5, profile: 'cardiology' })
    expect(submittedView2.queue?.acuityLabelZh).toBeUndefined()

    // 真实挂号单二维码与 5 个试诊槽位在同一 Cookie 头中共存互不干扰
    const regCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
    const triaged = await createTriagedCase(runtime, password)
    const realIssued = issueEntryResponseSchema.parse(
      await (await issueEntry(runtime, regCookie, triaged.registration.registrationId)).json(),
    )
    const realEx = await exchangeEntry(runtime, realIssued.entryToken!)
    const realCookie = extractPatientCookie(realEx)
    const realPageId = realEx.headers.get('x-patient-page') ?? ''
    const allSixCookies = `${combinedTrialCookieHeader}; ${realCookie}`
    expect((await runtime.app.request('/api/patient-channel/previsit', {
      headers: { cookie: allSixCookies, 'x-patient-page': realPageId },
    })).status).toBe(200)
    for (const slot of activeSlots) {
      const slotRes = await runtime.app.request('/api/patient-channel/previsit', {
        headers: { cookie: allSixCookies, 'x-patient-page': slot.pageId },
      })
      expect(slotRes.status).toBe(200)
    }

    // 第 6 次试诊签发：按 FIFO 自动回收槽位 1 并立即吊销原槽位 1 会话，清理其附件，同时槽位 2~5 保持存活
    const sixth = await issueAndExchangeTrial('ent')
    expect(sixth.slotNumber).toBe(1)
    expect(existsSync(slot1AttachmentFile)).toBe(false)
    const trialOnlyNextCookieHeader = `${sixth.cookiePair}; ${activeSlots.slice(1).map(s => s.cookiePair).join('; ')}`
    const nextCookieHeader = `${trialOnlyNextCookieHeader}; ${realCookie}`
    expect((await runtime.app.request('/api/patient-channel/previsit', {
      headers: { cookie: trialOnlyNextCookieHeader, 'x-patient-page': activeSlots[0]!.pageId },
    })).status).toBe(401)
    expect((await runtime.app.request('/api/patient-channel/previsit', {
      headers: { cookie: nextCookieHeader, 'x-patient-page': activeSlots[0]!.pageId },
    })).status).toBe(403)
    expect((await runtime.app.request('/api/patient-channel/previsit', {
      headers: { cookie: nextCookieHeader, 'x-patient-page': sixth.pageId },
    })).status).toBe(200)
    for (const surviving of activeSlots.slice(1)) {
      expect((await runtime.app.request('/api/patient-channel/previsit', {
        headers: { cookie: nextCookieHeader, 'x-patient-page': surviving.pageId },
      })).status).toBe(200)
    }
    expect((await runtime.app.request('/api/patient-channel/previsit', {
      headers: { cookie: nextCookieHeader, 'x-patient-page': realPageId },
    })).status).toBe(200)

    // 第 6 次前，除 `createTriagedCase` + 真实 QR 之外，不应多出任何试诊写入；校验前后库表增量完全归因于那 1 条真实挂号单
    const afterCounts = countDbRows()
    expect(afterCounts.regCount - baselineCounts.regCount).toBe(1)
    expect(afterCounts.caseCount - baselineCounts.caseCount).toBe(1)
    expect(afterCounts.channelCount - baselineCounts.channelCount).toBe(1)
    expect(afterCounts.intakeCount - baselineCounts.intakeCount).toBe(0)
    // 只有真实挂号单的 issue + exchange 各写 1 条 audit，6 个试诊槽位零审计入库
    expect(afterCounts.auditCount - baselineCounts.auditCount).toBe(2)
  })

  it('未绑定工作台模型时，服务端预问诊优先采用 CLINMESH_AI_PREVISIT_MODEL', async () => {
    const requestedModels: string[] = []
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(Buffer.from(chunk)))
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string; tools?: unknown }
        requestedModels.push(parsed.model ?? '')
        const selecting = Array.isArray(parsed.tools)
        const delta = selecting
          ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_onset', type: 'function', function: { name: 'ask_onset', arguments: '{}' } }] }
          : { role: 'assistant', content: '请问大概什么时候开始不舒服的？' }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl_previsit_fast',
          model: parsed.model ?? 'fast',
          choices: [{ index: 0, delta, finish_reason: selecting ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
    const addr = upstream.address()
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0
    try {
      const { runtime } = await createPrevisitRuntime({
        previsitTrialEntry: true,
        ai: {
          apiKey: 'synthetic-key',
          baseUrl: `http://127.0.0.1:${port}/v1`,
          briefModel: 'server-brief',
          investigationModel: 'server-investigation',
          consultationModel: 'server-consultation',
          previsitModel: 'server-previsit-fast',
          maxResponseBytes: 1_048_576,
          timeoutMs: 10_000,
        },
      })
      const issued = await runtime.app.request('/api/patient-channel/previsit/trial', {
        method: 'POST',
        headers: { origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ profile: 'ent' }),
      })
      const { entryToken } = await issued.json() as { entryToken: string }
      const ex = await exchangeEntry(runtime, entryToken)
      const trialCookie = (ex.headers.get('set-cookie') ?? '').match(/(cm_patient_t_\d+=[^;]+)/)?.[1] ?? ''
      expect(trialCookie).toBeTruthy()
      const turnRes = await runtime.app.request('/api/patient-channel/previsit/assist', {
        method: 'POST',
        headers: {
          origin: 'http://localhost',
          'content-type': 'application/json',
          cookie: trialCookie,
          'x-patient-page': ex.headers.get('x-patient-page') ?? '',
        },
        body: JSON.stringify({
          mode: 'turn', respondent: 'self', turnNumber: 1,
          selectedComplaints: ['ear_hearing'], latestUserMessage: '左耳耳鸣',
        }),
      })
      expect(turnRes.status).toBe(200)
      const parsed = previsitAssistResponseSchema.parse(await turnRes.json())
      expect(parsed.source).toBe('llm')
      expect(requestedModels).toEqual(['server-previsit-fast', 'server-previsit-fast'])
    } finally {
      await new Promise<void>(resolve => upstream.close(() => resolve()))
    }
  })
})
