import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { billingCaseSchema, doctorQueueSchema, scenarioStateSchema } from '@clinmesh/contracts/his'
import { satisfyOutpatientOrderPrerequisites } from './fixtures/outpatient-order-gate.ts'
import { expect, it } from 'vitest'
import { signIn } from './fixtures/imaging-scenario.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

for (const payment of ['success', 'ambiguous', 'decline', 'manual', 'ended']) it('重复选例只挂号一次，合成收款按原单交接 · ' + payment, async context => {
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
  const selection = { draftId: 'chest-a', version: '2026-12-15.r1', runId: randomUUID(), participation: payment === 'ended' ? 'human' : 'ai', handoff: 'automatic', ...(['success','ended','manual'].includes(payment) ? {} : { payment }) }
  const prepare = (cookie: string, choice = selection) => post('/api/sim/v1/synthetic-cases/golden-pack/prepare', cookie, {
    input: { expectedEpoch: scenario.epoch, journey: 'coronary-outpatient', selection: choice },
  })
  if (payment === 'manual') {
    const base = '/api/sim/v1/synthetic-cases/golden-pack'
    const manual = { ...selection, handoff: 'manual', participation: 'human' }
    const other = { ...manual, draftId: 'chest-c', runId: randomUUID() }
    expect((await prepare(doctor, manual)).status).toBe(200)
    expect((await prepare(doctor, other)).status).toBe(200)
    expect(await get(base + '/unfinished', admin)).toEqual([])
    expect(await get(base + '/unfinished', doctor)).toEqual([other, manual])
    const end = (cookie: string, choice: typeof manual) => post(base + '/end', cookie, {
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
  if (payment === 'ended') {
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
  if (payment === 'ended') {
    expect((await post('/api/sim/v1/synthetic-cases/golden-pack/end', doctor, {
      input: { expectedEpoch: scenario.epoch, selection },
    })).status).toBe(200)
  }
  const issue = await post(path + '/actions/issue', doctor, { expectedVersions, input: { expectedDraftVersion: (await draft.json()).data.draftVersion } })
  expect(issue.status, await issue.clone().text()).toBe(200)
  if (payment === 'ended') {
    const reset = await post('/api/sim/v1/scenario-runs/' + scenario.scenarioRunId + '/actions/reset', admin, {})
    expect(reset.status).toBe(409)
    return
  }
  const issued = (await issue.json()).data
  const cashier = await signIn(runtime, 'cashier@demo.clinmesh.local')
  const bill = async () => billingCaseSchema.parse(await get('/api/his/v1/billing/cases/' + visit.caseId, cashier))
  const end = (cookie: string) => post('/api/sim/v1/synthetic-cases/golden-pack/end', cookie, {
    input: { expectedEpoch: scenario.epoch, selection },
  })
  if (payment !== 'success') {
    await expect.poll(async () => (await read()).handoff.stage).toBe(payment === 'ambiguous' ? 'unknown' : 'declined')
    expect((await end(doctor)).status).toBe(409)
    expect((await prepare(doctor)).status).toBe(200)
    const original = (await bill()).payments
    expect(original).toHaveLength(1)
    expect(original[0]?.outcome).toBe(payment === 'ambiguous' ? 'ambiguous' : 'declined')
    return
  }
  await expect.poll(async () => (await bill()).charges.find(c => c.requestId === issued.request.id)?.status).toBe('paid')
  await expect.poll(async () => (await get('/api/his/v1/doctor/cases/' + visit.caseId, doctor)).examinationRequests.requests[0].status, { timeout: 8000 }).toBe('reported')
  expect((await bill()).payments).toHaveLength(1)
  expect((await end(registrar)).status).toBe(403)
  expect((await end(doctor)).status).toBe(200)
  expect((await read()).handoff.stage).toBe('ended')
  expect((await get('/api/his/v1/doctor/cases/' + visit.caseId, doctor)).encounter.status).toBe('in-progress')
}, 60_000)
