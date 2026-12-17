import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CLINICAL_EVIDENCE_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { visitFactsSchema } from '@clinmesh/contracts/visit-facts'
import { expect, it, type TestContext } from 'vitest'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { documentReceiptSchema, intakeViewSchema } from '@clinmesh/contracts/patient-channel'
import { commandHeaders, createTriagedCase } from './fixtures/outpatient-workflow-http-helpers.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

async function setup(context: TestContext, message: string, correction?: string, finding?: string) {
  const origin = 'http://localhost'
  const password = 'Synthetic-Visit-Facts-1043!'
  const root = mkdtempSync(join(tmpdir(), 'visit-facts-'))
  const runtime = await createTestClinMeshRuntime({
    databasePath: join(root, 'visit.db'), migrationMode: 'apply', demoPassword: password,
    authBaseUrl: origin, trustedOrigins: [origin], authSecret: 'synthetic-visit-facts-auth-secret-1043',
    cursorSecret: 'synthetic-visit-facts-cursor-secret-1043',
  })
  context.onTestFinished(async () => { await runtime.close(); rmSync(root, { recursive: true, force: true }) })
  const { app } = runtime
  const visit = await createTriagedCase(runtime, password)
  const { encounterId, registrationId } = visit.registration
  const issue = await app.request('/api/his/v1/identity/patient-channel/entries', {
    method: 'POST', headers: commandHeaders(visit.registrarCookie),
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: registrationId } }),
  })
  const { entryToken, data: { sessionId } } = issueEntryResponseSchema.parse(await issue.json())
  const headers = { origin, 'content-type': 'application/json' }
  const exchange = await app.request('/api/patient-channel/exchange', {
    method: 'POST', headers, body: JSON.stringify({ entryToken }),
  })
  const cookie = exchange.headers.get('set-cookie')!.split(';').shift()!
  const submit = (body: unknown) => app.request('/api/patient-channel/previsit', {
    headers: { ...headers, cookie, 'x-patient-page': sessionId }, method: 'POST', body: JSON.stringify(body),
  })
  const view = intakeViewSchema.parse(await (await submit({ action: 'start', revision: 0, respondent: 'family', conversation: true })).json())
  if (view.status !== 'active') throw new Error('预问诊未开始')
  const answer = await submit({ action: 'answer', cardId: view.card.id, version: view.card.version, revision: view.revision, value: message })
  expect(answer.status, await answer.text()).toBe(200)
  if (correction) expect((await submit({ action: 'submit', revision: 2, correction })).status).toBe(200)
  let document: { documentId: string; version: number } | undefined
  if (finding) {
    runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT).attachPatientMaterialReader?.(input =>
      input.registrationId === registrationId ? { finding, title: '合成报告', institution: '合成医院', date: '2026-08-19', page: 1 } : undefined)
    const upload = await app.request('/api/patient-channel/documents/material', {
      method: 'POST', headers: { origin, cookie, 'x-patient-page': sessionId, 'idempotency-key': randomUUID() },
    })
    expect(upload.status).toBe(200)
    document = documentReceiptSchema.parse(await upload.json())
  }
  const started = await app.request(`/api/his/v1/encounters/${encounterId}/actions/start-first-visit`, {
    method: 'POST', headers: commandHeaders(visit.doctorCookie),
    body: JSON.stringify({ input: {}, expectedVersions: {
      [`Encounter/${encounterId}`]: '2', [`Task/${visit.triage.doctorTaskId}`]: '1',
    } }),
  })
  expect(started.status, await started.text()).toBe(200)
  const path = `/api/clinical-evidence/cases/${visit.caseId}/visit-facts`
  return {
    document, encounterId, visit,
    source: { kind: 'patient', sessionId, turn: 1, quote: message },
    write: (input: unknown, requestHeaders = commandHeaders(visit.doctorCookie)) => app.request(path, {
      method: 'POST', headers: requestHeaders, body: JSON.stringify({ input }),
    }),
    read: (query = '') => app.request(path + query, { headers: commandHeaders(visit.doctorCookie) }),
  }
}

it('接诊后可从绑定的代述原话新增并读回就诊事实', async context => {
  const { source, read, write } = await setup(context, '我替我爸问，他这几天头晕')
  const fact = { subject: 'father', concept: 'symptom.dizziness', status: 'present', q: {}, time: '这几天', sources: [source] }
  const response = await write({ expectedVersion: 0, changes: [fact] })
  expect(response.status, await response.text()).toBe(200)
  expect(await (await read()).json()).toEqual({
    version: 1, facts: [{ ...fact, factId: expect.any(String), version: 1, revisions: [] }], clues: [],
  })
})

it('G3 更正主体仅保留母亲，修订指向第二轮，旧版本仍能回查父亲', async context => {
  const correction = '说错了，头晕的是我妈，不是我爸'
  const { source, read, write } = await setup(context, '我替我爸问，他这几天头晕', correction)
  const first = { subject: 'father', concept: 'symptom.dizziness', status: 'present', q: {}, time: null, sources: [source] }
  expect((await write({ expectedVersion: 0, changes: [first] })).status).toBe(200)
  const original = visitFactsSchema.parse(await (await read()).json())
  const { factId } = original.facts.find(item => item.subject === 'father')!
  const second = { ...source, turn: 2, quote: correction }
  const change = { ...first, factId, subject: 'mother', sources: [source, second] }
  const input = { expectedVersion: 1, changes: [change] }
  const response = await write(input)
  expect(response.status, await response.text()).toBe(200)
  expect((await write(input)).status).toBe(409)
  expect(await (await read()).json()).toEqual({
    version: 2, facts: [{ ...change, version: 2, revisions: [{ previousVersion: 1, version: 2, source: second }] }], clues: [],
  })
  expect(await (await read('?version=1')).json()).toEqual(original)
  expect((await read('?version=3')).status).toBe(404)
  expect((await read('?version=abc')).status).toBe(400)
})

it('G1 G4 冻结词表全部概念和限定按四态原样读回', async context => {
  const { source, write, read } = await setup(context, '我来补充我的症状、既往病史、生活习惯和用药情况')
  const onset = { min: 2, max: 3, unit: 'week', approx: true }
  const episodeDuration = { min: 1, max: 2, unit: 'minute' }
  const frequency = { min: 1, max: 2, per: 'week' }
  const years = { min: 5, max: 5, unit: 'year' }
  const stoppedAgo = { min: 1, max: 1, unit: 'month' }
  const changes = [
    { concept: 'symptom.chest-discomfort', q: { trigger: 'exertion', relief: 'rest', onset, episodeDuration, frequency, character: 'pain', severity: { numeric: false } } },
    { concept: 'symptom.chest-discomfort.now', q: { character: 'pressure' } },
    { concept: 'symptom.chest-discomfort.at-rest', q: { context: 'sitting' } },
    { concept: 'symptom.chest-discomfort.nocturnal', q: {} },
    { concept: 'symptom.radiation', q: { location: 'left-shoulder' } },
    { concept: 'symptom.diaphoresis', q: {} },
    { concept: 'symptom.dyspnea', q: {} },
    { concept: 'symptom.syncope', q: {} },
    { concept: 'symptom.dizziness', q: { onset: { numeric: false }, timing: 'morning', trigger: 'exercise' } },
    { concept: 'symptom.abdominal-pain', q: { location: 'right-lower-abdomen', onset, frequency, episodeDuration } },
    { concept: 'symptom.acid-reflux', q: {} },
    { concept: 'symptom.sleep-disturbance', q: {} },
    { concept: 'symptom.exercise-intolerance', q: { example: 'stairs' } },
    { concept: 'history.hypertension', q: { years } },
    { concept: 'history.diabetes', q: {} },
    { concept: 'history.dyslipidemia', q: { source: 'checkup' } },
    { concept: 'history.myocardial-infarction', q: {} },
    { concept: 'history.coronary-disease', q: {} },
    { concept: 'behavior.smoking', q: { current: false, years, quitAgo: stoppedAgo } },
    { concept: 'med.antihypertensive', q: { adherence: 'irregular', stoppedAgo } },
    { concept: 'med.lipid-lowering', q: { adherence: 'regular', stoppedAgo } },
    { concept: 'med.antacid', q: { adherence: 'regular' } },
  ].map((pair, index) => ({
    ...pair, subject: 'self', time: null, sources: [source],
    status: ['present', 'absent', 'unknown', 'not-asked'][index % 4],
  }))
  const response = await write({ expectedVersion: 0, changes })
  expect(response.status, await response.text()).toBe(200)
  expect(await (await read()).json()).toEqual({
    version: 1, clues: [], facts: changes.map(item => ({ ...item, factId: expect.any(String), version: 1, revisions: [] })),
  })
})

it('G2 资料线索仅标未上传，伪造原话或轮次使整批写入失败', async context => {
  const { source, read, write } = await setup(context, '上个月体检说胆固醇高，我带了体检报告。')
  const fact = { subject: 'self', concept: 'history.dyslipidemia', status: 'present', q: { source: 'checkup' },
    time: '上个月', sources: [{ ...source, quote: '体检说胆固醇高' }] }
  const clue = { title: '体检报告', status: 'not-uploaded', source: { ...source, quote: '我带了体检报告' } }
  const batch = { expectedVersion: 0, changes: [fact], clues: [clue] }
  for (const falseSource of [{ ...source, quote: '伪造内容' }, { ...source, turn: 2 }]) {
    for (const bad of [{ changes: [fact, { ...fact, sources: [falseSource] }] }, { clues: [{ ...clue, source: falseSource }] }]) {
      const rejected = await write({ ...batch, ...bad })
      expect(rejected.status).toBe(400)
      expect(await rejected.json()).toMatchObject({ error: { code: 'INVALID_SOURCE' } })
    }
  }
  expect(await (await read()).json()).toEqual({ version: 0, facts: [], clues: [] })
  expect((await write(batch)).status).toBe(200)
  expect(await (await read()).json()).toEqual({
    version: 1, facts: [{ ...fact, version: 1, factId: expect.any(String), revisions: [] }], clues: [clue],
  })
  expect((await write({ expectedVersion: 1, changes: [], clues: [] })).status).toBe(200)
  expect(await (await read()).json()).toMatchObject({ version: 2, clues: [] })
})

it('G2 资料识别与院内记录按本次就诊、原文和版本校验', async context => {
  const { document, encounterId, read, write } = await setup(context, '我带了体检结果', undefined, '体检发现血脂异常')
  const material = { kind: 'document', ...document, quote: '血脂异常' }
  const hospital = { kind: 'hospital', recordType: 'triage', recordId: encounterId, version: 1, quote: '发热伴咽痛' }
  const fact = { subject: 'self', concept: 'history.dyslipidemia', status: 'present', q: {}, time: null }
  for (const source of [material, hospital]) {
    for (const bad of [{ ...source, version: 2 }, { ...source, quote: '虚构文字' }]) {
      const response = await write({ expectedVersion: 0, changes: [{ ...fact, sources: [bad] }] })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { code: 'INVALID_SOURCE' } })
    }
  }
  const changes = [{ ...fact, sources: [material] }, { ...fact, concept: 'symptom.dizziness', status: 'not-asked', sources: [hospital] }]
  const response = await write({ expectedVersion: 0, changes })
  expect(response.status, await response.text()).toBe(200)
  expect(await (await read()).json()).toMatchObject({ version: 1, facts: changes })
})

it('G2 非接诊角色、伪造会话与不合法限定被拒，同一命令重放不增加版本', async context => {
  const { source, visit, write, read } = await setup(context, '这几天头晕')
  const change = { subject: 'self', concept: 'symptom.dizziness', q: {}, status: 'present', time: null, sources: [source] }
  const input = { expectedVersion: 0, changes: [change] }
  expect((await write(input, commandHeaders(visit.registrarCookie))).status).toBe(403)
  expect((await write({ ...input, changes: [{ ...change, q: { current: true } }] })).status).toBe(400)
  expect((await write({ ...input, changes: [{ ...change, sources: [{ ...source, sessionId: randomUUID() }] }] })).status).toBe(400)
  const headers = commandHeaders(visit.doctorCookie)
  const response = await write(input, headers)
  expect(response.status).toBe(200)
  expect(await (await write(input, headers)).json()).toEqual(await response.json())
  expect(await (await read()).json()).toMatchObject({ version: 1, facts: [change] })
  for (const version of ['', ' ', '0x1', '1e0']) expect((await read('?version=' + encodeURIComponent(version))).status).toBe(400)
})

it('心悸和药物过敏史携中文名及通用限定写入读回，缺名或键非法时整批拒绝', async context => {
  const { source, write, read } = await setup(context, '我最近爬楼会心悸，以前用青霉素过敏，起了皮疹')
  const fact = { subject: 'self', status: 'present', time: null, sources: [source] }
  const symptom = { ...fact, concept: 'symptom.palpitations', q: { trigger: '爬楼' } }
  const allergy = { ...fact, concept: 'allergy.drug.penicillin', conceptName: '青霉素过敏', q: { character: '皮疹' } }
  for (const bad of [symptom, { ...symptom, concept: 'symptom.Palpitations', conceptName: '心悸' }]) {
    const response = await write({ expectedVersion: 0, changes: [allergy, bad] })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } })
  }
  expect(await (await read()).json()).toEqual({ version: 0, facts: [], clues: [] })
  const changes = [{ ...symptom, conceptName: '心悸' }, allergy]
  const response = await write({ expectedVersion: 0, changes })
  expect(response.status, await response.text()).toBe(200)
  expect(await (await read('?version=1')).json()).toEqual({
    version: 1, clues: [], facts: changes.map(item => ({ ...item, factId: expect.any(String), version: 1, revisions: [] })),
  })
})
