import { historyEvent } from './fixtures/previsit-turn.ts'
import { previsitTaskViewSchema } from '@clinmesh/contracts/previsit-task'
import jpeg from 'jpeg-js'
import { ChatCompletionsError, OpenAIChatCompletionsClient, type JsonChatCompletionInput } from '../src/infrastructure/ai/openai-chat-completions.ts'
import { visitFactVocabulary } from '@clinmesh/contracts/visit-facts'
import { CLINICAL_EVIDENCE_PORT, VISIT_FACTS_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { externalDocumentsSchema } from '@clinmesh/contracts/external-documents'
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
import { AuditQuery, getPresetDefaultEnabledModuleIds } from '../src/kernel/index.ts'
import { PREVISIT_TASK_PORT, openingReply } from '../src/modules/previsit/ports.ts'
import { pharmacyQueueSchema, registrationCatalogSchema, registrationResponseSchema } from '@clinmesh/contracts/his'
import { commandHeaders, createPaidMedicationCase, createRegisteredCase, createTriagedCase } from './fixtures/outpatient-workflow-http-helpers.ts'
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
    expect(initial).toEqual({ organized: false, revision: 0, messages: [], opening: { reply: openingReply(), guides: [], card: null }, turns: [], visitFacts: { version: 0, facts: [], clues: [] }, ...(card && { registration: card }) })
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
  const readSummary = async () => {
    const response = await app.request(`/api/his/v1/doctor/cases/${visit.caseId}/previsit`, { headers: { cookie: visit.doctorCookie } })
    expect(response.status, await response.clone().text()).toBe(200)
    return previsitSummarySchema.parse(await response.json())
  }
  const read = async () => (await readSummary()).handoff
  return { runtime, start, read, readSummary, request, page, write, sessionId, text, snapshot, actor, scope, facts, first }
}

it('交出后关联资料补传与过期只改变实时关联状态，医生读取同一版完整交接', async context => {
  const visit = await consultation(context)
  const { runtime, start, readSummary, write, sessionId, text, actor, scope, facts, snapshot } = visit
  const clueId = randomUUID()
  const frozen = runtime.database.driver.transaction(() => facts.writeInCurrentTransaction(actor, scope, {
    expectedVersion: snapshot.version, changes: [],
    clues: [{ clueId, title: '体检报告', status: 'not-uploaded', source: { kind: 'patient', sessionId, turn: 1, quote: text } }],
  }, () => text))()
  expect((await write({ action: 'submit', revision: 2 })).status).toBe(200)
  await start()
  const before = await readSummary()
  expect(before.handoff?.visitFacts).toEqual(frozen)
  expect(before.liveLinkedClueIds).toEqual([])
  await upload(visit, clueId)
  const linked = await readSummary()
  expect(linked.handoff).toEqual(before.handoff)
  expect(linked.liveLinkedClueIds).toEqual([clueId])
  runtime.database.driver.prepare('UPDATE patient_document SET expires_at=? WHERE registration_id=?').run(Date.now() - 1, scope.visitId)
  const expired = await readSummary()
  expect(expired.handoff).toEqual(before.handoff)
  expect(expired.liveLinkedClueIds).toEqual([])
})

it('PF-01 一轮后交给医生，接诊即见同版事实、原话、未问项和有出处的交接提示', async context => {
  const { runtime, actor, scope, write, request, start, read, text, sessionId, snapshot } = await consultation(context)
  const tasks = runtime.moduleHost.ports.resolve(PREVISIT_TASK_PORT)
  expect(previsitTaskViewSchema.parse(await (await request()).json()).organized).toBe(false)
  tasks.organize(actor, scope, {
    questions: ['能不能运动'], priority: { sessionId, turn: 1 }, departmentMismatch: '请核对挂号科室',
  })
  const submitted = await write({ action: 'submit', revision: 2 })
  expect(submitted.status, await submitted.clone().text()).toBe(200)
  expect(previsitTaskViewSchema.parse(await (await request()).json())).toMatchObject({ organized: true, turns: [{ mode: 'raw' }] })
  const frozen = tasks.handoff(actor, scope)
  expect(frozen).toEqual({
    version: 1, method: 'patient', reviewed: true, handedAt: expect.any(String), organized: true,
    visitFacts: snapshot, unasked: [snapshot.facts.find(item => item.status === 'not-asked')!.factId],
    questions: ['能不能运动'], priority: { at: expect.any(String), quote: text }, departmentMismatch: '请核对挂号科室',
    messages: [{ sessionId, turn: 1, text, at: expect.any(String) }],
  })
  expect(frozen?.priority?.at).toBe(frozen?.messages.find(item => item.turn === 1)?.at)
  await start()
  expect(await read()).toEqual(frozen)
})

async function upload({ runtime, scope, page }: Awaited<ReturnType<typeof consultation>>, clueId?: string) {
  runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT).attachPatientMaterialReader?.(input =>
    input.registrationId === scope.visitId ? { title: '合成报告', finding: '合成资料', institution: '合成医院', date: '2026-08-19', page: 1 } : undefined)
  const result = await runtime.app.request('/api/patient-channel/documents/material', {
    method: 'POST', headers: { ...page, 'idempotency-key': randomUUID(), ...(clueId && { 'x-previsit-clue': clueId }) },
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

it('全院装配经 HTTP 写入原话、就诊事实与交接整理并在接诊后原样读回，含降级校验与外院报告标题', async context => {
  const outputs = [{}, {}, { ...controlled, summary: '自述近 2 周快走胸闷。' }]
  const { runtime, visit, request, sessionId, page } = await controlledVisit(context, () => outputs.shift())
  const { app } = runtime
  const { registrationId, encounterId } = visit.registration
  const msg1 = '最近两个星期快走胸闷，我妈以前心梗过。'
  const msg2 = '说错了，是我爸心梗过。我想知道是不是心脏的问题？'
  expect((await request({ action: 'message', revision: 0, text: msg1 })).status).toBe(200)
  expect((await request({ action: 'message', revision: 1, text: msg2 })).status).toBe(200)

  const organize = (input: unknown, cookie = visit.doctorCookie) => app.request(
    `/api/previsit/tasks/${registrationId}/organize`,
    { method: 'POST', headers: commandHeaders(cookie), body: JSON.stringify({ input }) },
  )

  // 伪造原话被 G2 出处校验拒绝
  const forged = await organize({
    facts: {
      expectedVersion: 0,
      changes: [{
        subject: 'self', concept: 'symptom.chest-discomfort', status: 'present', q: {}, time: null,
        sources: [{ kind: 'patient', sessionId, turn: 1, quote: '根本没说过的话' }],
      }],
    },
  })
  expect(forged.status).toBe(400)
  expect(await forged.json()).toMatchObject({ error: { code: 'INVALID_SOURCE' } })

  // 首次写入事实（含初版亲属心梗）
  const firstOrg = await organize({
    facts: {
      expectedVersion: 0,
      changes: [
        {
          subject: 'self', concept: 'symptom.chest-discomfort', status: 'present',
          q: { trigger: 'exertion', onset: { min: 2, max: 2, unit: 'week' } }, time: null,
          sources: [{ kind: 'patient', sessionId, turn: 1, quote: '最近两个星期快走胸闷' }],
        },
        {
          subject: 'mother', concept: 'history.myocardial-infarction', status: 'present', q: {}, time: null,
          sources: [{ kind: 'patient', sessionId, turn: 1, quote: '我妈以前心梗过' }],
        },
      ],
    },
  })
  expect(firstOrg.status, await firstOrg.clone().text()).toBe(200)
  const firstData = (await firstOrg.json()) as { data: { factsVersion: number; revision: number; factIds: string[] } }
  expect(firstData.data.factsVersion).toBe(1)
  const motherFactId = firstData.data.factIds[1]!

  // 存在事实时拒绝标记 degraded
  const badDegraded = await organize({ organization: { questions: [], degraded: true } })
  expect(badDegraded.status).toBe(409)

  // 更正亲属主体并登记已知代述人与患者想问
  const secondOrg = await organize({
    facts: {
      expectedVersion: 1,
      changes: [{
        factId: motherFactId, subject: 'father', concept: 'history.myocardial-infarction', status: 'present', q: {}, time: null,
        sources: [
          { kind: 'patient', sessionId, turn: 1, quote: '我妈以前心梗过' },
          { kind: 'patient', sessionId, turn: 2, quote: '说错了，是我爸心梗过' },
        ],
      }],
    },
    organization: {
      proxy: '家属',
      questions: ['是不是心脏的问题？'],
    },
  })
  expect(secondOrg.status, await secondOrg.clone().text()).toBe(200)
  const secondData = (await secondOrg.json()) as { data: { revision: number; factsVersion: number } }
  expect(secondData.data.factsVersion).toBe(2)

  const msg3 = '再确认一下，胸闷是近两周开始的。'
  const final = await request({ action: 'message', revision: secondData.data.revision, text: msg3 })
  expect(final.status, await final.clone().text()).toBe(200)
  const organized = previsitTaskViewSchema.parse(await final.json())
  expect(organized.turns.at(-1)).toMatchObject({ mode: 'model', summary: '自述近 2 周快走胸闷。' })

  // 上传外院文字报告（含 title）
  runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT).attachPatientMaterialReader?.(input =>
    input.registrationId === registrationId
      ? { title: '外院冠脉 CTA 文字报告', finding: '未见明显狭窄', institution: '明州市中心医院', date: '2026-12-13', page: 1 }
      : undefined)
  const uploaded = await app.request('/api/patient-channel/documents/material', {
    method: 'POST', headers: { ...page, 'idempotency-key': randomUUID() },
  })
  expect(uploaded.status, await uploaded.clone().text()).toBe(200)

  // 患者提交后锁定，再调用 organize 返回 409
  const submitted = await request({ action: 'submit', revision: organized.revision })
  expect(submitted.status, await submitted.clone().text()).toBe(200)
  expect((await organize({ organization: { questions: ['追加问题'] } })).status).toBe(409)

  // 医生接诊并读回交接包与外院资料标题
  const started = await app.request(`/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, {
    method: 'POST', headers: commandHeaders(visit.doctorCookie),
    body: JSON.stringify({ input: {}, expectedVersions: {
      [`Encounter/${encounterId}`]: '2', [`Task/${visit.triage.doctorTaskId}`]: '1',
    } }),
  })
  expect(started.status, await started.clone().text()).toBe(200)

  const previsitRes = await app.request(`/api/his/v1/doctor/cases/${visit.caseId}/previsit`, {
    headers: { cookie: visit.doctorCookie },
  })
  expect(previsitRes.status).toBe(200)
  const { handoff } = previsitSummarySchema.parse(await previsitRes.json())
  expect(handoff).toMatchObject({
    method: 'patient',
    reviewed: true,
    summary: '自述近 2 周快走胸闷。',
    proxy: '家属',
    questions: ['是不是心脏的问题？'],
    messages: [{ turn: 1, text: msg1 }, { turn: 2, text: msg2 }, { turn: 3, text: msg3 }],
    visitFacts: { version: 2 },
  })
  const corrected = handoff?.visitFacts.facts.find(item => item.factId === motherFactId)
  expect(corrected?.subject).toBe('father')
  expect(corrected?.revisions).toHaveLength(1)

  const docsRes = await app.request(`/api/his/v1/doctor/cases/${visit.caseId}/external-documents`, {
    headers: { cookie: visit.doctorCookie },
  })
  expect(docsRes.status).toBe(200)
  const docs = externalDocumentsSchema.parse(await docsRes.json())
  expect(docs.documents[0]).toMatchObject({
    title: '外院冠脉 CTA 文字报告',
    institution: '明州市中心医院',
    date: '2026-12-13',
  })
})

it('PF-10 SYS-05 未配置模型时两轮均只留原话，无引导或卡片，医生收到未经智能整理的交接包', async context => {
  const runtime = await createTestClinMeshRuntime(options(context))
  context.onTestFinished(() => runtime.close())
  const { app } = runtime
  const visit = await createTriagedCase(runtime, password)
  const { registrationId, encounterId } = visit.registration
  const { request } = await openPage(app, visit.registrarCookie, registrationId)
  const write = async (body: unknown) => intakeViewSchema.parse(await (await request(body, '')).json())
  let view = await write({ action: 'start', revision: 0, respondent: 'self', conversation: true })
  const texts = ['我这会儿胸口特别疼', '我还有糖尿病']
  for (const value of texts) {
    if (view.status !== 'active') throw new Error('降级不应中断对话')
    view = await write({ action: 'answer', revision: view.revision, cardId: view.card.id, version: view.card.version, value })
    expect(view).toMatchObject({ status: 'active', card: { question: '还有什么想补充给医生的？', options: [] } })
    expect(view).not.toHaveProperty('openuiProgram')
  }
  const task = await (await request()).json()
  const empty = { version: 0, facts: [], clues: [] }
  const raw = { mode: 'raw', guides: [], card: null, changes: [], needsOnsite: false }
  expect(task).toMatchObject({ messages: texts.map(text => ({ text })), turns: [raw, raw], visitFacts: empty })
  expect(await write({ action: 'submit', revision: 3 })).toEqual({ status: 'submitted', urgent: false })
  const start = await app.request(`/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, {
    method: 'POST', headers: commandHeaders(visit.doctorCookie),
    body: JSON.stringify({ input: {}, expectedVersions: {
      [`Encounter/${encounterId}`]: '2', [`Task/${visit.triage.doctorTaskId}`]: '1',
    } }),
  })
  expect(start.status).toBe(200)
  const read = await app.request(`/api/his/v1/doctor/cases/${visit.caseId}/previsit`, { headers: { cookie: visit.doctorCookie } })
  expect(previsitSummarySchema.parse(await read.json())).toMatchObject({
    sessions: [{ flags: [], summary: texts.join('\n'), unresolved: [] }],
    handoff: { organized: false, visitFacts: empty, messages: texts.map(text => ({ text })), questions: [] },
  })
})

const controlled = {
  reply: '这次是从什么时候开始的？', gap: 'symptom.dizziness.onset', guides: ['记不清了'], card: null,
  intents: ['intent.new-symptom'], closure: null, needsOnsite: false, changes: [],
}
async function controlledRuntime(context: TestContext, generate: ((payload: unknown) => unknown) | OpenAIChatCompletionsClient) {
  const config = options(context)
  const calls: JsonChatCompletionInput[] = []
  const open = () => createTestClinMeshRuntime({
    ...config, consultationModel: 'controlled-intake',
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        calls.push(input)
        if (input.schemaName === 'background_draft') return {
          model: input.model, content: JSON.stringify({ summaryZh: '已核对就诊事实', proposals: [] }),
        }
        if (input.schemaName === 'doctor_recommendations') return {
          model: input.model, content: JSON.stringify({
            judgment: '现有资料待核对', questions: [], missing: [], candidateIds: [], citedGuidelineIds: [], keyEvidenceIds: [],
          }),
        }
        if (generate instanceof OpenAIChatCompletionsClient) return generate.completeJson(input)
        const output = await generate(input.userPayload)
        return { model: input.model, content: JSON.stringify(output) }
      },
    },
  })
  let runtime = await open()
  context.onTestFinished(() => runtime.close())
  return { runtime, calls, restart: async () => { await runtime.close(); runtime = await open(); return runtime } }
}

async function controlledVisit(context: TestContext, generate: Parameters<typeof controlledRuntime>[1]) {
  const { runtime, calls, restart } = await controlledRuntime(context, generate)
  const visit = await createTriagedCase(runtime, password)
  const { page, sessionId, request } = await openPage(runtime.app, visit.registrarCookie, visit.registration.registrationId)
  return { runtime, visit, page, sessionId, request, calls, restart }
}

async function controlledPage(context: TestContext, generate: ((payload: unknown) => unknown) | OpenAIChatCompletionsClient) {
  const setup = await controlledVisit(context, generate)
  const { calls, page, sessionId, visit } = setup
  let runtime = setup.runtime
  const request = async (body?: unknown) => {
    const response = await runtime.app.request('/api/patient-channel/previsit' + (body ? '' : '/task'), {
      headers: page, ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
    })
    expect(response.status, await response.clone().text()).toBe(200)
    return response.json()
  }
  let view = intakeViewSchema.parse(await request({ action: 'start', respondent: 'self', revision: 0, conversation: true }))
  const answer = async (value: string) => {
    if (view.status !== 'active') throw new Error('未进入对话')
    view = intakeViewSchema.parse(await request({ action: 'answer', cardId: view.card.id, version: view.card.version, revision: view.revision, value }))
    return view
  }
  return {
    answer, calls, sessionId, request, visit, runtime, page, visitRequest: (url: string, init: RequestInit) => runtime.app.request(url, init),
    restart: async () => { runtime = await setup.restart() },
  }
}

it('连接中断仅补一次，外部取消不补发，重启后原话与成功结果各一轮', async context => {
  let count = 0
  const { answer, calls, request, restart } = await controlledPage(context, () => {
    count++
    if (count === 1) throw new ChatCompletionsError('AI_REQUEST_FAILED', '连接中断', {
      cause: new TypeError('请求失败', { cause: Object.assign(new Error(), { code: 'ECONNRESET' }) }),
    })
    if (count === 3) throw new ChatCompletionsError('AI_TIMEOUT', '主动取消', { cancelled: true })
    return controlled
  })
  await answer('头晕')
  await answer('刚开始')
  expect(calls).toHaveLength(3)
  expect(calls[1]?.usageContext).toEqual(calls[0]?.usageContext)
  await restart()
  expect(await request()).toMatchObject({
    turns: [{ mode: 'model' }, { mode: 'raw' }], messages: [{ text: '头晕' }, { text: '刚开始' }],
  })
})

it('按事件独立记录发作史与当下否认，未涉及不写，按可见下标只更正目标时段', async context => {
  const event = { concept: 'symptom.chest-discomfort', subject: 'self', conceptName: null }
  const history = { status: 'present', quote: 1, time: '昨夜', q: { character: '压迫感' }, factId: null }
  const now = { basis: '患者明确描述说话时刻的状态', status: 'absent', quote: 2, time: '此刻', q: {}, factId: null }
  const outputs = [
    [{ ...event, history, now }, { ...event, concept: 'symptom.dizziness', history: null, now: null }],
    [{ ...event, history: null, now: { ...now, factId: 1, status: 'present', quote: 0 } }],
    [{ ...event, history: { ...history, factId: 0, quote: 0 }, now: { ...now, factId: 9, quote: 0 } },
      { ...event, history: null, now: { ...now, basis: '根据提问推测', quote: 0 } },
      { ...event, history: { ...history, factId: 1, quote: 0 }, now: { ...now, factId: 0, quote: 0 } }],
  ]
  const { calls, answer, request } = await controlledPage(context, () => ({ ...controlled, changes: outputs.shift() }))
  await answer('昨夜胸前像压了块石头。此刻没事了。')
  const first = previsitTaskViewSchema.parse(await request())
  expect(first.turns[0]!.changes).toEqual(first.visitFacts.facts)
  expect(first.visitFacts.facts).toMatchObject([
    { concept: event.concept, status: 'present', q: { character: 'pressure' }, sources: [{ quote: '昨夜胸前像压了块石头。' }] },
    { concept: event.concept + '.now', status: 'absent', sources: [{ quote: '此刻没事了。' }] },
  ])
  const correction = '口误，此刻还有些不舒服。'
  await answer(correction)
  expect(calls[1]!.userPayload).toMatchObject({ visitFacts: { facts: first.visitFacts.facts.map((fact, index) => ({ ...fact, index })) } })
  const second = previsitTaskViewSchema.parse(await request())
  expect(second.visitFacts.facts[0]).toEqual(first.visitFacts.facts[0])
  expect(second.turns[1]!.changes).toEqual([second.visitFacts.facts[1]])
  expect(second.visitFacts.facts[1]).toMatchObject({
    factId: first.visitFacts.facts[1]!.factId, status: 'present', sources: [{ turn: 1 }, { turn: 2, quote: correction }],
  })
  await answer('还是昨夜的事。')
  expect(previsitTaskViewSchema.parse(await request()).visitFacts).toEqual(second.visitFacts)
  expect(calls.at(-1)!.systemPrompt).toContain('history 与 now 各用自己的下标')
  expect(calls).toHaveLength(3)
})

it.for([
  { name: '首轮多诱因和性质', steps: [
    { text: '多在快走时胸闷伴痛，生气或受凉也会。', q: {
      trigger: '日常活动或体力负荷', additionalTriggers: ['情绪变化', { other: '受凉' }],
      character: '发闷或发紧', additionalCharacters: ['疼痛'],
    } },
  ], expected: { trigger: 'exertion', additionalTriggers: ['emotion', '受凉'], character: 'tightness', additionalCharacters: ['pain'] } },
  { name: '补充第二诱因保留主项', steps: [
    { text: '快走会胸闷。', q: { trigger: '日常活动或体力负荷' } },
    { text: '生气也会。', q: { trigger: null, additionalTriggers: ['情绪变化'] } },
  ], expected: { trigger: 'exertion', additionalTriggers: ['emotion'] } },
  { name: '更正主诱因保留补充项', steps: [
    { text: '快走时胸闷，受凉也会。', q: { trigger: '日常活动或体力负荷', additionalTriggers: [{ other: '受凉' }] } },
    { text: '说错了，主要是生气，不是快走。', q: { trigger: '情绪变化', additionalTriggers: null } },
  ], expected: { trigger: 'emotion', additionalTriggers: ['受凉'] } },
])('多诱因 $name', async ({ steps, expected }, context) => {
  let index = 0
  const { answer, request, sessionId } = await controlledPage(context, () => ({
    ...controlled, changes: [historyEvent('symptom.chest-discomfort', { factId: index ? 0 : null, q: steps[index]!.q })],
  }))
  for (const step of steps) {
    await answer(step.text)
    index++
  }
  const { visitFacts } = previsitTaskViewSchema.parse(await request())
  expect(visitFacts.facts).toHaveLength(1)
  expect(visitFacts.facts[0]!.q).toEqual(expected)
  expect(visitFacts.facts[0]!.sources).toEqual(steps.map(({ text }, i) => ({ kind: 'patient', sessionId, turn: i + 1, quote: text })))
})

it.for([
  { name: '部位说不清时保留已确认事实', text: '我只能用手指给你看。', status: 'present' },
  { name: '明确更正时允许翻转存在性', text: '刚才说错了，其他地方没有不舒服。', status: 'absent' },
] as const)('部位追问后，$name', async ({ text, status }, context) => {
  const concept = 'symptom.radiation'
  const first = '胸痛时还有别的地方也疼。'
  const outputs = [
    { ...controlled, reply: '还有哪里疼？', gap: concept + '.location', changes: [historyEvent(concept)] },
    { ...controlled, changes: [historyEvent(concept, { factId: 0, status, q: { location: null } })] },
  ]
  const { answer, request, calls } = await controlledPage(context, () => outputs.shift())
  await answer(first)
  const original = previsitTaskViewSchema.parse(await request()).visitFacts.facts[0]!
  expect(original).toMatchObject({ concept, status: 'present', version: 1 })
  await answer(text)
  const prompt = calls.at(-1)!.systemPrompt
  expect(prompt).toContain('只将该限定记为不详或保留待问，沿用已确认的事实状态')
  expect(prompt).toContain('只有患者明确否认或更正事实本身，才能改变其存在性')
  const { visitFacts, turns } = previsitTaskViewSchema.parse(await request())
  expect(turns[0]!.gap).toBe(concept + '.location')
  if (status === 'present') {
    expect(visitFacts.facts).toEqual([original])
    expect(turns[1]!.changes).toEqual([])
  } else {
    expect(visitFacts.facts).toMatchObject([{
      factId: original.factId, concept, status, version: 2, sources: [{ quote: first }, { quote: text }],
    }])
    expect(turns[1]!.changes).toEqual(visitFacts.facts)
  }
})

it('存在性追问后的否认直接写入新事实', async context => {
  const concept = 'symptom.radiation'
  const outputs = [
    { ...controlled, reply: '还有其他地方同时疼吗？', gap: concept },
    { ...controlled, changes: [historyEvent(concept, { status: 'absent' })] },
  ]
  const { answer, request } = await controlledPage(context, () => outputs.shift())
  await answer('胸口疼。')
  const text = '其他地方都没疼。'
  await answer(text)
  const { visitFacts, turns } = previsitTaskViewSchema.parse(await request())
  expect(turns[0]!.gap).toBe(concept)
  expect(visitFacts.facts).toMatchObject([{ concept, status: 'absent', version: 1, sources: [{ turn: 2, quote: text }] }])
  expect(turns[1]!.changes).toEqual(visitFacts.facts)
})

it('范围否认误引主症状编号时独立入账，随后可单独更正范围事实', async context => {
  const concept = 'symptom.chest-discomfort'
  const scoped = concept + '.at-rest'
  const outputs = [
    historyEvent(concept, { q: { trigger: '日常活动或体力负荷' } }),
    historyEvent(scoped, { factId: 0, status: 'absent', q: { context: 'sitting' } }),
    historyEvent(scoped, { factId: 1, status: 'present' }),
  ]
  const { answer, request } = await controlledPage(context, () => ({ ...controlled, changes: [outputs.shift()] }))
  await answer('走快了胸闷。')
  const original = previsitTaskViewSchema.parse(await request()).visitFacts.facts[0]!
  expect(original).toMatchObject({ concept, status: 'present', q: { trigger: 'exertion' } })
  const denial = '坐着时没有。'
  await answer(denial)
  const second = previsitTaskViewSchema.parse(await request())
  expect(second.visitFacts.facts[0]).toEqual(original)
  const added = second.visitFacts.facts[1]!
  expect(added).toMatchObject({
    concept: scoped, status: 'absent', q: { context: 'sitting' }, sources: [{ turn: 2, quote: denial }], revisions: [],
  })
  expect(added.factId).not.toBe(original.factId)
  expect(second.turns[1]!.changes).toEqual([added])
  const correction = '说错了，坐着时也有过。'
  await answer(correction)
  const third = previsitTaskViewSchema.parse(await request())
  expect(third.visitFacts.facts[0]).toEqual(original)
  expect(third.visitFacts.facts[1]).toMatchObject({
    factId: added.factId, concept: scoped, status: 'present', q: { context: 'sitting' },
    sources: [{ turn: 2, quote: denial }, { turn: 3, quote: correction }],
    revisions: [{ previousVersion: 2, version: 3 }],
  })
})

it.for([
  { name: '局部否认保留体位', text: '我坐在椅子上时没有胸闷。', position: 'sitting' },
  { name: '整体否认不补体位', text: '静息时从来没有胸闷。', position: null },
] as const)('静息发作史的$name', async ({ text, position }, context) => {
  const concept = 'symptom.chest-discomfort.at-rest'
  const outputs = [
    { ...controlled, reply: '静息时也会胸闷吗？', gap: concept },
    { ...controlled, changes: [historyEvent(concept, { status: 'absent', q: { context: position } })] },
  ]
  const { answer, request, calls } = await controlledPage(context, () => outputs.shift())
  await answer('快走时胸闷。')
  await answer(text)
  const prompt = calls.at(-1)!.systemPrompt
  expect(prompt).toContain('情境或体位用 context')
  expect(prompt).toContain('不得将局部否认扩大为整体否认')
  const { visitFacts, turns } = previsitTaskViewSchema.parse(await request())
  expect(visitFacts.facts).toMatchObject([{ concept, status: 'absent', sources: [{ turn: 2, quote: text }] }])
  expect(visitFacts.facts[0]!.q).toStrictEqual(position ? { context: position } : {})
  expect(turns[1]!.changes).toEqual(visitFacts.facts)
})

it('修订按限定合并，区分未提、改值、不详与撤回，逐版保留对应原话', async context => {
  const event = { concept: 'symptom.chest-discomfort', subject: 'self', conceptName: null, now: null } as const
  const empty = Object.fromEntries(Object.keys(visitFactVocabulary.shape[event.concept].shape).map(key => [key, null]))
  const onset = { min: 4, max: 4, unit: 'week', approx: true }
  const episodeDuration = { min: 8, max: 8, unit: 'minute' }
  const frequency = { min: 2, max: 2, per: 'week' }
  const corrected = { min: 2, max: 2, unit: 'week' }
  const uncertain = { numeric: false }
  const steps = [
    { text: '胸口不舒服大约四周了，每次八分钟。', q: { onset, episodeDuration }, expected: { onset, episodeDuration } },
    { text: '每周两次。', q: { frequency }, expected: { onset, episodeDuration, frequency } },
    { text: '开始时间记错了，正好两周。', q: { onset: corrected }, expected: { onset: corrected, episodeDuration, frequency } },
    { text: '每次多久其实记不准了。', q: { episodeDuration: uncertain }, expected: { onset: corrected, episodeDuration: uncertain, frequency } },
    { text: '撤回刚才说的次数。', q: {}, clearQ: ['frequency'], expected: { onset: corrected, episodeDuration: uncertain } },
  ]
  let index = 0
  const { answer, request, sessionId, calls } = await controlledPage(context, () => {
    const step = steps[index]!
    return { ...controlled, changes: [{ ...event, history: {
      status: 'present', quote: 0, time: null, factId: index ? 0 : null,
      q: { ...empty, ...step.q }, clearQ: step.clearQ ?? [],
    } }] }
  })
  let factId: string | undefined
  for (const step of steps) {
    await answer(step.text)
    const { visitFacts, turns } = previsitTaskViewSchema.parse(await request())
    const version = ++index
    const sources = steps.slice(0, version).map(({ text }, i) => ({ kind: 'patient', sessionId, turn: i + 1, quote: text }))
    expect(visitFacts.facts).toHaveLength(1)
    const fact = visitFacts.facts[0]!
    factId ??= fact.factId
    expect(visitFacts.version).toBe(version)
    expect(fact).toMatchObject({ factId, version })
    expect(fact.q).toEqual(step.expected)
    expect(fact.sources).toEqual(sources)
    expect(fact.revisions).toEqual(sources.slice(1).map((source, i) => ({ previousVersion: i + 1, version: i + 2, source })))
    expect(turns.at(-1)!.changes).toEqual([fact])
  }
  expect(calls.at(-1)!.systemPrompt).toContain('clearQ')
})

it('重复提交未改变的事实不增加版本与出处，实际补充仍按原编号修订', async context => {
  const { answer, request, calls } = await controlledPage(context, payload => {
    const view = payload as { visitFacts: { facts: { factId: string }[] }; text: string }
    return {
      ...controlled, changes: [
        historyEvent('symptom.dizziness', {
          q: view.text === '晨起明显' ? { timing: 'morning' } : {},
          factId: view.visitFacts.facts.length ? 0 : null,
        }),
        historyEvent('symptom.syncope', { factId: 9 }),
      ],
    }
  })
  await answer('头晕')
  const { visitFacts } = await request()
  await answer('我想一想')
  expect((await request()).visitFacts).toEqual(visitFacts)
  expect(calls[1]!.userPayload).toMatchObject({ visitFacts: { facts: [{ index: 0, factId: visitFacts.facts[0].factId }] } })
  await answer('晨起明显')
  expect((await request()).visitFacts).toMatchObject({
    version: 2, facts: [{ factId: visitFacts.facts[0].factId, sources: [{ turn: 1 }, { turn: 3 }] }],
  })
})

it('各诱因枚举只按模型选择转码，保留其他诱因与原工具编码', async context => {
  const triggers = ['日常活动或体力负荷', '明确的体育项目或锻炼', '情绪变化', { other: 'cold' }, 'custom']
  const { answer, request, calls } = await controlledPage(context, () => ({
    ...controlled,
    changes: triggers.map(trigger => historyEvent('symptom.dizziness', { q: { trigger } })),
  }))
  await answer('我头晕')
  checkStrictSchema(calls[0]!.jsonSchema)
  const view = previsitTaskViewSchema.parse(await request())
  expect(view.visitFacts.facts.map(fact => fact.q.trigger)).toEqual(['exertion', 'exercise', 'emotion', 'cold', 'custom'])
})

it('活动示例按类别选编码，未覆盖的活动保留其他取值，出处仍是患者原话', async context => {
  const { answer, request, calls } = await controlledPage(context, () => ({
    ...controlled,
    changes: ['stairs', { other: 'swimming' }].map(example => historyEvent('symptom.exercise-intolerance', { q: { example } })),
  }))
  const text = '现在上楼和游泳都比去年吃力。'
  await answer(text)
  const view = previsitTaskViewSchema.parse(await request())
  expect(view.visitFacts.facts).toMatchObject([
    { q: { example: 'stairs' }, sources: [{ quote: text }] },
    { q: { example: 'swimming' }, sources: [{ quote: text }] },
  ])
  expect(calls[0]!.jsonSchema).toMatchObject({ properties: { changes: { items: { anyOf: expect.arrayContaining([
    expect.objectContaining({ properties: expect.objectContaining({
      concept: expect.objectContaining({ enum: ['symptom.exercise-intolerance'] }),
      history: expect.objectContaining({ anyOf: [expect.objectContaining({ properties: expect.objectContaining({
        q: expect.objectContaining({ properties: { example: expect.objectContaining({
        anyOf: [{ anyOf: [{ type: 'string', enum: ['stairs'] }, expect.objectContaining({ required: ['other'] })] }, { type: 'null' }],
        }) } }),
      }) }), { type: 'null' }] }),
    }) }),
  ]) } } } })
})

it('引文编号限于本轮连续原话，超出本轮、伪造原文和非整数都拒绝', async context => {
  const text = '我胸闷头晕。昨天开始的。'
  const { answer, calls, request } = await controlledPage(context, () => ({
    ...controlled,
    changes: [0, 1, 3, -1, 0.5, '改写原文'].map((quote, index) => {
      const event = historyEvent(index === 1 ? 'symptom.chest-discomfort' : 'symptom.dizziness')
      return { ...event, history: { ...event.history, quote } }
    }),
  }))
  await answer(text)
  expect(calls[0]!.userPayload).toMatchObject({ quotes: [text, '我胸闷头晕。', '昨天开始的。'] })
  expect((await request()).turns[0].changes).toMatchObject([
    { sources: [{ quote: text }] }, { sources: [{ quote: '我胸闷头晕。' }] },
  ])
})

function checkStrictSchema(node: unknown) {
  if (!node || typeof node !== 'object') return
  if ('properties' in node && node.properties && typeof node.properties === 'object') {
    expect(node).toMatchObject({ required: Object.keys(node.properties), additionalProperties: false })
  }
  if ('pattern' in node) expect(node.pattern).not.toContain('\\p{')
  for (const child of Object.values(node)) checkStrictSchema(child)
}

it('严格结构化输出与工具回退共用可空字段合同，保留业务空值和限定范围校验', async context => {
  const quote = '有两天了'
  const q = Object.fromEntries(Object.keys(visitFactVocabulary.shape['symptom.dizziness'].shape).map(key => [key, null]))
  const fact = historyEvent('symptom.dizziness', { q: { ...q, onset: { min: 2, max: 2, unit: 'day', approx: null } } })
  const result = {
    ...controlled, speakingFor: null, departmentMismatch: null, questions: [], summary: null, chiefComplaint: null, clues: [],
    changes: [fact, historyEvent(fact.concept, { q: { onset: { min: 2, max: 1, unit: 'day', approx: null } } }),
      { ...fact, conceptName: '词表内禁止自命名' }, historyEvent(fact.concept, { q: { unexpected: null } })],
  }
  const { calls, answer, request } = await controlledPage(context, () => result)
  expect(await answer(quote)).toMatchObject({ guidance: 'model' })
  expect(calls).toHaveLength(1)
  const input = calls[0]!
  expect(input).toMatchObject({ schemaName: 'previsit_intake', maxAttempts: 1 })
  checkStrictSchema(input.jsonSchema)
  expect(input.jsonSchema).toMatchObject({ properties: { collections: { type: 'array' } } })
  expect(Object.keys(input.jsonSchema.properties as object)[0]).toBe('changes')
  expect(input.jsonSchema).toMatchObject({ properties: {
    gap: { description: expect.stringContaining('仅开场、现场求助或收束时可空') },
    guides: { maxItems: 3, items: { maxLength: 16 } },
    departmentMismatch: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] },
    changes: { maxItems: 64, description: expect.stringContaining('既往发作与明确的当下状态各占一项') },
  } })
  type Slot = { anyOf: [{ properties: { q: { properties: Record<string, unknown> } } }, unknown] }
  const properties = input.jsonSchema.properties as { changes: { items: { anyOf: {
    properties: { concept: { enum?: string[] }, history: Slot, now: Slot }
  }[] } } }
  const variants = properties.changes.items.anyOf
  const keys = Object.keys(visitFactVocabulary.shape)
  expect(variants).toHaveLength(keys.filter(key => !key.endsWith('.now')).length + 1)
  const currentState = '仅当原话明确指向说话当下才记录 .now'
  expect(input.systemPrompt).toContain(currentState)
  for (const [concept, schema] of Object.entries(visitFactVocabulary.shape)) {
    const base = concept.endsWith('.now') ? concept.slice(0, -4) : concept
    const variant = variants.find(item => item.properties.concept.enum?.[0] === base)
    expect(variant).toMatchObject({ properties: {
      concept: { enum: [base] }, conceptName: { type: 'null' },
      now: { description: expect.stringContaining(currentState) },
    } })
    const slot = concept === base ? 'history' : 'now'
    expect(variant!.properties[slot]).toMatchObject({ anyOf: [{ properties: {
      q: { required: Object.keys(schema.shape) },
      clearQ: { type: 'array', maxItems: Object.keys(schema.shape).length,
        items: Object.keys(schema.shape).length ? { enum: Object.keys(schema.shape) } : { type: 'string' } },
      factId: { description: expect.stringContaining('新增必须为 null') },
      quote: { type: 'integer', description: expect.stringContaining('多个分句共同支持时选 0') },
      status: { enum: concept.startsWith('med.') ? ['目前在用', '已停用或明确未用', '不详', '未问'] : ['present', 'absent', 'unknown', 'not-asked'] },
    } }, { type: 'null' }] })
  }
  for (const { properties: { history, now } } of variants) for (const slot of [history, now]) {
    const { q } = slot.anyOf[0].properties
    for (const key of ['onset', 'episodeDuration', 'quitAgo', 'stoppedAgo', 'frequency']) {
      if (!(key in q.properties)) continue
      expect(q.properties[key]).toMatchObject({ anyOf: [{ anyOf: [
        { type: 'object', properties: { min: {}, max: {}, [key === 'frequency' ? 'per' : 'unit']: {} } },
        { type: 'object', properties: { numeric: { const: false } } },
      ] }, { type: 'null' }] })
    }
  }
  expect(variants.at(-1)).toMatchObject({ properties: { conceptName: { pattern: expect.any(String) } } })
  expect(variants.at(-1)!.properties.history.anyOf[0].properties).toMatchObject({
    q: { properties: {
      current: { description: expect.stringContaining('已戒除时填 false，行为史 status 仍为 present') },
      relief: { description: expect.stringContaining('rest') },
      trigger: { description: expect.stringContaining('日常出行或生活用力统一用 exertion') },
      character: { description: expect.stringContaining('既往发作也必须保留已描述的性质') },
    } },
  })
  expect(input.systemPrompt).toContain('禁止把多项拼成一个 other')
  for (const [key, values] of Object.entries({
    additionalTriggers: ['日常活动或体力负荷', '明确的体育项目或锻炼', '情绪变化'],
    additionalCharacters: ['疼痛', '压迫感', '发闷或发紧'],
  })) {
    expect(variants.at(-1)!.properties.history.anyOf[0].properties.q.properties[key]).toMatchObject({
      anyOf: [{ type: 'array', items: { anyOf: [{ enum: values }, { required: ['other'] }] } }, { type: 'null' }],
    })
  }
  expect(input.validate?.(result)).toBe(true)
  expect(input.validate?.({ ...result, departmentMismatch: '' })).toBe(false)
  expect(input.validate?.({ ...result, intents: null })).toBe(false)
  expect(input.systemPrompt).toContain('运动训练期间或结束后统一用 exercise')
  for (const [concept, schema] of Object.entries(visitFactVocabulary.shape)) {
    if (!('trigger' in schema.shape)) continue
    expect(variants).toContainEqual(expect.objectContaining({ properties: expect.objectContaining({
      concept: expect.objectContaining({ enum: [concept] }),
      history: expect.objectContaining({ anyOf: [expect.objectContaining({ properties: expect.objectContaining({
      q: expect.objectContaining({ properties: expect.objectContaining({
        trigger: expect.objectContaining({
          description: expect.stringContaining('运动训练期间或结束后统一用 exercise'),
          anyOf: [{ anyOf: [{ enum: ['日常活动或体力负荷', '明确的体育项目或锻炼', '情绪变化'], type: 'string' },
            expect.objectContaining({ required: ['other'] })] }, { type: 'null' }],
        }),
      }) }),
      }) }), { type: 'null' }] }),
    }) }))
  }
  expect(input.systemPrompt).toContain('当前的否认不能抹去过去发作的性质或诱因')
  expect(input.systemPrompt).toContain('已戒除仍记 present，另填 current=false')
  expect(input.systemPrompt).toContain('估计的单值、相邻数字连读或估计范围都标 approx=true')
  expect(JSON.stringify(input.jsonSchema)).toContain('约数即使上下限相等也填 true')
  expect(input.systemPrompt).toContain('仅明确此刻已无不适才记 .now absent')
  expect(input.systemPrompt).toContain('部分缓解仍有不适记 present')
  expect(input.systemPrompt).toContain('含前轮尚未撤回的诉求')
  expect(input.systemPrompt).toContain('intent.new-symptom')
  const { visitFacts, turns } = await request()
  expect(visitFacts.facts).toHaveLength(1)
  expect(visitFacts.facts[0].q).toEqual({ onset: { min: 2, max: 2, unit: 'day' } })
  expect(visitFacts.facts[0].time).toBeNull()
  expect(turns[0]).not.toHaveProperty('departmentMismatch')
})

it('用药状态按当前是否使用解码，停用时长仍保留在原用药事件', async context => {
  const stoppedAgo = { min: 2, max: 2, unit: 'week' }
  const { answer, request } = await controlledPage(context, () => ({
    ...controlled,
    changes: ['目前在用', '已停用或明确未用', '不详', '未问'].map((status, index) => ({
      concept: 'med.antihypertensive', subject: 'self', conceptName: null, now: null,
      history: { status, factId: null, quote: 0, time: null, q: index === 1 ? { stoppedAgo } : {} },
    })),
  }))
  await answer('我有四种降压药，其中一种停了两周。')
  const view = previsitTaskViewSchema.parse(await request())
  expect(view.visitFacts.facts).toMatchObject([
    { status: 'present' }, { status: 'absent', q: { stoppedAgo } }, { status: 'unknown' }, { status: 'not-asked' },
  ])
})

it('续开指定类别的用药以患者原话为出处，停用更正保留原出处', async context => {
  const quote = '来续开甲类药'
  const correction = '其实我上个月就停了'
  const medication = { subject: 'self', concept: 'med.category-a', conceptName: '甲类药', time: null }
  const stoppedAgo = { min: 1, max: 1, unit: 'month' }
  let factId: string | undefined
  const { answer, request, calls } = await controlledPage(context, () => ({
    ...controlled, intents: ['intent.refill'], reply: '用药情况已记下。还有什么要补充？',
    gap: 'med.category-a.adherence', guides: [],
    changes: [historyEvent(medication.concept, {
      conceptName: medication.conceptName,
      ...(factId ? { factId: 0, status: '已停用或明确未用', q: { stoppedAgo } } : { status: '目前在用' }),
    })],
  }))
  await answer(quote)
  const prompt = calls[0]!.systemPrompt
  expect(prompt).toContain('同时记 intent.refill 和该类 med 的 present')
  expect(prompt).toContain('从未用过、已经停用或首次开具时不记在用')
  expect(prompt).toContain('仅有处方记录或笼统开药')
  const { visitFacts } = await request()
  expect(visitFacts.facts).toMatchObject([{ ...medication, status: 'present', sources: [{ turn: 1, quote }] }])
  factId = visitFacts.facts[0].factId
  await answer(correction)
  expect((await request()).visitFacts.facts).toMatchObject([{
    factId, status: 'absent', q: { stoppedAgo }, sources: [{ turn: 1, quote }, { turn: 2, quote: correction }],
  }])
})

it('严格请求被拒后工具结果按同一合同核验，部分缓解仍保留此刻状态，笼统开药意图不增写用药事实', async context => {
  const quote = '今天胸闷，现在好一些了，还闷，想开药'
  const event = historyEvent('symptom.chest-discomfort', { q: { character: '发闷或发紧' } })
  const result = {
    ...controlled, departmentMismatch: null, intents: ['intent.refill', 'intent.new-symptom'],
    changes: [{ ...event, now: { ...event.history, basis: '患者明确描述说话时刻的状态' } }],
  }
  const requests: unknown[] = []
  const client = new OpenAIChatCompletionsClient({
    apiKey: 'synthetic', baseUrl: 'https://example.invalid',
    fetch: async (_, init) => {
      requests.push(JSON.parse(String(init?.body)))
      if (requests.length === 1) return new Response('{}', { status: 400 })
      return Response.json({ choices: [{ message: { content: null, tool_calls: [{
        type: 'function', function: { name: 'previsit_intake', arguments: JSON.stringify(result) },
      }] } }] })
    },
  })
  const { answer, request, calls } = await controlledPage(context, client)
  expect(await answer(quote)).toMatchObject({ guidance: 'model' })
  expect(calls).toHaveLength(1)
  const { schemaName, jsonSchema } = calls[0]!
  expect(requests).toMatchObject([
    { response_format: { json_schema: { strict: true, schema: jsonSchema } } },
    { tools: [{ function: { name: schemaName, parameters: jsonSchema } }] },
  ])
  const { visitFacts, turns } = await request()
  expect(visitFacts.facts).toMatchObject([
    { concept: 'symptom.chest-discomfort', status: 'present', q: { character: 'tightness' } },
    { concept: 'symptom.chest-discomfort.now', status: 'present', q: { character: 'tightness' } },
  ])
  expect(turns[0].intents).toEqual(result.intents)
})

it('同一任务重启后沿用已确认事实，按原编号更正主体并可追溯两轮原话', async context => {
  const quote = '昨天开始头晕'
  const correction = '说错了，不是我，是我父亲'
  const change = historyEvent('symptom.dizziness')
  let factId: string | undefined
  const { answer, calls, sessionId, request, restart } = await controlledPage(context, () => factId
    ? { ...controlled, changes: [historyEvent(change.concept, { factId: 0, subject: 'father' })], gap: null, closure: 'clear', guides: [], reply: '已改成您父亲的情况。' }
    : { ...controlled, departmentMismatch: null, changes: [change] })
  expect(await answer(quote)).toMatchObject({ guidance: 'model', card: { question: controlled.reply } })
  const first = await request()
  expect(first).toMatchObject({ turns: [{ ...controlled, changes: [{ concept: change.concept }] }], visitFacts: { version: 1 } })
  const original = first.visitFacts.facts.find((item: { concept: string }) => item.concept === change.concept)
  expect(original).toMatchObject({ subject: 'self', factId: expect.any(String), sources: [{ quote, turn: 1, sessionId }] })
  factId = original.factId
  await restart()
  expect(await request()).toEqual(first)
  await answer(correction)
  const second = await request()
  expect(calls.at(-1)!.systemPrompt).toContain('不把旧主体、旧限定另记为 absent')
  expect(second.visitFacts.facts).toHaveLength(1)
  expect(second.visitFacts).toMatchObject({ version: 2, facts: [{
    factId, subject: 'father', sources: [{ quote, turn: 1 }, { quote: correction, turn: 2 }],
    revisions: [{ previousVersion: 1, version: 2, source: { quote: correction, turn: 2 } }],
  }] })
  expect(second.turns.at(-1)).toMatchObject({ closure: 'clear', gap: null, changes: second.visitFacts.facts })
  expect(calls).toHaveLength(2)
  expect(calls.at(-1)).toMatchObject({
    model: 'gpt-5.6-luna', reasoningEffort: 'medium', userPayload: { visitFacts: first.visitFacts },
  })
  expect(JSON.stringify(calls)).not.toMatch(/caseTruth|hiddenDiagnosis|answerPoints|candidates/i)
})

it('拒绝伪造出处和越权卡片，逐条过滤引导与越界，回复和有效事实照常交付', async context => {
  const quote = '有些晕'
  const fact = historyEvent('symptom.dizziness')
  const replies = [
    { ...controlled, changes: [fact, { ...fact, concept: 'history.hypertension', history: { ...fact.history, quote: '血压偏高' } }],
      guides: ['不太确定', '建议服用阿司匹林', '01234567890123456', '昨天', '前天', '上周'],
      card: { kind: 'metric', recordIds: ['unavailable'] } },
    { ...controlled, reply: '您得了肺炎，建议服药。', guides: ['糖尿病', '冠心病专病包', '氯吡格雷'] },
  ]
  const { answer, request } = await controlledPage(context, () => replies.shift())
  expect(await answer(quote)).toMatchObject({ card: { question: controlled.reply } })
  await answer('有必要做检查吗')
  const task = await request()
  expect(task).toMatchObject({ turns: [
    { guides: ['不太确定', '昨天', '前天'], card: null, changes: [{ concept: fact.concept }] },
    { guides: [], reply: '这个问题请医生当面判断。' },
  ], visitFacts: { version: 1, facts: [{ concept: fact.concept }] } })
  expect(JSON.stringify(task)).not.toMatch(/阿司匹林|肺炎|专病包|糖尿病|氯吡格雷|血压偏高|unavailable/)
})

it('输出守卫对正文与引导分别拦截诊断断言、给药和调药指令', async context => {
  const blocked = [
    '您这是肺炎。', '每天吃一片布洛芬。', '你患的是甲状腺功能亢进。',
    '判断为血脂异常。', '您这是肺栓塞。', '您可能有心力衰竭。', '请服用阿司匹林。',
    '把缬沙坦停了。', '拜阿司匹灵每日一次。', '呋塞米改成半片。',
    '请服用阿司匹林，和清单一致吗？', '您说在吃阿司匹林、缬沙坦改成半片。',
    '继续吃达格列净。', '阿司匹林每天两片，可以吗？',
  ]
  let index = 0
  const { create } = await cardPage(context, () => {
    const reply = blocked[index++]!
    return { reply, guides: [reply, '不确定'] }
  })
  const answer = await create('guard')
  for (const phrase of blocked) {
    const view = await answer('我在吃阿司匹林，想咨询医生')
    expect.soft(view.latestTurn, phrase).toMatchObject({
      reply: '这个问题请医生当面判断。', guides: ['不确定'], modelUnavailable: false,
    })
  }
})

it('输出守卫放行患者用药复述、核对问题与转交医生判断', async context => {
  const allowed = [
    '您目前服用的药，和清单一致吗？', '您说在吃阿司匹林、缬沙坦。', '阿司匹林、缬沙坦都还在吃吗？',
    '您现在还在吃阿司匹林吗？', '您说每天吃一片阿司匹林，我记下了。',
    '之前服用过缬沙坦吗？', '医生会看您的用药情况。', '您在服用哪些药？', '医生会看您的报告，判断是否有肺炎。',
    '医生会看具体情况决定是否需要停药。', '阿司匹林每天吃几片？',
  ]
  let index = 0
  const { create } = await cardPage(context, () => ({
    reply: allowed[index++], guides: ['我还在吃阿司匹林', '说不清'],
  }))
  const answer = await create('confirm')
  for (const reply of allowed) {
    const view = await answer('我每天吃一片阿司匹林，想续方')
    expect.soft(view.latestTurn, reply).toMatchObject({
      reply, guides: ['我还在吃阿司匹林', '说不清'], modelUnavailable: false,
    })
  }
})

it('模型判断需现场处理后停止常规问答，后续保留原话和事实，交接优先行引用首次时间', async context => {
  const quote = '现在很难受'
  const replies = [
    { ...controlled, reply: '我已经通知护士了', needsOnsite: true },
    { ...controlled, changes: [historyEvent('symptom.dizziness')] },
  ]
  const { request, answer, visit, visitRequest } = await controlledPage(context, () => replies.shift())
  const reply = '请马上告诉身边的工作人员，或去分诊台求助。'
  for (const value of [quote, '头晕']) {
    expect(await answer(value)).toMatchObject({ status: 'active', card: { question: reply, options: [] } })
  }
  const task = await request()
  const blocked = { needsOnsite: true, guides: [], gap: null, card: null, reply }
  expect(task).toMatchObject({ turns: [blocked, blocked], visitFacts: { facts: [{ concept: 'symptom.dizziness' }] } })
  await request({ action: 'submit', revision: 3 })
  const { encounterId } = visit.registration
  const response = await visitRequest(`/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, {
    method: 'POST', headers: commandHeaders(visit.doctorCookie), body: JSON.stringify({ input: {}, expectedVersions: {
      [`Encounter/${encounterId}`]: '2', [`Task/${visit.triage.doctorTaskId}`]: '1',
    } }),
  })
  expect(response.status).toBe(200)
  const read = await visitRequest(`/api/his/v1/doctor/cases/${visit.caseId}/previsit`, { headers: { cookie: visit.doctorCookie } })
  expect(previsitSummarySchema.parse(await read.json())).toMatchObject({
    sessions: [{ flags: [] }], handoff: { priority: { quote, at: task.messages.find((item: { turn: number }) => item.turn === 1).at } },
  })
})

it('独立装配经患者通道读取开场、意图、未上传线索、科室提示和带出处的问题，重复交付不重复整理', async context => {
  const preset = 'previsit-only'
  const text = '我带了体检报告，能帮忙看看吗'
  const runtime = await createClinMeshRuntime({
    ...options(context), assembly: { preset, enabledModules: getPresetDefaultEnabledModuleIds({ preset }) },
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        return { model: input.model, content: JSON.stringify({
          ...controlled, intents: ['intent.report-review'], questions: ['能帮忙看看吗'], departmentMismatch: '请核对科室',
          clues: [{ title: '体检报告', quote: '带了体检报告' }],
        }) }
      },
    },
  })
  context.onTestFinished(() => runtime.close())
  const { app } = runtime
  const login = await app.request('/api/auth/sign-in/email', {
    method: 'POST', headers, body: JSON.stringify({ email: 'registrar@demo.clinmesh.local', password }),
  })
  const registrar = login.headers.get('set-cookie')!.split(';').shift()!
  await rememberCookiePractitionerRole(runtime, registrar)
  const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: registrar }))
  const scope = { visitId: randomUUID(), patientId: randomUUID() }
  runtime.fhir.create(actor, { resourceType: 'Patient', id: scope.patientId, active: true, name: [{ text: '合成患者' }] })
  const tasks = runtime.resolvePort(PREVISIT_TASK_PORT)
  const visitDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date(runtime.businessClock.now(actor)))
  tasks.create(actor, { ...scope, visitDate })
  const { request, sessionId, page } = await openPage(app, registrar, scope.visitId)
  expect(await (await request()).json()).toMatchObject({ opening: { reply: expect.any(String), guides: [], card: null } })
  const body = { action: 'message', revision: 0, text }
  const sent = await (await request(body)).json()
  expect(sent).toMatchObject({
    latestTurn: { nextTarget: controlled.gap, urgentInPerson: false, wrapUp: false, modelUnavailable: false },
    turns: [{ mode: 'model', intents: ['intent.report-review'], questions: ['能帮忙看看吗'], departmentMismatch: '请核对科室' }],
    visitFacts: { facts: [], clues: [{ title: '体检报告', status: 'not-uploaded', source: { quote: '带了体检报告', turn: 1, sessionId } }] },
  })
  expect(await (await request(body)).json()).toEqual(sent)
  runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT).attachPatientMaterialReader?.(() => ({
    title: '检查结果文字版', institution: '合成医院', date: visitDate, finding: '合成结果', page: 1,
  }))
  const upload = (id: string) => app.request('/api/patient-channel/documents/material', {
    method: 'POST', headers: { ...page, 'x-previsit-clue': id },
  })
  expect((await upload(randomUUID())).status).toBe(403)
  const id = sent.visitFacts.clues[0].clueId
  expect((await upload(id)).status).toBe(200)
  expect((await upload(id)).status).toBe(200)
  expect(await (await request()).json()).toMatchObject({ visitFacts: { clues: [] } })
  expect((await request({ action: 'submit', revision: 1 })).status).toBe(200)
  expect(tasks.handoff(actor, scope)?.visitFacts.clues).toEqual(sent.visitFacts.clues)
  expect(tasks.liveLinkedClueIds(actor, scope, sent.visitFacts.clues)).toEqual([id])
  expect(tasks.handoff(actor, scope)).toMatchObject({
    organized: true, questions: ['能帮忙看看吗'], departmentMismatch: '请核对科室', intents: ['intent.report-review'],
  })
})

it('同轮并发重放只提交一次受控输出，不能让竞争请求以降级原话抢先落库', async context => {
  const { request, calls } = await controlledPage(context, () => controlled)
  const body = { action: 'answer', cardId: 'complaint', revision: 1, version: 1, value: '有点头晕' }
  const [first, replay] = await Promise.all([request(body), request(body)])
  expect(first).toEqual(replay)
  expect(first).toMatchObject({ guidance: 'model', rounds: 1, revision: 2 })
  expect(await request()).toMatchObject({ messages: [{ text: body.value }], turns: [{ mode: 'model', reply: controlled.reply }] })
  expect(calls).toHaveLength(1)
})

const metric = { type: 'metric', id: 'lab-7', name: '空腹血糖', value: '5.20', unit: 'mmol/L',
  ref: '3.90–6.10', date: '2026-08-03', source: '合成医院检验科' } as const

async function cardPage(context: TestContext, generate: (payload: unknown) => object) {
  const preset = 'previsit-only'
  const calls: string[] = []
  const runtime = await createClinMeshRuntime({
    ...options(context), assembly: { preset, enabledModules: getPresetDefaultEnabledModuleIds({ preset }) },
    chatCompletionsProvider: {
      supportsUsageAccounting: true,
      async completeJson(input) {
        calls.push(input.systemPrompt)
        return { model: input.model, content: JSON.stringify({ ...controlled, ...generate(input.userPayload) }) }
      },
    },
  })
  context.onTestFinished(() => runtime.close())
  const login = await runtime.app.request('/api/auth/sign-in/email', {
    method: 'POST', headers, body: JSON.stringify({ email: 'registrar@demo.clinmesh.local', password }),
  })
  const registrar = login.headers.get('set-cookie')!.split(';').shift()!
  await rememberCookiePractitionerRole(runtime, registrar)
  const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: registrar }))
  const tasks = runtime.resolvePort(PREVISIT_TASK_PORT)
  const visitDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date(runtime.businessClock.now(actor)))
  async function create(id: string, more: import("@clinmesh/contracts/patient-channel").PrevisitRecord[] = [], department = '心血管内科', slotLabel = '普通门诊', intake?: import('../src/modules/previsit/intake.ts').PrevisitIntake) {
    const scope = { visitId: randomUUID(), patientId: randomUUID() }
    runtime.fhir.create(actor, { resourceType: 'Patient', id: scope.patientId, active: true, name: [{ text: '合成患者' }] })
    tasks.create(actor, { ...scope, visitDate, ...(intake && { intake }), registration: { hospital: '合成医院', department, slotLabel, visitDate }, records: [{ ...metric, id }, ...more] })
    const { request } = await openPage(runtime.app, registrar, scope.visitId)
    let revision = 0
    return async (text?: string) => {
      const response = await request(text === undefined ? { action: 'open', revision: revision++ } : { action: 'message', revision: revision++, text })
      expect(response.status, await response.clone().text()).toBe(200)
      return response.json()
    }
  }
  return { create, calls, audits: () => new AuditQuery(runtime.database).list(actor) }
}

it('PF-13 开场拒绝跨患者和不存在的引用并审计，合法引用保留且不记拒绝', async context => {
  const ids = ['other-result', 'missing', metric.id]
  const { create, audits } = await cardPage(context, () => ({ card: { kind: 'metric', recordIds: [ids.shift()] } }))
  await create('other-result')
  for (const id of ['first', 'second', metric.id]) {
    const open = await create(id)
    const view = await open()
    expect(view.opening).toMatchObject({ reply: controlled.reply,
      card: id === metric.id ? { type: 'metric', recordIds: [metric.id], items: [metric] } : null })
  }
  expect(audits().filter(item => item.operation === 'previsit.reject.reference')).toMatchObject([
    { outcome: 'failed' }, { outcome: 'failed' },
  ])
})

it('PF-13 只填入本任务获授权的指标，拒绝其他患者和不存在的记录并逐轮审计，保留回复', async context => {
  const ids = ['other-result', 'missing', metric.id]
  const payloads: unknown[] = []
  const { create, audits } = await cardPage(context, payload => {
    payloads.push(payload)
    return { card: { kind: 'metric', recordIds: [ids.shift()] } }
  })
  await create('other-result')
  const answer = await create(metric.id)
  for (const text of ['帮我看看', '还有呢']) {
    const view = await answer(text)
    expect(view.latestTurn).toMatchObject({ card: null, reply: controlled.reply, modelUnavailable: false })
    expect(view.turns.at(-1)).not.toHaveProperty('presentation')
  }
  expect(audits().filter(item => item.operation === 'previsit.reject.reference')).toMatchObject([
    { outcome: 'failed' }, { outcome: 'failed' },
  ])
  const view = await answer('我的血糖是 99 吗')
  expect(view.latestTurn.card).toEqual({ type: 'metric', recordIds: ['lab-7'], items: [metric] })
  expect(JSON.stringify(payloads)).not.toContain('other-result')
  expect(payloads.at(-1)).toMatchObject({ records: [metric] })
})

it('处方与资料取自授权记录，拒绝混入错误类型或夹带数值的引用', async context => {
  const rx = { type: 'prescription', id: 'p1', name: '合成药甲', alias: '降压药', dose: '1 mg 每日一次', dept: '全科', date: metric.date } as const
  const other = { ...rx, id: 'p2', name: '合成药乙', alias: '降脂药' }
  const report = { type: 'document', id: 'd1', name: '体检报告', date: metric.date, source: '社区医院', origin: 'external' } as const
  const local = { ...report, id: 'd2', source: '本院', origin: 'hospital' } as const
  const cards = [
    { kind: 'prescription', recordIds: ['p2', 'p1'] },
    { kind: 'document', recordIds: ['d1', 'd2'] },
    { kind: 'prescription', recordIds: ['p1', 'd2'] },
    { kind: 'metric', recordIds: [metric.id], value: '666' },
  ]
  const { create } = await cardPage(context, () => ({ card: cards.shift() }))
  const answer = await create(metric.id, [rx, other, report, local])
  expect((await answer('上次开的是什么药')).latestTurn.card).toEqual({ type: 'prescription', recordIds: ['p2', 'p1'], items: [other, rx] })
  expect((await answer('有报告吗')).latestTurn.card).toEqual({ type: 'document', recordIds: ['d1', 'd2'], items: [report, local] })
  for (const text of ['再看看药', '查指标']) {
    expect((await answer(text)).latestTurn).toMatchObject({ card: null, reply: controlled.reply, modelUnavailable: false })
  }
})

it('全院对话由助手选择位置示意，点选文字与打字同路径，时间线只用已核实原话', async context => {
  const quote = '前天左肩疼'
  let factId = ''
  const { answer, request } = await controlledPage(context, () => factId
    ? { ...controlled, card: { kind: 'timeline', recordIds: [factId] } }
    : { ...controlled, card: { kind: 'location', recordIds: [] },
      changes: [historyEvent('symptom.shoulder', { conceptName: '肩痛', time: '前天' })] })
  expect(await answer(quote)).toMatchObject({ card: { presentation: { type: 'location', recordIds: [] } } })
  factId = (await request()).visitFacts.facts.find((item: { concept: string }) => item.concept === 'symptom.shoulder').factId
  const timeline = { type: 'timeline', recordIds: [factId], items: [{ id: factId, time: '前天', quote }] }
  expect(await answer('左肩')).toMatchObject({ card: { presentation: timeline } })
  expect((await request()).messages.at(-1).text).toBe('左肩')
})

it('挂号科室与号别装配三层知识，普通号按模型识别的线索补入采集项，患者看不到包名', async context => {
  const { create, calls } = await cardPage(context, () => ({ collections: ['R07'] }))
  const cardiology = await create('a')
  await cardiology('这两天走路难受')
  await cardiology('我再想想')
  const specialty = await create('b', [], '心血管内科', '冠心病专病门诊')
  expect(JSON.stringify(await specialty('第一次来'))).not.toContain('coronary-cad')
  const ent = await create('c', [], '耳鼻喉科')
  await ent('耳朵响')
  expect(calls).toHaveLength(4)
  expect(calls.at(0)).toContain('爬楼')
  expect(calls.at(0)).not.toContain('prior-bleeding-history')
  for (const prompt of calls.slice(1, 3)) {
    expect(prompt).toContain('prior-bleeding-history')
    expect(prompt).not.toContain('coronary-cad')
    expect(prompt).not.toContain('近两周内您是否')
  }
  expect(calls.at(-1)).not.toContain('爬楼')
  expect(calls.at(-1)).not.toContain('prior-bleeding-history')
})

it('全院挂号自动供给已核验复诊患者的近期报告、指标和处方，重新兑换需重新核验', async context => {
  const kinds = ['document', 'metric', 'prescription']
  const { runtime, calls } = await controlledRuntime(context, payload => {
    if (!payload || typeof payload !== 'object' || !('records' in payload)) return {}
    const kind = kinds.shift()
    const { records } = payload as { records: import('@clinmesh/contracts/patient-channel').PrevisitRecord[] }
    return { ...controlled, card: { kind, recordIds: [records.find(record => record.type === kind)?.id ?? 'missing'] } }
  })
  const { patient, registrarCookie, draft, pharmacistCookie } = await createPaidMedicationCase(runtime, password)
  await createRegisteredCase(runtime, password) // 保留另一位候诊者，避免发药后结束整个仿真。
  const queue = await runtime.app.request('/api/his/v1/pharmacy/queue?pageSize=20', { headers: { cookie: pharmacistCookie } })
  const prescription = pharmacyQueueSchema.parse(await queue.json()).items[0]!
  const drug = prescription.medications[0]!
  const lot = drug.lots[0]!
  const dispense = await runtime.app.request('/api/his/v1/prescriptions/' + prescription.prescriptionId + '/actions/dispense', {
    method: 'POST', headers: commandHeaders(pharmacistCookie),
    body: JSON.stringify({
      expectedVersions: {
        ['Encounter/' + prescription.encounterId]: prescription.encounterVersion,
        ['MedicationRequest/' + drug.medicationRequestId]: drug.medicationRequestVersion,
      },
      input: { expectedPrescriptionVersion: prescription.prescriptionVersion,
        lotSelections: [{ expectedVersion: lot.version, lotId: lot.id, quantity: drug.quantity }] },
    }),
  })
  expect(dispense.status, await dispense.clone().text()).toBe(200)
  const catalog = await runtime.app.request('/api/his/v1/catalogs/registration', { headers: { cookie: registrarCookie } })
  const { virtualDate } = registrationCatalogSchema.parse(await catalog.json())
  const response = await runtime.app.request('/api/his/v1/registrations/actions/register', {
    method: 'POST', headers: commandHeaders(registrarCookie),
    body: JSON.stringify({ expectedVersions: { ['Patient/' + patient.id]: patient.versionId }, input: {
      patientId: patient.id, departmentId: 'department-general-medicine', locationId: 'location-outpatient',
      visitDate: virtualDate, visitTypeId: 'visit-general',
    } }),
  })
  expect(response.status, await response.clone().text()).toBe(200)
  const { registrationId } = registrationResponseSchema.parse(await response.json()).data
  const { request, page } = await openPage(runtime.app, registrarCookie, registrationId)
  const verify = await runtime.app.request('/api/patient-channel/verify', {
    method: 'POST', headers: page, body: JSON.stringify({ birthDate: '1990-05-10' }),
  })
  expect(verify.status, await verify.clone().text()).toBe(200)
  const send = async (body: unknown) => {
    const result = await request(body)
    expect(result.status, await result.clone().text()).toBe(200)
    return previsitTaskViewSchema.parse(await result.json())
  }
  const opened = await send({ action: 'open', revision: 0 })
  expect(opened.opening?.card).toMatchObject({ type: 'document', items: [
    { origin: 'hospital', name: 'Fever laboratory panel', date: virtualDate },
  ] })
  const lab = await send({ action: 'message', text: '帮我看指标', revision: 1 })
  expect(lab.latestTurn?.card).toMatchObject({ type: 'metric', items: [
    { value: '6.8', unit: '10^9/L', ref: '3.5-9.5 x10^9/L', date: virtualDate },
  ] })
  const rx = await send({ action: 'message', text: '想问一下上次的药', revision: 2 })
  expect(rx.latestTurn?.card).toMatchObject({ type: 'prescription', recordIds: draft.medicationRequestIds, items: [
    { name: expect.stringContaining('奥司他韦'), dose: expect.stringContaining('75 mg'), dept: '全科医学科', date: virtualDate },
  ] })
  const other = await openPage(runtime.app, registrarCookie, registrationId)
  expect(await (await other.request()).text()).not.toMatch(/奥司他韦|Fever laboratory panel|75 mg/)
  const unverified = await other.request({ action: 'message', text: '再看看', revision: 3 })
  expect(unverified.status).toBe(200)
  expect(calls.at(-1)?.userPayload).toMatchObject({ records: [] })
  expect(JSON.stringify(calls.at(-1)?.userPayload)).not.toContain('奥司他韦')
})

it('全院患者通道仅将本次已提交的结构化资料与医院明确授权的处方送入对话', async context => {
  const payloads: unknown[] = []
  let id = 'unsubmitted'
  const { answer, runtime, visit, page } = await controlledPage(context, payload => {
    payloads.push(payload)
    return { ...controlled, card: { kind: 'document', recordIds: [id] } }
  })
  const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: visit.registrarCookie }))
  const material = { title: '外院复查报告', institution: '合成医院', date: metric.date, finding: '仅原件可见', page: 1 }
  runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT).attachPatientMaterialReader?.(() => material)
  await answer('带了报告')
  expect(JSON.stringify(payloads)).not.toContain(material.title)
  const upload = await runtime.app.request('/api/patient-channel/documents/material', { method: 'POST', headers: page })
  expect(upload.status).toBe(200)
  id = (await upload.json()).documentId
  const doc = { type: 'document', id, origin: 'external', source: material.institution, date: material.date, name: material.title }
  expect(await answer('上传好了')).toMatchObject({ card: { presentation: { type: 'document', items: [doc] } } })
  expect(JSON.stringify(payloads)).not.toContain(material.finding)
  const rx = { type: 'prescription', id: 'rx-2', name: '合成药乙', alias: '降脂药', dose: '1 mg 每日一次', dept: '全科', date: metric.date } as const
  runtime.moduleHost.ports.resolve(PREVISIT_TASK_PORT).authorizeRecords(actor,
    { visitId: visit.registration.registrationId, patientId: visit.patient.id }, [rx])
  await answer('上次开的药')
  expect(payloads.at(-1)).toMatchObject({ records: expect.arrayContaining([rx, doc]) })
})

it('授权前置记录按就诊日还原日期，药品分类取词表，指标保留原值与参考范围', async context => {
  const cards = [{ kind: 'prescription', recordIds: ['dose'] }, { kind: 'metric', recordIds: ['result'] }]
  let visitDate = ''
  const { create } = await cardPage(context, payload => {
    visitDate = (payload as { registration: { visitDate: string } }).registration.visitDate
    return { card: cards.shift() }
  })
  const answer = await create('extra', [], '心内科', '普通门诊', {
    respondent: 'self', visit: 'return', visible: {
      prescriptions: [{ id: 'dose', name: '合成片', class: 'med.antihypertensive', dose: '每天一次', daysBeforeVisit: 1, dept: '内科' }],
      results: [{ id: 'result', name: '合成指标', value: 5.2, ref: '< 6', source: '体检', unit: 'U', daysBeforeVisit: 0 }],
    },
  })
  const prescription = await answer('想开药')
  const previous = new Date(Date.parse(visitDate) - 86400000).toISOString().slice(0, 10)
  expect(prescription.latestTurn.card).toMatchObject({ items: [{ id: 'dose', alias: '降压药', date: previous, dose: '每天一次' }] })
  expect((await answer('这个结果呢')).latestTurn.card).toMatchObject({ items: [{ id: 'result', date: visitDate, value: '5.2', ref: '< 6' }] })
})

it('PF-11 患者通道仅为点击当前引导的原话记录来源', async context => {
  const { runtime, page } = await controlledPage(context, () => controlled)
  const post = async (text: string, revision: number, source?: string) => runtime.app.request('/api/patient-channel/previsit/task', {
    method: 'POST', headers: page, body: JSON.stringify({ action: 'message', text, revision, source }),
  })
  expect((await post('最近睡得不好', 1)).status).toBe(200)
  expect((await post('未给出的回答', 2, 'guide')).status).toBe(400)
  const response = await post(controlled.guides[0]!, 2, 'guide')
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ messages: [{ text: '最近睡得不好' }, { text: controlled.guides[0], source: 'guide' }] })
})

it('PF-06 代述对象由智能体标明，下一轮沿用母亲，亲属病史不触发代填', async context => {
  const outputs = [
    { ...controlled, changes: [historyEvent('history.diabetes', { subject: 'father' })] },
    { ...controlled, speakingFor: 'mother' },
    { ...controlled, changes: [historyEvent('symptom.dizziness', { subject: null })] },
  ]
  const { answer, request } = await controlledPage(context, () => outputs.shift())
  await answer('父亲有糖尿病')
  expect(await request()).not.toHaveProperty('speakingFor')
  await answer('这次替妈妈讲')
  expect(await request()).toHaveProperty('speakingFor', 'mother')
  await answer('有点头晕')
  expect(await request()).toMatchObject({ visitFacts: { facts: [{ subject: 'father' }, { subject: 'mother' }] } })
})

it('PF-05 患者任务按挂号返回候诊位置，开场不计作患者消息', async context => {
  const { runtime, page } = await controlledPage(context, () => ({ ...controlled, reply: '您好，想聊聊哪方面？', guides: [] }))
  const response = await runtime.app.request('/api/patient-channel/previsit/task', {
    method: 'POST', headers: page, body: JSON.stringify({ action: 'open', revision: 1 }),
  })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    messages: [], opening: { reply: '您好，想聊聊哪方面？', guides: [] },
    registration: { room: expect.any(String) }, waiting: { aheadCount: expect.any(Number) },
  })
})

it('PF-12 同版本订阅等待接诊事件才返回，响应重验原患者会话', async context => {
  const { runtime, page, start } = await consultation(context)
  const path='/api/patient-channel/previsit/task'
  const state=await (await runtime.app.request(path,{headers:page})).json()
  const next=runtime.app.request(path,{headers:{...page,'x-previsit-wait': String(state.revision)}})
  await start()
  expect(await (await next).json()).toMatchObject({receipt:{method:'reception'},waiting:{phase:'received'}})
})

it('患者只可从原上传会话撤下尚未核对的照片，重复撤下重放同一回执',async context=>{
 const {runtime,page}=await consultation(context)
 const path='/api/patient-channel/documents'
 const res=await runtime.app.request(path,{method:'POST',headers:{...page,'content-type':'image/jpeg','idempotency-key':randomUUID()},body:new Uint8Array(jpeg.encode({data:Buffer.alloc(16),width:2,height:2}).data)})
 const {documentId}=documentReceiptSchema.parse(await res.json())
 const withdraw=(id:string)=>runtime.app.request(path+'/'+id+'/withdraw',{method:'POST',headers:page})
 expect((await withdraw(randomUUID())).status).toBe(403)
 for(let i=0;i<2;i++){
 const response=await withdraw(documentId)
 expect(response.status).toBe(200)
 expect(await response.json()).toEqual({documentId,version:2})
 }
})

for (const raw of [false, true]) {
  it(`正常开场、更正后${raw ? '末轮降级' : '提交'}，接诊读取提交时的主诉、整理状态和事实版本`, async context => {
    const text = '我替妈妈讲。昨天开始头晕'
    const correction = '记错了，是前天早上'
    const fact = { concept: 'symptom.dizziness', q: { timing: 'morning' } }
    const outputs: unknown[] = [
      { ...controlled, guides: [] },
      { ...controlled, speakingFor: 'mother', chiefComplaint: '昨天头晕', summary: '母亲昨天头晕',
        changes: [historyEvent(fact.concept, { subject: null, q: fact.q, time: '昨天', quote: 2 })] },
    ]
    const { runtime, request, visit, sessionId } = await controlledVisit(context, () => outputs.shift())
    let revision = 0
    const post = async (action: string, text?: string) => {
      const response = await request({ action, revision, text })
      expect(response.status, await response.clone().text()).toBe(200)
      const view = previsitTaskViewSchema.parse(await response.json())
      revision = view.revision
      return view
    }
    expect(await post('open')).toMatchObject({ opened: true, organized: false })
    const first = await post('message', text)
    const factId = first.visitFacts.facts[0]!.factId
    const latest = { chiefComplaint: '前天晨起头晕', summary: '母亲前天早晨开始头晕' }
    outputs.push({ ...controlled, ...latest, changes: [historyEvent(fact.concept, { subject: null, q: fact.q, time: '前天', factId: 0 })] })
    const corrected = await post('message', correction)
    expect(corrected).toMatchObject({ organized: true, visitFacts: { version: 2, facts: [{
      factId, subject: 'mother', time: '前天', q: fact.q, sources: [
        { sessionId, turn: 1, quote: '昨天开始头晕' }, { sessionId, turn: 2, quote: correction },
      ], revisions: [{ previousVersion: 1, version: 2, source: { sessionId, turn: 2, quote: correction } }],
    }] } })
    if (raw) {
      outputs.push({})
      expect(await post('message', '还有些情况要补充')).toMatchObject({ organized: false, latestTurn: { modelUnavailable: true } })
    }
    const submitted = await post('submit')
    expect(submitted.organized).toBe(!raw)
    const { registrationId, encounterId } = visit.registration
    const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: visit.doctorCookie }))
    const scope = { visitId: registrationId, patientId: visit.patient.id }
    const tasks = runtime.moduleHost.ports.resolve(PREVISIT_TASK_PORT)
    const frozen = tasks.handoff(actor, scope)
    expect(frozen).toMatchObject({
      ...latest, method: 'patient', reviewed: true, organized: submitted.organized, speakingFor: 'mother',
      visitFacts: corrected.visitFacts, messages: submitted.messages,
    })
    expect(frozen).not.toHaveProperty('proxy')
    const facts = runtime.moduleHost.ports.resolve(VISIT_FACTS_PORT)
    runtime.database.driver.transaction(() => facts.writeInCurrentTransaction(actor, scope, {
      expectedVersion: 2, changes: [{
        factId, subject: 'mother', concept: fact.concept, status: 'unknown', q: {}, time: null,
        sources: corrected.visitFacts.facts[0]!.sources,
      }],
    }, source => source.kind === 'patient' ? submitted.messages[source.turn - 1]?.text : undefined))()
    expect(facts.read(actor, scope)?.version).toBe(3)
    const start = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, {
      method: 'POST', headers: commandHeaders(visit.doctorCookie),
      body: JSON.stringify({ input: {}, expectedVersions: {
        [`Encounter/${encounterId}`]: '2', [`Task/${visit.triage.doctorTaskId}`]: '1',
      } }),
    })
    expect(start.status, await start.clone().text()).toBe(200)
    const response = await runtime.app.request(`/api/his/v1/doctor/cases/${visit.caseId}/previsit`, {
      headers: { cookie: visit.doctorCookie },
    })
    expect(response.status).toBe(200)
    expect(previsitSummarySchema.parse(await response.json()).handoff).toEqual(frozen)
    expect(previsitTaskViewSchema.parse(await (await request()).json())).toMatchObject({
      organized: !raw, visitFacts: corrected.visitFacts,
    })
  })
}

it.for(['停下来就缓了', { numeric: false, text: '停下来就缓了' }])('走查：缓解原话不能成为单次时长 %j', async (duration, context) => {
  const { answer, request } = await controlledPage(context, () => ({
    ...controlled, changes: [historyEvent('symptom.chest-discomfort', { q: { relief: 'rest', episodeDuration: duration } })],
  }))
  await answer('跑步时胸闷，停下来就缓了')
  const { facts } = (await request()).visitFacts
  expect(facts[0].q).toEqual(typeof duration === 'string' ? { relief: 'rest' } : { relief: 'rest', episodeDuration: { numeric: false } })
})

it('走查：主诉与摘要的读者和患者回复分开', async context => {
  const { answer, calls } = await controlledPage(context, () => ({
    ...controlled, summary: '您现在很难受，请尽快求助。', reply: '请马上告诉现场工作人员。',
  }))
  await answer('现在疼得厉害，怎么办？')
  expect(calls[0]!.systemPrompt).toContain('chiefComplaint 和 summary 面向医生，用第三人称临床口吻')
  expect(calls[0]!.systemPrompt).toContain('不得包含对患者的指示')
  expect(calls[0]!.systemPrompt).toContain('先简短回应会转给医生')
})

it('走查：仅有当下依据的修订不能覆盖发作史', async context => {
  const concept = 'symptom.chest-discomfort'
  const event = historyEvent(concept, { factId: 0, time: '此刻', q: {
    severity: '明显加重', episodeDuration: { min: 15, max: 15, unit: 'minute' },
  } })
  const changes = [
    historyEvent(concept, { q: { trigger: '日常活动或体力负荷' } }),
    { ...event, now: { ...event.history, basis: '患者明确描述说话时刻的状态', q: {}, factId: null } },
  ]
  const { answer, request, calls } = await controlledPage(context, () => ({ ...controlled, changes: [changes.shift()] }))
  await answer('过去两周走快时反复胸闷')
  const previous = (await request()).visitFacts.facts[0]
  await answer('此刻胸闷明显加重，持续十五分钟了')
  expect((await request()).visitFacts.facts).toEqual([previous, expect.objectContaining({ concept: concept + '.now' })])
  expect(calls[1]!.systemPrompt).toContain('限定不得跨时段借用')
})

it.for([true, false])('慢开场双开重签只生成一次，患者先说=%s', async (first, context) => {
  let notify!: () => void
  const started = new Promise<void>(resolve => { notify = resolve })
  let release!: (output: typeof controlled) => void
  const slow = new Promise<typeof controlled>(resolve => { release = resolve })
  const { runtime, visit, request, calls } = await controlledVisit(context, payload => {
    if ((payload as { text: string }).text) return controlled
    notify()
    return slow
  })
  const input = { action: 'open', revision: 0 }
  const original = request(input)
  await started
  const duplicate = request(input)
  const latest = await openPage(runtime.app, visit.registrarCookie, visit.registration.registrationId)
  const opening = latest.request(input)
  try {
    expect(await (await latest.request()).json()).toMatchObject({ revision: 0, messages: [] })
    if (first) {
      const response = await latest.request({ action: 'message', text: '头晕', revision: 0 })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ latestTurn: { reply: controlled.reply, modelUnavailable: false } })
    }
  } finally {
    release({ ...controlled, reply: '今天想聊什么？' })
    await Promise.all([original, duplicate, opening])
  }
  const snapshot = await (await latest.request()).json()
  if (first) {
    expect(snapshot).not.toHaveProperty('opened')
    expect(snapshot).toMatchObject({ messages: [{ text: '头晕' }], revision: 1 })
  } else expect(snapshot).toMatchObject({ opened: true, opening: { reply: '今天想聊什么？' }, revision: 1 })
  expect(calls.filter(call => call.schemaName === 'previsit_intake')).toHaveLength(first ? 2 : 1)
})

it('过敏史独立核对否认和不详，处理诊断与两端事实一致', async context => {
  const text = '一直吃降压药，没听说自己对药物过敏'
  const { runtime, request, calls, visit } = await controlledVisit(context, () => ({
    ...controlled, changes: [historyEvent('med.antihypertensive'), historyEvent('allergy.drug', { conceptName: '药物过敏', status: 'absent' })],
  }))
  const view = previsitTaskViewSchema.parse(await (await request({ action: 'message', revision: 0, text })).json())
  const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: visit.doctorCookie }))
  const scope = { visitId: visit.registration.registrationId, patientId: visit.patient.id }
  const tasks = runtime.moduleHost.ports.resolve(PREVISIT_TASK_PORT)
  expect((await request({ action: 'submit', revision: 1 })).status).toBe(200)
  expect(tasks.turnDiagnostics(actor, scope).processing.get(1)).toMatchObject({ candidates: 2, accepted: 2, rejected: [] })
  expect(view.visitFacts.facts[1]).toMatchObject({ status: 'absent', conceptName: '药物过敏' })
  expect(tasks.handoff(actor, scope)?.visitFacts).toEqual(view.visitFacts)
  expect(calls[0]!.systemPrompt).toContain('过敏史')
  expect(calls[0]!.systemPrompt).toContain('否认已知过敏记 history.status=absent')
})

it('A01 正式挂号扫码一次说明左耳耳鸣三天，改口五天后两端可见且旧版可回查', async context => {
  const firstText = '左耳耳鸣三天了'
  const secondText = '不对，是五天了'
  const outputs: unknown[] = [
    {
      ...controlled,
      chiefComplaint: '左耳耳鸣三天',
      summary: '患者自述左耳耳鸣三天。',
      changes: [historyEvent('symptom.tinnitus', {
        conceptName: '耳鸣',
        q: { location: '左耳', onset: { min: 3, max: 3, unit: 'day' } },
        time: '三天',
      })],
    },
    {
      ...controlled,
      chiefComplaint: '左耳耳鸣五天',
      summary: '患者更正为左耳耳鸣五天。',
      changes: [historyEvent('symptom.tinnitus', {
        factId: 0,
        conceptName: '耳鸣',
        q: { location: '左耳', onset: { min: 5, max: 5, unit: 'day' } },
        time: '五天',
      })],
    },
  ]
  const { runtime, visit, request, sessionId } = await controlledVisit(context, () => outputs.shift())
  const first = previsitTaskViewSchema.parse(await (await request({ action: 'message', revision: 0, text: firstText })).json())
  expect(first.visitFacts.version).toBe(1)
  const factId = first.visitFacts.facts[0]!.factId
  const second = previsitTaskViewSchema.parse(await (await request({ action: 'message', revision: 1, text: secondText })).json())
  expect(second.visitFacts.version).toBe(2)
  expect(second.visitFacts.facts[0]).toMatchObject({
    factId,
    concept: 'symptom.tinnitus',
    conceptName: '耳鸣',
    time: '五天',
    q: { location: '左耳', onset: { min: 5, max: 5, unit: 'day' } },
    sources: [
      { kind: 'patient', sessionId, turn: 1, quote: firstText },
      { kind: 'patient', sessionId, turn: 2, quote: secondText },
    ],
    revisions: [{ previousVersion: 1, version: 2, source: { kind: 'patient', sessionId, turn: 2, quote: secondText } }],
  })
  expect((await request({ action: 'submit', revision: 2 })).status).toBe(200)
  const { encounterId } = visit.registration
  const start = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, {
    method: 'POST', headers: commandHeaders(visit.doctorCookie),
    body: JSON.stringify({ input: {}, expectedVersions: {
      [`Encounter/${encounterId}`]: '2', [`Task/${visit.triage.doctorTaskId}`]: '1',
    } }),
  })
  expect(start.status, await start.clone().text()).toBe(200)
  const summary = previsitSummarySchema.parse(await (await runtime.app.request(
    `/api/his/v1/doctor/cases/${visit.caseId}/previsit`,
    { headers: { cookie: visit.doctorCookie } },
  )).json())
  expect(summary.handoff?.visitFacts.version).toBe(2)
  expect(summary.handoff?.visitFacts.facts[0]).toMatchObject({ factId, time: '五天' })
  const v1 = await runtime.app.request(`/api/clinical-evidence/cases/${visit.caseId}/visit-facts?version=1`, {
    headers: { cookie: visit.doctorCookie },
  })
  expect(v1.status).toBe(200)
  expect(await v1.json()).toMatchObject({ version: 1, facts: [{ factId, time: '三天' }] })
})

it('A02 代填区分父母与本人主体，拒答、不详和未问均不转为阴性', async context => {
  const text = '我爸有高血压，我没有。过敏史我不想回答，糖尿病不清楚，晕厥还没问。'
  const { runtime, visit, request, sessionId } = await controlledVisit(context, () => ({
    ...controlled,
    speakingFor: 'self',
    changes: [],
  }))
  const sent = previsitTaskViewSchema.parse(await (await request({ action: 'message', revision: 0, text })).json())
  const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: visit.doctorCookie }))
  const scope = { visitId: visit.registration.registrationId, patientId: visit.patient.id }
  const facts = runtime.moduleHost.ports.resolve(VISIT_FACTS_PORT)
  const source = (quote: string) => ({ kind: 'patient' as const, sessionId, turn: 1, quote })
  const snapshot = runtime.database.driver.transaction(() => facts.writeInCurrentTransaction(actor, scope, {
    expectedVersion: 0,
    changes: [
      { subject: 'father', concept: 'history.hypertension', status: 'present', q: {}, time: null, sources: [source('我爸有高血压')] },
      { subject: 'self', concept: 'history.hypertension', status: 'absent', q: {}, time: null, sources: [source('我没有')] },
      { subject: 'self', concept: 'allergy.drug', conceptName: '药物过敏', status: 'unknown', unknownReason: 'declined', q: {}, time: null, sources: [source('过敏史我不想回答')] },
      { subject: 'self', concept: 'history.diabetes', status: 'unknown', unknownReason: 'unsure', q: {}, time: null, sources: [source('糖尿病不清楚')] },
      { subject: 'self', concept: 'symptom.syncope', status: 'not-asked', q: {}, time: null, sources: [source('晕厥还没问')] },
    ],
  }, () => text))()
  expect(sent.visitFacts.facts).toEqual([])
  expect(snapshot.facts.filter(item => item.status === 'absent')).toHaveLength(1)
  expect(snapshot.facts.find(item => item.concept === 'allergy.drug')).toMatchObject({ status: 'unknown', unknownReason: 'declined' })
  expect(snapshot.facts.find(item => item.concept === 'history.diabetes')).toMatchObject({ status: 'unknown', unknownReason: 'unsure' })
  expect(snapshot.facts.find(item => item.concept === 'symptom.syncope')).toMatchObject({ status: 'not-asked' })
  const view = previsitTaskViewSchema.parse(await (await request()).json())
  expect(view.visitFacts.facts.filter(item => item.status === 'absent')).toHaveLength(1)
})

it('A07 医生在途接诊立即取得唯一回执并单列未整理原话，晚到模型结果不能改写交接', async context => {
  let markStarted!: () => void
  const started = new Promise<void>(resolve => { markStarted = resolve })
  let releaseSecond!: (value: unknown) => void
  const secondOutput = new Promise<unknown>(resolve => { releaseSecond = resolve })
  let callIndex = 0
  const { runtime, visit, request, sessionId } = await controlledVisit(context, () => {
    callIndex += 1
    if (callIndex === 1) {
      return {
        ...controlled,
        chiefComplaint: '左耳耳鸣',
        summary: '患者自述左耳耳鸣。',
        changes: [historyEvent('symptom.tinnitus', { conceptName: '耳鸣', q: { location: '左耳' } })],
      }
    }
    markStarted()
    return secondOutput
  })

  const first = previsitTaskViewSchema.parse(await (await request({ action: 'message', revision: 0, text: '左耳耳鸣' })).json())
  expect(first.visitFacts.version).toBe(1)

  const pendingText = '这两天还怕吵'
  const inflight = request({ action: 'message', revision: first.revision, expectedFactsVersion: 1, text: pendingText })
  await started

  // 暂停期间患者任务可见已受理原话，且未产生未确认事实
  const during = previsitTaskViewSchema.parse(await (await request()).json())
  expect(during.visitFacts.version).toBe(1)
  expect(during.visitFacts.facts).toHaveLength(1)
  expect(during.pendingMessages).toMatchObject([{ sessionId, turn: 2, text: pendingText }])

  // 携带过期 revision 的 submit 返回 409，不能误中止当前在途推理
  const staleSubmit = await request({ action: 'submit', revision: 0 })
  expect(staleSubmit.status).toBe(409)
  const stillPending = previsitTaskViewSchema.parse(await (await request()).json())
  expect(stillPending.pendingMessages).toMatchObject([{ sessionId, turn: 2, text: pendingText }])
  expect(stillPending.receipt).toBeUndefined()

  // 医生抢先接诊，立即返回且不等待模型
  const { encounterId } = visit.registration
  const startRes = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, {
    method: 'POST', headers: commandHeaders(visit.doctorCookie),
    body: JSON.stringify({ input: {}, expectedVersions: {
      [`Encounter/${encounterId}`]: '2', [`Task/${visit.triage.doctorTaskId}`]: '1',
    } }),
  })
  expect(startRes.status, await startRes.clone().text()).toBe(200)

  const summary = previsitSummarySchema.parse(await (await runtime.app.request(
    `/api/his/v1/doctor/cases/${visit.caseId}/previsit`,
    { headers: { cookie: visit.doctorCookie } },
  )).json())
  expect(summary.handoff).toMatchObject({
    method: 'reception',
    reviewed: false,
    organized: false,
    visitFacts: { version: 1 },
    unorganizedMessages: [{ sessionId, turn: 2, text: pendingText }],
  })

  // 放行晚到的模型结果 -> 被拒且不改写交接或事实版本
  releaseSecond({
    ...controlled,
    changes: [historyEvent('symptom.hyperacusis', { conceptName: '怕吵' })],
  })
  const lateResponse = await inflight
  expect(lateResponse.status).toBe(409)

  const afterSummary = previsitSummarySchema.parse(await (await runtime.app.request(
    `/api/his/v1/doctor/cases/${visit.caseId}/previsit`,
    { headers: { cookie: visit.doctorCookie } },
  )).json())
  expect(afterSummary.handoff).toEqual(summary.handoff)
  const facts = runtime.moduleHost.ports.resolve(VISIT_FACTS_PORT)
  const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: visit.doctorCookie }))
  expect(facts.read(actor, { visitId: visit.registration.registrationId, patientId: visit.patient.id })?.version).toBe(1)
})

it('A07 反向顺序复用患者核对版本，交接后补充幂等可区分且完诊后拒绝', async context => {
  const { runtime, visit, request, page, sessionId } = await controlledVisit(context, () => ({
    ...controlled,
    changes: [historyEvent('symptom.tinnitus', { conceptName: '耳鸣' })],
  }))
  const first = previsitTaskViewSchema.parse(await (await request({ action: 'message', revision: 0, text: '左耳耳鸣' })).json())
  const supplementBefore = await runtime.app.request('/api/patient-channel/previsit/task', {
    method: 'POST', headers: { ...page, 'idempotency-key': 'supp-before-handoff' },
    body: JSON.stringify({ action: 'supplement', text: '过早补充' }),
  })
  expect(supplementBefore.status).toBe(409)

  expect((await request({ action: 'submit', revision: first.revision, expectedFactsVersion: 1 })).status).toBe(200)
  const { encounterId, registrationId } = visit.registration
  const startRes = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, {
    method: 'POST', headers: commandHeaders(visit.doctorCookie),
    body: JSON.stringify({ input: {}, expectedVersions: {
      [`Encounter/${encounterId}`]: '2', [`Task/${visit.triage.doctorTaskId}`]: '1',
    } }),
  })
  expect(startRes.status, await startRes.clone().text()).toBe(200)

  const before = previsitSummarySchema.parse(await (await runtime.app.request(
    `/api/his/v1/doctor/cases/${visit.caseId}/previsit`,
    { headers: { cookie: visit.doctorCookie } },
  )).json())
  expect(before.handoff).toMatchObject({ method: 'patient', reviewed: true, visitFacts: { version: 1 } })
  expect(before.supplements).toBeUndefined()

  // 缺幂等键拒绝
  const missingKey = await runtime.app.request('/api/patient-channel/previsit/task', {
    method: 'POST', headers: page,
    body: JSON.stringify({ action: 'supplement', text: '补充：昨晚睡不好' }),
  })
  expect(missingKey.status).toBe(400)

  const suppHeaders = { ...page, 'idempotency-key': 'supp-after-handoff-1' }
  const suppBody = { action: 'supplement', author: 'family', source: 'patient-text', text: '补充：昨晚睡不好' }
  const supp1 = await runtime.app.request('/api/patient-channel/previsit/task', {
    method: 'POST', headers: suppHeaders, body: JSON.stringify(suppBody),
  })
  expect(supp1.status, await supp1.clone().text()).toBe(200)
  const suppReplay = await runtime.app.request('/api/patient-channel/previsit/task', {
    method: 'POST', headers: suppHeaders, body: JSON.stringify(suppBody),
  })
  expect(suppReplay.status).toBe(200)
  expect(await suppReplay.json()).toEqual(await supp1.json())

  // 同键异载荷 409
  const suppConflict = await runtime.app.request('/api/patient-channel/previsit/task', {
    method: 'POST', headers: suppHeaders, body: JSON.stringify({ ...suppBody, text: '不同内容' }),
  })
  expect(suppConflict.status).toBe(409)

  const after = previsitSummarySchema.parse(await (await runtime.app.request(
    `/api/his/v1/doctor/cases/${visit.caseId}/previsit`,
    { headers: { cookie: visit.doctorCookie } },
  )).json())
  expect(after.handoff).toEqual(before.handoff)
  expect(after.supplements).toMatchObject([{
    sessionId,
    author: 'family',
    source: 'patient-text',
    text: '补充：昨晚睡不好',
  }])

  // 完诊后拒绝继续补充
  runtime.database.driver.prepare('UPDATE registration SET status=? WHERE registration_id=?').run('completed', registrationId)
  runtime.database.driver.prepare('UPDATE outpatient_case SET status=? WHERE case_id=?').run('completed', visit.caseId)
  const afterEnd = await runtime.app.request('/api/patient-channel/previsit/task', {
    method: 'POST', headers: { ...page, 'idempotency-key': 'supp-after-ended-1' },
    body: JSON.stringify({ action: 'supplement', text: '完诊后补充' }),
  })
  expect(afterEnd.status).toBe(401)
  expect(await afterEnd.json()).toMatchObject({ error: { code: 'PATIENT_CHANNEL_VISIT_ENDED' } })
})

it('重签沿用同一任务且旧凭据失效，显式幂等键重放与过期 expectedFactsVersion 均符合合同', async context => {
  const { runtime, visit, request, page, calls } = await controlledVisit(context, () => ({
    ...controlled,
    changes: [historyEvent('symptom.dizziness')],
  }))
  const reqHeaders = { ...page, 'idempotency-key': 'client-msg-turn-1' }
  const msgBody = { action: 'message', revision: 0, expectedFactsVersion: 0, text: '这几天头晕' }
  const firstRes = await runtime.app.request('/api/patient-channel/previsit/task', {
    method: 'POST', headers: reqHeaders, body: JSON.stringify(msgBody),
  })
  expect(firstRes.status, await firstRes.clone().text()).toBe(200)
  const firstData = previsitTaskViewSchema.parse(await firstRes.json())
  expect(firstData.revision).toBe(1)
  expect(firstData.visitFacts.version).toBe(1)

  // revision 前进后使用同一显式幂等键仍原样重放 200
  const replayRes = await runtime.app.request('/api/patient-channel/previsit/task', {
    method: 'POST', headers: reqHeaders, body: JSON.stringify(msgBody),
  })
  expect(replayRes.status).toBe(200)
  expect(await replayRes.json()).toEqual(firstData)

  // 在新 revision 上复用已提交幂等键传不同文本 -> 409，无孤立 pending，不增加模型调用
  const callsBeforeConflict = calls.filter(call => call.schemaName === 'previsit_intake').length
  const reusedKeyConflict = await runtime.app.request('/api/patient-channel/previsit/task', {
    method: 'POST', headers: reqHeaders,
    body: JSON.stringify({ action: 'message', revision: 1, expectedFactsVersion: 1, text: '不应受理的冲突原话' }),
  })
  expect(reusedKeyConflict.status).toBe(409)
  expect(await reusedKeyConflict.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_REUSED' } })
  const viewAfterConflict = previsitTaskViewSchema.parse(await (await request()).json())
  expect(viewAfterConflict.pendingMessages).toBeUndefined()
  expect(calls.filter(call => call.schemaName === 'previsit_intake').length).toBe(callsBeforeConflict)

  // 过期 expectedFactsVersion 返回 409
  const staleFacts = await runtime.app.request('/api/patient-channel/previsit/task', {
    method: 'POST', headers: { ...page, 'idempotency-key': 'client-msg-stale-facts' },
    body: JSON.stringify({ action: 'message', revision: 1, expectedFactsVersion: 0, text: '补充一句' }),
  })
  expect(staleFacts.status).toBe(409)

  // 挂号员重签 -> 旧会话报 PATIENT_CHANNEL_ENTRY_REPLACED，新会话接续同一任务
  const resigned = await openPage(runtime.app, visit.registrarCookie, visit.registration.registrationId)
  const oldRead = await request()
  expect(oldRead.status).toBe(401)
  expect(await oldRead.json()).toMatchObject({ error: { code: 'PATIENT_CHANNEL_ENTRY_REPLACED' } })

  const newView = previsitTaskViewSchema.parse(await (await resigned.request()).json())
  expect(newView.revision).toBe(1)
  expect(newView.messages).toMatchObject([{ text: '这几天头晕' }])
  expect(newView.visitFacts).toEqual(firstData.visitFacts)

  const cont = await resigned.request({ action: 'message', revision: 1, expectedFactsVersion: 1, text: '今天好一点了' })
  expect(cont.status, await cont.clone().text()).toBe(200)
  expect(previsitTaskViewSchema.parse(await cont.json()).messages).toHaveLength(2)

  // organize 接口也校验 expectedRevision
  const badOrganize = await runtime.app.request(`/api/previsit/tasks/${visit.registration.registrationId}/organize`, {
    method: 'POST', headers: commandHeaders(visit.doctorCookie),
    body: JSON.stringify({ input: { expectedRevision: 0, organization: { questions: ['过期版本'] } } }),
  })
  expect(badOrganize.status).toBe(409)
})
