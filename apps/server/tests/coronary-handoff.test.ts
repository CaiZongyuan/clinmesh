import { dispatchAutomaticInvestigation } from './fixtures/advice-case.ts'
import { beginChatCompletionUsage, settleChatCompletionUsage } from '../src/infrastructure/ai/openai-chat-completions.ts'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  billingCaseSchema,
  doctorCaseDetailSchema,
  doctorQueueSchema,
  examinationRequestDraftResponseSchema,
  issueExaminationRequestResponseSchema,
  issueLaboratoryRequestResponseSchema,
  laboratoryRequestDraftResponseSchema,
  laboratoryServiceSnapshotSchema,
  registrationCatalogSchema,
  registrationQueueSchema,
  scenarioStateSchema,
  triageQueueSchema,
} from '@clinmesh/contracts/his'
import { shanghaiBusinessDate } from '@clinmesh/contracts/scenario'
import { authoredCasePackPrepareResponseSchema } from '@clinmesh/contracts/inpatient-pci-data'
import { intakeViewSchema } from '@clinmesh/contracts/patient-channel'
import { previsitSummarySchema } from '@clinmesh/contracts/previsit-summary'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import { expect, it, vi } from 'vitest'
import { signIn } from './fixtures/imaging-scenario.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

for (const mode of ['success', 'manual', 'ended', 'negative'] as const) it('DR-13 重复选例只挂号一次，心血管内科自动交接且重开/重置零重复患者 · ' + mode, async context => {
  const root = await mkdtemp(join(tmpdir(), 'clinmesh-coronary-entry-'))
  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-key-at-least-32-characters',
    cursorSecret: 'synthetic-cursor-key-at-least-32-characters', databasePath: join(root, 'test.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!', migrationMode: 'apply', trustedOrigins: ['http://localhost'],
  })
  context.onTestFinished(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })
  const admin = await signIn(runtime)
  const registrar = await signIn(runtime, 'registrar@demo.clinmesh.local')
  const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
  const get = async (path: string, cookie = registrar) =>
    (await runtime.app.request(path, { headers: { cookie } })).json()
  const post = (path: string, cookie: string, body: unknown, method = 'POST') => runtime.app.request(path, {
    method, body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost', 'idempotency-key': randomUUID() },
  })
  const scenario = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
  const selection = {
    draftId: mode === 'negative' ? 'chest-b' as const : 'chest-a' as const,
    version: '2026-12-15.r1' as const,
    runId: randomUUID(),
    previsitMode: mode === 'ended' ? 'human' as const : 'ai' as const,
    participation: mode === 'ended' ? 'human' as const : 'ai' as const,
    handoff: 'automatic' as const,
  }
  const prepare = (
    cookie: string,
    choice: typeof selection | Record<string, unknown> = selection,
    extra: { restart?: boolean; confirmPending?: boolean } = {},
  ) => post('/api/sim/v1/synthetic-cases/golden-pack/prepare', cookie, {
    input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: choice, ...extra },
  })
  if (mode === 'manual') {
    const base = '/api/sim/v1/synthetic-cases/golden-pack'
    const manual = { ...selection, handoff: 'manual' as const, previsitMode: 'human' as const, participation: 'human' as const }
    const other = { ...manual, draftId: 'chest-b' as const, runId: randomUUID() }
    expect((await prepare(doctor, manual)).status).toBe(200)
    expect((await prepare(doctor, other)).status).toBe(200)
    expect(await get(base + '/unfinished', admin)).toEqual([])
    expect(await get(base + '/unfinished', doctor)).toEqual([other, manual])
    const end = (cookie: string, choice: Record<string, unknown>) => post(base + '/end', cookie, {
      input: { expectedEpoch: scenario.epoch, selection: choice },
    })
    expect((await end(admin, manual)).status).toBe(403)
    expect((await end(doctor, manual)).status).toBe(200)
    expect(await get(base + '/unfinished', doctor)).toEqual([other])
    expect((await get('/api/his/v1/registration/synthetic-cases')).items).toHaveLength(1)
    const reset = () => post('/api/sim/v1/scenario-runs/' + scenario.scenarioRunId + '/actions/reset', admin, {})
    expect((await reset()).status).toBe(409)
    expect((await end(doctor, other)).status).toBe(200)
    expect((await reset()).status).toBe(200)
    return
  }
  const response = await prepare(doctor)
  expect(response.status, await response.clone().text()).toBe(200)
  const base = '/api/sim/v1/synthetic-cases/golden-pack?'
  const read = () => get(base + new URLSearchParams(selection), doctor)
  const result = await read()
  expect(result).toMatchObject({ cases: [{ case: { status: 'started' } }], handoff: {
    stage: 'doctor', outpatientCaseId: expect.any(String), registrationId: expect.any(String), encounterId: expect.any(String),
  } })
  expect((await prepare(doctor)).status).toBe(200)
  expect(await read()).toEqual(result)
  const waiting = await get('/api/his/v1/doctor/queue?view=waiting', doctor)
  expect(waiting.items).toContainEqual(expect.objectContaining({ caseId: result.handoff.outpatientCaseId }))
  expect(waiting.items.filter((item: { caseId: string }) => item.caseId === result.handoff.outpatientCaseId)).toHaveLength(1)
  const visit = doctorQueueSchema.parse(waiting).items.find(item => item.caseId === result.handoff.outpatientCaseId)!
  if (mode === 'ended') expect(visit.previsitProgress).toEqual({ handedOff: false, rounds: 0 })
  const visitDetail = await get('/api/his/v1/doctor/cases/' + visit.caseId, doctor)
  expect(visitDetail.department?.code ?? visitDetail.registration?.departmentCode).toBe('CARD')
  expect(visitDetail.department?.name ?? visitDetail.registration?.departmentName).toBe('心血管内科')
  if (mode === 'ended') {
    const input = { scopeKind: 'previsit', scopeId: result.handoff.registrationId }
    const route = '/api/his/v1/identity/patient-channel/entries'
    expect((await post(route, admin, { input })).ok).toBe(false)
    expect((await post(route, doctor, { input })).status).toBe(200)
  }
  const first = await post('/api/his/v1/encounters/' + visit.encounterId + '/actions/start-first-visit', doctor, {
    expectedVersions: { [`Encounter/${visit.encounterId}`]: visit.encounterVersion, [`Task/${visit.taskId}`]: visit.taskVersion }, input: {},
  })
  expect(first.status, await first.clone().text()).toBe(200)
  if (mode === 'negative') {
    // 第二例接诊时仿真时钟可超前于墙钟。采信、保存和签署都应按同一业务时间读取。
    const current = scenarioStateSchema.parse(await get("/api/sim/v1/scenario-runs/current", admin))
    const advanced = await post(`/api/sim/v1/scenario-runs/${current.scenarioRunId}/actions/advance-time`, admin, {
      input: { expectedVirtualTime: current.virtualTime, targetVirtualTime: new Date(Date.now() + 6 * 3600_000).toISOString() },
    })
    expect(advanced.status, await advanced.clone().text()).toBe(200)
    const path = '/api/his/v1/doctor/cases/' + visit.caseId
    const { patient } = await get(path, doctor)
    const { documents: [doc] } = await get(path + '/external-documents', doctor)
    const reviewed = await post(path + '/external-documents/review', doctor, { input: {
      documentId: doc.documentId, version: doc.version, patientId: patient.id, page: 2,
      metric: 'external-report-finding', decision: 'verify-and-adopt',
    } })
    expect(reviewed.status, await reviewed.clone().text()).toBe(200)
    const { data: { factId } } = await reviewed.json()
    const evidence = [{ kind: 'external', factId, documentId: doc.documentId, version: doc.version }]
    const url = '/api/his/v1/encounters/' + visit.encounterId + '/diagnosis'
    const versions = async () => ({ [`Encounter/${visit.encounterId}`]: (await get(path, doctor)).encounter.versionId })
    const saved = await post(url + '/draft', doctor, { expectedVersions: await versions(), input: {
      expectedDraftVersion: 0, entries: [
        { catalogItemId: 'diagnosis-chest-pain', role: 'primary', verificationStatus: 'confirmed' },
        { catalogItemId: 'diagnosis-coronary-heart-disease', role: 'secondary', verificationStatus: 'refuted', evidence },
      ],
    } }, 'PUT')
    expect(saved.status, await saved.clone().text()).toBe(200)
    const signed = await post(url + '/actions/confirm', doctor, { expectedVersions: await versions(),
      input: { expectedDraftVersion: (await saved.json()).data.draftVersion } })
    expect(signed.status, await signed.clone().text()).toBe(200)
    expect((await signed.json()).data.confirmation.entries[1]).toMatchObject({ verificationStatus: 'refuted', evidence })
    return
  }
  const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctor, visit.caseId, { diagnosisCatalogItemId: 'diagnosis-coronary-heart-disease' })
  const path = '/api/his/v1/encounters/' + visit.encounterId + '/examination-request'
  const expectedVersions = { [`Encounter/${visit.encounterId}`]: gate.encounterVersion }
  const draft = await post(path + '/draft', doctor, { expectedVersions, input: {
    expectedDraftVersion: 0, indication: '胸闷排查心肌缺血', serviceId: 'examination-ecg-12-lead',
  } }, 'PUT')
  expect(draft.status, await draft.clone().text()).toBe(200)
  if (mode === 'ended') {
    // 存在未签发的检查申请草稿时，未确认直接结束返回 409 并列出未完成事项；确认后结束并退出活动队列
    const needConfirmEnd = await post('/api/sim/v1/synthetic-cases/golden-pack/end', doctor, {
      input: { expectedEpoch: scenario.epoch, selection },
    })
    expect(needConfirmEnd.status).toBe(409)
    expect((await needConfirmEnd.json()).error).toMatchObject({
      code: 'HANDOFF_PENDING',
      details: {
        pendingItems: expect.arrayContaining([
          expect.objectContaining({ kind: 'investigation-draft', statusLabel: '未签发' }),
        ]),
      },
    })
    expect((await post('/api/sim/v1/synthetic-cases/golden-pack/end', doctor, {
      input: { expectedEpoch: scenario.epoch, selection, confirmPending: true },
    })).status).toBe(200)
    const afterEndQueue = doctorQueueSchema.parse(await get('/api/his/v1/doctor/queue', doctor))
    expect(afterEndQueue.items.some(item => item.caseId === visit.caseId)).toBe(false)
  }
  const issue = await post(path + '/actions/issue', doctor, { expectedVersions, input: { expectedDraftVersion: (await draft.json()).data.draftVersion } })
  expect(issue.status, await issue.clone().text()).toBe(200)
  if (mode === 'ended') {
    const reset = await post('/api/sim/v1/scenario-runs/' + scenario.scenarioRunId + '/actions/reset', admin, {})
    expect(reset.status).toBe(409)
    return
  }
  const issued = (await issue.json()).data
  const cashier = await signIn(runtime, 'cashier@demo.clinmesh.local')
  const bill = async () => billingCaseSchema.parse(await get('/api/his/v1/billing/cases/' + visit.caseId, cashier))
  const end = (cookie: string, choice = selection) => post('/api/sim/v1/synthetic-cases/golden-pack/end', cookie, {
    input: { expectedEpoch: scenario.epoch, selection: choice },
  })
  await dispatchAutomaticInvestigation(runtime)
  expect((await bill()).charges.find(c => c.requestId === issued.request.id)?.status).toBe('paid')
  const after = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
  expect(Date.parse(after.virtualTime) - Date.parse(scenario.virtualTime)).toBe(15 * 60_000)
  const detail = await get('/api/his/v1/doctor/cases/' + visit.caseId, doctor)
  expect(detail.examinationRequests.requests[0].status).toBe('reported')
  expect(detail.examinationRequests.requests).toMatchObject([{ report: { issuedAt: after.virtualTime } }])
  expect(detail.timeAdvances).toEqual([{ minutes: 15, occurredAt: after.virtualTime, title: '时间快进：等待常规十二导联心电图回报' }])
  expect((await bill()).payments).toHaveLength(1)
  expect((await end(registrar)).status).toBe(403)

  // 同 Epoch 重新体验：不带 restart 拒绝重复创建（409），显式 restart=true 归档原演练退出活动队列，不产生同名重复患者
  const restarted = { ...selection, runId: randomUUID() }
  expect((await prepare(doctor, restarted)).status).toBe(409)
  expect((await prepare(doctor, restarted, { restart: true })).status).toBe(200)
  const sameEpochQueue = doctorQueueSchema.parse(await get('/api/his/v1/doctor/queue', doctor))
  expect(sameEpochQueue.items).toHaveLength(1)
  expect(sameEpochQueue.items[0]!.caseId).not.toBe(visit.caseId)
  expect((await read()).handoff.stage).toBe('ended')
  expect((await get('/api/his/v1/doctor/cases/' + visit.caseId, doctor)).encounter.status).toBe('in-progress')

  // 结束当前演练并重置至新 Epoch：新队列保持干净（不重放旧黄金案例），再启动仅产生 1 位患者
  expect((await end(doctor, restarted)).status).toBe(200)
  const resetRes = await post('/api/sim/v1/scenario-runs/' + scenario.scenarioRunId + '/actions/reset', admin, {})
  expect(resetRes.status).toBe(200)
  const nextScenario = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
  expect(nextScenario.epoch).not.toBe(scenario.epoch)
  expect(doctorQueueSchema.parse(await get('/api/his/v1/doctor/queue', doctor)).items).toHaveLength(0)

  const fresh = { ...selection, runId: randomUUID() }
  const freshRes = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
    input: { expectedEpoch: nextScenario.epoch, journey: 'coronary-outpatient', selection: fresh },
  })
  expect(freshRes.status, await freshRes.clone().text()).toBe(200)
  const freshQueue = doctorQueueSchema.parse(await get('/api/his/v1/doctor/queue', doctor))
  expect(freshQueue.items).toHaveLength(1)
  const freshDetail = await get('/api/his/v1/doctor/cases/' + freshQueue.items[0]!.caseId, doctor)
  expect(freshDetail.department?.code ?? freshDetail.registration?.departmentCode).toBe('CARD')
  expect(freshDetail.department?.name ?? freshDetail.registration?.departmentName).toBe('心血管内科')
}, 60_000)

it('previsitMode=human 同次流程由人类医生/管理员签发顶层 /p/previsit#<token> 且不触发 AI 预问诊，可换取心血管内科挂号卡与受限角色卡', async context => {
  const root = await mkdtemp(join(tmpdir(), 'clinmesh-coronary-human-previsit-'))
  let modelCalled = 0
  const runtime = await createTestClinMeshRuntime({
    consultationModel: 'controlled-intake',
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        modelCalled += 1
        return { model: input.model, content: '{}' }
      },
    },
    authBaseUrl: 'http://localhost',
    authSecret: 'synthetic-auth-key-at-least-32-characters',
    cursorSecret: 'synthetic-cursor-key-at-least-32-characters',
    databasePath: join(root, 'test.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!',
    migrationMode: 'apply',
    trustedOrigins: ['http://localhost'],
  })
  context.onTestFinished(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })

  const admin = await signIn(runtime)
  const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
  const get = async (path: string, cookie = doctor) => (await runtime.app.request(path, { headers: { cookie } })).json()
  const post = (path: string, cookie: string, body: unknown) => runtime.app.request(path, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost', 'idempotency-key': randomUUID() },
  })

  const scenario = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
  const selection = {
    draftId: 'chest-a' as const,
    version: '2026-12-15.r1' as const,
    runId: randomUUID(),
    previsitMode: 'human' as const,
    participation: 'ai' as const,
    handoff: 'automatic' as const,
  }
  const res = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
    input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection },
  })
  expect(res.status, await res.clone().text()).toBe(200)
  const prepared = authoredCasePackPrepareResponseSchema.parse(await res.json())
  expect(prepared.previsitEntryPath).toMatch(/^\/p\/previsit#[A-Za-z0-9_-]{43}$/)
  expect(modelCalled).toBe(0)

  // Exchange the top-level /p/previsit#<token> returned directly in the same flow
  const token = prepared.previsitEntryPath!.split('#')[1]!
  const exchange = await runtime.app.request('/api/patient-channel/exchange', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://localhost' },
    body: JSON.stringify({ entryToken: token }),
  })
  expect(exchange.status).toBe(200)
  const pageId = exchange.headers.get('x-patient-page')!
  const patientCookie = exchange.headers.get('set-cookie')!.split(';')[0]!
  const viewRes = await runtime.app.request('/api/patient-channel/previsit', {
    headers: { cookie: patientCookie, 'x-patient-page': pageId },
  })
  expect(viewRes.status).toBe(200)
  const view = intakeViewSchema.parse(await viewRes.json())
  expect(view.status).toBe('identity')
  if (view.status !== 'identity') throw new Error('expected identity')
  expect(view.registration).toMatchObject({
    department: '心血管内科',
    slotLabel: '冠心病专病门诊',
    room: '门诊楼 3 层 02 诊室',
  })
  expect(view.queue).toMatchObject({ aheadCount: 0, statusLabel: '候诊中' })
  expect(view.roleCard?.openingStatement).toBeTruthy()
  expect(view.sandbox).toBe(true)
  expect(JSON.stringify(view)).not.toMatch(/caseTruth|hiddenDiagnosis|answerPoints|混合斑块/i)
}, 60_000)

for (const blocked of ['previsit_patient', 'previsit_patient_review', 'previsit_intake']) it('E2E-01 E2E-02 PF-12 自动预问诊隔离真相，区分预置开场和两次模型补答，抢先接诊中止并标未核对 · ' + blocked, async context => {
  const root = await mkdtemp(join(tmpdir(), 'clinmesh-coronary-ai-multi-'))
  let assistantCalls = 0
  let patientCalls = 0
  const patientInputs: unknown[] = []
  const requests: { name: string; schema: unknown }[] = []
  let releaseSlowTurn: (() => void) | undefined
  let slowTurnStarted: (() => void) | undefined
  const slowTurnReady = new Promise<void>(resolve => { slowTurnStarted = resolve })
  let blockNextTurn = false
  let blockedSignal: AbortSignal | undefined

  const runtime = await createTestClinMeshRuntime({
    previsitSimulationMode: 'dialogue',
    consultationModel: 'controlled-intake',
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        const name = input.schemaName === 'previsit_patient' && Object.hasOwn(input.userPayload as object, 'reply')
          ? 'previsit_patient_review' : input.schemaName
        if (name === 'previsit_intake' && (input.userPayload as { text: string }).text === '') {
          return { model: input.model, content: JSON.stringify({
            reply: '请说说最主要的不适。', intents: [], changes: [], guides: [], card: null, needsOnsite: false,
            gap: null, closure: null,
          }) }
        }
        requests.push({ name, schema: input.jsonSchema })
        if (!blockNextTurn && input.schemaName === 'previsit_patient') {
          const attempt = beginChatCompletionUsage(input, {
            provider: 'synthetic', model: input.model, outputLimit: null, kind: 'initial',
            reservationBoundary: { adapter: 'openai-chat', version: 'openai-chat-v1', inputTokens: null,
              outputTokens: null, reason: 'output-limit-unbounded' },
          })
          settleChatCompletionUsage(input, attempt, {
            status: 'succeeded', actualModel: input.model,
            usage: { inputTokens: 2, outputTokens: 1, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 3, mapping: 'openai-v1' },
          })
        }
        if (blockNextTurn && name === blocked) {
          blockedSignal = input.signal
          slowTurnStarted?.()
          await new Promise<void>((resolve, reject) => {
            releaseSlowTurn = resolve
            input.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
          })
        }
        if (input.schemaName === 'previsit_intake') {
          assistantCalls += 1
          return {
            model: input.model,
            content: JSON.stringify({
              reply: '请补充相关情况。', intents: [], changes: [], guides: [], card: null, needsOnsite: false,
              gap: assistantCalls < 3 ? 'history' : null, closure: assistantCalls === 3 ? 'clear' : null,
            }),
          }
        }
        if (name === 'previsit_patient_review') return { model: input.model, content: JSON.stringify({ verdict: 'supported' }) }
        if (input.schemaName === 'previsit_patient') {
          patientInputs.push(input.userPayload)
          patientCalls += 1
          if (patientCalls === 1) {
            return {
              model: input.model,
              content: JSON.stringify({
                reply: '每次快走或者爬楼梯时胸骨后发紧，大概持续五分钟，停下来歇一会儿就能缓解，现在没有不舒服。',
              }),
            }
          }
          return {
            model: input.model,
            content: JSON.stringify({
              reply: '平时规律在吃阿托伐他汀，没有药物过敏，手头还带了一份外院检查资料。',
              done: true,
            }),
          }
        }
        throw new Error('unexpected schema: ' + input.schemaName)
      },
    },
    authBaseUrl: 'http://localhost',
    authSecret: 'synthetic-auth-key-at-least-32-characters',
    cursorSecret: 'synthetic-cursor-key-at-least-32-characters',
    databasePath: join(root, 'test.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!',
    migrationMode: 'apply',
    trustedOrigins: ['http://localhost'],
  })
  context.onTestFinished(async () => {
    releaseSlowTurn?.()
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })

  const admin = await signIn(runtime)
  const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
  const get = async (path: string, cookie = doctor) => (await runtime.app.request(path, { headers: { cookie } })).json()
  const post = (path: string, cookie: string, body: unknown) => runtime.app.request(path, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost', 'idempotency-key': randomUUID() },
  })
  const scenario = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))

  // 预置开场和两次模型补答，第三轮由助手主动收尾。
  const aiSelection = {
    draftId: 'chest-a' as const,
    version: '2026-12-15.r1' as const,
    runId: randomUUID(),
    previsitMode: 'ai' as const,
    participation: 'human' as const,
    handoff: 'automatic' as const,
  }
  const prepareSql = vi.spyOn(runtime.database.driver, 'prepare')
  const execSql = vi.spyOn(runtime.database.driver, 'exec')
  const prep1 = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
    input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: aiSelection },
  })
  expect(prep1.status, await prep1.clone().text()).toBe(200)
  const prepared1 = authoredCasePackPrepareResponseSchema.parse(await prep1.json())
  expect(prepared1.previsitEntryPath).toBeUndefined()
  await runtime.caseSimulation.waitForPrevisit?.(prepared1.data.cases[0]!.case!.caseId)

  const statements = [...prepareSql.mock.calls, ...execSql.mock.calls].map(([sql]) => sql)
  prepareSql.mockRestore()
  execSql.mockRestore()
  expect(statements.some(sql => sql.includes('JOIN patient_persona_revision'))).toBe(true)
  // 准备黄金案例时允许写入合成真相，包含工具调用在内的完整请求不得查询真相。
  expect(statements.filter(sql => !/^\s*INSERT INTO synthetic_case_truth/i.test(sql))
    .filter(sql => /synthetic_case_truth|hidden_resources?_.*json|answer_points|hidden_diagnosis/i.test(sql))).toEqual([])
  expect(requests.map(request => request.name)).toEqual([
    'previsit_intake', 'previsit_patient', 'previsit_patient_review', 'previsit_intake', 'previsit_patient', 'previsit_patient_review', 'previsit_intake',
  ])
  const ledger = runtime.database.driver.prepare(`
    SELECT record_json FROM model_usage_attempt WHERE feature = 'previsit_patient' ORDER BY rowid
  `).all() as { record_json: string }[]
  expect(ledger).toHaveLength(4)
  const records = ledger.map(row => JSON.parse(row.record_json))
  expect(records.map(record => record.requestedModel)).toEqual(Array(4).fill('controlled-intake'))
  for (const [answer, review] of [[records[0], records[1]], [records[2], records[3]]]) {
    expect(answer).toMatchObject({
      status: 'succeeded', context: {
        workspaceId: scenario.workspaceId, epoch: scenario.epoch, actorId: 'system:patient-channel',
        stage: 'previsit', trigger: 'automatic', taskId: expect.stringMatching(/^previsit-patient-/),
      },
    })
    expect(review).toMatchObject({ status: 'succeeded', context: answer.context })
    expect(review.id).not.toBe(answer.id)
  }
  expect(records[0].context.taskId).not.toBe(records[2].context.taskId)
  for (const { schema } of requests.filter(request => request.name === 'previsit_patient')) {
    expect(schema).toMatchObject({
      type: 'object', additionalProperties: false, required: ['reply', 'done'],
      properties: { reply: { type: 'string' }, done: { type: 'boolean' } },
    })
  }
  expect(patientInputs).toHaveLength(2)
  expect(patientInputs.at(-1)).toMatchObject({
    role: { persona: { speechStyle: expect.stringContaining('条理清晰') }, knownHistorySummary: expect.stringContaining('纸质资料') },
    question: '请补充相关情况。',
    history: [expect.objectContaining({ answer: expect.stringContaining('三个星期') }),
      { question: '请补充相关情况。', answer: expect.stringContaining('停下来歇一会儿') }],
  })
  expect(JSON.stringify(patientInputs)).not.toMatch(/混合斑块|重度狭窄|未见明显狭窄|hidden|caseTruth|answerPoints|I25|E78|scenarioRunId|patientId|visitFacts/i)
  const waiting1 = doctorQueueSchema.parse(await get('/api/his/v1/doctor/queue?view=waiting', doctor))
  const visit1 = waiting1.items.find(item => item.caseId === prepared1.data.handoff?.outpatientCaseId)!
  expect(visit1.previsitProgress).toEqual({ handedOff: true, rounds: 3 })
  const start1 = await post(`/api/his/v1/encounters/${visit1.encounterId}/actions/start-first-visit`, doctor, {
    expectedVersions: { [`Encounter/${visit1.encounterId}`]: visit1.encounterVersion, [`Task/${visit1.taskId}`]: visit1.taskVersion },
    input: {},
  })
  expect(start1.status).toBe(200)
  const summary1 = previsitSummarySchema.parse(await get(`/api/his/v1/doctor/cases/${visit1.caseId}/previsit`, doctor))
  expect(summary1.handoff?.simulation).toEqual([
    { turn: 1, source: 'preset', status: 'success' },
    { turn: 2, source: 'model', status: 'success' },
    { turn: 3, source: 'model', status: 'success' },
  ])
  expect(summary1.sessions).toHaveLength(1)
  expect(summary1.sessions[0]!.rounds).toBe(3)
  expect(summary1.sessions[0]!.summary).not.toContain('不可用')
  expect(summary1.sessions[0]!.sources.map(s => s.quote).join(' ')).toContain('阿托伐他汀')

  // Part 2: Doctor preempts while an AI previsit turn is in-flight -> gracefully aborts without error or fabricated reply
  blockNextTurn = true
  const aiSelection2 = {
    draftId: 'chest-b' as const,
    version: '2026-12-15.r1' as const,
    runId: randomUUID(),
    previsitMode: 'ai' as const,
    participation: 'ai' as const,
    handoff: 'automatic' as const,
  }
  const prepPromise = post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
    input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: aiSelection2 },
  })
  await slowTurnReady
  const waiting2 = doctorQueueSchema.parse(await get('/api/his/v1/doctor/queue?view=waiting', doctor))
  const visit2 = waiting2.items.find(item => item.patient.name === '林婉清' && item.caseId !== visit1.caseId)!
  expect(visit2.previsitProgress).toEqual({ handedOff: false, rounds: blocked === "previsit_intake" ? 0 : 1 })
  const preemptStart = await post(`/api/his/v1/encounters/${visit2.encounterId}/actions/start-first-visit`, doctor, {
    expectedVersions: { [`Encounter/${visit2.encounterId}`]: visit2.encounterVersion, [`Task/${visit2.taskId}`]: visit2.taskVersion },
    input: {},
  })
  expect(preemptStart.status).toBe(200)
  expect(blockedSignal?.aborted).toBe(true)
  const prep2 = await prepPromise
  expect(prep2.status).toBe(200)
  const summary2 = previsitSummarySchema.parse(await get(`/api/his/v1/doctor/cases/${visit2.caseId}/previsit`, doctor))
  if (blocked === 'previsit_intake') {
    expect(summary2.handoff).toMatchObject({
      method: 'reception', reviewed: false, version: 1, messages: [], visitFacts: { version: 0, facts: [] },
      simulation: [{ turn: 1, source: 'preset', status: 'aborted' }],
      unorganizedMessages: [{ turn: 1, text: expect.stringContaining('两个星期') }],
    })
    expect(assistantCalls).toBe(3)
    expect(patientCalls).toBe(2)
    return
  }
  expect(summary2.handoff).toMatchObject({
    method: 'reception', reviewed: false, version: 1,
    messages: [{ text: expect.stringContaining('两个星期') }],
    simulation: [
      { turn: 1, source: 'preset', status: 'success' },
      { turn: 2, source: 'model', status: 'aborted' },
    ],
  })
  expect(patientCalls).toBe(blocked === 'previsit_patient_review' ? 3 : 2)
  expect(assistantCalls).toBe(4)
  expect(summary2.sessions).toHaveLength(1)
  expect(summary2.sessions[0]!.rounds).toBe(1)
}, 60_000)

function seedParallelLabServices(
  runtime: Awaited<ReturnType<typeof createTestClinMeshRuntime>>,
  scope: { workspaceId: string; epoch: string },
) {
  const defs = [
    { id: 'lab-parallel-wbc', code: '6690-2', localCode: 'P-WBC', nameZh: '白细胞计数', unitCode: '10*9/L', unitDisplay: '10^9/L', low: 3.5, high: 9.5, range: '3.5-9.5 10^9/L' },
    { id: 'lab-parallel-glucose', code: '2339-0', localCode: 'P-GLU', nameZh: '随机血糖', unitCode: 'mmol/L', unitDisplay: 'mmol/L', low: 3.9, high: 7.8, range: '3.9-7.8 mmol/L' },
    { id: 'lab-parallel-tc', code: '2093-3', localCode: 'P-TC', nameZh: '总胆固醇', unitCode: 'mmol/L', unitDisplay: 'mmol/L', low: 0, high: 5.2, range: '<5.2 mmol/L' },
    { id: 'lab-parallel-tg', code: '2571-8', localCode: 'P-TG', nameZh: '甘油三酯', unitCode: 'mmol/L', unitDisplay: 'mmol/L', low: 0, high: 1.7, range: '<1.7 mmol/L' },
  ] as const
  const insert = runtime.database.driver.prepare(
    'INSERT INTO hospital_service_catalog(workspace_id,epoch,service_id,code,name_zh,name_en,version,active,config_json) VALUES(?,?,?,?,?,?,1,1,?)',
  )
  for (const def of defs) {
    const concept = {
      id: `loinc:${def.code}`,
      system: 'http://loinc.org',
      code: def.code,
      display: def.nameZh,
      version: '2.83',
      sourceLocator: `synthetic:loinc:${def.code}`,
    }
    const service = laboratoryServiceSnapshotSchema.parse({
      id: def.id,
      version: 1,
      serviceKind: 'laboratory',
      doctorOrderable: true,
      localCode: def.localCode,
      nameZh: def.nameZh,
      referenceConcept: concept,
      referenceReleaseId: 'synthetic-laboratory-release',
      componentServiceIds: [],
      executingDepartmentId: 'department-laboratory',
      allowedIndicationCodes: ['clinical-assessment'],
      specimen: { code: '119297000', display: '血液标本' },
      tatMinutes: 180,
      priceFen: 800,
      reportDefinition: {
        conclusionTemplate: `${def.nameZh}结果已完成。`,
        results: [{
          referenceConcept: concept,
          valueType: 'quantity',
          referenceRange: { low: def.low, high: def.high, text: def.range },
          unit: { system: 'http://unitsofmeasure.org', code: def.unitCode, display: def.unitDisplay },
        }],
      },
    })
    insert.run(
      scope.workspaceId,
      scope.epoch,
      service.id,
      service.localCode,
      service.nameZh,
      service.nameZh,
      JSON.stringify({
        laboratoryService: service,
        billingUnit: { display: '项目' },
        availableScopes: ['outpatient', 'inpatient'],
        chargeDefinition: { id: `${def.id}-charge-def`, currency: 'CNY', priceFen: 800 },
      }),
    )
  }
  return defs
}

it('自动交接一次签发心电图与四项检验后按开立时刻并行等待，当日挂号与分诊可见且报告更正不快进', async context => {
  const root = await mkdtemp(join(tmpdir(), 'clinmesh-coronary-parallel-clock-'))
  const noonUtc = () => new Date('2026-12-21T04:00:00.000Z') // 上海 2026-12-21 12:00
  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: 'http://localhost',
    authSecret: 'synthetic-auth-key-at-least-32-characters',
    businessNow: noonUtc,
    cursorSecret: 'synthetic-cursor-key-at-least-32-characters',
    databasePath: join(root, 'test.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!',
    migrationMode: 'apply',
    trustedOrigins: ['http://localhost'],
  })
  context.onTestFinished(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })

  const admin = await signIn(runtime)
  const registrar = await signIn(runtime, 'registrar@demo.clinmesh.local')
  const triage = await signIn(runtime, 'triage@demo.clinmesh.local')
  const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
  const get = async (path: string, cookie = doctor) =>
    (await runtime.app.request(path, { headers: { cookie } })).json()
  const post = (path: string, cookie: string, body: unknown, method = 'POST') => runtime.app.request(path, {
    method,
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost', 'idempotency-key': randomUUID() },
  })

  const scenario = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
  const labDefs = seedParallelLabServices(runtime, { workspaceId: scenario.workspaceId, epoch: scenario.epoch })

  const selection = {
    draftId: 'chest-a' as const,
    version: '2026-12-15.r1' as const,
    runId: randomUUID(),
    previsitMode: 'human' as const,
    participation: 'human' as const,
    handoff: 'automatic' as const,
  }
  const prepRes = await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
    input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection },
  })
  expect(prepRes.status, await prepRes.clone().text()).toBe(200)
  const waiting = doctorQueueSchema.parse(await get('/api/his/v1/doctor/queue?view=waiting', doctor))
  const visit = waiting.items[0]!
  const startRes = await post(`/api/his/v1/encounters/${visit.encounterId}/actions/start-first-visit`, doctor, {
    expectedVersions: { [`Encounter/${visit.encounterId}`]: visit.encounterVersion, [`Task/${visit.taskId}`]: visit.taskVersion },
    input: {},
  })
  expect(startRes.status, await startRes.clone().text()).toBe(200)
  const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctor, visit.caseId, {
    diagnosisCatalogItemId: 'diagnosis-coronary-heart-disease',
  })
  const expectedVersions = { [`Encounter/${visit.encounterId}`]: gate.encounterVersion }

  // 先签发心电图（15 分钟），再依次签发 4 项检验（各 180 分钟），开立时刻均为上海 12:00。
  const examPath = `/api/his/v1/encounters/${visit.encounterId}/examination-request`
  const examDraft = await post(`${examPath}/draft`, doctor, {
    expectedVersions,
    input: { expectedDraftVersion: 0, indication: '胸闷排查心肌缺血', serviceId: 'examination-ecg-12-lead' },
  }, 'PUT')
  expect(examDraft.status, await examDraft.clone().text()).toBe(200)
  const examDraftVersion = examinationRequestDraftResponseSchema.parse(await examDraft.json()).data.draftVersion
  const examIssueRes = await post(`${examPath}/actions/issue`, doctor, {
    expectedVersions,
    input: { expectedDraftVersion: examDraftVersion },
  })
  expect(examIssueRes.status, await examIssueRes.clone().text()).toBe(200)
  const issuedExam = issueExaminationRequestResponseSchema.parse(await examIssueRes.json()).data.request

  const labPath = `/api/his/v1/encounters/${visit.encounterId}/laboratory-request`
  let labDraftVersion = 0
  const issuedLabs: Array<{ id: string }> = []
  for (const def of labDefs) {
    const draftRes = await post(`${labPath}/draft`, doctor, {
      expectedVersions,
      input: { expectedDraftVersion: labDraftVersion, catalogItemId: def.id, indicationCode: 'clinical-assessment' },
    }, 'PUT')
    expect(draftRes.status, await draftRes.clone().text()).toBe(200)
    labDraftVersion = laboratoryRequestDraftResponseSchema.parse(await draftRes.json()).data.draftVersion
    const issueRes = await post(`${labPath}/actions/issue`, doctor, {
      expectedVersions,
      input: { expectedDraftVersion: labDraftVersion },
    })
    expect(issueRes.status, await issueRes.clone().text()).toBe(200)
    const issued = issueLaboratoryRequestResponseSchema.parse(await issueRes.json()).data
    labDraftVersion = issued.draftVersion
    issuedLabs.push(issued.request)
  }

  // 逐项自动缴费并完成回报：心电图先回报，再完成 4 项检验。
  for (let i = 0; i < 5; i += 1) {
    await dispatchAutomaticInvestigation(runtime)
  }
  await runtime.dispatchPending()

  const detail = doctorCaseDetailSchema.parse(await get(`/api/his/v1/doctor/cases/${visit.caseId}`, doctor))
  expect(detail.examinationRequests?.requests[0]?.status).toBe('reported')
  expect(detail.laboratoryRequests?.requests).toHaveLength(4)
  for (const req of detail.laboratoryRequests!.requests) {
    expect(req.status).toBe('reported')
  }

  const after = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
  expect(issuedExam.authoredAt).toBeDefined()
  const authoredMs = Date.parse(issuedExam.authoredAt!)
  // 并行等待：总推进量等于最晚回报时刻与开立时刻之差（180 分钟），而非 15 + 4*180 = 735 分钟。
  expect(Date.parse(after.virtualTime) - authoredMs).toBe(180 * 60_000)
  // 不推进时钟的 3 项检验不写快进记录；每条记录分钟数为实际推进量且为正。
  expect(detail.timeAdvances).toEqual([
    {
      minutes: 15,
      occurredAt: new Date(authoredMs + 15 * 60_000).toISOString(),
      title: '时间快进：等待常规十二导联心电图回报',
    },
    {
      minutes: 165,
      occurredAt: new Date(authoredMs + 180 * 60_000).toISOString(),
      title: expect.stringMatching(/^时间快进：等待.+回报$/),
    },
  ])

  // 挂号员“今日”记录与分诊护士“已分诊”队列均包含本次演练病例且位于当前上海业务日。
  const catalog = registrationCatalogSchema.parse(await get('/api/his/v1/catalogs/registration', registrar))
  const registrations = registrationQueueSchema.parse(await get('/api/his/v1/registrations', registrar))
  const regItem = registrations.items.find(item => item.caseId === visit.caseId)
  expect(regItem).toBeDefined()
  expect(shanghaiBusinessDate(regItem!.arrivedAt)).toBe(catalog.virtualDate)
  expect(catalog.virtualDate).toBe('2026-12-21')

  const completedTriage = triageQueueSchema.parse(await get('/api/his/v1/triage/queue?status=completed', triage))
  expect(completedTriage.total).toBe(1)
  expect(completedTriage.items.map(item => item.caseId)).toEqual([visit.caseId])

  // 报告更正不推进虚拟时钟、不追加快进记录。
  const targetLab = detail.laboratoryRequests!.requests.find(item => item.id === issuedLabs[0]!.id)!
  const labReport = targetLab.report!
  const correctRes = await post(
    `/api/his/v1/laboratory-requests/${targetLab.id}/reports/${labReport.diagnosticReportId}/actions/correct`,
    admin,
    {
      expectedVersions: { [`DiagnosticReport/${labReport.diagnosticReportId}`]: labReport.diagnosticReportVersion },
      input: {
        conclusion: '复核后结果确认。',
        expectedRequestVersion: targetLab.version,
        reason: '实验室复核更正',
        results: [{ code: labDefs[0]!.code, value: 6.5 }],
      },
    },
  )
  expect(correctRes.status, await correctRes.clone().text()).toBe(200)
  const afterCorrection = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
  expect(afterCorrection.virtualTime).toBe(after.virtualTime)
  const detailAfterCorrection = doctorCaseDetailSchema.parse(await get(`/api/his/v1/doctor/cases/${visit.caseId}`, doctor))
  expect(detailAfterCorrection.timeAdvances).toEqual(detail.timeAdvances)
}, 60_000)

it('错峰开单按开立时刻推进、亚分钟向上取整为正整数且已过期的短时检查不推进不记账', async context => {
  const root = await mkdtemp(join(tmpdir(), 'clinmesh-coronary-staggered-clock-'))
  let currentWallMs = Date.parse('2026-12-21T04:00:00.000Z')
  const runtime = await createTestClinMeshRuntime({
    authBaseUrl: 'http://localhost',
    authSecret: 'synthetic-auth-key-at-least-32-characters',
    businessNow: () => new Date(currentWallMs),
    cursorSecret: 'synthetic-cursor-key-at-least-32-characters',
    databasePath: join(root, 'test.sqlite'),
    demoPassword: 'Synthetic-Demo-Password-2026!',
    migrationMode: 'apply',
    trustedOrigins: ['http://localhost'],
  })
  context.onTestFinished(async () => {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  })

  const admin = await signIn(runtime)
  const doctor = await signIn(runtime, 'doctor@demo.clinmesh.local')
  const get = async (path: string, cookie = doctor) =>
    (await runtime.app.request(path, { headers: { cookie } })).json()
  const post = (path: string, cookie: string, body: unknown, method = 'POST') => runtime.app.request(path, {
    method,
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', cookie, origin: 'http://localhost', 'idempotency-key': randomUUID() },
  })

  const scenario = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
  const labDefs = seedParallelLabServices(runtime, { workspaceId: scenario.workspaceId, epoch: scenario.epoch })
  const selection = {
    draftId: 'chest-a' as const,
    version: '2026-12-15.r1' as const,
    runId: randomUUID(),
    previsitMode: 'human' as const,
    participation: 'human' as const,
    handoff: 'automatic' as const,
  }
  expect((await post('/api/sim/v1/synthetic-cases/golden-pack/prepare', doctor, {
    input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection },
  })).status).toBe(200)
  const waiting = doctorQueueSchema.parse(await get('/api/his/v1/doctor/queue?view=waiting', doctor))
  const visit = waiting.items[0]!
  expect((await post(`/api/his/v1/encounters/${visit.encounterId}/actions/start-first-visit`, doctor, {
    expectedVersions: { [`Encounter/${visit.encounterId}`]: visit.encounterVersion, [`Task/${visit.taskId}`]: visit.taskVersion },
    input: {},
  })).status).toBe(200)
  const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctor, visit.caseId, {
    diagnosisCatalogItemId: 'diagnosis-coronary-heart-disease',
  })
  const expectedVersions = { [`Encounter/${visit.encounterId}`]: gate.encounterVersion }
  const labPath = `/api/his/v1/encounters/${visit.encounterId}/laboratory-request`

  // 04:00:00 开立第 1 项检验（180 分钟，应回报 07:00:00）并先完成自动缴费入队（暂不回报）
  const d1Res = await post(`${labPath}/draft`, doctor, {
    expectedVersions,
    input: { expectedDraftVersion: 0, catalogItemId: labDefs[0]!.id, indicationCode: 'clinical-assessment' },
  }, 'PUT')
  expect(d1Res.status, await d1Res.clone().text()).toBe(200)
  const d1 = laboratoryRequestDraftResponseSchema.parse(await d1Res.json()).data.draftVersion
  const lab1Res = await post(`${labPath}/actions/issue`, doctor, {
    expectedVersions,
    input: { expectedDraftVersion: d1 },
  })
  expect(lab1Res.status, await lab1Res.clone().text()).toBe(200)
  const lab1 = issueLaboratoryRequestResponseSchema.parse(await lab1Res.json()).data
  runtime.caseSimulation.advanceHandoffs?.()
  runtime.caseSimulation.advanceHandoffs?.()

  // 20 秒后（04:00:20）开立第 2 项检验（180 分钟，应回报 07:00:20）与心电图（15 分钟，应回报 04:15:20）
  currentWallMs += 20_000
  const d2Res = await post(`${labPath}/draft`, doctor, {
    expectedVersions,
    input: { expectedDraftVersion: lab1.draftVersion, catalogItemId: labDefs[1]!.id, indicationCode: 'clinical-assessment' },
  }, 'PUT')
  expect(d2Res.status, await d2Res.clone().text()).toBe(200)
  const d2 = laboratoryRequestDraftResponseSchema.parse(await d2Res.json()).data.draftVersion
  const lab2Res = await post(`${labPath}/actions/issue`, doctor, {
    expectedVersions,
    input: { expectedDraftVersion: d2 },
  })
  expect(lab2Res.status, await lab2Res.clone().text()).toBe(200)
  const lab2 = issueLaboratoryRequestResponseSchema.parse(await lab2Res.json()).data

  const examPath = `/api/his/v1/encounters/${visit.encounterId}/examination-request`
  const edRes = await post(`${examPath}/draft`, doctor, {
    expectedVersions,
    input: { expectedDraftVersion: 0, indication: '胸闷排查', serviceId: 'examination-ecg-12-lead' },
  }, 'PUT')
  expect(edRes.status, await edRes.clone().text()).toBe(200)
  const edVersion = examinationRequestDraftResponseSchema.parse(await edRes.json()).data.draftVersion
  const examIssueRes = await post(`${examPath}/actions/issue`, doctor, {
    expectedVersions,
    input: { expectedDraftVersion: edVersion },
  })
  expect(examIssueRes.status, await examIssueRes.clone().text()).toBe(200)
  const examIssued = issueExaminationRequestResponseSchema.parse(await examIssueRes.json()).data.request

  // 先派发第 1 项检验（推进到 07:00:00），再自动缴费并派发第 2 项检验与心电图
  await runtime.dispatchPending()
  for (let i = 0; i < 2; i += 1) {
    await dispatchAutomaticInvestigation(runtime)
  }
  await runtime.dispatchPending()

  const detail = doctorCaseDetailSchema.parse(await get(`/api/his/v1/doctor/cases/${visit.caseId}`, doctor))
  const after = scenarioStateSchema.parse(await get('/api/sim/v1/scenario-runs/current', admin))
  const lab1Authored = detail.laboratoryRequests!.requests.find(item => item.id === lab1.request.id)!.authoredAt!
  const lab2Authored = detail.laboratoryRequests!.requests.find(item => item.id === lab2.request.id)!.authoredAt!
  expect(Date.parse(lab1Authored)).toBe(Date.parse('2026-12-21T04:00:00.000Z'))
  expect(Date.parse(lab2Authored)).toBe(Date.parse('2026-12-21T04:00:20.000Z'))
  const lab2DueMs = Date.parse(lab2Authored) + 180 * 60_000
  expect(Date.parse(after.virtualTime)).toBe(lab2DueMs)
  // 第 1 项检验从 04:00:20 推进到 07:00:00（179m40s -> 向上取整 180 分钟）；
  // 第 2 项检验从 07:00:00 推进到 07:00:20（20s -> 向上取整 1 分钟，不得写 0）；
  // 心电图应回报时刻 04:15:20 早于当前 07:00:20，不推进不写记录。
  expect(examIssued.authoredAt).toBeDefined()
  expect(Date.parse(examIssued.authoredAt!)).toBe(Date.parse('2026-12-21T04:00:20.000Z'))
  expect(detail.timeAdvances).toEqual([
    {
      minutes: 180,
      occurredAt: new Date(Date.parse(lab1Authored) + 180 * 60_000).toISOString(),
      title: `时间快进：等待${labDefs[0]!.nameZh}回报`,
    },
    {
      minutes: 1,
      occurredAt: new Date(lab2DueMs).toISOString(),
      title: `时间快进：等待${labDefs[1]!.nameZh}回报`,
    },
  ])
}, 60_000)
