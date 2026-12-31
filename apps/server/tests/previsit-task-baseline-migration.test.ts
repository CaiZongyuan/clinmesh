import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, type TestContext } from 'vitest'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { intakeViewSchema } from '@clinmesh/contracts/patient-channel'
import { previsitSummarySchema } from '@clinmesh/contracts/previsit-summary'
import { previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import { applyMigrations, backupDatabase, canonicalStateHash, expectedSchemaVersion, openClinMeshDatabase, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'
import type { ClinMeshSliceRuntime } from '../src/runtime.ts'
import { VISIT_FACTS_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { PREVISIT_TASK_PORT } from '../src/modules/previsit/ports.ts'
import { commandHeaders, createTriagedCase } from './fixtures/outpatient-workflow-http-helpers.ts'
import { FAST_TEST_PASSWORD_HASHER, createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const origin = 'http://localhost'
const password = 'Synthetic-Migration-1086!'
const headers = { origin, 'content-type': 'application/json' }

async function openPatientPage(app: ClinMeshSliceRuntime['app'], registrarCookie: string, scopeId: string) {
  const issue = await app.request('/api/his/v1/identity/patient-channel/entries', {
    method: 'POST', headers: commandHeaders(registrarCookie),
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId } }),
  })
  expect(issue.status, await issue.clone().text()).toBe(200)
  const { entryToken, data: { sessionId } } = issueEntryResponseSchema.parse(await issue.json())
  const exchange = await app.request('/api/patient-channel/exchange', {
    method: 'POST', headers, body: JSON.stringify({ entryToken }),
  })
  expect(exchange.status).toBe(200)
  const cookie = exchange.headers.get('set-cookie')!.split(';').shift()!
  const page = { ...headers, cookie, 'x-patient-page': sessionId }
  const request = (body?: unknown, suffix = '/task', extraHeaders: Record<string, string> = {}) =>
    app.request('/api/patient-channel/previsit' + suffix, {
      headers: { ...page, ...extraHeaders },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    })
  return { sessionId, page, request }
}

it('A12 从 0201 升级至 0202 后保留历史冻结交接、旧会话与未提交任务，且备份恢复一致', async (context: TestContext) => {
  const root = mkdtempSync(join(tmpdir(), 'previsit-0201-migration-'))
  context.onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const databasePath = join(root, 'hospital.sqlite')
  const runtimeOptions = {
    databasePath,
    demoPassword: password,
    authBaseUrl: origin,
    trustedOrigins: [origin],
    authSecret: 'synthetic-previsit-0201-auth-secret',
    cursorSecret: 'synthetic-previsit-0201-cursor-secret',
    passwordHasher: FAST_TEST_PASSWORD_HASHER,
    dataGovernance: { runtimeDataDir: root, syncOnBoot: false },
    skipStartupExamVerification: true,
  }

  // 1. 先准备三类真实业务数据：历史冻结 task(v1 锚点 + 库内 v2)、仅旧 previsit_intake_session、未提交在途 task
  const seedRuntime = await createTestClinMeshRuntime({ ...runtimeOptions, migrationMode: 'apply' })
  const frozenCase = await createTriagedCase(seedRuntime, password)
  const legacySessionCase = await createTriagedCase(seedRuntime, password)
  const openCase = await createTriagedCase(seedRuntime, password)

  const frozenPage = await openPatientPage(seedRuntime.app, frozenCase.registrarCookie, frozenCase.registration.registrationId)
  const legacyText = '我替母亲说，昨天头晕'
  const frozenSent = previsitTaskViewSchema.parse(await (await frozenPage.request({ action: 'message', revision: 0, text: legacyText })).json())
  const { actor } = await seedRuntime.identity.resolveSessionContext(new Headers({ cookie: frozenCase.doctorCookie }))
  const frozenScope = { visitId: frozenCase.registration.registrationId, patientId: frozenCase.patient.id }
  const facts = seedRuntime.moduleHost.ports.resolve(VISIT_FACTS_PORT)
  const v1 = seedRuntime.database.driver.transaction(() => facts.writeInCurrentTransaction(actor, frozenScope, {
    expectedVersion: 0,
    changes: [{
      subject: 'mother', concept: 'symptom.dizziness', status: 'present', q: {}, time: '昨天',
      sources: [{ kind: 'patient', sessionId: frozenPage.sessionId, turn: 1, quote: legacyText }],
    }],
  }, () => legacyText))()
  expect(v1.version).toBe(1)

  // 把 frozenCase 的 task 伪装成 0192 旧格式（缺少 organized，保留旧 proxy 与 speakingFor，receipt 锁在 v1）
  const legacyContent = {
    messages: frozenSent.messages,
    turns: [{
      speakingFor: 'mother',
      mode: 'model',
      chiefComplaint: '母亲昨天头晕',
      summary: '母亲昨天开始头晕。',
      reply: '还有别的吗？',
      gap: null,
      guides: [],
      card: null,
      intents: ['intent.new-symptom'],
      changes: v1.facts,
      needsOnsite: false,
      closure: null,
    }],
    organization: { questions: ['要不要检查？'], proxy: '旧代述字段' },
  }
  const handedAt = '2026-12-20T09:00:00+08:00'
  seedRuntime.database.driver.prepare(`
    UPDATE previsit_task SET content=?, receipt=? WHERE visit_id=?
  `).run(
    JSON.stringify(legacyContent),
    JSON.stringify({ method: 'patient', reviewed: true, handedAt, version: 1, factsVersion: 1 }),
    frozenScope.visitId,
  )
  // 同一就诊再写入 v2 事实，验证重开历史交接仍锁定在 v1
  seedRuntime.database.driver.transaction(() => facts.writeInCurrentTransaction(actor, frozenScope, {
    expectedVersion: 1,
    changes: [{
      factId: v1.facts[0]!.factId,
      subject: 'mother', concept: 'symptom.dizziness', status: 'unknown', q: {}, time: null,
      sources: [{ kind: 'patient', sessionId: frozenPage.sessionId, turn: 1, quote: legacyText }],
    }],
  }, () => legacyText))()
  const frozenStart = await seedRuntime.app.request(`/api/his/v1/encounters/${frozenCase.registration.encounterId}/actions/start-first-visit`, {
    method: 'POST', headers: commandHeaders(frozenCase.doctorCookie),
    body: JSON.stringify({ input: {}, expectedVersions: {
      [`Encounter/${frozenCase.registration.encounterId}`]: '2', [`Task/${frozenCase.triage.doctorTaskId}`]: '1',
    } }),
  })
  expect(frozenStart.status, await frozenStart.clone().text()).toBe(200)

  // 2. 仅有旧 previsit_intake_session 的病例（删除 previsit_task）
  const legacyPage = await openPatientPage(seedRuntime.app, legacySessionCase.registrarCookie, legacySessionCase.registration.registrationId)
  const started = intakeViewSchema.parse(await (await legacyPage.request({ action: 'start', revision: 0, respondent: 'self', conversation: true }, '')).json())
  if (started.status !== 'active') throw new Error('legacy session did not start')
  expect((await legacyPage.request({ action: 'answer', revision: started.revision, cardId: started.card.id, version: started.card.version, value: '老病例主诉' }, '')).status).toBe(200)
  seedRuntime.database.driver.prepare('DELETE FROM previsit_task WHERE visit_id=?').run(legacySessionCase.registration.registrationId)
  const legacyStart = await seedRuntime.app.request(`/api/his/v1/encounters/${legacySessionCase.registration.encounterId}/actions/start-first-visit`, {
    method: 'POST', headers: commandHeaders(legacySessionCase.doctorCookie),
    body: JSON.stringify({ input: {}, expectedVersions: {
      [`Encounter/${legacySessionCase.registration.encounterId}`]: '2', [`Task/${legacySessionCase.triage.doctorTaskId}`]: '1',
    } }),
  })
  expect(legacyStart.status, await legacyStart.clone().text()).toBe(200)

  await seedRuntime.close()

  // 3. 回退到 0201 结构再执行真实 applyMigrations 升级至最新迁移
  const restoredPath = join(root, 'restored.sqlite')
  const db = openClinMeshDatabase({ databasePath, busyTimeoutMs: 5000 })
  try {
    db.driver.exec(`
      DROP TABLE IF EXISTS inpatient_daily_care_entry;
      DROP TABLE IF EXISTS inpatient_glucose_reading;
      DROP TABLE IF EXISTS inpatient_fluid_io_entry;
      DROP TABLE IF EXISTS ambient_case_state;
      DROP TABLE IF EXISTS ambient_fact_turn_state;
      DROP TABLE IF EXISTS previsit_task_supplement;
      DROP TABLE IF EXISTS previsit_task_utterance;
      DELETE FROM schema_migration WHERE migration_id IN ('0202_previsit-task-baseline.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql');
    `)
    const migration = applyMigrations(db)
    expect(migration).toEqual({
      applied: ['0202_previsit-task-baseline.sql', '0204_ambient-turn-extraction-state.sql', '0205_inpatient-daily-care-monitoring.sql'],
      schemaVersion: expectedSchemaVersion(),
    })
    expect(db.diagnostics().integrity).toBe('ok')
    expect(db.driver.pragma('foreign_key_check')).toEqual([])

    const hash = canonicalStateHash(db)
    const backupPath = join(root, 'backup.sqlite')
    expect((await backupDatabase(db, backupPath)).canonicalStateHash).toBe(hash)
    const restored = await restoreDatabase({
      authorityDatabasePath: databasePath,
      backupPath,
      destinationPath: restoredPath,
      busyTimeoutMs: 5000,
      expectedSchemaVersion: expectedSchemaVersion(),
    })
    expect(restored.canonicalStateHash).toBe(hash)
  } finally {
    db.close()
  }

  // 4. 用升级并恢复后的库重启完整 Runtime 验证三类病例全部兼容
  const upgraded = await createTestClinMeshRuntime({ ...runtimeOptions, databasePath: restoredPath, migrationMode: 'verify' })
  context.onTestFinished(() => upgraded.close())

  const frozenSummary = previsitSummarySchema.parse(await (await upgraded.app.request(
    `/api/his/v1/doctor/cases/${frozenCase.caseId}/previsit`,
    { headers: { cookie: frozenCase.doctorCookie } },
  )).json())
  expect(frozenSummary.handoff).toMatchObject({
    organized: true,
    speakingFor: 'mother',
    chiefComplaint: '母亲昨天头晕',
    summary: '母亲昨天开始头晕。',
    visitFacts: { version: 1, facts: [{ factId: v1.facts[0]!.factId, status: 'present' }] },
  })
  expect(frozenSummary.handoff).not.toHaveProperty('proxy')
  const frozenTasks = upgraded.moduleHost.ports.resolve(PREVISIT_TASK_PORT)
  expect(frozenTasks.handoff(actor, frozenScope)?.visitFacts.version).toBe(1)

  const legacySummary = previsitSummarySchema.parse(await (await upgraded.app.request(
    `/api/his/v1/doctor/cases/${legacySessionCase.caseId}/previsit`,
    { headers: { cookie: legacySessionCase.doctorCookie } },
  )).json())
  expect(legacySummary.handoff).toBeUndefined()
  expect(legacySummary.sessions).toHaveLength(1)
  expect(legacySummary.sessions[0]?.summary).toContain('老病例主诉')

  // 未提交任务可继续收消息、提交和交接后补充
  const openPage = await openPatientPage(upgraded.app, openCase.registrarCookie, openCase.registration.registrationId)
  const sentOpen = await openPage.request({ action: 'message', revision: 0, text: '升级后继续填写' })
  expect(sentOpen.status, await sentOpen.clone().text()).toBe(200)
  expect((await openPage.request({ action: 'submit', revision: 1 })).status).toBe(200)
  const supp = await openPage.request(
    { action: 'supplement', text: '升级后补充' },
    '/task',
    { 'idempotency-key': `supp-0201-${randomUUID()}` },
  )
  expect(supp.status, await supp.clone().text()).toBe(200)
  expect(previsitTaskViewSchema.parse(await supp.json()).supplements).toMatchObject([{ text: '升级后补充' }])
}, 60_000)
