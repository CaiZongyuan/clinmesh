import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { billingCaseSchema, doctorQueueSchema, scenarioStateSchema } from '@clinmesh/contracts/his'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import { expect, it } from 'vitest'
import { signIn } from './fixtures/imaging-scenario.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

for (const mode of ['success', 'manual', 'ended'] as const) it('重复选例只挂号一次，心血管内科自动交接且重开/重置零重复患者 · ' + mode, async context => {
  const root = await mkdtemp(join(tmpdir(), 'clinmesh-coronary-entry-'))
  const runtime = await createTestClinMeshRuntime({
    autoDispatchIntervalMs: 100, authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-key-at-least-32-characters',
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
    draftId: 'chest-a' as const,
    version: '2026-12-15.r1' as const,
    runId: randomUUID(),
    previsitMode: mode === 'ended' ? 'human' as const : 'ai' as const,
    participation: mode === 'ended' ? 'human' as const : 'ai' as const,
    handoff: 'automatic' as const,
  }
  const prepare = (cookie: string, choice: typeof selection | Record<string, unknown> = selection) => post('/api/sim/v1/synthetic-cases/golden-pack/prepare', cookie, {
    input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: choice },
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
  const gate = await satisfyOutpatientOrderPrerequisites(runtime, doctor, visit.caseId, { diagnosisCatalogItemId: 'diagnosis-coronary-heart-disease' })
  const path = '/api/his/v1/encounters/' + visit.encounterId + '/examination-request'
  const expectedVersions = { [`Encounter/${visit.encounterId}`]: gate.encounterVersion }
  const draft = await post(path + '/draft', doctor, { expectedVersions, input: {
    expectedDraftVersion: 0, indication: '胸闷排查心肌缺血', serviceId: 'examination-ecg-12-lead',
  } }, 'PUT')
  expect(draft.status, await draft.clone().text()).toBe(200)
  if (mode === 'ended') {
    expect((await post('/api/sim/v1/synthetic-cases/golden-pack/end', doctor, {
      input: { expectedEpoch: scenario.epoch, selection },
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
  await expect.poll(async () => (await bill()).charges.find(c => c.requestId === issued.request.id)?.status).toBe('paid')
  await expect.poll(async () => (await get('/api/his/v1/doctor/cases/' + visit.caseId, doctor)).examinationRequests.requests[0].status, { timeout: 8000 }).toBe('reported')
  expect((await bill()).payments).toHaveLength(1)
  expect((await end(registrar)).status).toBe(403)

  // 同 Epoch 重新体验：自动归档原演练退出活动队列，不产生同名重复患者
  const restarted = { ...selection, runId: randomUUID() }
  expect((await prepare(doctor, restarted)).status).toBe(200)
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
