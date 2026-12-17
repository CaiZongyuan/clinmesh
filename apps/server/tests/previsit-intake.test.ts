import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, type TestContext } from 'vitest'
import { doctorQueueSchema } from '@clinmesh/contracts/his'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { intakeViewSchema } from '@clinmesh/contracts/patient-channel'
import { commandHeaders, createTriagedCase, signIn } from './fixtures/outpatient-workflow-http-helpers.ts'
import { backupDatabase, canonicalStateHash, expectedSchemaVersion, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'
import type { JsonChatCompletionsProvider } from '../src/infrastructure/ai/openai-chat-completions.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

async function setup(context: TestContext, options: { provider?: JsonChatCompletionsProvider; future?: boolean; gender?: 'male' | 'female'; earlierVisit?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'previsit-'))
  const password = 'Synthetic-Intake-978!'
  const origin = 'http://localhost'
  const runtime = await createTestClinMeshRuntime({ databasePath: join(root, 'db.sqlite'), migrationMode: 'apply',
    ...(options.provider && { chatCompletionsProvider: options.provider, consultationModel: 'controlled-intake' }),
    demoPassword: password, authBaseUrl: origin, trustedOrigins: [origin],
    authSecret: 'synthetic-previsit-auth-secret-978', cursorSecret: 'synthetic-previsit-cursor-secret-978' })
  context.onTestFinished(async () => { await runtime.close(); rmSync(root, { recursive: true, force: true }) })
  let visit = await createTriagedCase(runtime, password, options.gender)
  if (options.earlierVisit) {
    const other = await createTriagedCase(runtime, password)
    const queue = await runtime.app.request('/api/his/v1/doctor/queue?view=waiting&pageSize=2', { headers: { cookie: visit.doctorCookie } })
    const cases = doctorQueueSchema.parse(await queue.json()).items
    expect(cases.map(item => item.caseId).sort()).toEqual([visit.caseId, other.caseId].sort())
    if (cases[1]!.caseId === other.caseId) visit = other
  }
  if (options.future) {
    const admin = await signIn(runtime, 'admin@demo.clinmesh.local', password)
    const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: visit.doctorCookie }))
    const department = { resourceType: 'Organization', id: 'department-general-medicine', active: true, name: '合成全科',
      partOf: { reference: 'Organization/organization-clinmesh' } }
    const original = runtime.fhir.tryRead(actor, 'Organization', department.id)
    if (original) runtime.fhir.update(actor, { ...original, ...department }, original.meta?.versionId ?? '1')
    else runtime.fhir.create(actor, department)
    runtime.database.driver.prepare(`UPDATE registration SET visit_date='2026-08-25' WHERE registration_id=?`).run(visit.registration.registrationId)
    const duty = await runtime.app.request('/api/his/v1/admin/duty-roster', { method: 'POST', headers: commandHeaders(admin),
      body: JSON.stringify({ input: { practitionerRoleId: actor.practitionerRoleId, organizationId: 'department-general-medicine',
        dutyKind: 'on-duty', startsAt: '2026-08-23T16:00:00.000Z', endsAt: '2026-08-24T16:00:00.000Z' } }) })
    expect(duty.status, await duty.text()).toBe(200)
  }
  const issue = () => runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
    method: 'POST', headers: commandHeaders(visit.registrarCookie),
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: visit.registration.registrationId } }),
  })
  const entry = issueEntryResponseSchema.parse(await (await issue()).json())
  expect(entry.entryPath).toBe(`/p/previsit#${entry.entryToken}`)
  const headers = { origin, 'content-type': 'application/json' }
  const exchange = await runtime.app.request('/api/patient-channel/exchange', { method: 'POST', headers,
    body: JSON.stringify({ entryToken: entry.entryToken }) })
  expect(exchange.headers.get('x-patient-page')).toBe(entry.data.sessionId)
  const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!
  const request = (body?: unknown, page = entry.data.sessionId) => runtime.app.request('/api/patient-channel/previsit', {
    headers: { ...headers, cookie, 'x-patient-page': page },
    ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
  })
  async function answer(value: unknown) {
    const view = intakeViewSchema.parse(await (await request()).json())
    if (view.status !== 'active') throw new Error('未进入答题')
    return request({ action: 'answer', cardId: view.card.id, version: view.card.version, revision: view.revision, value })
  }
  const startVisit = () => runtime.app.request(`/api/his/v1/encounters/${visit.registration.encounterId}/actions/start-first-visit`, {
    method: 'POST', headers: commandHeaders(visit.doctorCookie), body: JSON.stringify({ input: {}, expectedVersions: {
      [`Encounter/${visit.registration.encounterId}`]: '2', [`Task/${visit.triage.doctorTaskId}`]: '1',
    } }),
  })
  const read = (cookie = visit.doctorCookie) => runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/previsit`, { headers: { cookie } })
  const facts = async () => {
    const response = await runtime.app.request(`/api/his/v1/outpatient/cases/${visit.caseId}/clinical-fact-ledger`, { headers: { cookie: visit.doctorCookie } })
    return clinicalFactLedgerSchema.parse(await response.json()).facts.filter(fact => fact.provenance.sourceSystemId === 'clinmesh-previsit-intake')
  }
  return { runtime, visit, request, answer, startVisit, read, facts, issue }
}

it('未核对家属仅见当前挂号的首张卡，错页拒绝，身份不计轮次', async context => {
  const { request } = await setup(context)
  expect((await request(undefined, 'other')).status).toBe(403)
  expect(await (await request()).json()).toMatchObject({
    status: 'identity',
    revision: 0,
    registration: expect.objectContaining({
      hospital: expect.any(String),
      department: expect.any(String),
      visitDate: expect.any(String),
    }),
    queue: expect.objectContaining({
      aheadCount: expect.any(Number),
      statusLabel: expect.any(String),
    }),
  })
  const start = { action: 'start', revision: 0, respondent: 'family' }
  const denied = await request(start, 'other')
  expect(denied.status).toBe(403)
  expect(await denied.json()).toMatchObject({ error: { code: 'PATIENT_CHANNEL_SCOPE_DENIED' } })
  for (const field of ['workspaceId', 'epoch', 'patientId', 'scopeId', 'visitId', 'sessionId']) {
    const response = await request({ ...start, [field]: 'other' })
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: { code: 'PATIENT_CHANNEL_SCOPE_DENIED' } })
  }
  const first = await (await request(start)).json()
  expect(first).toMatchObject({ status: 'active', revision: 1, rounds: 0, card: { kind: 'text', question: expect.stringContaining('患者') } })
  expect(await (await request(start)).json()).toEqual(first)
  expect((await request({ ...start, respondent: 'self' })).ok).toBe(false)
})

it('跨日重放不重复，对话不投递个人事项', async context => {
  const { runtime, visit, request, startVisit } = await setup(context, { future: true })
  const items = async () => (await runtime.app.request('/api/his/v1/clinical-changesets/my-items', { headers: { cookie: visit.doctorCookie } })).json()
  await request({ action: 'start', revision: 0, respondent: 'self' })
  const answer = { action: 'answer', revision: 1, cardId: 'complaint', version: 1, value: '晕厥' }
  for (const response of await Promise.all([request(answer), request(answer)])) expect(await response.json()).toMatchObject({ status: 'active', rounds: 1, card: { options: [] } })
  expect(await items()).toEqual({ items: [] })
  expect((await startVisit()).status).toBe(200)
  expect(await items()).toEqual({ items: [] })
})

it('无模型时接诊后仅医生读到家属原话', async context => {
  const { request, answer, startVisit, read, visit } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'family' })
  expect(await (await answer('持续胸痛半小时')).json()).toMatchObject({ status: 'active', rounds: 1, card: { options: [] } })
  expect((await read()).ok).toBe(false)
  expect((await startVisit()).status).toBe(200)
  expect((await read(visit.registrarCookie)).status).toBe(403)
  expect(await (await read()).json()).toMatchObject({ sessions: [{ respondent: 'family', flags: [],
    summary: expect.stringContaining('持续胸痛半小时'), unresolved: [],
    sources: [expect.objectContaining({ quote: '持续胸痛半小时' })] }] })
  expect((await request()).ok).toBe(false)
})

it('患者自述不改变候诊队列分页顺序', async context => {
  const { request, answer, runtime, visit } = await setup(context, { earlierVisit: true })
  const first = async () => doctorQueueSchema.parse(await (await runtime.app.request('/api/his/v1/doctor/queue?view=waiting&pageSize=1', {
    headers: { cookie: visit.doctorCookie },
  })).json()).items[0]!.caseId
  expect(await first()).not.toBe(visit.caseId)
  await request({ action: 'start', revision: 0, respondent: 'self' })
  expect(await (await answer('呕血')).json()).toMatchObject({ status: 'active', rounds: 1 })
  expect(await first()).not.toBe(visit.caseId)
})

it('登记审计故障回滚原答、事实和轮次，恢复后业务哈希保留', async context => {
  const { runtime, request, answer } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self' })
  const { database } = runtime
  const before = canonicalStateHash(database)
  database.driver.exec(`CREATE TEMP TRIGGER fail_previsit BEFORE INSERT ON audit_log
    WHEN NEW.operation='outpatient.previsit.record' BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END`)
  expect((await answer('黑便')).status).toBe(500)
  expect(canonicalStateHash(database)).toBe(before)
  database.driver.exec('DROP TRIGGER fail_previsit')
  expect((await answer('黑便')).status).toBe(200)
  expect(canonicalStateHash(database)).not.toBe(before)
  const authorityDatabasePath = database.databasePath
  const backupPath = authorityDatabasePath + '.backup'
  const snapshot = await backupDatabase(database, backupPath)
  expect(await restoreDatabase({ authorityDatabasePath, backupPath, destinationPath: authorityDatabasePath + '.restored',
    busyTimeoutMs: 5000, expectedSchemaVersion: expectedSchemaVersion() })).toEqual(snapshot)
})

it('接诊与下一答竞争时已完成的原话始终保留，接诊后不再接受答案', async context => {
  const { request, answer, startVisit, read } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self' })
  await answer('胃部不适')
  const next = { action: 'answer', cardId: 'conversation', version: 2, revision: 2, value: 'unsure' }
  const [visit, reply] = await Promise.all([startVisit(), request(next)])
  expect(visit.status).toBe(200)
  expect([200, 401, 403]).toContain(reply.status)
  expect(await (await read()).json()).toMatchObject({ sessions: [{ rounds: reply.ok ? 2 : 1, summary: expect.stringContaining('胃部不适') }] })
  expect((await request(next)).ok).toBe(false)
})

it('未完成会话并发接诊只交出一次，未问项目不凭空登记', async context => {
  const { request, answer, startVisit, read, facts } = await setup(context, { gender: 'female' })
  await request({ action: 'start', revision: 0, respondent: 'family' })
  expect((await answer('发热')).status).toBe(200)
  const [first, second] = await Promise.all([startVisit(), startVisit()])
  expect([first.status, second.status].sort((a, b) => a - b)).toEqual([200, 409])
  const summary = await (await read()).json() as { sessions: Array<{ sessionId: string; rounds: number }> }
  const session = summary.sessions[0]!
  expect(session.rounds).toBe(1)
  expect(await facts()).toEqual([])
})

it('诊前命令版本冲突、同键异载荷与已退役问卷校验失败均写入统一失败审计与操作轨迹', async context => {
  const { runtime, request, answer } = await setup(context)
  const failedAudit = () => runtime.database.driver.prepare(`SELECT operation, actor_id, count(*) AS total FROM audit_log
    WHERE operation IN ('outpatient.previsit.answer', 'outpatient.previsit.record') AND outcome='failed'
    GROUP BY operation, actor_id ORDER BY operation`).all()
  const failedTrace = () => runtime.database.driver.prepare(`SELECT operation, actor_id, count(*) AS total FROM action_trace
    WHERE operation IN ('outpatient.previsit.answer', 'outpatient.previsit.record') AND outcome='failed'
    GROUP BY operation, actor_id ORDER BY operation`).all()

  await request({ action: 'start', revision: 0, respondent: 'self' })
  expect((await answer('发热')).status).toBe(200)

  const stale = await request({ action: 'answer', cardId: 'onset', version: 1, revision: 3, value: 'unsure' })
  expect(stale.status).toBe(409)
  expect(failedAudit()).toEqual([
    { operation: 'outpatient.previsit.record', actor_id: 'actor-previsit-intake-system', total: 1 },
  ])
  expect(failedTrace()).toEqual([
    { operation: 'outpatient.previsit.record', actor_id: 'actor-previsit-intake-system', total: 1 },
  ])

  const conflictPayload = await request({ action: 'answer', cardId: 'complaint', version: 1, revision: 1, value: '咳嗽' })
  expect(conflictPayload.status).toBe(409)
  expect(failedAudit()).toEqual([
    { operation: 'outpatient.previsit.answer', actor_id: 'system:patient-channel', total: 1 },
    { operation: 'outpatient.previsit.record', actor_id: 'actor-previsit-intake-system', total: 1 },
  ])

  for (const value of ['说不清', '按小时算', '三分', '咳嗽'] as const) {
    expect((await answer(value)).status).toBe(200)
  }
  const exclusiveConflict = await answer({ past: ['none'], medication: ['none'], allergy: ['drug', 'none'], family: ['none'], personal: ['none'] })
  expect(exclusiveConflict.status).toBe(400)
  expect(failedAudit()).toEqual([
    { operation: 'outpatient.previsit.answer', actor_id: 'system:patient-channel', total: 1 },
    { operation: 'outpatient.previsit.record', actor_id: 'actor-previsit-intake-system', total: 2 },
  ])
  expect(failedTrace()).toEqual([
    { operation: 'outpatient.previsit.answer', actor_id: 'system:patient-channel', total: 1 },
    { operation: 'outpatient.previsit.record', actor_id: 'actor-previsit-intake-system', total: 2 },
  ])

  expect(await (await request({ action: 'submit', revision: 6 })).json()).toEqual({ status: 'submitted', urgent: false })
})

it('多轮对话超过八轮仍可补充，原话和系统登记分开审计', async context => {
  const { runtime, request, answer, startVisit, read } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self' })
  for (let n = 1; n <= 10; n++) {
    expect(await (await answer('补充' + n)).json()).toMatchObject({ rounds: n, status: 'active', card: { options: [] } })
  }
  expect((await startVisit()).status).toBe(200)
  expect(await (await read()).json()).toMatchObject({ sessions: [{ rounds: 10 }] })
  expect(runtime.database.driver.prepare(`SELECT operation,actor_id,count(*) AS total FROM audit_log WHERE operation IN
    ('outpatient.previsit.answer','outpatient.previsit.record') GROUP BY operation,actor_id ORDER BY operation`).all()).toEqual([
    { operation: 'outpatient.previsit.answer', actor_id: 'system:patient-channel', total: 11 },
    { operation: 'outpatient.previsit.record', actor_id: 'actor-previsit-intake-system', total: 11 },
  ])
})

it('重签后旧页失效并保留已答出处', async context => {
  const { request, answer, issue, startVisit, read } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self' })
  expect((await answer('发热')).status).toBe(200)
  expect((await issue()).status).toBe(200)
  expect((await request()).status).toBe(401)
  expect((await startVisit()).status).toBe(200)
  expect(await (await read()).json()).toMatchObject({ handoff: { messages: [{ turn: 1, text: '发热' }] } })
})
