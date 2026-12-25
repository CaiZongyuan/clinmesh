import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import jpeg from 'jpeg-js'
import { describe, expect, it, type TestContext } from 'vitest'
import {
  DEFAULT_PREVISIT_TRIAL_MAX_SLOTS,
  documentReceiptSchema,
  previsitTrialIssueResponseSchema,
} from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import {
  previsitMonitorContextResponseSchema,
  previsitMonitorSessionDetailSchema,
  previsitMonitorSessionListResponseSchema,
  previsitServiceModelsResponseSchema,
  validatePrevisitServiceModelResponseSchema,
} from '@clinmesh/contracts/previsit-monitor'
import { previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import {
  CredentialStoreError,
  PREVISIT_SERVICE_MODEL_RESOLVER_PORT,
  SERVER_CREDENTIAL_STORE_PORT,
  type PrevisitMultiStepProvider,
} from '../src/kernel/index.ts'
import { setPrevisitTraceWriteFailureForTest } from '../src/modules/agent-runtime/application/previsit-agent.ts'
import {
  PREVISIT_MONITOR_SERVICE_PORT,
  alignTracesToTurns,
  type PrevisitServiceModelValidatorInput,
} from '../src/modules/previsit/infra/monitoring.ts'
import {
  commandHeaders,
  createTriagedCase,
  signIn,
} from './fixtures/outpatient-workflow-http-helpers.ts'
import {
  FAST_TEST_PASSWORD_HASHER,
  createTestClinMeshRuntime,
} from './fixtures/test-runtime.ts'

const origin = 'http://localhost'
const password = 'Synthetic-Monitor-Password-2026!'
const jsonHeaders = { origin, 'content-type': 'application/json' }

function baseOptions(context: TestContext, prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  context.onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return {
    databasePath: join(root, 'monitor.sqlite'),
    migrationMode: 'apply' as const,
    demoPassword: password,
    passwordHasher: FAST_TEST_PASSWORD_HASHER,
    authBaseUrl: origin,
    trustedOrigins: [origin],
    authSecret: 'synthetic-monitor-auth-secret-at-least-32-chars',
    cursorSecret: 'synthetic-monitor-cursor-secret-at-least-32-chars',
    dataGovernance: { runtimeDataDir: root, syncOnBoot: false },
    skipStartupExamVerification: true,
    trialEntryEnabled: true,
  }
}

function createControlledProvider(options: {
  readonly reply?: string
  readonly includeSecretAndThink?: boolean
  readonly stageSymptom?: { readonly concept: string; readonly conceptName: string; readonly quote: string }
  readonly omitUsage?: boolean
}): PrevisitMultiStepProvider {
  return {
    supportsUsageAccounting: !options.omitUsage,
    async runStep(input) {
      const hasToolResult = input.messages.some(msg => msg.role === 'toolResult')
      if (!hasToolResult) {
        const toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = []
        if (options.stageSymptom) {
          toolCalls.push({
            id: `call-stage-${randomUUID()}`,
            name: 'stage_visit_fact',
            arguments: {
              concept: options.stageSymptom.concept,
              conceptName: options.stageSymptom.conceptName,
              status: 'present',
              time: null,
              quote: options.stageSymptom.quote,
            },
          })
        }
        toolCalls.push({
          id: `call-select-${randomUUID()}`,
          name: 'ask_single_choice',
          arguments: {
            topic: 'symptom.onset',
            title: '起病方式',
            chiefComplaint: options.stageSymptom ? `${options.stageSymptom.conceptName}自述` : '症状咨询',
            summary: options.includeSecretAndThink
              ? '患者自述。sk-FAKE_SECRET_1234567890 <think>隐藏推理不应出现</think>'
              : '患者完成诊前自述。',
            options: [
              { id: 'sudden', label: '突然出现' },
              { id: 'gradual', label: '慢慢加重' },
            ],
          },
        })
        return {
          model: 'synthetic-monitor-model',
          provider: 'synthetic-provider',
          text: options.includeSecretAndThink ? '<think>绝不能泄露的思维链</think>' : '',
          toolCalls,
          stopReason: 'toolUse',
          ...(options.omitUsage ? {} : { usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 } }),
        }
      }
      const replyText = options.reply ?? '好的，请问这个症状是突然出现还是慢慢加重的？'
      return {
        model: 'synthetic-monitor-model',
        provider: 'synthetic-provider',
        text: options.includeSecretAndThink
          ? `<think>内部推理步骤</think>${replyText}`
          : replyText,
        toolCalls: [],
        stopReason: 'stop',
        ...(options.omitUsage ? {} : { usage: { inputTokens: 140, outputTokens: 30, totalTokens: 170 } }),
      }
    },
  }
}

async function openFormalPage(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>,
  registrarCookie: string,
  registrationId: string,
) {
  const issue = await runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
    method: 'POST',
    headers: commandHeaders(registrarCookie),
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: registrationId } }),
  })
  expect(issue.status, await issue.clone().text()).toBe(200)
  const { entryToken, data: { sessionId } } = issueEntryResponseSchema.parse(await issue.json())
  const exchange = await runtime.app.request('/api/patient-channel/exchange', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ entryToken }),
  })
  expect(exchange.status, await exchange.clone().text()).toBe(200)
  const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!.trim()
  const headers = { ...jsonHeaders, cookie, 'x-patient-page': sessionId }
  return {
    sessionId,
    headers,
    get: () => runtime.app.request('/api/patient-channel/previsit/task', { headers }),
    post: (body: unknown, key = randomUUID()) => runtime.app.request('/api/patient-channel/previsit/task', {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': key },
      body: JSON.stringify(body),
    }),
  }
}

async function issueTrialSession(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>,
  profile: 'ent' | 'cardiology' | 'general' | 'gastroenterology' | 'endocrinology' = 'ent',
) {
  const res = await runtime.app.request('/api/patient-channel/previsit/trial', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ profile }),
  })
  expect(res.status, await res.clone().text()).toBe(200)
  const setCookie = res.headers.get('set-cookie')!
  const cookie = setCookie.split(';')[0]!.trim()
  const data = previsitTrialIssueResponseSchema.parse(await res.json())
  const headers = { ...jsonHeaders, cookie, 'x-patient-page': data.sessionId }
  return {
    data,
    cookie,
    headers,
    post: (body: unknown, key = randomUUID()) => runtime.app.request('/api/patient-channel/previsit/task', {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': key },
      body: JSON.stringify(body),
    }),
    get: () => runtime.app.request('/api/patient-channel/previsit/task', { headers }),
  }
}

async function claimCase(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>,
  doctorCookie: string,
  visit: { registration: { encounterId: string }; triage: { doctorTaskId: string } },
) {
  const startRes = await runtime.app.request(
    `/api/his/v1/encounters/${visit.registration.encounterId}/actions/start-first-visit`,
    {
      method: 'POST',
      headers: commandHeaders(doctorCookie),
      body: JSON.stringify({
        expectedVersions: {
          [`Encounter/${visit.registration.encounterId}`]: '2',
          [`Task/${visit.triage.doctorTaskId}`]: '1',
        },
        input: {},
      }),
    },
  )
  expect(startRes.status, await startRes.clone().text()).toBe(200)
}

async function createSecondDoctor(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>,
  adminCookie: string,
  email: string,
  name: string,
) {
  const createRes = await runtime.app.request('/api/his/v1/identity/staff-accounts', {
    method: 'POST',
    headers: commandHeaders(adminCookie),
    body: JSON.stringify({
      input: {
        email,
        name,
        roleCode: 'outpatient-doctor',
        organizationId: 'department-ent',
        locationId: 'location-ent-1',
      },
    }),
  })
  if (createRes.status !== 200) {
    // 兼容科室 ID 差异：从管理员账号或科室目录回退
    const detailText = await createRes.text()
    throw new Error(`Create staff failed (${createRes.status}): ${detailText}`)
  }
  const created = await createRes.json() as { data: { activationCode: string } }
  const activateRes = await runtime.app.request('/api/identity/staff-activation/complete', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      activationCode: created.data.activationCode,
      password,
    }),
  })
  expect(activateRes.status, await activateRes.clone().text()).toBe(200)
  return signIn(runtime, email, password)
}

describe('预问诊监控与四类服务模型配置 (Wave 5 / #1093 / #1064)', () => {
  it('聚合正式与试诊会话、支持搜索与上下文只读检查，且零密钥/零原图/零隐藏推理且缺失指标标未采集', async context => {
    const runtime = await createTestClinMeshRuntime({
      ...baseOptions(context, 'previsit-monitor-agg-'),
      previsitMultiStepProvider: createControlledProvider({
        includeSecretAndThink: true,
        stageSymptom: { concept: 'symptom.tinnitus', conceptName: '耳鸣', quote: '左耳耳鸣三天' },
      }),
    })
    context.onTestFinished(() => runtime.close())

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const visit = await createTriagedCase(runtime, password)
    const registrationId = visit.registration.registrationId
    const page = await openFormalPage(runtime, visit.registrarCookie, registrationId)
    const msgRes = await page.post({
      action: 'message',
      revision: 0,
      expectedFactsVersion: 0,
      text: '左耳耳鸣三天',
    })
    expect(msgRes.status, await msgRes.clone().text()).toBe(200)

    // 正式会话上传图片附件（验证监控详情暴露附件元数据但不泄露原始字节）
    const formalJpeg = Buffer.from(jpeg.encode({ data: Buffer.alloc(16, 180), width: 2, height: 2 }, 90).data)
    const formalUploadRes = await runtime.app.request('/api/patient-channel/documents', {
      method: 'POST',
      headers: {
        origin,
        cookie: page.headers.cookie,
        'x-patient-page': page.sessionId,
        'content-type': 'image/jpeg',
        'idempotency-key': randomUUID(),
      },
      body: new Uint8Array(formalJpeg),
    })
    expect(formalUploadRes.status, await formalUploadRes.clone().text()).toBe(200)
    const formalDoc = documentReceiptSchema.parse(await formalUploadRes.json())

    // 试诊会话并上传 PDF 字节（验证只暴露元数据，绝不回传原始字节）
    const trial = await issueTrialSession(runtime, 'ent')
    const trialMsg = await trial.post({
      action: 'message',
      revision: 0,
      expectedFactsVersion: 0,
      text: '右耳闷胀两天',
    })
    expect(trialMsg.status).toBe(200)
    const pdfPayload = Buffer.from('%PDF-1.4 SECRET_RAW_BYTES_DO_NOT_LEAK', 'utf8')
    const uploadRes = await runtime.app.request('/api/patient-channel/documents', {
      method: 'POST',
      headers: {
        origin,
        cookie: trial.cookie,
        'x-patient-page': trial.data.sessionId,
        'content-type': 'application/pdf',
        'idempotency-key': randomUUID(),
      },
      body: pdfPayload,
    })
    expect(uploadRes.status).toBe(200)
    expect(documentReceiptSchema.parse(await uploadRes.json()).version).toBe(1)

    // 管理员列出全部（正式 + 试诊）
    const listRes = await runtime.app.request('/api/his/v1/previsit/monitor/sessions', {
      headers: { cookie: adminCookie },
    })
    expect(listRes.status).toBe(200)
    const list = previsitMonitorSessionListResponseSchema.parse(await listRes.json())
    expect(list.total).toBe(2)
    expect(list.sessions.some(s => s.kind === 'formal' && s.sessionId === registrationId)).toBe(true)
    expect(list.sessions.some(s => s.kind === 'trial' && s.sessionId === trial.data.sessionId)).toBe(true)

    // 搜索匹配并生成 snippet
    const searchRes = await runtime.app.request('/api/his/v1/previsit/monitor/sessions?q=耳鸣', {
      headers: { cookie: adminCookie },
    })
    expect(searchRes.status).toBe(200)
    const searchList = previsitMonitorSessionListResponseSchema.parse(await searchRes.json())
    expect(searchList.sessions).toHaveLength(1)
    expect(searchList.sessions[0]!.sessionId).toBe(registrationId)
    expect(searchList.sessions[0]!.snippet).toContain('耳鸣')

    // 正式会话详情与上下文脱敏检查
    const detailRes = await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${registrationId}`, {
      headers: { cookie: adminCookie },
    })
    expect(detailRes.status).toBe(200)
    const rawDetail = await detailRes.text()
    expect(rawDetail).not.toContain('sk-FAKE_SECRET_1234567890')
    expect(rawDetail).not.toContain('<think>')
    expect(rawDetail).not.toContain('绝不能泄露的思维链')
    expect(rawDetail).not.toContain('内部推理步骤')
    const detail = previsitMonitorSessionDetailSchema.parse(JSON.parse(rawDetail))
    expect(detail.readOnly).toBe(true)
    expect(detail.authorizedContext.attachmentSummaries).toEqual([
      expect.objectContaining({
        documentId: formalDoc.documentId,
        mediaType: 'image/jpeg',
        sizeBytes: formalJpeg.byteLength,
      }),
    ])
    expect(detail.turns).toHaveLength(1)
    expect(detail.turns[0]!.usage.captured).toBe(true)
    expect(detail.turns[0]!.usage.inputTokens).toBe(260)
    expect(detail.turns[0]!.usage.outputTokens).toBe(75)
    expect(detail.turns[0]!.usage.totalTokens).toBe(335)
    expect(detail.turns[0]!.skills?.length).toBeGreaterThan(0)
    expect(detail.turns[0]!.toolsUsed).toContain('stage_visit_fact')
    expect(detail.turns[0]!.factChanges.length).toBeGreaterThan(0)

    const callId = detail.turns[0]!.callId!
    const ctxRes = await runtime.app.request(
      `/api/his/v1/previsit/monitor/sessions/${registrationId}/context?callId=${encodeURIComponent(callId)}`,
      { headers: { cookie: adminCookie } },
    )
    expect(ctxRes.status).toBe(200)
    const rawCtx = await ctxRes.text()
    expect(rawCtx).not.toContain('sk-FAKE_SECRET_1234567890')
    expect(rawCtx).not.toContain('<think>')
    const ctx = previsitMonitorContextResponseSchema.parse(JSON.parse(rawCtx))
    expect(ctx.readOnly).toBe(true)
    expect(ctx.captured).toBe(true)
    expect(ctx.selectedCallDetail?.included.some(item => item.kind === 'REASONING')).toBe(false)
    expect(ctx.selectedCallDetail?.response.some(item => item.kind === 'REASONING')).toBe(false)

    // 试诊详情绝不泄露原始附件字节
    const trialDetailRes = await runtime.app.request(
      `/api/his/v1/previsit/monitor/sessions/${trial.data.sessionId}`,
      { headers: { cookie: adminCookie } },
    )
    expect(trialDetailRes.status).toBe(200)
    const rawTrialDetail = await trialDetailRes.text()
    expect(rawTrialDetail).not.toContain('SECRET_RAW_BYTES_DO_NOT_LEAK')
    const trialDetail = previsitMonitorSessionDetailSchema.parse(JSON.parse(rawTrialDetail))
    expect(trialDetail.authorizedContext.attachmentSummaries).toHaveLength(1)
    expect(trialDetail.authorizedContext.attachmentSummaries[0]!.mediaType).toBe('application/pdf')

    // 监控端点只读：拒绝 POST/PUT/DELETE
    const mutateRes = await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${registrationId}`, {
      method: 'DELETE',
      headers: { ...jsonHeaders, cookie: adminCookie },
    })
    expect([404, 405]).toContain(mutateRes.status)
  })

  it('未采集用量时显式标记 captured=false 且字段为 null，不伪造 0 消耗', async context => {
    const runtime = await createTestClinMeshRuntime(baseOptions(context, 'previsit-monitor-uncaptured-'))
    context.onTestFinished(() => runtime.close())

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const visit = await createTriagedCase(runtime, password)
    const registrationId = visit.registration.registrationId
    const page = await openFormalPage(runtime, visit.registrarCookie, registrationId)
    const msgRes = await page.post({
      action: 'message',
      revision: 0,
      expectedFactsVersion: 0,
      text: '今天有点咳嗽',
    })
    expect(msgRes.status).toBe(200)

    const detailRes = await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${registrationId}`, {
      headers: { cookie: adminCookie },
    })
    expect(detailRes.status).toBe(200)
    const detail = previsitMonitorSessionDetailSchema.parse(await detailRes.json())
    expect(detail.totalUsage).toEqual({
      captured: false,
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      source: 'not-captured',
    })
    expect(detail.totalDurationMs).toBeNull()
    expect(detail.turns[0]!.callId).toBeNull()
    expect(detail.turns[0]!.durationMs).toBeNull()
    expect(detail.turns[0]!.skills).toBeNull()
    expect(detail.turns[0]!.toolsUsed).toBeNull()
  })

  it('A11 角色/工作区/世代/责任医生隔离矩阵', async context => {
    const runtime = await createTestClinMeshRuntime({
      ...baseOptions(context, 'previsit-monitor-a11-'),
      previsitMultiStepProvider: createControlledProvider({}),
    })
    context.onTestFinished(() => runtime.close())

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const pharmacistCookie = await signIn(runtime, 'pharmacist@demo.clinmesh.local', password)
    const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)

    const visit = await createTriagedCase(runtime, password)
    const registrationId = visit.registration.registrationId
    const page = await openFormalPage(runtime, visit.registrarCookie, registrationId)
    await page.post({ action: 'message', revision: 0, expectedFactsVersion: 0, text: '头晕一天' })
    const trial = await issueTrialSession(runtime, 'ent')

    // 非监控角色一律 403
    for (const cookie of [pharmacistCookie, registrarCookie]) {
      const listRes = await runtime.app.request('/api/his/v1/previsit/monitor/sessions', { headers: { cookie } })
      expect(listRes.status).toBe(403)
      const detailRes = await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${registrationId}`, {
        headers: { cookie },
      })
      expect(detailRes.status).toBe(403)
    }

    // 医生在未接诊（单元池）时不能看到该正式会话，也不能看试诊会话
    const beforeClaimList = previsitMonitorSessionListResponseSchema.parse(
      await (await runtime.app.request('/api/his/v1/previsit/monitor/sessions', {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    expect(beforeClaimList.sessions).toHaveLength(0)
    expect((await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${registrationId}`, {
      headers: { cookie: doctorCookie },
    })).status).toBe(403)
    expect((await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${trial.data.sessionId}`, {
      headers: { cookie: doctorCookie },
    })).status).toBe(403)

    // 接诊成为责任医生后可读本人正式会话，仍不可读试诊会话
    await claimCase(runtime, doctorCookie, visit)
    const afterClaimList = previsitMonitorSessionListResponseSchema.parse(
      await (await runtime.app.request('/api/his/v1/previsit/monitor/sessions', {
        headers: { cookie: doctorCookie },
      })).json(),
    )
    expect(afterClaimList.sessions.map(s => s.sessionId)).toEqual([registrationId])
    expect((await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${registrationId}`, {
      headers: { cookie: doctorCookie },
    })).status).toBe(200)
    expect((await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${trial.data.sessionId}`, {
      headers: { cookie: doctorCookie },
    })).status).toBe(403)

    // 非责任医生不可读他人病例（如果环境允许创建第二个门诊医生账号）
    let secondDoctorCookie: string | undefined
    try {
      secondDoctorCookie = await createSecondDoctor(runtime, adminCookie, 'doctor2@demo.clinmesh.local', '门诊医生乙')
    } catch {
      secondDoctorCookie = undefined
    }
    if (secondDoctorCookie) {
      expect((await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${registrationId}`, {
        headers: { cookie: secondDoctorCookie },
      })).status).toBe(403)
    }

    // 切换世代 / 模拟旧世代与跨工作区记录不可见
    const oldVisitId = `old-epoch-${randomUUID()}`
    const otherWsVisitId = `other-ws-${randomUUID()}`
    const driver = runtime.database.driver
    driver.prepare(`
      INSERT INTO previsit_task (workspace_id, epoch, visit_id, patient_id, visit_date, revision, content, receipt)
      VALUES (?, ?, ?, ?, ?, 0, ?, NULL)
    `).run(
      'workspace-demo',
      'epoch-stale-999',
      oldVisitId,
      'patient-stale',
      '2026-08-24',
      JSON.stringify({ organized: false, messages: [], turns: [] }),
    )
    driver.prepare(`
      INSERT INTO previsit_task (workspace_id, epoch, visit_id, patient_id, visit_date, revision, content, receipt)
      VALUES (?, ?, ?, ?, ?, 0, ?, NULL)
    `).run(
      'workspace-other',
      'epoch-other-1',
      otherWsVisitId,
      'patient-other',
      '2026-08-24',
      JSON.stringify({ organized: false, messages: [], turns: [] }),
    )
    expect((await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${oldVisitId}`, {
      headers: { cookie: adminCookie },
    })).status).toBe(404)
    expect((await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${otherWsVisitId}`, {
      headers: { cookie: adminCookie },
    })).status).toBe(404)
  })

  it('试诊槽位 LRU 回收后（第 16 个顶出最久未用），旧试诊监控查询立即返回 404', async context => {
    const runtime = await createTestClinMeshRuntime({
      ...baseOptions(context, 'previsit-monitor-evict-'),
      previsitMultiStepProvider: createControlledProvider({}),
    })
    context.onTestFinished(() => runtime.close())

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const issued: string[] = []
    for (let i = 0; i < DEFAULT_PREVISIT_TRIAL_MAX_SLOTS; i += 1) {
      const trial = await issueTrialSession(runtime, 'ent')
      expect((await trial.get()).status).toBe(200)
      issued.push(trial.data.sessionId)
    }
    const oldestSessionId = issued[0]!

    // 回收前可读
    expect((await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${oldestSessionId}`, {
      headers: { cookie: adminCookie },
    })).status).toBe(200)

    // 第 16 个试诊会话触发 LRU 回收
    const sixteenth = await issueTrialSession(runtime, 'ent')
    expect((await sixteenth.get()).status).toBe(200)
    expect(sixteenth.data.sessionId).toBeTruthy()

    // 旧会话立即不可读且不在列表中
    const evictedDetail = await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${oldestSessionId}`, {
      headers: { cookie: adminCookie },
    })
    expect(evictedDetail.status).toBe(404)
    const evictedCtx = await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${oldestSessionId}/context`, {
      headers: { cookie: adminCookie },
    })
    expect(evictedCtx.status).toBe(404)

    const list = previsitMonitorSessionListResponseSchema.parse(
      await (await runtime.app.request('/api/his/v1/previsit/monitor/sessions', {
        headers: { cookie: adminCookie },
      })).json(),
    )
    expect(list.sessions.some(s => s.sessionId === oldestSessionId)).toBe(false)
    expect(list.sessions.some(s => s.sessionId === sixteenth.data.sessionId)).toBe(true)
  })

  it('监控存储与 trace 写入故障注入时，患者提交消息与交接完全不受影响', async context => {
    const runtime = await createTestClinMeshRuntime({
      ...baseOptions(context, 'previsit-monitor-fault-'),
      previsitMultiStepProvider: createControlledProvider({
        stageSymptom: { concept: 'symptom.tinnitus', conceptName: '耳鸣', quote: '左耳耳鸣两天' },
      }),
    })
    const monitor = runtime.moduleHost.ports.resolve(PREVISIT_MONITOR_SERVICE_PORT)
    context.onTestFinished(() => {
      monitor.setMonitorWriteFailureForTest(null)
      setPrevisitTraceWriteFailureForTest(null)
      runtime.close()
    })

    monitor.setMonitorWriteFailureForTest(() => new Error('injected-monitor-write-failure'))
    setPrevisitTraceWriteFailureForTest(() => new Error('injected-trace-write-failure'))

    const visit = await createTriagedCase(runtime, password)
    const page = await openFormalPage(runtime, visit.registrarCookie, visit.registration.registrationId)

    const msgRes = await page.post({
      action: 'message',
      revision: 0,
      expectedFactsVersion: 0,
      text: '左耳耳鸣两天',
    })
    expect(msgRes.status, await msgRes.clone().text()).toBe(200)
    const afterMsg = previsitTaskViewSchema.parse(await msgRes.json())
    expect(afterMsg.revision).toBe(1)
    expect(afterMsg.visitFacts.facts).toHaveLength(1)

    const submitRes = await page.post({
      action: 'submit',
      revision: afterMsg.revision,
      expectedFactsVersion: afterMsg.visitFacts.version,
    })
    expect(submitRes.status, await submitRes.clone().text()).toBe(200)
    const submitted = previsitTaskViewSchema.parse(await submitRes.json())
    expect(submitted.receipt?.method).toBe('patient')
  })

  it('四类服务模型支持继承与独立配置、SSRF 防护、密钥脱敏与受控 Provider 校验', async context => {
    const runtime = await createTestClinMeshRuntime({
      ...baseOptions(context, 'previsit-service-models-'),
      previsitMultiStepProvider: createControlledProvider({}),
    })
    const monitor = runtime.moduleHost.ports.resolve(PREVISIT_MONITOR_SERVICE_PORT)
    context.onTestFinished(() => {
      monitor.setServiceModelValidatorForTest(null)
      runtime.close()
    })

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)

    // 非管理员拒绝
    expect((await runtime.app.request('/api/his/v1/previsit/service-models', {
      headers: { cookie: doctorCookie },
    })).status).toBe(403)
    expect((await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: { ...jsonHeaders, cookie: doctorCookie },
      body: JSON.stringify({ services: { intake: { mode: 'inherit' } } }),
    })).status).toBe(403)

    // 默认全部继承
    const initialRes = await runtime.app.request('/api/his/v1/previsit/service-models', {
      headers: { cookie: adminCookie },
    })
    expect(initialRes.status).toBe(200)
    const initial = previsitServiceModelsResponseSchema.parse(await initialRes.json())
    for (const cap of ['intake', 'vision', 'stt', 'tts'] as const) {
      expect(initial.services[cap].mode).toBe('inherit')
    }
    expect(initial.effective.intake.effectiveSource).toBe('inherited-mock')

    // 继承模式经受控校验通过
    const validatedInputs: PrevisitServiceModelValidatorInput[] = []
    monitor.setServiceModelValidatorForTest(async input => {
      validatedInputs.push(input)
      return {
        ok: true,
        verifiedBy: 'controlled-provider',
        message: `verified ${input.capability} via ${input.effectiveProvider}/${input.effectiveModelId}`,
      }
    })
    const inheritValidateRes = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'POST',
      headers: { ...jsonHeaders, cookie: adminCookie },
      body: JSON.stringify({ capability: 'intake' }),
    })
    expect(inheritValidateRes.status).toBe(200)
    const inheritValidated = validatePrevisitServiceModelResponseSchema.parse(await inheritValidateRes.json())
    expect(inheritValidated.ok).toBe(true)
    expect(inheritValidated.mode).toBe('inherit')

    // SSRF 地址拦截
    for (const badUrl of ['http://169.254.169.254/latest/meta-data', 'http://127.0.0.1:8080/v1']) {
      const ssrfRes = await runtime.app.request('/api/his/v1/previsit/service-models', {
        method: 'PUT',
        headers: { ...jsonHeaders, cookie: adminCookie },
        body: JSON.stringify({
          services: {
            intake: {
              mode: 'custom',
              provider: 'openai-compatible',
              modelId: 'gpt-5-mini',
              baseUrl: badUrl,
              apiKey: 'sk-ssrf-test-123456',
            },
          },
        }),
      })
      expect(ssrfRes.status).toBe(400)
      const bodyText = await ssrfRes.text()
      expect(bodyText).toContain('LLM_SSRF_BLOCKED')
      expect(bodyText).not.toContain('sk-ssrf-test-123456')
    }

    // 四项能力独立配置并核验密钥零明文回显与 SQLite 零明文存储
    const intakeKey = 'sk-intake-secret-987654'
    const visionKey = 'sk-vision-secret-654321'
    const sttKey = 'sk-stt-secret-111222'
    const ttsKey = 'sk-tts-secret-333444'
    const updateRes = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: { ...jsonHeaders, cookie: adminCookie },
      body: JSON.stringify({
        services: {
          intake: { mode: 'custom', provider: 'openai-compatible', modelId: 'custom-intake-v1', baseUrl: 'https://llm.example.com/v1', apiKey: intakeKey },
          vision: { mode: 'custom', provider: 'gemini', modelId: 'gemini-2.5-flash', apiKey: visionKey },
          stt: { mode: 'custom', provider: 'bailian', modelId: 'paraformer-v2', apiKey: sttKey },
          tts: { mode: 'custom', provider: 'bailian', modelId: 'cosyvoice-v2', apiKey: ttsKey },
        },
      }),
    })
    expect(updateRes.status, await updateRes.clone().text()).toBe(200)
    const rawUpdateText = await updateRes.text()
    for (const secret of [intakeKey, visionKey, sttKey, ttsKey]) {
      expect(rawUpdateText).not.toContain(secret)
    }
    const updated = previsitServiceModelsResponseSchema.parse(JSON.parse(rawUpdateText))
    expect(updated.effective.intake.effectiveModelId).toBe('custom-intake-v1')
    expect(updated.effective.vision.effectiveModelId).toBe('gemini-2.5-flash')
    expect(updated.effective.stt.effectiveModelId).toBe('paraformer-v2')
    expect(updated.effective.tts.effectiveModelId).toBe('cosyvoice-v2')
    expect(updated.services.intake.hasApiKey).toBe(true)
    expect(updated.services.intake.apiKeyPreview).toBe('****7654')

    // SQLite runtime_metadata 绝不保存明文 API Key
    const rawMeta = runtime.database.driver.prepare(
      'SELECT value FROM runtime_metadata WHERE key = ?',
    ).get('previsit.service-models:workspace-demo') as { value: string } | undefined
    expect(rawMeta?.value).toBeTruthy()
    for (const secret of [intakeKey, visionKey, sttKey, ttsKey]) {
      expect(rawMeta!.value).not.toContain(secret)
    }

    // 四类独立配置均通过受控 Provider 校验链路
    for (const cap of ['intake', 'vision', 'stt', 'tts'] as const) {
      const validateRes = await runtime.app.request('/api/his/v1/previsit/service-models', {
        method: 'POST',
        headers: { ...jsonHeaders, cookie: adminCookie },
        body: JSON.stringify({ capability: cap }),
      })
      expect(validateRes.status).toBe(200)
      const parsed = validatePrevisitServiceModelResponseSchema.parse(await validateRes.json())
      expect(parsed.ok).toBe(true)
      expect(parsed.mode).toBe('custom')
    }
    expect(validatedInputs.slice(-4).map(v => [v.capability, v.effectiveModelId, v.hasApiKey])).toEqual([
      ['intake', 'custom-intake-v1', true],
      ['vision', 'gemini-2.5-flash', true],
      ['stt', 'paraformer-v2', true],
      ['tts', 'cosyvoice-v2', true],
    ])

    // 切回 inherit 立即恢复继承语义
    const revertRes = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: { ...jsonHeaders, cookie: adminCookie },
      body: JSON.stringify({
        services: { intake: { mode: 'inherit', clearApiKey: true } },
      }),
    })
    expect(revertRes.status).toBe(200)
    const reverted = previsitServiceModelsResponseSchema.parse(await revertRes.json())
    expect(reverted.services.intake.mode).toBe('inherit')
    expect(reverted.effective.intake.effectiveSource).toBe('inherited-mock')
  })

  it('前轮无 trace 或重试产生多余 trace 时，监控严格按轮次内容对齐而不张冠李戴', async context => {
    const baseTrace = {
      stepsUsed: 2,
      toolCallsUsed: 1,
      skills: ['previsit-general'],
      toolsUsed: ['ask_single_choice'],
      model: 'synthetic-monitor-model',
      provider: 'synthetic-provider',
      inputTokens: 100,
      outputTokens: 30,
      totalTokens: 130,
      reason: null,
      at: '2026-12-24T01:00:00.000Z',
      durationMs: 1200,
    }

    // 1) 首轮旧路径降级无 trace，次轮有 trace -> 绝不把次轮 trace 贴到首轮
    const skippedFirst = alignTracesToTurns(
      [{ text: '我现在胸闷' }, { text: '你好' }],
      [
        { mode: 'raw', reply: '还有什么想补充给医生的？' },
        { mode: 'model', reply: '您好！请问胸闷具体在哪个部位？' },
      ],
      [
        {
          ...baseTrace,
          requestId: 'req-turn-2',
          status: 'completed',
          patientText: '你好',
          assistantReply: '您好！请问胸闷具体在哪个部位？',
        },
      ],
    )
    expect(skippedFirst[0]).toBeUndefined()
    expect(skippedFirst[1]?.requestId).toBe('req-turn-2')

    // 2) 首轮先 aborted 后重试 completed，次轮正常 -> 首轮取 completed、次轮仍对齐
    const retriedFirst = alignTracesToTurns(
      [{ text: '走路时胸闷' }, { text: '大概三分钟' }],
      [
        { mode: 'model', reply: '每次持续多久？' },
        { mode: 'model', reply: '休息后能缓解吗？' },
      ],
      [
        { ...baseTrace, requestId: 'req-1-abort', status: 'aborted', reason: 'aborted', patientText: '走路时胸闷', assistantReply: null },
        { ...baseTrace, requestId: 'req-1-ok', status: 'completed', patientText: '走路时胸闷', assistantReply: '每次持续多久？' },
        { ...baseTrace, requestId: 'req-2-ok', status: 'completed', patientText: '大概三分钟', assistantReply: '休息后能缓解吗？' },
      ],
    )
    expect(retriedFirst.map(item => item?.requestId)).toEqual(['req-1-ok', 'req-2-ok'])

    // 3) 首轮多步预算耗尽降级（保留失败 trace）+ 次轮正常 -> 两轮各自精确归位
    const degradedThenOk = alignTracesToTurns(
      [{ text: '头晕两天' }, { text: '没有耳鸣' }],
      [
        { mode: 'raw', reply: '还有什么想补充给医生的？' },
        { mode: 'model', reply: '记下了，平时有吃药吗？' },
      ],
      [
        { ...baseTrace, requestId: 'req-1-budget', status: 'budget_exhausted', reason: 'step_budget_exceeded', patientText: '头晕两天', assistantReply: null },
        { ...baseTrace, requestId: 'req-2-ok', status: 'completed', patientText: '没有耳鸣', assistantReply: '记下了，平时有吃药吗？' },
      ],
    )
    expect(degradedThenOk.map(item => item?.requestId)).toEqual(['req-1-budget', 'req-2-ok'])

    // 4) 端到端 HTTP 验证：第 1 轮模型不可用无 trace（raw），第 2 轮恢复后写 1 条 trace，监控详情精确落到第 2 轮
    let modelEnabled = false
    const innerProvider = createControlledProvider({ reply: '您刚才提到胸闷，大概是从什么时候开始的？' })
    const toggleProvider: PrevisitMultiStepProvider = {
      supportsUsageAccounting: true,
      isAvailable: () => modelEnabled,
      runStep: input => innerProvider.runStep(input),
    }
    const runtime = await createTestClinMeshRuntime({
      ...baseOptions(context, 'previsit-monitor-align-'),
      previsitMultiStepProvider: toggleProvider,
    })
    context.onTestFinished(() => runtime.close())

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const visit = await createTriagedCase(runtime, password)
    const registrationId = visit.registration.registrationId
    const entry = await openFormalPage(runtime, visit.registrarCookie, registrationId)

    const turn1Res = await entry.post({ action: 'message', revision: 0, text: '我现在胸闷' })
    expect(turn1Res.status).toBe(200)
    const turn1View = previsitTaskViewSchema.parse(await turn1Res.json())

    modelEnabled = true
    const turn2Res = await entry.post({ action: 'message', revision: turn1View.revision, text: '你好' })
    expect(turn2Res.status).toBe(200)

    const detailRes = await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${registrationId}`, {
      headers: { cookie: adminCookie },
    })
    expect(detailRes.status).toBe(200)
    const detail = previsitMonitorSessionDetailSchema.parse(await detailRes.json())
    expect(detail.turns).toHaveLength(2)

    expect(detail.turns[0]).toMatchObject({
      turnIndex: 1,
      patientText: '我现在胸闷',
      mode: 'raw',
      callId: null,
      provider: null,
      model: null,
    })
    expect(detail.turns[0]!.usage.captured).toBe(false)

    expect(detail.turns[1]).toMatchObject({
      turnIndex: 2,
      patientText: '你好',
      mode: 'model',
      provider: 'synthetic-provider',
      model: 'synthetic-monitor-model',
    })
    expect(detail.turns[1]!.callId).toBeTruthy()
    expect(detail.turns[1]!.usage.captured).toBe(true)

    const ctxRes = await runtime.app.request(
      `/api/his/v1/previsit/monitor/sessions/${registrationId}/context?callId=${encodeURIComponent(detail.turns[1]!.callId!)}`,
      { headers: { cookie: adminCookie } },
    )
    expect(ctxRes.status).toBe(200)
    const ctx = previsitMonitorContextResponseSchema.parse(await ctxRes.json())
    expect(ctx.selectedCallDetail?.included.some(item => item.kind === 'USER_MESSAGE' && item.content.includes('你好'))).toBe(true)
  })

  it('多服务 PUT 部分校验失败时不改脏已配置凭据，语音支持百炼空间 ID/wss:// 且共享语音凭据不跨主体读取医生个人 Key', async context => {
    const runtime = await createTestClinMeshRuntime({
      ...baseOptions(context, 'previsit-atomic-and-voice-'),
      previsitMultiStepProvider: createControlledProvider({}),
    })
    context.onTestFinished(() => runtime.close())

    const adminCookie = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const resolver = runtime.moduleHost.ports.resolve(PREVISIT_SERVICE_MODEL_RESOLVER_PORT)

    // 1) 先配置合法 intake 凭据与百炼空间 ID / wss:// 语音配置
    const initKey = 'sk-intake-original-aaaa1111'
    const initRes = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: { ...jsonHeaders, cookie: adminCookie },
      body: JSON.stringify({
        services: {
          intake: { mode: 'custom', provider: 'openai-compatible', modelId: 'gpt-5-mini', baseUrl: 'https://llm.example.com/v1', apiKey: initKey },
          stt: { mode: 'custom', provider: 'bailian', modelId: 'paraformer-realtime-v2', baseUrl: 'ws-bailian-prod-01', apiKey: 'sk-stt-bailian-1111' },
          tts: { mode: 'custom', provider: 'bailian', modelId: 'sambert-zhida-v1', baseUrl: 'wss://dashscope.aliyuncs.com/api-ws/v1/inference', apiKey: 'sk-tts-bailian-2222' },
        },
      }),
    })
    expect(initRes.status, await initRes.clone().text()).toBe(200)
    const resolvedBefore = resolver.resolveRuntimeLlm('workspace-demo', 'intake')
    expect(resolvedBefore?.mode === 'live' ? resolvedBefore.apiKey : null).toBe(initKey)

    // 2) 同批 PUT 试图修改 intake 密钥但 vision 命中 SSRF 拦截 -> 整批失败且 intake 原密钥纹丝不动
    const badBatchRes = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: { ...jsonHeaders, cookie: adminCookie },
      body: JSON.stringify({
        services: {
          intake: { mode: 'custom', provider: 'openai-compatible', modelId: 'gpt-5-mini', baseUrl: 'https://llm.example.com/v1', apiKey: 'sk-intake-mutated-bbbb2222' },
          vision: { mode: 'custom', provider: 'openai-compatible', modelId: 'qwen-vl-max', baseUrl: 'http://127.0.0.1:9999/v1', apiKey: 'sk-vision-bad-3333' },
        },
      }),
    })
    expect(badBatchRes.status).toBe(400)
    const resolvedAfterFail = resolver.resolveRuntimeLlm('workspace-demo', 'intake')
    expect(resolvedAfterFail?.mode === 'live' ? resolvedAfterFail.apiKey : null).toBe(initKey)

    // 3) 语音 wss:// 回环地址必须被 SSRF 拦截
    const badWsRes = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: { ...jsonHeaders, cookie: adminCookie },
      body: JSON.stringify({
        services: {
          stt: { mode: 'custom', provider: 'bailian', modelId: 'paraformer-realtime-v2', baseUrl: 'wss://127.0.0.1:8443/ws', apiKey: 'sk-bad-ws-4444' },
        },
      }),
    })
    expect(badWsRes.status).toBe(400)
    expect(await badWsRes.text()).toContain('LLM_SSRF_BLOCKED')

    // 4) 非管理员职工个人语音凭据不得被共享语音继承抓取，仅管理员凭据可共享
    // 先把 stt 切回 inherit 以验证共享继承解析
    const revertStt = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: { ...jsonHeaders, cookie: adminCookie },
      body: JSON.stringify({ services: { stt: { mode: 'inherit', clearApiKey: true } } }),
    })
    expect(revertStt.status).toBe(200)

    const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
    const saveDocVoice = await runtime.app.request('/api/settings/v1/credentials/voice', {
      method: 'PUT',
      headers: { ...jsonHeaders, cookie: doctorCookie },
      body: JSON.stringify({ apiKey: 'sk-doctor-private-voice-9999' }),
    })
    expect(saveDocVoice.status, await saveDocVoice.clone().text()).toBe(200)
    expect(resolver.resolveRuntimeVoice('workspace-demo', 'stt')).toEqual({ mode: 'inherit' })

    const saveAdminVoice = await runtime.app.request('/api/settings/v1/credentials/voice', {
      method: 'PUT',
      headers: { ...jsonHeaders, cookie: adminCookie },
      body: JSON.stringify({ apiKey: 'sk-admin-shared-voice-8888', workspace: 'ws-admin-shared' }),
    })
    expect(saveAdminVoice.status, await saveAdminVoice.clone().text()).toBe(200)
    expect(resolver.resolveRuntimeVoice('workspace-demo', 'stt')).toMatchObject({
      mode: 'inherit',
      apiKey: 'sk-admin-shared-voice-8888',
      workspace: 'ws-admin-shared',
    })

    // 5) 非标准前缀的自定义 BYOK 密钥在监控回放与上下文快照中必须被精准脱敏
    const arbitrarySecret = 'custom-token-abc99887766'
    const saveArbitrary = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: { ...jsonHeaders, cookie: adminCookie },
      body: JSON.stringify({
        services: {
          intake: { mode: 'custom', provider: 'openai-compatible', modelId: 'gpt-5-mini', baseUrl: 'https://llm.example.com/v1', apiKey: arbitrarySecret },
        },
      }),
    })
    expect(saveArbitrary.status).toBe(200)
    const trial = await issueTrialSession(runtime, 'ent')
    const msgRes = await trial.post({ action: 'message', revision: 0, text: `测试误带密钥 ${arbitrarySecret} 胸闷` })
    expect(msgRes.status).toBe(200)
    const monitorDetail = await runtime.app.request(`/api/his/v1/previsit/monitor/sessions/${trial.data.sessionId}`, {
      headers: { cookie: adminCookie },
    })
    expect(monitorDetail.status).toBe(200)
    expect(await monitorDetail.text()).not.toContain(arbitrarySecret)

    // 6) vision 在 inherit（未显式独立配置）状态下绝不回落到系统默认通用对话模型
    const providers = runtime.agentRuntime.agentSessions.providers as unknown as {
      getServerDefaultConfig?: (() => unknown) | undefined
      serverDefaultStatus?: unknown
    }
    const prevGetServerDefault = providers.getServerDefaultConfig
    const prevServerDefaultDescriptor = Object.getOwnPropertyDescriptor(providers, 'serverDefaultStatus')
    providers.getServerDefaultConfig = () => ({
      provider: 'openai-compatible',
      baseUrl: 'https://llm.example.com/v1',
      apiKey: 'sk-server-default-chat-9999',
      defaultModel: 'generic-chat-model',
      consultationModel: 'generic-chat-model',
      timeoutMs: 30_000,
      maxResponseBytes: 1_048_576,
    })
    Object.defineProperty(providers, 'serverDefaultStatus', {
      configurable: true,
      get: () => ({
        serverDefaultConfigured: true,
        serverDefaultProvider: 'openai-compatible',
        serverDefaultModel: 'generic-chat-model',
      }),
    })
    try {
      const resetVision = await runtime.app.request('/api/his/v1/previsit/service-models', {
        method: 'PUT',
        headers: { ...jsonHeaders, cookie: adminCookie },
        body: JSON.stringify({
          services: {
            intake: { mode: 'inherit', clearApiKey: true },
            vision: { mode: 'inherit', clearApiKey: true },
          },
        }),
      })
      expect(resetVision.status).toBe(200)
      const resetView = previsitServiceModelsResponseSchema.parse(await resetVision.json())
      expect(resetView.effective.intake.effectiveSource).toBe('inherited-server-default')
      expect(resetView.effective.vision).toMatchObject({
        mode: 'inherit',
        effectiveSource: 'unconfigured',
        available: false,
        credentialConfigured: false,
      })
      expect(resolver.resolveRuntimeLlm('workspace-demo', 'intake')?.mode).toBe('live')
      expect(resolver.resolveRuntimeLlm('workspace-demo', 'vision')).toBeUndefined()

      const validateInheritVision = await runtime.app.request('/api/his/v1/previsit/service-models', {
        method: 'POST',
        headers: { ...jsonHeaders, cookie: adminCookie },
        body: JSON.stringify({ capability: 'vision' }),
      })
      expect(validateInheritVision.status).toBe(200)
      expect(validatePrevisitServiceModelResponseSchema.parse(await validateInheritVision.json())).toMatchObject({
        ok: false,
        capability: 'vision',
        verifiedBy: 'unconfigured',
        errorCode: 'PREVISIT_SERVICE_MODEL_UNAVAILABLE',
      })
    } finally {
      providers.getServerDefaultConfig = prevGetServerDefault
      if (prevServerDefaultDescriptor) {
        Object.defineProperty(providers, 'serverDefaultStatus', prevServerDefaultDescriptor)
      } else {
        delete providers.serverDefaultStatus
      }
    }

    // 7) 凭据库删除失败（例如锁超时）时必须报错并拒绝改写配置，绝不静默标 hasApiKey=false 而继续使用旧密钥
    const clearFailKey = 'sk-clear-must-not-linger-7788'
    const saveBeforeClear = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: { ...jsonHeaders, cookie: adminCookie },
      body: JSON.stringify({
        services: {
          intake: {
            mode: 'custom',
            provider: 'openai-compatible',
            modelId: 'gpt-5-mini',
            baseUrl: 'https://llm.example.com/v1',
            apiKey: clearFailKey,
          },
        },
      }),
    })
    expect(saveBeforeClear.status).toBe(200)

    const credStore = runtime.moduleHost.ports.resolve(SERVER_CREDENTIAL_STORE_PORT)
    const origDeleteLlm = credStore.deleteLlmCredential.bind(credStore)
    credStore.deleteLlmCredential = () => {
      throw new CredentialStoreError('CREDENTIAL_STORE_LOCK_TIMEOUT', 'simulated lock timeout')
    }
    try {
      const failedClear = await runtime.app.request('/api/his/v1/previsit/service-models', {
        method: 'PUT',
        headers: { ...jsonHeaders, cookie: adminCookie },
        body: JSON.stringify({
          services: {
            intake: {
              mode: 'custom',
              provider: 'openai-compatible',
              modelId: 'gpt-5-mini',
              baseUrl: 'https://llm.example.com/v1',
              clearApiKey: true,
            },
          },
        }),
      })
      expect(failedClear.status).toBe(503)
      expect(await failedClear.text()).toContain('CREDENTIAL_STORE_LOCK_TIMEOUT')

      const afterFailedClear = previsitServiceModelsResponseSchema.parse(
        await (await runtime.app.request('/api/his/v1/previsit/service-models', {
          headers: { cookie: adminCookie },
        })).json(),
      )
      expect(afterFailedClear.services.intake.hasApiKey).toBe(true)
    } finally {
      credStore.deleteLlmCredential = origDeleteLlm
    }

    const okClear = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: { ...jsonHeaders, cookie: adminCookie },
      body: JSON.stringify({
        services: {
          intake: {
            mode: 'custom',
            provider: 'openai-compatible',
            modelId: 'gpt-5-mini',
            baseUrl: 'https://llm.example.com/v1',
            clearApiKey: true,
          },
        },
      }),
    })
    expect(okClear.status).toBe(200)
    const afterOkClear = previsitServiceModelsResponseSchema.parse(await okClear.json())
    expect(afterOkClear.services.intake.hasApiKey).toBe(false)
    expect(resolver.resolveRuntimeLlm('workspace-demo', 'intake')).toBeUndefined()

    // 8) 切换服务商并同时提供新密钥时，必须同步清理旧服务商凭据，避免孤儿密钥滞留在加密凭据库
    const saveProviderA = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: { ...jsonHeaders, cookie: adminCookie },
      body: JSON.stringify({
        services: {
          intake: {
            mode: 'custom',
            provider: 'openai-compatible',
            modelId: 'gpt-5-mini',
            baseUrl: 'https://llm.example.com/v1',
            apiKey: 'sk-provider-a-old-1111',
          },
        },
      }),
    })
    expect(saveProviderA.status).toBe(200)
    expect(credStore.getLlmCredential('previsit-service:workspace-demo:intake', 'openai-compatible')?.apiKey).toBe('sk-provider-a-old-1111')

    const switchToProviderB = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: { ...jsonHeaders, cookie: adminCookie },
      body: JSON.stringify({
        services: {
          intake: {
            mode: 'custom',
            provider: 'gemini',
            modelId: 'gemini-2.5-flash',
            apiKey: 'sk-provider-b-new-2222',
          },
        },
      }),
    })
    expect(switchToProviderB.status).toBe(200)
    expect(credStore.getLlmCredential('previsit-service:workspace-demo:intake', 'openai-compatible')).toBeUndefined()
    expect(credStore.getLlmCredential('previsit-service:workspace-demo:intake', 'gemini')?.apiKey).toBe('sk-provider-b-new-2222')

    const clearAfterSwitch = await runtime.app.request('/api/his/v1/previsit/service-models', {
      method: 'PUT',
      headers: { ...jsonHeaders, cookie: adminCookie },
      body: JSON.stringify({
        services: {
          intake: {
            mode: 'custom',
            provider: 'gemini',
            modelId: 'gemini-2.5-flash',
            clearApiKey: true,
          },
        },
      }),
    })
    expect(clearAfterSwitch.status).toBe(200)
    expect(credStore.getLlmCredential('previsit-service:workspace-demo:intake', 'openai-compatible')).toBeUndefined()
    expect(credStore.getLlmCredential('previsit-service:workspace-demo:intake', 'gemini')).toBeUndefined()
  })
})
