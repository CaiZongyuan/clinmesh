import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, type TestContext } from 'vitest'
import { doctorCaseDetailSchema, doctorQueueSchema } from '@clinmesh/contracts/his'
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

it('跨日红旗按当前科室值班投递本人事项，重放不重复，接诊消项', async context => {
  const { runtime, visit, request, startVisit } = await setup(context, { future: true })
  const items = async () => (await runtime.app.request('/api/his/v1/clinical-changesets/my-items', { headers: { cookie: visit.doctorCookie } })).json()
  await request({ action: 'start', revision: 0, respondent: 'self' })
  const answer = { action: 'answer', revision: 1, cardId: 'complaint', version: 1, value: '晕厥' }
  for (const response of await Promise.all([request(answer), request(answer)])) expect(await response.json()).toEqual({ status: 'submitted', urgent: true })
  expect(await items()).toEqual({ items: [expect.objectContaining({ kind: 'previsit-red-flag' })] })
  expect((await startVisit()).status).toBe(200)
  expect(await items()).toEqual({ items: [] })
})

it('持续胸痛立即停止追问，接诊后仅医生读到家属原话和待补问', async context => {
  const { request, answer, startVisit, read, visit } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'family' })
  expect(await (await answer('持续胸痛半小时')).json()).toEqual({ status: 'submitted', urgent: true })
  expect((await read()).ok).toBe(false)
  expect((await startVisit()).status).toBe(200)
  expect((await read(visit.registrarCookie)).status).toBe(403)
  expect(await (await read()).json()).toMatchObject({ sessions: [{ respondent: 'family', flags: ['持续胸痛'],
    summary: expect.stringContaining('持续胸痛半小时'), unresolved: expect.arrayContaining([expect.stringContaining('什么时候')]),
    sources: [expect.objectContaining({ quote: '持续胸痛半小时' })] }] })
  expect((await request()).ok).toBe(false)
})

it('家属按主诉填答，五次对话后静态整屏仅计一轮，互斥拒绝后可改正', async context => {
  const { request, answer, startVisit, read, facts } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'family' })
  for (const [value, kind] of [['发热', 'time'], ['2026-08-23T12:30', 'single'], ['continuous', 'number'], [4, 'multiple'], [['cough'], 'history']] as const) {
    expect(await (await answer(value)).json()).toMatchObject({ card: { kind, question: expect.stringContaining('患者') } })
  }
  const groups = { past: ['surgery'], medication: ['unchecked'], allergy: ['none'], family: ['unsure'], personal: ['smoking'] }
  expect((await answer({ ...groups, allergy: ['drug', 'none'] })).ok).toBe(false)
  expect(await (await answer(groups)).json()).toEqual({ status: 'submitted', urgent: false })
  expect(await (await request()).json()).toEqual({ status: 'submitted', urgent: false })
  expect((await startVisit()).status).toBe(200)
  expect(await (await read()).json()).toMatchObject({ sessions: [{ rounds: 6 }] })
  const ledger = await facts()
  expect(ledger.every(fact => !fact.eligibleForScoringAndRedLine && fact.value.respondent === 'family' && fact.institutionScope === 'local')).toBe(true)
  expect(Object.fromEntries(ledger.map(fact => [fact.itemCode.code, fact.presence]))).toMatchObject({
    'past-surgery': 'present', 'medication-regular': 'unknown', 'allergy-drug': 'absent', 'personal-alcohol': 'not-asked',
  })
})

it('文本不详保留原话，提前提交后只示收到，未问项目不作否认', async context => {
  const { request, answer, startVisit, facts } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'family' })
  expect((await answer('<script>code</script>')).status).toBe(400)
  expect((await answer('javascript:alert(1)')).status).toBe(400)
  expect((await answer({ component: 'input' })).status).toBe(400)
  expect((await answer('记不清')).status).toBe(200)
  expect(await (await request({ action: 'submit', revision: 2 })).json()).toEqual({ status: 'submitted', urgent: false })
  expect((await startVisit()).status).toBe(200)
  const ledger = await facts()
  expect(ledger.find(item => item.itemCode.code === 'complaint')).toMatchObject({ presence: 'unknown', value: { rawText: '记不清' } })
  expect(ledger.find(item => item.itemCode.code === 'allergy-drug')?.presence).toBe('not-asked')
  expect(ledger.some(item => item.itemCode.code.startsWith('menstrual-'))).toBe(false)
})

it('适用的月经婚育史逐组校验，重签后旧页失效并保留已答出处', async context => {
  const { request, answer, issue, startVisit, facts } = await setup(context, { gender: 'female' })
  await request({ action: 'start', revision: 0, respondent: 'self' })
  for (const value of ['发热', 'unsure', 'hours', 2, ['none']]) expect((await answer(value)).status).toBe(200)
  const groups = { past: ['none'], medication: ['none'], allergy: ['none'], family: ['none'], personal: ['none'] }
  expect((await answer(groups)).status).toBe(400)
  expect((await answer({ ...groups, menstrual: ['irregular'], obstetric: ['none'] })).status).toBe(200)
  expect((await issue()).status).toBe(200)
  expect((await request()).status).toBe(401)
  expect((await startVisit()).status).toBe(200)
  expect(Object.fromEntries((await facts()).map(fact => [fact.itemCode.code, fact.presence]))).toMatchObject({
    'menstrual-irregular': 'present', 'obstetric-birth': 'absent',
  })
})

it('红旗挂号在候诊队列分页之前置顶', async context => {
  const { request, answer, runtime, visit } = await setup(context, { earlierVisit: true })
  const first = async () => doctorQueueSchema.parse(await (await runtime.app.request('/api/his/v1/doctor/queue?view=waiting&pageSize=1', {
    headers: { cookie: visit.doctorCookie },
  })).json()).items[0]!.caseId
  expect(await first()).not.toBe(visit.caseId)
  await request({ action: 'start', revision: 0, respondent: 'self' })
  expect(await (await answer('呕血')).json()).toEqual({ status: 'submitted', urgent: true })
  expect(await first()).toBe(visit.caseId)
})

it('同句否认其他症状不掩盖进行性呼吸困难', async context => {
  const { request, answer } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self' })
  expect(await (await answer('没有发烧但呼吸越来越困难')).json()).toEqual({ status: 'submitted', urgent: true })
})

it('持续胸痛跨轮结合主诉、部位、性质与持续时间触发红旗', async context => {
  const first = await setup(context)
  await first.request({ action: 'start', revision: 0, respondent: 'self' })
  for (const value of ['疼痛', 'unsure', '胸口', 'other']) {
    expect(await (await first.answer(value)).json()).toMatchObject({ status: 'active' })
  }
  expect(await (await first.answer('continuous')).json()).toEqual({ status: 'submitted', urgent: true })
  expect((await first.startVisit()).status).toBe(200)
  expect(await (await first.read()).json()).toMatchObject({ sessions: [{ flags: ['持续胸痛'] }] })

  const second = await setup(context)
  await second.request({ action: 'start', revision: 0, respondent: 'self' })
  for (const value of ['胸闷', 'unsure', '胸骨后', 'pressure']) {
    expect(await (await second.answer(value)).json()).toMatchObject({ status: 'active' })
  }
  expect(await (await second.answer('continuous')).json()).toEqual({ status: 'submitted', urgent: true })
  expect((await second.startVisit()).status).toBe(200)
  expect(await (await second.read()).json()).toMatchObject({ sessions: [{ flags: ['持续胸痛'] }] })

  const third = await setup(context)
  await third.request({ action: 'start', revision: 0, respondent: 'self' })
  for (const value of ['一直持续疼痛', 'unsure']) {
    expect(await (await third.answer(value)).json()).toMatchObject({ status: 'active' })
  }
  expect(await (await third.answer('胸口')).json()).toEqual({ status: 'submitted', urgent: true })

  const nonChest = await setup(context)
  await nonChest.request({ action: 'start', revision: 0, respondent: 'self' })
  for (const value of ['疼痛', 'unsure', '额头', 'sharp', 'continuous']) {
    expect(await (await nonChest.answer(value)).json()).toMatchObject({ status: 'active' })
  }
})

it('并列症状明确否认不误触发红旗，转折后肯定准确触发', async context => {
  const denied = await setup(context)
  await denied.request({ action: 'start', revision: 0, respondent: 'self' })
  expect(await (await denied.answer('发热，没有晕厥、呕血或黑便')).json()).toMatchObject({ status: 'active', card: { id: 'onset' } })

  const contrast = await setup(context)
  await contrast.request({ action: 'start', revision: 0, respondent: 'self' })
  expect(await (await contrast.answer('没有晕厥、呕血或黑便，不过呼吸越来越困难')).json()).toEqual({ status: 'submitted', urgent: true })
  expect((await contrast.startVisit()).status).toBe(200)
  expect(await (await contrast.read()).json()).toMatchObject({ sessions: [{ flags: ['进行性呼吸困难'] }] })

  const chestContrast = await setup(context)
  await chestContrast.request({ action: 'start', revision: 0, respondent: 'self' })
  expect(await (await chestContrast.answer('否认晕厥、呕血或黑便，但有持续胸痛')).json()).toEqual({ status: 'submitted', urgent: true })
  expect((await chestContrast.startVisit()).status).toBe(200)
  expect(await (await chestContrast.read()).json()).toMatchObject({ sessions: [{ flags: ['持续胸痛'] }] })
})

it('疼痛主诉补问部位性质，第八轮停止，两主体分别审计', async context => {
  const { request, answer, startVisit, read, runtime } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self' })
  for (const value of ['头疼', 'unsure', '额头', 'sharp', 'brief', 3, ['none']]) expect((await answer(value)).status).toBe(200)
  expect(await (await answer({ past: ['none'], medication: ['none'], allergy: ['none'], family: ['none'], personal: ['none'] })).json())
    .toEqual({ status: 'submitted', urgent: false })
  expect((await startVisit()).status).toBe(200)
  expect(await (await read()).json()).toMatchObject({ sessions: [{ rounds: 8 }] })
  expect(runtime.database.driver.prepare(`SELECT operation,actor_id,count(*) AS total FROM audit_log WHERE operation IN
    ('outpatient.previsit.answer','outpatient.previsit.record') GROUP BY operation,actor_id ORDER BY operation`).all()).toEqual([
    { operation: 'outpatient.previsit.answer', actor_id: 'system:patient-channel', total: 9 },
    { operation: 'outpatient.previsit.record', actor_id: 'actor-previsit-intake-system', total: 9 },
  ])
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
  const next = { action: 'answer', cardId: 'onset', version: 1, revision: 2, value: 'unsure' }
  const [visit, reply] = await Promise.all([startVisit(), request(next)])
  expect(visit.status).toBe(200)
  expect([200, 401, 403]).toContain(reply.status)
  expect(await (await read()).json()).toMatchObject({ sessions: [{ rounds: reply.ok ? 2 : 1, summary: expect.stringContaining('胃部不适') }] })
  expect((await request(next)).ok).toBe(false)
})

it('未完成会话直接接诊补登记剩余适用项目为未问，并发接诊不重复登记', async context => {
  const { request, answer, startVisit, read, facts } = await setup(context, { gender: 'female' })
  await request({ action: 'start', revision: 0, respondent: 'family' })
  expect((await answer('发热')).status).toBe(200)
  const [first, second] = await Promise.all([startVisit(), startVisit()])
  expect([first.status, second.status].sort((a, b) => a - b)).toEqual([200, 409])
  const summary = await (await read()).json() as { sessions: Array<{ sessionId: string; rounds: number }> }
  const session = summary.sessions[0]!
  expect(session.rounds).toBe(1)
  const ledger = await facts()
  expect(new Set(ledger.map(item => item.itemCode.code)).size).toBe(ledger.length)
  expect(ledger.find(item => item.itemCode.code === 'complaint')).toMatchObject({
    presence: 'present',
    value: { respondent: 'family', rawText: '发热' },
    provenance: { recordId: `PrevisitIntake/${session.sessionId}/turn/1`, recordVersion: '1' },
  })
  const unaskedCodes = ['onset', 'duration', 'severity', 'allergy-drug', 'menstrual-irregular', 'obstetric-birth']
  for (const code of unaskedCodes) {
    expect(ledger.find(item => item.itemCode.code === code)).toMatchObject({
      presence: 'not-asked',
      eligibleForScoringAndRedLine: false,
      institutionScope: 'local',
      value: { respondent: 'family', rawText: '', normalizedValue: null },
      provenance: { recordId: `PrevisitIntake/${session.sessionId}/encounter-bind`, recordVersion: '3' },
    })
  }
})

it('提前提交的未问事实区分提交事件与真实答题轮次，出处不指向不存在轮次', async context => {
  const { request, answer, startVisit, read, facts } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'family' })
  expect((await answer('记不清')).status).toBe(200)
  expect(await (await request({ action: 'submit', revision: 2 })).json()).toEqual({ status: 'submitted', urgent: false })
  expect((await startVisit()).status).toBe(200)
  const summary = await (await read()).json() as { sessions: Array<{ sessionId: string; rounds: number }> }
  const session = summary.sessions[0]!
  expect(session.rounds).toBe(1)
  const ledger = await facts()
  const complaint = ledger.find(item => item.itemCode.code === 'complaint')
  expect(complaint).toMatchObject({
    presence: 'unknown',
    provenance: { recordId: `PrevisitIntake/${session.sessionId}/turn/1`, recordVersion: '1' },
  })
  const unaskedFacts = ledger.filter(item => item.presence === 'not-asked')
  expect(unaskedFacts.length).toBeGreaterThan(0)
  for (const fact of unaskedFacts) {
    expect(fact.provenance.recordId).toBe(`PrevisitIntake/${session.sessionId}/submission`)
    expect(fact.provenance.recordVersion).toBe('3')
    expect(fact.provenance.recordId).not.toContain('/turn/')
  }
  for (const fact of ledger) {
    const turnMatch = fact.provenance.recordId.match(/\/turn\/(\d+)$/)
    if (turnMatch) {
      const turnNumber = Number(turnMatch[1])
      expect(turnNumber).toBeGreaterThanOrEqual(1)
      expect(turnNumber).toBeLessThanOrEqual(session.rounds)
    }
  }
})

it('诊前命令版本冲突、同键异载荷与互斥校验失败均写入统一失败审计与操作轨迹', async context => {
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

  for (const value of ['unsure', 'hours', 3, ['cough']] as const) {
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

  expect(await (await answer({ past: ['none'], medication: ['none'], allergy: ['none'], family: ['none'], personal: ['none'] })).json())
    .toEqual({ status: 'submitted', urgent: false })
})

it('接诊后将诊前自述分为主诉、病程与体检线索，保留原答并区分缓解时间和发作时长', async context => {
  const { runtime, visit, request, answer, read, startVisit } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  const complaint = '最近三个星期上坡或者走快了就胸口发紧，停下来两三分钟就好了。上个月体检说胆固醇偏高。'
  await answer(complaint)
  await answer('现在没有不舒服')
  await answer(5)
  expect((await startVisit()).status).toBe(200)
  const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}`,
    { headers: { cookie: visit.doctorCookie } })).json())
  expect(detail.presentation).toMatchObject({
    chiefComplaint: '劳力性胸闷近三周',
    summary: '患者自述上坡或快走时胸口发紧，停下后两三分钟缓解。发作程度5分，目前无不适。患者自述上个月体检提示胆固醇偏高，待核实。',
  })
  const queue = await runtime.app.request('/api/his/v1/doctor/queue?view=active', { headers: { cookie: visit.doctorCookie } })
  expect(doctorQueueSchema.parse(await queue.json()).items.find(item => item.caseId === visit.caseId)?.presentation?.chiefComplaint).toBe('劳力性胸闷近三周')
  const summary = await (await read()).json()
  expect(summary).toMatchObject({ sessions: [{ summary: expect.stringContaining('主诉 劳力性胸闷近三周'),
    sources: [{ quote: complaint }, { quote: '现在没有不舒服' }, { quote: '5分' }] }] })
})

it('家属更正与否定优先核对，旧症状不作为当前主诉', async context => {
  const { request, answer, startVisit, read, runtime, visit } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'family', conversation: true })
  await answer('最近一周上楼胸口发闷')
  await request({ action: 'submit', revision: 2, correction: '上楼并不胸闷，是膝痛' })
  await startVisit()
  const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}`,
    { headers: { cookie: visit.doctorCookie } })).json())
  expect(detail.presentation?.chiefComplaint).not.toContain('劳力性胸闷')
  expect(detail.presentation?.summary).toContain('家属更正')
  expect(detail.presentation?.summary).toContain('上楼并不胸闷，是膝痛')
  expect(await (await read()).json()).toMatchObject({ sessions: [{ summary: expect.not.stringContaining('主诉 劳力性胸闷') }] })
})

it('否定诱因不提炼为阳性，体检日期不抵作症状起病时间', async context => {
  const { request, answer, startVisit, read } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  await answer('上楼并不会胸闷，主要是膝痛。上个月体检说胆固醇偏高。')
  await answer('现在没有不舒服')
  await startVisit()
  expect(await (await read()).json()).toMatchObject({ sessions: [{
    summary: expect.not.stringContaining('劳力性胸闷'),
    unresolved: expect.arrayContaining([expect.stringContaining('什么时候开始')]),
  }] })
})

it('通用对话先核对当前风险，多信息口述跳过已答，提前结束保留更正与原答', async context => {
  const { request, answer, startVisit, read } = await setup(context)
  const start = await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  expect(start.status).toBe(200)
  const complaint = '最近一周上楼胸口发闷，每次两三分钟，休息就好，没有药物过敏'
  expect(await (await answer(complaint)).json()).toMatchObject({ card: { id: 'now' }, history: [{ answer: complaint }] })
  expect(await (await answer('现在没有不舒服')).json()).toMatchObject({ card: { id: 'severity' } })
  expect(await (await answer('说不清')).json()).toMatchObject({ card: { id: 'medication' } })
  expect(await (await request({ action: 'submit', revision: 4, correction: '其实有两周了' })).json()).toEqual({ status: 'submitted', urgent: false })
  expect((await startVisit()).status).toBe(200)
  const summary = await (await read()).json()
  expect(summary).toMatchObject({ sessions: [{ summary: expect.stringContaining('主诉 劳力性胸闷两周'),
    unresolved: expect.arrayContaining([expect.stringContaining('难受'), expect.stringContaining('药')]),
    sources: [{ quote: complaint }, { quote: '现在没有不舒服' }, { quote: '说不清' }, { quote: '其实有两周了' }] }] })
})
it('受限助手按原话提炼并产生追问与受控选项，重放复用结果、非法生成降级，危险信号不等模型', async context => {
  const plan = {
    observations: [{ item: 'complaint', quote: '活动时胸闷', presence: 'present' },
      { item: 'trigger', quote: '活动时', presence: 'present' }, { item: 'onset', quote: '最近三周', presence: 'present' }],
    next: 'medication', question: '您最近在吃什么药吗？', hints: ['记不清药名'],
  }
  const calls: Parameters<JsonChatCompletionsProvider['completeJson']>[0][] = []
  const { request, answer } = await setup(context, { provider: {
    supportsUsageAccounting: true,
    async completeJson(input) {
      calls.push(input)
      const result = calls.length === 1
        ? plan
        : { next: 'complaint', quote: '杜撰', lead: '已经确诊冠心病，请立即服药' }
      return { content: JSON.stringify(result), model: input.model }
    },
  } })
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  const first = { action: 'answer', revision: 1, cardId: 'complaint', version: 1, value: '最近三周活动时胸闷，现在已缓解，想看看血脂' }
  const [one, two] = await Promise.all([request(first), request(first)])
  const view = await one.json()
  expect(view).toMatchObject({ guidance: 'model', card: { id: 'medication', question: plan.question } })
  expect(view.card.options.map((option: {label: string}) => option.label)).toEqual(['记不清药名', '记不清', '没查过'])
  expect(await two.json()).toEqual(view)
  expect(await (await request(first)).json()).toEqual(view)
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ schemaName: 'previsit_intake', maxAttempts: 1,
    usageContext: { actorId: 'actor-previsit-intake-system' } })
  expect(calls[0]!.validate?.(plan)).toBe(true)
  expect(calls[0]!.validate?.({ ...plan, question: '您现在应该服用哪种药？' })).toBe(false)
  expect(calls[0]!.validate?.({ ...plan, observations: [{ item: 'complaint', quote: '杜撰', presence: 'present' }] })).toBe(false)
  expect(calls[0]!.validate?.({ next: 'complaint', quote: '血脂', lead: 'clarify' })).toBe(false)
  expect(await (await answer('药名记不清')).json()).toMatchObject({ card: { id: 'duration' } })
  expect(await (await answer('一直胸痛')).json()).toEqual({ status: 'submitted', urgent: true })
  expect(calls).toHaveLength(2)
})


it('原型口述及补充提到现有胸部不适即终止并提醒，否认则继续', async context => {
  for (const reply of ['现在还不舒服', '现在没有不舒服']) {
    const { request, answer } = await setup(context)
    await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
    expect(await (await answer('最近三个星期上坡或者走快了就胸口发紧，停下来两三分钟就好了。上个月体检说胆固醇偏高。')).json()).toMatchObject({ card: { id: 'now' } })
    expect(await (await answer(reply)).json()).toMatchObject(reply === '现在还不舒服' ? { status: 'submitted', urgent: true } : { card: { id: 'severity' } })
  }
  const { request } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'family', conversation: true })
  expect(await (await request({ action: 'submit', revision: 1, correction: '我现在还在胸痛，已经持续半小时了，一直没有缓解。' })).json())
    .toEqual({ status: 'submitted', urgent: true })
})

it('核对页保存更正立即筛查，医生抢先接诊仍见原话、未决问题与更正', async context => {
  const { request, answer, startVisit, read } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'family', conversation: true })
  expect(await (await answer('昨天胸口发紧，现在胸口不痛')).json()).toMatchObject({ status: 'active' })
  const edit = { action: 'correct', revision: 2, correction: '是前天开始的' }
  const saved = await request(edit)
  expect(saved.status).toBe(200)
  expect(await (await request()).json()).toMatchObject({ history: [
    { answer: '昨天胸口发紧，现在胸口不痛' }, { answer: edit.correction },
  ] })
  expect((await startVisit()).status).toBe(200)
  expect(await (await read()).json()).toMatchObject({ sessions: [{ summary: expect.stringContaining(edit.correction),
    unresolved: expect.arrayContaining([expect.stringContaining('难受')]),
    sources: [{ quote: '昨天胸口发紧，现在胸口不痛' }, { item: 'correction', quote: edit.correction }] }] })
  const second = await setup(context)
  await second.request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  expect(await (await second.request({ ...edit, revision: 1, correction: '我现在还在胸痛' })).json())
    .toEqual({ status: 'submitted', urgent: true })
})

it('模型超时降级且不重复已答，无药物过敏按明确否认入账', async context => {
  let calls = 0
  const { request, answer, startVisit, facts } = await setup(context, { provider: {
    supportsUsageAccounting: true,
    async completeJson() { calls++; throw new DOMException('timeout', 'TimeoutError') },
  } })
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  expect(await (await answer('昨天开始发热')).json()).toMatchObject({ guidance: 'controlled', card: { id: 'associated' } })
  expect(calls).toBe(1)
  await answer('没有其他不适')
  await answer('没有长期吃药')
  await answer('没有药物过敏')
  await startVisit()
  expect((await facts()).find(item => item.itemCode.code === 'medication')).toMatchObject({ category: 'medication', presence: 'unknown' })
  expect((await facts()).find(item => item.itemCode.code === 'allergy')).toMatchObject({ category: 'allergy', presence: 'absent', value: { rawText: '没有药物过敏' } })
})

for (const kind of ['口述', '更正', '分句']) it('当前胸痛的' + kind + '立即提醒', async context => {
  const { request, answer } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  if (kind === '更正') await answer('昨天胸痛，现在没有不舒服')
  const response = kind !== '更正' ? await answer(kind === '分句' ? '胸闷，现在还不舒服' : '现在还有胸痛')
    : await request({ action: 'correct', revision: 2, correction: '现在还有胸痛' })
  expect(await response.json()).toEqual({ status: 'submitted', urgent: true })
})

it('补充过敏与原否认冲突，保留主诉、病程并提示核对', async context => {
  const { request, answer, startVisit, runtime, visit } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  await answer('最近一周上楼胸口发闷，休息就好，没有药物过敏')
  await request({ action: 'submit', revision: 2, correction: '补充青霉素过敏' })
  await startVisit()
  const detail = doctorCaseDetailSchema.parse(await (await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}`,
    { headers: { cookie: visit.doctorCookie } })).json())
  expect(detail.presentation?.chiefComplaint).toBe('劳力性胸闷近一周')
  expect(detail.presentation?.summary).toContain('休息后缓解')
  expect(detail.presentation?.summary).toContain('青霉素过敏')
  expect(detail.presentation?.summary).toContain('冲突待核对')
})

it('首述否定胸闷时不把其他不适误报为当前胸部不适', async context => {
  const { request, answer } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  expect(await (await answer('没有胸闷，头痛现在还不舒服')).json()).toMatchObject({ status: 'active' })
})

for (const value of ['胸口现在还在痛', '我现在觉得胸口很疼', '心前区这会儿发紧']) it('当前胸部不适不受语序影响，先预警且不等待模型 ' + value, async context => {
  let calls = 0
  const { request, answer, startVisit, read } = await setup(context, { provider: {
    supportsUsageAccounting: true,
    async completeJson() { calls++; throw new Error('unexpected') },
  } })
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  expect(await (await answer(value)).json()).toEqual({ status: 'submitted', urgent: true })
  expect(calls).toBe(0)
  await startVisit()
  expect(await (await read()).json()).toMatchObject({ sessions: [{
    flags: expect.arrayContaining(['当前胸部不适']), sources: [{ quote: value }],
  }] })
})

for (const correction of ['青霉素过敏', '我对青霉素过敏']) it('自由更正只修订相应内容并保留多项来源 ' + correction, async context => {
  const { request, answer, startVisit, read } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  const complaint = '我最近三个星期上坡或者走快了就胸口发紧，停下来两三分钟就好了。上个月体检说胆固醇偏高。没有药物过敏。'
  await answer(complaint)
  await answer('现在没有不舒服')
  const edited = await (await request({ action: 'correct', revision: 3, correction })).json()
  expect(edited).toMatchObject({ digest: expect.stringContaining('三个星期') })
  expect(edited.digest).toContain('青霉素过敏')
  expect(edited.digest).not.toContain('没有药物过敏')
  expect(edited.digest).not.toContain('劳力性')
  expect(edited.digest).toContain('胆固醇偏高')
  await startVisit()
  const { sessions: [session] } = await (await read()).json()
  expect(session).toMatchObject({ summary: expect.stringContaining('主诉 劳力性胸闷近三周'),
    sources: [{ quote: complaint }, { quote: '现在没有不舒服' }, { item: 'correction', quote: correction }] })
  expect(session.summary).toContain('青霉素过敏')
  expect(session.summary).toContain('过敏史冲突待核对')
  expect(session.summary).toContain('目前无不适')
})

it('通用助手用多项原答提炼非胸痛病史，提交更正后保留不详与原文', async context => {
  const plans = [
    {
      observations: [
        { item: 'complaint', quote: '嗓子干痒', presence: 'present' },
        { item: 'onset', quote: '入秋后', presence: 'present' },
        { item: 'associated', quote: '干咳', presence: 'present' },
        { item: 'medication', quote: '药盒找不到了', presence: 'unknown' },
      ],
      next: 'allergy', question: '您以前对什么药过敏吗？', hints: [],
    },
    { observations: [{ item: 'allergy', quote: '头孢过敏', presence: 'present' }],
      next: 'review', question: '还有想补充的情况吗？', hints: [] },
  ]
  const { request, answer, startVisit, read } = await setup(context, { provider: {
    supportsUsageAccounting: true,
    async completeJson(input) { return { content: JSON.stringify(plans.shift()), model: input.model } },
  } })
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  const narrative = '入秋后我总嗓子干痒和干咳，药盒找不到了'
  const initial = await (await answer(narrative)).json()
  expect(initial).toMatchObject({ guidance: 'model', card: { id: 'allergy' }, digest: expect.stringContaining('干咳') })
  expect(await (await request({ action: 'correct', revision: 2, correction: '头孢过敏' })).json())
    .toMatchObject({ guidance: 'model', card: { id: 'review' }, digest: expect.stringContaining('头孢过敏') })
  await startVisit()
  const { sessions: [session] } = await (await read()).json()
  expect(session.summary).toContain('主诉 嗓子干痒')
  expect(session.summary).toContain('伴随症状 干咳')
  expect(session.unresolved).toContain('近期用药不详')
  expect(session.sources).toMatchObject([{ quote: narrative }, { quote: '头孢过敏' }])
})

it('助手不可将药物指令伪装成用药问题或将否定片段改作肯定', async context => {
  const plan = { observations: [{ item: 'allergy', quote: '药物过敏', presence: 'present' }],
    next: 'medication', question: '您今晚吃两片阿司匹林再告诉我还有什么药？', hints: [] }
  const { request, answer } = await setup(context, { provider: {
    supportsUsageAccounting: true,
    async completeJson(input) { return { content: JSON.stringify(plan), model: input.model } },
  } })
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  const result = await (await answer('最近三天头痛，没有药物过敏')).json()
  expect(result).toMatchObject({ guidance: 'controlled', card: { id: 'duration' } })
  expect(JSON.stringify(result)).not.toContain('阿司匹林')
})

it('同轮多项过敏和用药逐条保留，补充不覆盖前项，否认冲突交医生核实', async context => {
  const { request, answer, startVisit, read } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  const facts = ['青霉素过敏', '头孢过敏', '服用甲药', '服用乙药']
  const original = ['头晕', ...facts].join('，')
  const first = await (await answer(original)).json()
  for (const fact of facts) expect(first.digest).toContain(fact)
  const addition = '补充磺胺过敏，还在服用丙药'
  const corrected = await (await request({ action: 'correct', revision: 2, correction: addition })).json()
  for (const fact of [...facts, addition]) expect(corrected.digest).toContain(fact)
  const denial = '没有药物过敏，最近没有吃药'
  await request({ action: 'submit', revision: 3, correction: denial })
  await startVisit()
  const { sessions: [session] } = await (await read()).json()
  expect(session.sources).toMatchObject([{ quote: original }, { quote: addition }, { quote: denial }])
  for (const fact of [...facts, addition, denial]) expect(session.summary).toContain(fact)
  expect(session.unresolved).toEqual(expect.arrayContaining(['过敏史冲突待核对', '近期用药冲突待核对']))
})

for (const value of ['上楼胸口发闷，现在还疼', '我现在胸口非常疼', '胸部这会儿格外难受', '心口闷，目前还是有些隐痛']) {
  it('当前胸部症状在首述和更正中均先预警 ' + value, async context => {
    for (const mode of ['answer', 'correct']) {
      const { request, answer } = await setup(context)
      await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
      const result = mode === 'answer' ? await answer(value)
        : await request({ action: 'correct', revision: 1, correction: value })
      expect(await result.json()).toEqual({ status: 'submitted', urgent: true })
    }
  })
}

it('胸部症状区分已缓解、明确否认、当前其他部位疼痛和补充的省略主语', async context => {
  for (const value of ['昨天胸痛，现在已经缓解', '昨天胸部发紧，目前没有不适', '我现在胸口不疼']) {
    const { request, answer } = await setup(context)
    await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
    expect(await (await answer(value)).json()).toMatchObject({ status: 'active', card: { id: expect.not.stringMatching(/^now$/) } })
  }
  const { request, answer } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  expect(await (await answer('上楼胸闷，现在头疼')).json()).toMatchObject({ status: 'active', card: { id: 'now' } })
  expect(await (await request({ action: 'correct', revision: 2, correction: '现在还是疼' })).json()).toMatchObject({ urgent: true })
})

for (const complaint of [
  '最近三个星期上坡或者走快了就胸口发紧，停下来两三分钟就好了。',
  '胸口发紧三个星期了，走快了或者上坡时会这样，停下来两三分钟就好了。',
  '最近三个星期，走快了就胸闷，休息一下就好了。',
  '最近三周快走和爬两层楼时胸骨后发紧，休息五分钟能缓解。',
]) it('同义首述提取症状、诱因和时间 ' + complaint, async context => {
  const { request, answer, startVisit, read } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  await answer(complaint)
  await startVisit()
  const { sessions: [session] } = await (await read()).json()
  expect(session.summary).toContain('主诉 劳力性胸闷近三周')
  expect(session.summary).toContain('快走')
  expect(session.summary).toContain('缓解')
  expect(session.sources).toMatchObject([{ quote: complaint }])
})

it('按原话改时间，不丢症状、诱因、缓解或来源，过敏补充不覆盖病程', async context => {
  const { request, answer, startVisit, read } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  const complaint = '胸口发紧三个星期了，走快了或者上坡时会这样，停下来两三分钟就好了。'
  const initial = await (await answer(complaint)).json()
  expect(initial.phrases).toContainEqual({ item: 'onset', quote: '三个星期' })
  const update = await (await request({ action: 'correct', revision: 2, correction: '是两周', target: 'onset' })).json()
  expect(update.digest).toContain('两周')
  expect(update.digest).not.toContain('三个星期')
  expect(update.phrases).toEqual(expect.arrayContaining([
    { item: 'complaint', quote: '胸口发紧' }, { item: 'trigger', quote: '走快了或者上坡' },
    { item: 'onset', quote: '两周' }, { item: 'relief', quote: '停下来两三分钟就好了' },
  ]))
  await request({ action: 'submit', revision: 3, correction: '青霉素过敏' })
  await startVisit()
  const { sessions: [session] } = await (await read()).json()
  expect(session.summary).toContain('主诉 劳力性胸闷两周')
  expect(session.sources).toMatchObject([{ quote: complaint }, { question: expect.stringContaining('三个星期'), quote: '是两周' }, { quote: '青霉素过敏' }])
})

for (const correction of ['不是运动引起的，是坐着也会发紧', '不确定是不是上楼才会这样', '上楼时没有胸闷', '其实是我父亲上楼胸闷，我是膝痛']) {
  it('撤回或质疑症状与诱因的关联时不继续提炼劳力性主诉 ' + correction, async context => {
    const { request, answer, startVisit, read } = await setup(context)
    await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
    await answer('三个星期前开始上楼就胸闷')
    await request({ action: 'submit', revision: 2, correction })
    await startVisit()
    const { sessions: [session] } = await (await read()).json()
    expect(session.summary).not.toContain('劳力性胸闷')
    expect(session.sources[1].quote).toBe(correction)
  })
}

it('更正非胸部症状的起病时间后核对和医生摘要均仅展示最新值', async context => {
  const { request, answer, startVisit, read } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  const first = await (await answer('最近三天，嗓子干痒，偶尔干咳')).json()
  expect(first.phrases).toContainEqual({ item: 'onset', quote: '三天' })
  const revised = await (await request({ action: 'correct', revision: 2, target: 'onset', correction: '五天了' })).json()
  expect(revised.digest).toContain('五天')
  expect(revised.digest).not.toContain('三天')
  await startVisit()
  const { sessions: [session] } = await (await read()).json()
  expect(session.summary).toContain('主诉 嗓子干痒五天')
  expect(session.summary).not.toContain('三天')
  expect(session.summary).toContain('偶尔干咳')
})

it('局部修改为不确定时核对区保留新说法，不再展示已撤回的时间', async context => {
  const { request, answer, startVisit, read } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  await answer('最近三个星期，走快了就胸闷，休息一下就好了')
  const edited = await (await request({ action: 'correct', revision: 2, target: 'onset', correction: '记不清多久了' })).json()
  expect(edited.digest).toContain('记不清多久了')
  expect(edited.digest).not.toContain('三个星期')
  await startVisit()
  const { sessions: [session] } = await (await read()).json()
  expect(session.summary).toContain('主诉 劳力性胸闷\n')
  expect(session.unresolved).toContain('起病时间待核对')
})

it('连续补述按缺口提供限界控件，局部及多项更正只替换对应事实', async context => {
  const { request, answer, startVisit, read } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'family', conversation: true })
  const view = await (await answer('三周前开始上坡时胸口发紧，现在没有不适')).json()
  expect(view.card.control).toEqual({ kind: 'duration', item: 'duration', version: 1, min: 1, max: 1440, unit: '分钟' })
  const review = await (await answer('每次持续五分钟，最难受有6分')).json()
  expect(review.card.id).toBe('medication')
  expect(review.phrases).toContainEqual({ item: 'duration', quote: '五分钟' })
  const edited = await (await request({ action: 'correct', revision: 3, target: 'duration', correction: '8分钟' })).json()
  expect(edited.digest).toContain('8分钟')
  expect(edited.digest).toContain('6分')
  expect(edited.digest).not.toContain('五分钟')
  const updated = await (await request({ action: 'correct', revision: 4, correction: '其实是四周，每次持续三分钟，最难受有4分' })).json()
  expect(updated.digest).toContain('四周')
  expect(updated.digest).toContain('三分钟')
  expect(updated.digest).not.toMatch(/8分钟|6分|五分钟|三周/)
  await startVisit()
  const { sessions: [session] } = await (await read()).json()
  expect(session.summary).toContain('家属代述')
  expect(JSON.stringify(session)).toContain('每次持续五分钟，最难受有6分')
})

it('受控模型只能选当前字段的已注册控件，版本或范围异常时退回文字', async context => {
  const plans: unknown[] = []
  const { request, answer } = await setup(context, { provider: {
    supportsUsageAccounting: true,
    async completeJson(input) {
      const first = plans.length === 0
      const plan = first ? {
        observations: [{ item: 'complaint', quote: '胸口发紧', presence: 'present' }],
        next: 'duration', question: '您每次不舒服会持续多久？', hints: [],
        control: { kind: 'duration', item: 'duration', version: 1, min: 1, max: 1440, unit: '分钟' },
      } : {
        observations: [{ item: 'duration', quote: '十分钟', presence: 'present' }],
        next: 'severity', question: '有几分？', hints: [],
        control: { kind: 'scale', item: 'severity', version: 2, min: 0, max: 100, unit: '分' },
      }
      plans.push(plan)
      return { content: JSON.stringify(plan), model: input.model }
    },
  } })
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  expect(await (await answer('三周前开始上坡时胸口发紧，现在没有不适')).json()).toMatchObject({
    guidance: 'model', card: { control: { item: 'duration', kind: 'duration' } },
  })
  const next = await (await answer('十分钟')).json()
  expect(next.card.id).toBe('severity')
  expect(next.card.control).toBeUndefined()
})

it('起病控件首次提交和更正保留绝对时间，不作为持续时长', async context => {
  const { request, answer, startVisit, read } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  const first = await (await answer('上坡时胸口发紧，现在没有不适')).json()
  expect(first.card.control.kind).toBe('datetime')
  const entered = await (await answer('2026-08-18T09:23')).json()
  expect(entered.phrases).toContainEqual({ item: 'onset', quote: '2026-08-18T09:23' })
  expect(entered.digest).toContain('起于2026-08-18T09:23')
  const edited = await (await request({ action: 'correct', revision: 3, target: 'onset', correction: '2026-08-19T08:20' })).json()
  expect(edited.digest).toContain('起于2026-08-19T08:20')
  await startVisit()
  const { sessions: [session] } = await (await read()).json()
  expect(session.summary).toContain('主诉 劳力性胸闷，起于2026-08-19T08:20')
  expect(session.summary).not.toContain('2026-08-18')
})

it('拆除 50 词白名单后允许自然中文回应患者关切，且 0189 迁移支持 9 轮以上持续对话不触发 SQLite CHECK 报错', async context => {
  const { request, answer } = await setup(context, { provider: {
    supportsUsageAccounting: true,
    async completeJson(input) {
      return {
        content: JSON.stringify({
          observations: [],
          next: 'onset',
          question: '理解您的担心，这需要医生结合检查综合判断。请问您最早是什么时候开始不舒服的？',
          hints: [],
        }),
        model: input.model,
      }
    },
  } })
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  const first = await (await answer('这是不是心脏有问题啊？我挺担心的')).json()
  expect(first).toMatchObject({
    guidance: 'model',
    card: {
      id: 'onset',
      question: '理解您的担心，这需要医生结合检查综合判断。请问您最早是什么时候开始不舒服的？',
    },
  })
  // 连续推进到第 10 轮，验证 0189 迁移已放宽 7/8 轮 CHECK 约束
  let latest = first
  for (let round = 2; round <= 10; round++) {
    const res = await request({
      action: 'answer',
      revision: latest.revision,
      cardId: latest.card.id,
      version: latest.card.version,
      value: `第 ${round} 轮补充：走路慢下来休息两三分钟就会减轻`,
    })
    expect(res.status, await res.clone().text()).toBe(200)
    latest = await res.json()
  }
  expect(latest.rounds).toBe(10)
})

it('多轮预问诊中患者复述劳力诱因或说明静息时无胸闷不误删主诉与诱因，且真否定劳力胸闷仍拦截', async context => {
  const { request, answer, startVisit, read } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  await answer('医生您好，我今年四十六岁，最近两个星期快步走或爬楼梯时胸口发闷，休息几分钟就好了。')
  await answer('现在没有不舒服')
  await answer('平时休息时没有胸闷，不活动时也不会发闷，主要就是爬楼梯时会有点闷，休息三四分钟能缓解。')
  await startVisit()
  const { sessions: [session] } = await (await read()).json()
  expect(session.summary).toContain('主诉 劳力性胸闷近两周')
})

it('回答当前有无胸部不适时说明“现在没有，平时快步走或爬楼梯时还会闷”不误报当前胸部不适急症', async context => {
  const { request, answer, startVisit, read } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  await answer('医生您好，我今年四十六岁，最近两个星期快步走或爬楼梯时胸口发闷，休息几分钟就好了。')
  const second = await (await answer('现在没有持续胸部不适，平时快步走或爬楼梯时还是会出现前胸轻微闷胀，大约三四分钟，停下来休息几分钟就能缓解。')).json()
  expect(second.status).toBe('active')
  await startVisit()
  const { sessions: [session] } = await (await read()).json()
  expect(session.flags).toEqual([])
  expect(session.summary).toContain('主诉 劳力性胸闷近两周')
})

it('提问用药史或过敏史时患者回答吸烟高血压或家族支架史不串槽，正确归入既往史/个人史/家族史并保留过敏与用药待补问', async context => {
  const { request, answer, startVisit, read } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  await answer('最近三周快走或爬两层楼时胸骨后发紧，每次约五分钟，休息后缓解。')
  await answer('现在没有不舒服')
  // severity -> 6 分
  await answer(6)
  // medication question -> patient talks about smoking & hypertension off-topic
  const afterMedOffTopic = await (await answer('平时抽烟也有高血压')).json()
  expect(afterMedOffTopic.status).toBe('active')
  // allergy or medication retry -> patient talks about brother's stent & external report off-topic
  await answer('我兄长五十四岁放过心脏支架，手头带了一份近期外院冠脉检查报告准备交给医生看。')
  await startVisit()
  const { sessions: [session] } = await (await read()).json() as {
    sessions: Array<{
      summary: string
      chiefComplaint?: string
      unresolved: string[]
      facts?: Array<{ item: string; value: string; subject: string; presence: string }>
    }>
  }
  expect(session).toBeDefined()
  if (!session) throw new Error('expected previsit session')
  expect(session.summary).not.toContain('过敏史 我兄长')
  expect(session.summary).not.toContain('近期用药 平时抽烟')
  const facts = session.facts ?? []
  expect(facts.some(f => f.item === 'familyHistory' && f.subject === 'relative' && f.value.includes('兄长'))).toBe(true)
  expect(facts.some(f => f.item === 'pastHistory' && f.value.includes('高血压'))).toBe(true)
  expect(facts.some(f => f.item === 'smoking' && f.value.includes('吸烟'))).toBe(true)
  expect(facts.some(f => f.item === 'allergy')).toBe(false)
  expect(facts.some(f => f.item === 'medication')).toBe(false)
  expect(session.unresolved.some(u => u.includes('药'))).toBe(true)
  expect(session.unresolved.some(u => u.includes('过敏'))).toBe(true)
})

it('答非所问的症状发作/无大汗描述不会串槽进入近期用药或过敏史', async context => {
  const { request, answer, startVisit, read } = await setup(context)
  await request({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  await answer('最近三周快走和爬两层楼时胸骨后发紧，休息五分钟能缓解。')
  await answer('现在没有不舒服')
  await answer(6)
  // medication question answered with symptom frequency narrative
  await answer('每次快步走或爬楼都会诱发，每周大概两三次，没有夜间静息痛。')
  // allergy question answered with resting/severity narrative
  await answer('现在坐着没有不舒服。发作时大概 6 分难受，持续五分钟左右，停下来休息就能缓解，没有大汗或晕厥。')
  await startVisit()
  const { sessions: [session] } = await (await read()).json() as {
    sessions: Array<{
      summary: string
      facts?: Array<{ item: string; value: string }>
    }>
  }
  expect(session).toBeDefined()
  if (!session) throw new Error('expected previsit session')
  const facts = session.facts ?? []
  expect(facts.some(f => f.item === 'medication')).toBe(false)
  expect(facts.some(f => f.item === 'allergy')).toBe(false)
  expect(session.summary).not.toContain('近期用药 每次快步走')
  expect(session.summary).not.toContain('过敏史 现在坐着没有不舒服')
})
