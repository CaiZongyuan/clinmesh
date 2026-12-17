import { CLINICAL_EVIDENCE_PORT, VISIT_FACTS_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { documentReceiptSchema, intakeViewSchema } from '@clinmesh/contracts/patient-channel'
import { previsitSummarySchema } from '@clinmesh/contracts/previsit-summary'
import { rememberCookiePractitionerRole } from './fixtures/request-role.ts'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { expect, it, type TestContext } from 'vitest'
import { createClinMeshRuntime, type ClinMeshSliceRuntime } from '../src/runtime.ts'
import { getPresetDefaultEnabledModuleIds } from '../src/kernel/index.ts'
import { PREVISIT_TASK_PORT } from '../src/modules/previsit/ports.ts'
import { commandHeaders, createTriagedCase } from './fixtures/outpatient-workflow-http-helpers.ts'
import { FAST_TEST_PASSWORD_HASHER, createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const origin = 'http://localhost'
const password = 'Synthetic-Previsit-1044!'
const headers = { origin, 'content-type': 'application/json' }
function options(context: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'previsit-task-'))
  context.onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return {
    databasePath: join(root, 'task.db'), migrationMode: 'apply' as const, demoPassword: password,
    authBaseUrl: origin, trustedOrigins: [origin], authSecret: 'synthetic-previsit-task-auth-secret-1044',
    cursorSecret: 'synthetic-previsit-task-cursor-secret-1044', passwordHasher: FAST_TEST_PASSWORD_HASHER,
    dataGovernance: { runtimeDataDir: root, syncOnBoot: false }, skipStartupExamVerification: true,
  }
}

async function openPage(app: ClinMeshSliceRuntime['app'], registrar: string, scopeId: string) {
  const issue = await app.request('/api/his/v1/identity/patient-channel/entries', {
    method: 'POST', headers: commandHeaders(registrar),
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
  const request = (body?: unknown, suffix = '/task') => app.request('/api/patient-channel/previsit' + suffix, {
    headers: page, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  })
  return { sessionId, request, page }
}

it('PF-08 不装配门诊与助手也可创建任务、填写和交出，挂号卡仅由创建方提供', async context => {
  const preset = 'previsit-only'
  const runtime = await createClinMeshRuntime({
    ...options(context), assembly: { preset, enabledModules: getPresetDefaultEnabledModuleIds({ preset }).filter(id => id !== 'agent-runtime') },
  })
  context.onTestFinished(() => runtime.close())
  expect(runtime.bootedModules).not.toContain('outpatient')
  expect(runtime.bootedModules).not.toContain('agent-runtime')
  const { app } = runtime
  const login = await app.request('/api/auth/sign-in/email', {
    method: 'POST', headers, body: JSON.stringify({ email: 'registrar@demo.clinmesh.local', password }),
  })
  const registrar = login.headers.get('set-cookie')!.split(';').shift()!
  await rememberCookiePractitionerRole(runtime, registrar)
  const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: registrar }))
  const patientId = randomUUID()
  runtime.fhir.create(actor, { resourceType: 'Patient', id: patientId, active: true, name: [{ text: '合成患者' }] })
  const tasks = runtime.resolvePort(PREVISIT_TASK_PORT)
  const visitDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date(runtime.businessClock.now(actor)))
  expect(runtime.activeProfile.preset).toBe(preset)
  expect(runtime.fhir.forModule("identity").tryRead(actor, "Patient", patientId)?.id).toBe(patientId)
  const registration = { hospital: '合成医院', department: '普通内科', visitDate }
  for (const card of [undefined, registration]) {
    const scope = { visitId: randomUUID(), patientId }
    tasks.create(actor, { ...scope, visitDate, registration: card })
    const { request, sessionId } = await openPage(app, registrar, scope.visitId)
    const initial = await (await request()).json()
    expect(initial).toEqual({ revision: 0, messages: [], ...(card && { registration: card }) })
    const text = '想问一下上次的结果'
    const sent = await request({ action: 'message', revision: 0, text })
    expect(sent.status, await sent.clone().text()).toBe(200)
    expect(await sent.json()).toMatchObject({ revision: 1, messages: [{ text }] })
    const submitted = await request({ action: 'submit', revision: 1 })
    expect(submitted.status, await submitted.clone().text()).toBe(200)
    const receipt = { method: 'patient', reviewed: true, handedAt: expect.any(String), version: 1 }
    expect(await submitted.json()).toMatchObject({ receipt })
    expect(tasks.handoff(actor, scope)).toMatchObject({
      ...receipt, visitFacts: { version: 0, facts: [], clues: [] },
      messages: [{ text, sessionId, turn: 1, at: expect.any(String) }],
    })
  }
})

async function consultation(context: TestContext) {
  const runtime = await createTestClinMeshRuntime(options(context))
  context.onTestFinished(() => runtime.close())
  const { app } = runtime
  const visit = await createTriagedCase(runtime, password)
  const { registrationId, encounterId } = visit.registration
  const { request, sessionId, page } = await openPage(app, visit.registrarCookie, registrationId)
  const write = (body: unknown) => request(body, '')
  const view = intakeViewSchema.parse(await (await write({ action: 'start', revision: 0, respondent: 'self', conversation: true })).json())
  if (view.status !== 'active') throw new Error('会话未开始')
  const text = '我最近头晕，想问能不能运动'
  const first = await write({ action: 'answer', revision: view.revision, cardId: view.card.id, version: view.card.version, value: text })
  expect(first.status, await first.clone().text()).toBe(200)
  const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: visit.registrarCookie }))
  const scope = { visitId: registrationId, patientId: visit.patient.id }
  const facts = runtime.moduleHost.ports.resolve(VISIT_FACTS_PORT)
  const source = { kind: 'patient' as const, sessionId, turn: 1, quote: text }
  const base = { subject: 'self' as const, time: null, sources: [source], q: {} }
  const snapshot = runtime.database.driver.transaction(() => facts.writeInCurrentTransaction(actor, scope, {
    expectedVersion: 0, changes: [
      { ...base, concept: 'symptom.dizziness', status: 'present' },
      { ...base, concept: 'symptom.syncope', status: 'not-asked' },
    ],
  }, () => text))()
  const start = async () => {
    const result = await app.request(`/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, {
      method: 'POST', headers: commandHeaders(visit.doctorCookie),
      body: JSON.stringify({ input: {}, expectedVersions: {
        [`Encounter/${encounterId}`]: '2', [`Task/${visit.triage.doctorTaskId}`]: '1',
      } }),
    })
    expect(result.status, await result.clone().text()).toBe(200)
  }
  const read = async () => {
    const response = await app.request(`/api/his/v1/doctor/cases/${visit.caseId}/previsit`, { headers: { cookie: visit.doctorCookie } })
    expect(response.status, await response.clone().text()).toBe(200)
    return previsitSummarySchema.parse(await response.json()).handoff
  }
  return { runtime, start, read, request, page, write, sessionId, text, snapshot, actor, scope, facts, first }
}

it('PF-01 一轮后交给医生，接诊即见同版事实、原话、未问项和有出处的交接提示', async context => {
  const { runtime, actor, scope, write, start, read, text, sessionId, snapshot } = await consultation(context)
  const tasks = runtime.moduleHost.ports.resolve(PREVISIT_TASK_PORT)
  tasks.organize(actor, scope, {
    questions: ['能不能运动'], priority: { sessionId, turn: 1 }, departmentMismatch: '请核对挂号科室',
  })
  const submitted = await write({ action: 'submit', revision: 2 })
  expect(submitted.status, await submitted.clone().text()).toBe(200)
  const frozen = tasks.handoff(actor, scope)
  expect(frozen).toEqual({
    version: 1, method: 'patient', reviewed: true, handedAt: expect.any(String),
    visitFacts: snapshot, unasked: [snapshot.facts.find(item => item.status === 'not-asked')!.factId],
    questions: ['能不能运动'], priority: { at: expect.any(String), quote: text }, departmentMismatch: '请核对挂号科室',
    messages: [{ sessionId, turn: 1, text, at: expect.any(String) }],
  })
  expect(frozen?.priority?.at).toBe(frozen?.messages.find(item => item.turn === 1)?.at)
  await start()
  expect(await read()).toEqual(frozen)
})

async function upload({ runtime, scope, page }: Awaited<ReturnType<typeof consultation>>) {
  runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT).attachPatientMaterialReader?.(input =>
    input.registrationId === scope.visitId ? { title: '合成报告', finding: '合成资料', institution: '合成医院', date: '2026-08-19', page: 1 } : undefined)
  const result = await runtime.app.request('/api/patient-channel/documents/material', {
    method: 'POST', headers: { ...page, 'idempotency-key': randomUUID() },
  })
  expect(result.status, await result.clone().text()).toBe(200)
  expect(documentReceiptSchema.parse(await result.json()).version).toBe(1)
}

it('PF-02 PF-12 未提交即接诊，交出当前整理结果并注明患者未核对，同页可读回执、拒绝问答、允许补传', async context => {
  const visit = await consultation(context)
  const { start, read, write, request, snapshot, text, first } = visit
  const pending = intakeViewSchema.parse(await first.json())
  if (pending.status !== 'active') throw new Error('缺少下一轮')
  await start()
  const handoff = await read()
  expect(handoff).toMatchObject({
    method: 'reception', reviewed: false, handedAt: expect.any(String), version: 1,
    visitFacts: snapshot, messages: [{ text }],
  })
  expect(await (await request()).json()).toMatchObject({
    receipt: { method: 'reception', reviewed: false, handedAt: handoff?.handedAt }, messages: [{ text }],
  })
  expect((await write({ action: 'answer', revision: 2, cardId: pending.card.id, version: pending.card.version, value: '还想说一句' })).status).toBe(403)
  expect((await write({ action: 'submit', revision: 2 })).status).toBe(403)
  await upload(visit)
  expect(await read()).toEqual(handoff)
})

it('PF-09 提交后拒绝新消息和核对更正，补传与后续事实更新均不改变交接版本', async context => {
  const visit = await consultation(context)
  const { start, read, write, request, runtime, scope, actor, facts, first } = visit
  const pending = intakeViewSchema.parse(await first.json())
  if (pending.status !== 'active') throw new Error('缺少下一轮')
  expect((await write({ action: 'submit', revision: 2 })).status).toBe(200)
  const tasks = runtime.moduleHost.ports.resolve(PREVISIT_TASK_PORT)
  const original = tasks.handoff(actor, scope)
  expect(original?.visitFacts.version).toBe(1)
  expect((await write({ action: 'answer', cardId: pending.card.id, version: pending.card.version, revision: 3, value: '补充' })).status).toBe(409)
  expect((await write({ action: 'correct', revision: 3, correction: '更正' })).status).toBe(409)
  expect(await (await request()).json()).toMatchObject({ receipt: {
    method: 'patient', reviewed: true, version: 1, handedAt: original?.handedAt,
  } })
  expect(() => tasks.organize(actor, scope, { questions: ['新问题'] })).toThrow()
  await upload(visit)
  const newer = runtime.database.driver.transaction(() => facts.writeInCurrentTransaction(actor, scope, {
    expectedVersion: 1, changes: [], clues: [],
  }, () => undefined))()
  expect(newer.version).toBe(2)
  await start()
  expect(await read()).toEqual(original)
})
