import { createHash } from 'node:crypto'
import { CLINICAL_EVIDENCE_PORT } from '../src/modules/clinical-evidence/ports.ts'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import { backupDatabase, canonicalStateHash, expectedSchemaVersion, openClinMeshDatabase, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { PatientDocumentStore } from '../src/modules/clinical-evidence/infra/patient-document-store.ts'
import jpeg from 'jpeg-js'
import { syntheticGuidelinePdf } from './fixtures/synthetic-guideline-pdf.ts'
import { createDefaultDeploymentPolicy } from '@clinmesh/contracts/runtime-assembly'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { fhirBundleSchema, fhirResourceSchema } from '@clinmesh/contracts/fhir'
import { apiErrorSchema, createPatientResponseSchema, registrationCatalogSchema, registrationResponseSchema } from '@clinmesh/contracts/his'
import { channelConsentSchema, documentReceiptSchema, patientSessionSchema } from '@clinmesh/contracts/patient-channel'
import { createStaffAccountResponseSchema } from '@clinmesh/contracts/staff-accounts'
import { initializeLiveWorld } from '../src/live-init.ts'
import { runDatabaseCli } from '../src/database-cli.ts'
import { getPresetDefaultEnabledModuleIds } from '../src/kernel/module-catalog.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { getTableOwner } from '../src/kernel/index.ts'
import { PATIENT_CHANNEL_PORT } from '../src/modules/identity/ports.ts'
import { OUTPATIENT_PORT } from '../src/modules/outpatient/index.ts'
import { afterEach, expect, it, vi } from 'vitest'
import { QueuePersonaProvider, commandHeaders, createRegisteredCase, createTriagedCase, signIn, structuredClinicalDocument } from './fixtures/outpatient-workflow-http-helpers.ts'
import { StubSyntheaProvider, startConsultationCase } from './fixtures/consultation.ts'

const roots: string[] = []
const runtimes: Array<Pick<Awaited<ReturnType<typeof createClinMeshRuntime>>, 'close'>> = []
const issuePath = '/api/his/v1/identity/patient-channel/entries'
const prefix = '/api/patient-channel'
const origin = 'http://localhost'
const password = 'Test-patient-channel-897-Aa1!'

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const runtime of runtimes.splice(0)) await runtime.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function boot(path?: string, limit?: number, browserOrigin?: string) {
  if (!path) roots.push(mkdtempSync(join(tmpdir(), 'clinmesh-patient-channel-')))
  const runtime = await createClinMeshRuntime({
    businessNow: () => new Date('2026-08-24T01:00:00Z'),
    databasePath: path ?? join(roots.at(-1)!, 'main.sqlite'), migrationMode: 'apply',
    ...(limit && { deploymentPolicy: { ...createDefaultDeploymentPolicy('sandbox'), patientDocuments: { fileBytes: limit, sessionBytes: limit, retentionDays: 1 } } }),
    authBaseUrl: origin, trustedOrigins: browserOrigin ? [origin, browserOrigin] : [origin], demoPassword: password,
    ...(browserOrigin && { patientRoot: process.env.CLINMESH_TEST_PATIENT_ROOT! }),
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
  })
  runtimes.push(runtime)
  return runtime
}

async function issued(response: Response) {
  if (!response.ok) throw new Error(apiErrorSchema.parse(await response.json()).error.code)
  expect(response.status).toBe(200)
  const receipt = issueEntryResponseSchema.parse(await response.json())
  expect(receipt.entryToken?.length).toBeGreaterThanOrEqual(40)
  return { ...receipt, entryToken: receipt.entryToken! }
}

async function consentData(response: Response) {
  expect(response.status).toBe(200)
  return channelConsentSchema.parse(await response.json())
}

async function sessionData(response: Response) {
  expect(response.status).toBe(200)
  return patientSessionSchema.parse(await response.json())
}

async function rejected(response: Response, status: number, code?: string) {
  expect(response.status).toBe(status)
  const body = await response.json()
  const { error } = apiErrorSchema.parse(body)
  if (code) expect(error.code).toBe(code)
  return JSON.stringify(body)
}

it('人类挂号员签发诊前入口，回执不重发令牌，并发兑换只建立一个独立会话', async () => {
  const runtime = await boot()
  const { registration, registrarCookie } = await createRegisteredCase(runtime, password)
  const input = { scopeKind: 'previsit', scopeId: registration.registrationId }
  const headers = commandHeaders(registrarCookie)
  const issue = () => runtime.app.request(issuePath, { method: 'POST', headers, body: JSON.stringify({ input }) })
  const response = await issue()
  const { entryToken, entryPath, ...receipt } = await issued(response)
  expect(entryPath).toBe(`/p/previsit#${entryToken}`)
  const { data } = receipt
  expect(data.expiresAt).toBe('2026-08-24T16:00:00.000Z')
  const replay = await issue()
  expect(replay.status).toBe(200)
  const body = await replay.json()
  expect(body).not.toHaveProperty('entryToken')
  expect(body).not.toHaveProperty('entryPath')
  expect(issueEntryResponseSchema.parse(body)).toEqual(receipt)
  const exchange = () => runtime.app.request(`${prefix}/exchange`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ entryToken }),
  })
  const responses = await Promise.all([exchange(), exchange()])
  expect(responses.map(r => r.status).sort()).toEqual([200, 401])
  const ok = responses.find(r => r.ok)!
  expect(await sessionData(ok)).toEqual({ ...input, verified: false, expiresAt: data.expiresAt })
  const cookie = ok.headers.get('set-cookie')
  for (const attr of ['Path=/api/patient-channel', 'HttpOnly', 'SameSite=Strict']) expect(cookie).toContain(attr)
  await rejected(responses.find(r => !r.ok)!, 401, 'PATIENT_CHANNEL_ENTRY_INVALID')
})

async function setup(limit?: number) {
  const runtime = await boot(undefined, limit)
  const { patient, registration, registrarCookie } = await createRegisteredCase(runtime, password)
  const channel = runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT)
  const issue = async (scopeKind: string, scopeId: string) => runtime.app.request(issuePath, {
    method: 'POST', headers: commandHeaders(registrarCookie), body: JSON.stringify({ input: { scopeKind, scopeId } }),
  })
  const token = async (kind: string, id: string) => (await issued(await issue(kind, id))).entryToken
  const post = (path: string, input: unknown, cookie = '', source = origin) => runtime.app.request(`${prefix}/${path}`, {
    method: 'POST', headers: { cookie, origin: source, 'content-type': 'application/json' }, body: JSON.stringify(input),
  })
  return { runtime, channel, patient, registration, issue, token, post, registrarCookie }
}

it.runIf(process.env.CLINMESH_TEST_PATIENT_ROOT)('W4-14a 生产诊前手机与平板上传后会话失效', async () => {
  const browser = await (await import('./patient-browser.ts')).patientBrowser()
  const runtime = await boot(undefined, undefined, browser.origin)
  const { registration, registrarCookie } = await createRegisteredCase(runtime, password)
  runtime.database.driver.prepare(`INSERT INTO registration
    (workspace_id,epoch,registration_id,case_id,registration_number,patient_id,encounter_id,visit_type_id,visit_date,status,created_at)
    SELECT workspace_id,epoch,'prior',case_id,'prior',patient_id,encounter_id,visit_type_id,'2026-08-23','completed',created_at
    FROM registration WHERE registration_id=?`).run(registration.registrationId)
  await browser.upload(runtime.app.fetch, async () => {
    const receipt = await issued(await runtime.app.request(issuePath, { method: 'POST', headers: commandHeaders(registrarCookie),
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: registration.registrationId } }) }))
    if (!receipt.entryPath) throw new Error('诊前入口未签发')
    return receipt.entryPath
  }, () => { runtime.database.driver.prepare("UPDATE registration SET status='cancelled' WHERE registration_id=?").run(registration.registrationId) })
  expect(runtime.database.driver.prepare("SELECT count(*) AS total FROM patient_document WHERE media_type='image/jpeg'").get()).toEqual({ total: 2 })
  expect(runtime.database.driver.prepare("SELECT count(*) AS total FROM patient_document WHERE media_type='application/pdf' AND supplements IS NOT NULL").get()).toEqual({ total: 1 })
  expect(runtime.database.driver.prepare(`SELECT count(*) AS total FROM patient_document supplement
    JOIN patient_document original ON original.document_id=supplement.supplements AND original.session_id=supplement.session_id
    WHERE supplement.media_type='application/pdf' AND original.media_type='image/jpeg' AND original.version=1`).get()).toEqual({ total: 1 })
}, 60_000)

async function documentSetup(limited = false) {
  const image = jpeg.encode({ data: Buffer.alloc(16), width: 2, height: 2 }).data
  const state = await setup(limited ? image.length : undefined)
  const entryToken = await state.token('previsit', state.registration.registrationId)
  const exchange = await state.post('exchange', { entryToken })
  expect(exchange.status).toBe(200)
  const headers = { origin, cookie: exchange.headers.get('set-cookie')!.split(';')[0]!,
    'x-patient-page': exchange.headers.get('x-patient-page') ?? '' }
  const upload = (extra = {}, body = image) => state.runtime.app.request(`${prefix}/documents`, {
    method: 'POST', headers: { ...headers, 'content-type': 'image/jpeg', 'idempotency-key': crypto.randomUUID(), ...extra },
    body: new Uint8Array(body),
  })
  return { ...state, headers, upload, image }
}

it('识别只按受控摘要返回本次授权外院资料，重放稳定，撤下后停止引用', async () => {
  const { runtime, headers, upload, image, channel } = await documentSetup()
  const evidence = runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT)
  const session = channel.authenticate(headers.cookie.split('=')[1]!)
  const recognized = { name: '门诊检验报告', source: '合成检验中心', date: '2026-08-20' }
  const key = { 'idempotency-key': crypto.randomUUID() }
  const selfReported = { 'x-document-institution': encodeURIComponent('自填机构'), 'x-document-date': '2026-08-22' }
  const ordinary = documentReceiptSchema.parse(await (await upload(selfReported)).json())
  expect(ordinary.recognition).toBeUndefined()
  expect(evidence.submittedMaterials?.(session)).toEqual([])
  evidence.attachDocumentRecognition?.(new Map([[createHash('sha256').update(image).digest('hex'), recognized]]))
  const receipt = documentReceiptSchema.parse(await (await upload(key)).json())
  expect(receipt.recognition).toEqual(recognized)
  evidence.attachDocumentRecognition?.(new Map())
  expect(await (await upload(key)).json()).toEqual(receipt)
  expect(evidence.submittedMaterials?.(session)).toEqual([
    { ...recognized, type: 'document', origin: 'external', id: receipt.documentId },
  ])
  expect(evidence.submittedMaterials?.({ ...session, scopeId: 'other' })).toEqual([])
  expect(evidence.submittedMaterials?.({ ...session, patientId: 'other' })).toEqual([])
  const removed = await runtime.app.request(`${prefix}/documents/${receipt.documentId}/withdraw`, { method: 'POST', headers })
  expect(removed.status).toBe(200)
  expect(evidence.submittedMaterials?.(session)).toEqual([])
})

it('诊前上传绑定已兑换页面，同一意图仅登记一次且未核对不返回既往', async () => {
  const { upload, headers, runtime } = await documentSetup()
  const key = { 'idempotency-key': crypto.randomUUID() }
  const response = await upload(key)
  expect(response.status).toBe(200)
  const result = await response.json()
  expect(result).toEqual({ documentId: expect.any(String), version: 1 })
  expect(await (await upload(key)).json()).toEqual(result)
  expect(runtime.database.driver.prepare(`SELECT actor_id FROM audit_log
    WHERE operation='clinical.document.upload' AND outcome='success'`).all()).toEqual([{ actor_id: 'system:patient-channel' }])
  const different = jpeg.encode({ data: Buffer.alloc(16, 150), width: 2, height: 2 }).data
  await rejected(await upload(key, different), 409, 'DOCUMENT_CONFLICT')
  const status = await runtime.app.request(`${prefix}/documents`, { headers })
  expect(await status.json()).toMatchObject({ canVerify: false, verified: false, documents: [] })
  await rejected(await runtime.app.request(`${prefix}/documents`, { headers: { ...headers, origin: 'https://other.invalid' } }), 403)
  await rejected(await runtime.app.request(`${prefix}/verify`, { method: 'POST', headers: { ...headers,
    'content-type': 'application/json', 'x-patient-page': crypto.randomUUID() }, body: JSON.stringify({ birthDate: '1990-05-10' }) }), 403, 'PATIENT_CHANNEL_SCOPE_DENIED')
  const concurrent = await Promise.all(Array.from({ length: 4 }, () => upload()))
  expect(concurrent.map(response => response.status).sort()).toEqual([200, 200, 200, 429])
})

it('部署策略收紧后同键同内容回放原回执，新意图仍受新限额约束', async () => {
  const { runtime, headers, upload, image } = await documentSetup()
  const key = crypto.randomUUID()
  const receipt = documentReceiptSchema.parse(await (await upload({ 'idempotency-key': key })).json())
  const path = runtime.database.databasePath
  await runtime.close()
  runtimes.pop()
  const reopened = await boot(path, image.length - 1)
  const retry = (intent: string) => reopened.app.request(`${prefix}/documents`, {
    method: 'POST', headers: { ...headers, 'content-type': 'image/jpeg', 'idempotency-key': intent }, body: new Uint8Array(image),
  })
  const replay = await retry(key)
  expect(replay.status).toBe(200)
  expect(await replay.json()).toEqual(receipt)
  await rejected(await retry(crypto.randomUUID()), 413, 'DOCUMENT_TOO_LARGE')
})

it('诊前上传独立识别类型、页面与来源，限制单文件和会话并发字节', async () => {
  const { upload, image } = await documentSetup(true)
  await rejected(await upload({ 'x-patient-page': crypto.randomUUID() }), 403, 'PATIENT_CHANNEL_SCOPE_DENIED')
  await rejected(await upload({ origin: 'https://untrusted.invalid' }), 403)
  await rejected(await upload({ 'content-type': 'application/pdf' }), 415)
  await rejected(await upload({}, image.subarray(0, 30)), 415)
  await rejected(await upload({}, Buffer.concat([image, Buffer.alloc(1)])), 413)
  const attempts = await Promise.all([upload(), upload()])
  expect(attempts.map(response => response.status).sort()).toEqual([200, 413])
})

function hospitalProjections(runtime: Awaited<ReturnType<typeof boot>>) {
  return runtime.database.driver.prepare(`SELECT
    (SELECT count(*) FROM examination_report_content) AS examination,
    (SELECT count(*) FROM imaging_report_content) AS imaging,
    (SELECT count(*) FROM pathology_report_content) AS pathology,
    (SELECT count(*) FROM laboratory_report_revision) AS laboratory,
    (SELECT count(*) FROM laboratory_request_state) AS laboratory_state,
    (SELECT count(*) FROM inpatient_investigation) AS investigation,
    (SELECT count(*) FROM fhir_resource WHERE resource_type='DiagnosticReport') AS reports,
    (SELECT count(*) FROM fhir_resource WHERE resource_type='Observation') AS observations`).get()
}

it('责任医生按版本检视外院原件，忽略归档产生历史并立即拒绝旧版', async () => {
  const runtime = await boot()
  const { registration, triage, doctorCookie, caseId, registrarCookie } = await createTriagedCase(runtime, password)
  const { entryToken } = await issued(await runtime.app.request(issuePath, { method: 'POST', headers: commandHeaders(registrarCookie),
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: registration.registrationId } }) }))
  const exchange = await runtime.app.request(`${prefix}/exchange`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ entryToken }) })
  const session = exchange.headers.get('set-cookie')!.split(';')[0]!
  const scope = runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT).authenticate(session.split('=')[1]!)
  const baseline = hospitalProjections(runtime)
  const image = jpeg.encode({ data: Buffer.alloc(16), width: 2, height: 2 }).data
  const uploaded = await runtime.app.request(`${prefix}/documents`, { method: 'POST', headers: { origin, cookie: session,
    'x-patient-page': scope.sessionId, 'content-type': 'image/jpeg', 'idempotency-key': crypto.randomUUID() }, body: new Uint8Array(image) })
  const { documentId } = documentReceiptSchema.parse(await uploaded.json())
  expect(hospitalProjections(runtime)).toEqual(baseline)
  const path = `/api/his/v1/doctor/cases/${caseId}/external-documents`
  const read = (version: string | number = 1, cookie = doctorCookie) => runtime.app.request(`/api/clinical-evidence/cases/${caseId}/originals/${documentId}/${version}`, { headers: { cookie } })
  await rejected(await read(), 403)
  const start = await runtime.app.request(`/api/his/v1/encounters/${registration.encounterId}/actions/start-first-visit`, {
    method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({ expectedVersions: {
      [`Encounter/${registration.encounterId}`]: '2', [`Task/${triage.doctorTaskId}`]: '1' }, input: {} }),
  })
  expect(start.status).toBe(200)
  const list = () => runtime.app.request(path, { headers: { cookie: doctorCookie } })
  expect(await (await list()).json()).toMatchObject({ documents: [{ documentId, version: 1, source: 'patient-upload' }] })
  await rejected(await read(1, registrarCookie), 403)
  await rejected(await read(2), 409)
  for (const invalid of ['01', '1e0', '1.0', '0x1']) await rejected(await read(invalid), 400, 'INVALID_INPUT')
  const original = await read()
  expect(original.headers.get('cache-control')).toContain('no-store')
  expect(Buffer.from(await original.arrayBuffer()).equals(image)).toBe(true)
  const db = runtime.database.driver
  const audits = (operation: string, outcome: string) => db.prepare('SELECT count(*) AS total FROM audit_log WHERE operation=? AND outcome=?').get(operation, outcome)
  expect(audits('evidence.document.original', 'success')).toEqual({ total: 1 })
  db.exec('SAVEPOINT unavailable')
  db.prepare('UPDATE patient_document SET expires_at=0 WHERE document_id=?').run(documentId)
  await rejected(await read(), 503)
  expect(audits('evidence.document.original', 'failed')).toEqual({ total: 4 })
  expect(await (await list()).json()).toMatchObject({ documents: [{ available: false }] })
  db.exec('ROLLBACK TO unavailable; RELEASE unavailable')
  expect(audits('evidence.document.original', 'failed')).toEqual({ total: 3 })
  const savedResponsibility = db.prepare(
    'SELECT workspace_id, epoch, case_id, practitioner_role_id, assigned_at FROM outpatient_case_responsibility WHERE case_id=?',
  ).get(caseId) as { workspace_id: string; epoch: string; case_id: string; practitioner_role_id: string; assigned_at: string }
  db.prepare('DELETE FROM outpatient_case_responsibility WHERE case_id=?').run(caseId)
  await rejected(await read(), 403)
  await rejected(await list(), 403)
  expect(audits('evidence.document.list', 'failed')).toEqual({ total: 1 })
  expect(audits('evidence.document.original', 'failed')).toEqual({ total: 4 })
  await rejected(await runtime.app.request(`${path}/archive`, { method: 'POST', headers: commandHeaders(doctorCookie),
    body: JSON.stringify({ input: { documentId, version: 1 } }) }), 403)
  expect(audits('evidence.document.archive', 'failed')).toEqual({ total: 1 })
  db.prepare(
    'INSERT INTO outpatient_case_responsibility(workspace_id, epoch, case_id, practitioner_role_id, assigned_at) VALUES (?,?,?,?,?)',
  ).run(savedResponsibility.workspace_id, savedResponsibility.epoch, savedResponsibility.case_id, savedResponsibility.practitioner_role_id, savedResponsibility.assigned_at)
  const headers = commandHeaders(doctorCookie)
  const beforeArchive = hospitalProjections(runtime)
  const archive = () => runtime.app.request(`${path}/archive`, { method: 'POST', headers, body: JSON.stringify({ input: { documentId, version: 1 } }) })
  expect((await archive()).status).toBe(200)
  expect((await archive()).status).toBe(200)
  await rejected(await read(), 409)
  expect(await (await list()).json()).toEqual({ documents: [] })
  const history = runtime.fhir.history(scope, 'DocumentReference', documentId)
  expect(history.map(item => item.status).sort()).toEqual(['current', 'superseded'])
  expect(hospitalProjections(runtime)).toEqual(beforeArchive)
  expect(audits('evidence.document.archive', 'success')).toEqual({ total: 1 })
})

it('PF-04 完诊拒绝上传，外院资料归档成功后完诊，同键重放优先返回原回执，新意图仍拒绝；补件成功后原件过期同样可重放', async () => {
  roots.push(mkdtempSync(join(tmpdir(), 'clinmesh-patient-channel-')))
  const runtime = await createClinMeshRuntime({
    businessNow: () => new Date('2026-08-24T01:00:00Z'),
    databasePath: join(roots.at(-1)!, 'main.sqlite'), migrationMode: 'apply',
    authBaseUrl: origin, trustedOrigins: [origin], demoPassword: password,
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    chatCompletionsProvider: new QueuePersonaProvider(),
    consultationModel: 'fake-dialogue-model',
    investigationModel: 'fake-investigation-model',
    patientPersonaModel: 'fake-persona-model',
    syntheaProvider: new StubSyntheaProvider(),
  })
  runtimes.push(runtime)
  const started = await startConsultationCase(runtime, password)
  const registrarCookie = await signIn(runtime, 'registrar@demo.clinmesh.local', password)
  const doctorCookie = await signIn(runtime, 'doctor@demo.clinmesh.local', password)
  const { entryToken } = await issued(await runtime.app.request(issuePath, {
    method: 'POST', headers: commandHeaders(registrarCookie),
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: started.registrationId } }),
  }))
  const exchange = await runtime.app.request(`${prefix}/exchange`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ entryToken }),
  })
  expect(exchange.status).toBe(200)
  const sessionCookie = exchange.headers.get('set-cookie')!.split(';')[0]!
  const pageId = exchange.headers.get('x-patient-page')!
  const image = jpeg.encode({ data: Buffer.alloc(16), width: 2, height: 2 }).data
  const uploadDoc = (extra: Record<string, string> = {}) => runtime.app.request(`${prefix}/documents`, {
    method: 'POST',
    headers: { origin, cookie: sessionCookie, 'x-patient-page': pageId, 'content-type': 'image/jpeg', 'idempotency-key': crypto.randomUUID(), ...extra },
    body: new Uint8Array(image),
  })
  const first = documentReceiptSchema.parse(await (await uploadDoc()).json())
  const second = documentReceiptSchema.parse(await (await uploadDoc()).json())

  // 复诊核对后提交补件，原件过期后同键重放补件仍返回原回执
  runtime.database.driver.prepare(`INSERT INTO registration
    (workspace_id,epoch,registration_id,case_id,registration_number,patient_id,encounter_id,visit_type_id,visit_date,status,created_at)
    SELECT workspace_id,epoch,'prior-replay',case_id,'prior-replay',patient_id,encounter_id,visit_type_id,'2026-08-23','completed',created_at
    FROM registration WHERE registration_id=?`).run(started.registrationId)
  expect((await runtime.app.request(`${prefix}/verify`, {
    method: 'POST',
    headers: { origin, cookie: sessionCookie, 'x-patient-page': pageId, 'content-type': 'application/json' },
    body: JSON.stringify({ birthDate: '1970-01-01' }),
  })).status).toBe(200)
  const supplementHeaders = { 'x-supplements': first.documentId, 'x-document-version': '1', 'idempotency-key': crypto.randomUUID() }
  const supplementRes = await uploadDoc(supplementHeaders)
  expect(supplementRes.status).toBe(200)
  const supplementReceipt = documentReceiptSchema.parse(await supplementRes.json())

  // 诊前原件过期后，同键重放补件仍返回原回执，新补件意图仍返回 409
  const savedExpiresAt = (runtime.database.driver.prepare('SELECT expires_at FROM patient_document WHERE document_id=?').get(first.documentId) as { expires_at: number }).expires_at
  runtime.database.driver.prepare('UPDATE patient_document SET expires_at=0 WHERE document_id=?').run(first.documentId)
  const replaySupplement = await uploadDoc(supplementHeaders)
  expect(replaySupplement.status).toBe(200)
  expect(await replaySupplement.json()).toEqual(supplementReceipt)
  await rejected(await uploadDoc({ ...supplementHeaders, 'idempotency-key': crypto.randomUUID() }), 409, 'DOCUMENT_CONFLICT')
  runtime.database.driver.prepare('UPDATE patient_document SET expires_at=? WHERE document_id=?').run(savedExpiresAt, first.documentId)

  // 医生开始接诊并归档 first
  const startRes = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/actions/start-first-visit`, {
    method: 'POST',
    headers: commandHeaders(doctorCookie),
    body: JSON.stringify({ expectedVersions: { [`Encounter/${started.encounterId}`]: started.encounterVersion, [`Task/${started.doctorTaskId}`]: '1' }, input: {} }),
  })
  expect(startRes.status).toBe(200)
  const archivePath = `/api/his/v1/doctor/cases/${started.outpatientCaseId}/external-documents/archive`
  const archiveHeaders = commandHeaders(doctorCookie)
  const archiveRes = await runtime.app.request(archivePath, {
    method: 'POST', headers: archiveHeaders, body: JSON.stringify({ input: { documentId: first.documentId, version: 1 } }),
  })
  expect(archiveRes.status).toBe(200)
  const originalArchiveReceipt = await archiveRes.json()

  // 签病历、确诊断、确认无需用药并正常完诊
  const encounterRef = `Encounter/${started.encounterId}`
  let encounterVersion = '3'
  const draftRes = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/clinical-document/draft`, {
    method: 'PUT', headers: commandHeaders(doctorCookie),
    body: JSON.stringify({ expectedVersions: { [encounterRef]: encounterVersion }, input: { document: structuredClinicalDocument, expectedDraftVersion: 0 } }),
  })
  expect(draftRes.status).toBe(200)
  const previewRes = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/clinical-document/actions/preview-sign`, {
    method: 'POST', headers: commandHeaders(doctorCookie),
    body: JSON.stringify({ expectedVersions: { [encounterRef]: encounterVersion }, input: { expectedDraftVersion: 1 } }),
  })
  expect(previewRes.status).toBe(200)
  const previewData = (await previewRes.json() as { data: { commitToken: string; previewId: string } }).data
  const signRes = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/clinical-document/actions/sign`, {
    method: 'POST', headers: commandHeaders(doctorCookie),
    body: JSON.stringify({ expectedVersions: { [encounterRef]: encounterVersion }, input: { commitToken: previewData.commitToken, previewId: previewData.previewId } }),
  })
  expect(signRes.status).toBe(200)
  const diagDraftRes = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/diagnosis/draft`, {
    method: 'PUT', headers: commandHeaders(doctorCookie),
    body: JSON.stringify({ expectedVersions: { [encounterRef]: encounterVersion }, input: { entries: [{ catalogItemId: 'diagnosis-influenza', role: 'primary' }], expectedDraftVersion: 0 } }),
  })
  expect(diagDraftRes.status).toBe(200)
  const diagConfirmRes = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/diagnosis/actions/confirm`, {
    method: 'POST', headers: commandHeaders(doctorCookie),
    body: JSON.stringify({ expectedVersions: { [encounterRef]: encounterVersion }, input: { expectedDraftVersion: 1 } }),
  })
  expect(diagConfirmRes.status).toBe(200)
  encounterVersion = (await diagConfirmRes.json() as { data: { encounterVersion: string } }).data.encounterVersion
  const noMedRes = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/medication-conclusion/actions/confirm-no-medication`, {
    method: 'POST', headers: commandHeaders(doctorCookie),
    body: JSON.stringify({ expectedVersions: { [encounterRef]: encounterVersion }, input: { expectedDraftVersion: 0 } }),
  })
  expect(noMedRes.status).toBe(200)
  const caseDetail = await (await runtime.app.request(`/api/his/v1/doctor/cases/${started.outpatientCaseId}`, { headers: { cookie: doctorCookie } })).json() as { encounter?: { versionId?: string } }
  const latestEncounterVersion = caseDetail.encounter?.versionId ?? encounterVersion
  const completeRes = await runtime.app.request(`/api/his/v1/encounters/${started.encounterId}/actions/complete`, {
    method: 'POST', headers: commandHeaders(doctorCookie),
    body: JSON.stringify({ expectedVersions: { [encounterRef]: latestEncounterVersion }, input: {} }),
  })
  expect(completeRes.status, JSON.stringify(await completeRes.clone().json())).toBe(200)
  await rejected(await uploadDoc(), 401, 'PATIENT_CHANNEL_VISIT_ENDED')
  await rejected(await uploadDoc(supplementHeaders), 401, 'PATIENT_CHANNEL_VISIT_ENDED')

  // 完诊后，用原幂等键重放已成功的归档意图必须原样返回原回执
  const replayArchive = await runtime.app.request(archivePath, {
    method: 'POST', headers: archiveHeaders, body: JSON.stringify({ input: { documentId: first.documentId, version: 1 } }),
  })
  expect(replayArchive.status).toBe(200)
  expect(await replayArchive.json()).toEqual(originalArchiveReceipt)

  // 完诊后，新归档意图（无论是未归档的 second 还是换新键的 first）仍被 403 拒绝
  await rejected(await runtime.app.request(archivePath, {
    method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({ input: { documentId: second.documentId, version: 1 } }),
  }), 403, 'ROLE_NOT_ALLOWED')
  await rejected(await runtime.app.request(archivePath, {
    method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({ input: { documentId: first.documentId, version: 1 } }),
  }), 403, 'ROLE_NOT_ALLOWED')
})

it('补件校验本人核对状态与目标版本，登记失败后同键重试不丢失原件', async () => {
  const { upload, runtime, post, headers, registration, token, channel } = await documentSetup()
  const { documentId } = documentReceiptSchema.parse(await (await upload()).json())
  const supplement = { 'x-supplements': documentId, 'x-document-version': '1', 'idempotency-key': crypto.randomUUID() }
  await rejected(await upload(supplement), 403, 'PATIENT_CHANNEL_SCOPE_DENIED')
  runtime.database.driver.prepare(`INSERT INTO registration
    (workspace_id,epoch,registration_id,case_id,registration_number,patient_id,encounter_id,visit_type_id,visit_date,status,created_at)
    SELECT workspace_id,epoch,'prior',case_id,'prior',patient_id,encounter_id,visit_type_id,'2026-08-23','completed',created_at
    FROM registration WHERE registration_id=?`).run(registration.registrationId)
  expect((await post('verify', { birthDate: '1990-05-10' }, headers.cookie)).status).toBe(200)
  await rejected(await upload({ ...supplement, 'x-document-version': '2' }), 409)
  const database = runtime.database.driver
  database.prepare('UPDATE patient_document SET expires_at=0 WHERE document_id=?').run(documentId)
  await rejected(await upload(supplement), 409, 'DOCUMENT_CONFLICT')
  database.prepare('UPDATE patient_document SET expires_at=? WHERE document_id=?').run(Date.now() + 86_400_000, documentId)
  await rejected(await upload({ ...supplement, 'x-supplements': crypto.randomUUID() }), 403)
  const other = await createRegisteredCase(runtime, password)
  const exchange = await post('exchange', { entryToken: await token('previsit', other.registration.registrationId) })
  const otherHeaders = { cookie: exchange.headers.get('set-cookie')!.split(';')[0]!, 'x-patient-page': exchange.headers.get('x-patient-page')! }
  const otherDocument = documentReceiptSchema.parse(await (await upload(otherHeaders)).json())
  await rejected(await upload({ ...supplement, 'x-supplements': otherDocument.documentId }), 403, 'PATIENT_CHANNEL_SCOPE_DENIED')
  await rejected(await upload({ cookie: otherHeaders.cookie }), 403, 'PATIENT_CHANNEL_SCOPE_DENIED')
  await rejected(await post('verify', { birthDate: '1990-05-10' }, otherHeaders.cookie), 403)
  const db = runtime.database.driver
  db.exec(`CREATE TEMP TRIGGER fail_document BEFORE INSERT ON patient_document BEGIN SELECT RAISE(ABORT,'synthetic'); END`)
  await rejected(await upload(supplement), 503)
  db.exec('DROP TRIGGER fail_document')
  const baseline = hospitalProjections(runtime)
  const response = await upload(supplement)
  expect(response.status).toBe(200)
  const receipt = documentReceiptSchema.parse(await response.json())
  const scope = channel.authenticate(headers.cookie.split('=')[1]!)
  expect(runtime.fhir.history(scope, 'DocumentReference', receipt.documentId)).toMatchObject([{
    relatesTo: [{ target: { reference: `DocumentReference/${documentId}/_history/1` } }],
  }])
  expect((await upload(supplement)).status).toBe(200)
  expect(hospitalProjections(runtime)).toEqual(baseline)
  const status = await runtime.app.request(`${prefix}/documents`, { headers })
  expect(await status.json()).toMatchObject({ verified: true, documents: [{ supplements: documentId }, { documentId }] })
})

it('首个过期对象无法删除时继续回收其他对象，只报告失败数量', async () => {
  const runtime = await boot()
  const store = new PatientDocumentStore(runtime.database)
  mkdirSync(store.root, { recursive: true })
  for (let index = 0; index < 3; index++) mkdirSync(join(store.root, crypto.randomUUID()))
  const entries = readdirSync(store.root)
  for (const [index, name] of entries.entries()) {
    const path = join(store.root, name)
    if (index) {
      rmSync(path, { recursive: true })
      writeFileSync(path, '')
    }
    utimesSync(path, 0, 0)
  }
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  store.collect()
  expect(readdirSync(store.root)).toEqual(entries.slice(0, 1))
  expect(warn.mock.calls).toEqual([['患者原件回收失败', { failures: 1 }]])
})

it('合成 PDF 可上传且不产生本院报告与观察，原件存储中断可恢复', async () => {
  const { upload, runtime } = await documentSetup()
  const counts = () => runtime.database.driver.prepare(`SELECT resource_type, count(*) AS total FROM fhir_resource
    WHERE resource_type IN ('DiagnosticReport','Observation') GROUP BY resource_type`).all()
  const before = counts()
  const pdf = Buffer.from(syntheticGuidelinePdf([['Synthetic report']]))
  const headers = { 'content-type': 'application/pdf', 'idempotency-key': crypto.randomUUID() }
  const retry = () => upload(headers, pdf)
  const root = join(roots.at(-1)!, 'patient-originals')
  writeFileSync(root, '')
  await rejected(await retry(), 503)
  rmSync(root)
  expect((await retry()).status).toBe(200)
  expect((await retry()).status).toBe(200)
  expect(counts()).toEqual(before)
  expect(runtime.database.driver.prepare('SELECT count(*) AS total FROM patient_document').get()).toEqual({ total: 1 })
  const fileCount = () => readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).length
  expect(fileCount()).toBe(1)
  const path = runtime.database.databasePath
  await runtime.close()
  runtimes.pop()
  const reopened = await boot(path)
  expect(fileCount()).toBe(1)
  reopened.database.driver.prepare('UPDATE patient_document SET expires_at=0').run()
  await reopened.close()
  runtimes.pop()
  const expired = await boot(path)
  expect(fileCount()).toBe(0)
  expect(expired.database.driver.prepare('SELECT count(*) AS total FROM patient_document').get()).toEqual({ total: 1 })
})

async function liveSetup() {
  // 选择 UTC 与东八区同一业务日，诊前入口在东八区午夜失效。
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-13T04:00:00Z'))
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-channel-live-'))
  roots.push(root)
  const databasePath = join(root, 'main.sqlite')
  writeFileSync(join(root, 'index.html'), '<main>合成患者入口</main>')
  const adminEmail = 'admin898@example.test'
  const passwordHasher = FAST_TEST_PASSWORD_HASHER
  const initialized = await initializeLiveWorld({ databasePath, adminEmail, adminPassword: password, adminDisplayName: '合成管理员', passwordHasher })
  async function open(path: string) {
    const runtime = await createClinMeshRuntime({
      businessNow: () => new Date('2026-08-24T01:00:00Z'),
      databasePath: path, migrationMode: 'verify', passwordHasher, patientRoot: root,
      assembly: { preset: 'p-01', enabledModules: getPresetDefaultEnabledModuleIds({ preset: 'p-01' }) },
      authBaseUrl: origin, trustedOrigins: [origin], authSecret: 'synthetic-auth-secret-898-at-least-32',
      cursorSecret: 'synthetic-cursor-secret-898-at-least-32', dataGovernance: { runtimeDataDir: root, syncOnBoot: false },
    })
    runtimes.push(runtime)
    return runtime
  }
  const runtime = await open(databasePath)
  const departmentId = initialized.hospitalOrganizationId
  runtime.fhir.forModule('hospital-catalog').create(initialized, {
    resourceType: 'Location', id: 'clinic-898', status: 'active', name: '合成诊室',
    managingOrganization: { reference: 'Organization/' + departmentId },
    type: [{ coding: [{ code: 'outpatient-registration', system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/location-purpose' }] }],
  })
  runtime.fhir.forModule('identity').create(initialized, { resourceType: 'PractitionerRole', id: 'practitioner-role-triage-nurse', active: true })
  async function submit(path: string, body: unknown, headers: Record<string, string> = {}) {
    const response = await runtime.app.request(path, { method: 'POST', body: JSON.stringify(body),
      headers: { origin, 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID(), ...headers } })
    expect(response.status, path).toBe(200)
    return response
  }
  async function login(email: string, role: string) {
    const response = await submit('/api/auth/sign-in/email', { email, password })
    return { cookie: response.headers.getSetCookie().map(value => value.split(';')[0]).join('; '), 'X-ClinMesh-Practitioner-Role': role }
  }
  const admin = await login(adminEmail, initialized.admin.practitionerRoleId)
  const email = 'registrar898@example.test'
  const account = await submit('/api/his/v1/identity/staff-accounts', { input: {
    email, displayName: '合成挂号员', roleAssignments: [{ roleCode: 'registrar', departmentId }],
  } }, admin)
  const staff = createStaffAccountResponseSchema.parse(await account.json()).data
  await submit('/api/auth/staff-activation/complete', { activationCode: staff.activationCode, password }, admin)
  const headers = await login(email, staff.roles[0]!.practitionerRoleId)
  const catalog = registrationCatalogSchema.parse(await (await runtime.app.request('/api/his/v1/catalogs/registration', { headers })).json())
  async function register() {
    const created = await submit('/api/his/v1/patients', { expectedVersions: {}, input: {
      name: '合成患者', birthDate: '1990-01-01', gender: 'female', identifier: 'SYN-' + crypto.randomUUID(),
    } }, headers)
    const patient = createPatientResponseSchema.parse(await created.json()).data.patient
    const registration = await submit('/api/his/v1/registrations/actions/register', {
      expectedVersions: { [`Patient/${patient.id}`]: patient.versionId }, input: {
        patientId: patient.id, departmentId, locationId: catalog.locations[0]!.id,
        visitTypeId: catalog.visitTypes[0]!.id, visitDate: catalog.virtualDate,
      },
    }, headers)
    return registrationResponseSchema.parse(await registration.json()).data.registrationId
  }
  return { runtime, open, register, headers }
}

async function sandboxSetup() {
  const runtime = await boot()
  const headers = commandHeaders(await signIn(runtime, 'registrar@demo.clinmesh.local', password))
  const register = async () => (await createRegisteredCase(runtime, password)).registration.registrationId
  return { runtime, open: boot, register, headers }
}

it.each(['live', 'sandbox'] as const)('%s 双患者隔离，退订与外发复核交错，恢复后保留授权', async world => {
  const { runtime, register, headers, open } = world === 'live' ? await liveSetup() : await sandboxSetup()
  const channel = runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT)
  const post = (path: string, input: unknown, cookie = '') => runtime.app.request(prefix + path, {
    method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: JSON.stringify(input),
  })
  async function exchange() {
    const scopeId = await register()
    const { entryToken } = await issued(await runtime.app.request(issuePath, {
      method: 'POST', headers: { ...headers, origin, 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId } }),
    }))
    const response = await post('/exchange', { entryToken })
    expect((await sessionData(response)).scopeId).toBe(scopeId)
    const cookie = response.headers.get('set-cookie')!.split(';')[0]!
    const secret = cookie.split('=')[1]!
    const session = channel.authenticate(secret)
    const read = async () => consentData(await runtime.app.request(prefix + '/consent', { headers: { cookie } }))
    return { session, read, cookie, secret }
  }
  const a = await exchange()
  const b = await exchange()
  expect(a.session.patientId).not.toBe(b.session.patientId)
  expect(() => channel.authenticate(a.secret, b.session)).toThrowError(expect.objectContaining({ status: 403 }))
  const { workspaceId, epoch } = a.session
  const scenarioRunId = channel.withPrevisitIntake(a.secret, a.session, actor => actor.scenarioRunId)
  for (const actorId of ['system:followup', 'actor-system-background', 'actor-previsit-intake-system']) {
    expect(() => runtime.identity.resolveSystemActor({
      workspaceId, epoch, scenarioRunId, actorId, operation: 'identity.patient-channel.opt-out', resource: 'patient-channel-consent',
    })).toThrowError(expect.objectContaining({ code: 'OPERATION_NOT_ALLOWED' }))
  }
  if (world === 'live') {
    await rejected(await runtime.app.request('/fhir/R5/metadata', { headers }), 503, 'MODULE_DISABLED')
  }
  channel.changeConsent(a.session, { status: 'consented', basis: 'signed-a', expectedVersion: 0 })
  expect(await b.read()).toEqual({ status: 'pending' })
  channel.changeConsent(b.session, { status: 'consented', basis: 'signed-b', expectedVersion: 0 })
  const db = runtime.database.driver
  const history = () => db.prepare("SELECT content_json FROM fhir_history WHERE resource_type='Consent' AND resource_id=?").all(b.session.patientId)
  const before = history()
  expect(before).toHaveLength(1)
  await rejected(await post('/consent/opt-out', { patientId: b.session.patientId }, a.cookie), 400)
  const optedOut = expect.objectContaining({ status: 409, code: 'PATIENT_CHANNEL_OPTED_OUT' })
  const outbound = async (committed: Promise<Response> | Response) => {
    channel.assertAutomaticOutbound(a.session)
    expect(await consentData(await committed)).toEqual({ status: 'opted-out' })
    expect(db.transaction(() => channel.assertAutomaticOutbound(a.session)).immediate).toThrowError(optedOut)
  }
  await outbound(post('/consent/opt-out', {}, a.cookie))
  expect(await a.read()).toEqual({ status: 'opted-out' })
  expect(await b.read()).toEqual({ status: 'consented' })
  expect(history()).toEqual(before)
  expect(() => channel.assertAutomaticOutbound(b.session)).not.toThrow()
  const authorityDatabasePath = runtime.database.databasePath
  const backupPath = authorityDatabasePath + '.backup'
  const destinationPath = authorityDatabasePath + '.restored'
  if (world === 'live') {
    await runtime.close()
    runtimes.splice(runtimes.indexOf(runtime), 1)
    await runDatabaseCli(['backup', '--database', authorityDatabasePath, '--output', backupPath], {})
    expect(await runDatabaseCli(['restore', '--authority-database', authorityDatabasePath, '--backup', backupPath,
      '--destination', destinationPath], {})).toMatchObject({ integrity: 'ok' })
  } else {
    const snapshot = await backupDatabase(runtime.database, backupPath)
    expect(await restoreDatabase({ authorityDatabasePath, backupPath, destinationPath, busyTimeoutMs: 5000,
      expectedSchemaVersion: expectedSchemaVersion() })).toEqual(snapshot)
  }
  const restored = (await open(destinationPath)).moduleHost.ports.resolve(PATIENT_CHANNEL_PORT)
  expect(() => restored.authenticate(a.secret)).toThrow()
  expect(() => restored.assertAutomaticOutbound(a.session)).toThrowError(optedOut)
  expect(restored.consentState(b.session)).toEqual({ status: 'consented', version: 1 })
})

async function consentSetup() {
  const fixture = await setup()
  const { runtime, registration, token, post, channel } = fixture
  const exchanged = await post('exchange', { entryToken: await token('previsit', registration.registrationId) })
  await sessionData(exchanged)
  const cookie = exchanged.headers.get('set-cookie')!.split(';')[0]!
  const session = channel.authenticate(cookie.split('=')[1]!)
  const read = () => runtime.app.request(prefix + '/consent', { headers: { cookie } })
  return { ...fixture, cookie, session, read }
}

it('诊前直入仅在本人单次会话授权内有效，保留已有就诊冲突检查', async () => {
  const { runtime, channel, session, cookie, token, post } = await consentSetup()
  const other = await createRegisteredCase(runtime, password)
  const exchanged = await post('exchange', { entryToken: await token('previsit', other.registration.registrationId) })
  await sessionData(exchanged)
  const second = channel.authenticate(exchanged.headers.get('set-cookie')!.split(';')[0]!.split('=')[1]!)
  const secret = cookie.split('=')[1]!
  const denied = expect.objectContaining({ code: 'PATIENT_CHANNEL_SCOPE_DENIED' })
  expect(() => channel.withPrevisitIntake(secret, second, () => true)).toThrowError(denied)
  expect(() => channel.withPrevisitIntake(secret, { ...session, sessionId: second.sessionId }, () => true)).toThrowError(denied)
  const outpatient = runtime.moduleHost.ports.resolve(OUTPATIENT_PORT)
  const replay = channel.withPrevisitIntake(secret, session, context => {
    expect(context.systemScope).toEqual({ patientId: session.patientId, requestId: session.sessionId })
    const intake = (patientId: string, idempotencyKey = session.sessionId) => outpatient.directIntake({
      context, idempotencyKey, expectedVersions: { [`Patient/${patientId}`]: '1' },
      intake: { patientId, initialStatus: 'awaiting-doctor', departmentId: 'department-general-medicine', locationId: 'location-outpatient',
        visitTypeId: 'visit-general', visitDate: '2026-08-24', intakeSource: 'external-sync' },
    })
    expect(() => intake(session.patientId, second.sessionId)).toThrowError(expect.objectContaining({ code: 'ROLE_NOT_ALLOWED' }))
    expect(() => intake(second.patientId)).toThrowError(expect.objectContaining({ code: 'ROLE_NOT_ALLOWED' }))
    expect(() => intake(session.patientId)).toThrowError(expect.objectContaining({ code: 'WORKFLOW_CONFLICT' }))
    return () => intake(session.patientId)
  })
  expect(replay).toThrowError(denied)
  channel.revokePatient(session)
  expect(() => channel.withPrevisitIntake(secret, session, () => true)).toThrowError(expect.objectContaining({ status: 401 }))
})

it('Consent 按患者裁决读、搜与历史，退订保留授权依据', async () => {
  const { channel, runtime, post, token, registrarCookie } = await setup()
  const { patient, doctorCookie, registration, triage } = await createTriagedCase(runtime, password)
  channel.registerResolver('result', () => ({ patientId: patient.id, canIssue: true }))
  const exchanged = await post('exchange', { entryToken: await token('result', 'result-1'), birthDate: '1990-05-10' })
  await sessionData(exchanged)
  const cookie = exchanged.headers.get('set-cookie')!.split(';')[0]!
  const session = channel.authenticate(cookie.split('=')[1]!)
  expect((await runtime.app.request(`/api/his/v1/encounters/${registration.encounterId}/actions/start-first-visit`, {
    method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({
      expectedVersions: { [`Encounter/${registration.encounterId}`]: '2', [`Task/${triage.doctorTaskId}`]: '1' }, input: {},
    }),
  })).status).toBe(200)
  const admin = await signIn(runtime, 'admin@demo.clinmesh.local', password)
  const path = '/' + session.patientId
  const search = '?patient=Patient/' + session.patientId
  const get = (suffix: string, credential = doctorCookie) => runtime.app.request('/fhir/R5/Consent' + suffix, { headers: { cookie: credential } })
  channel.changeConsent(session, { status: 'consented', basis: 'signed-001', expectedVersion: 0 })
  expect((await post('consent/opt-out', {}, cookie)).status).toBe(200)
  const response = await get(path)
  expect(response.status).toBe(200)
  const current = fhirResourceSchema.parse(await response.json())
  expect(current).toMatchObject({ status: 'inactive', decision: 'deny', subject: { reference: 'Patient/' + session.patientId },
    sourceReference: [{ identifier: { value: 'signed-001' } }] })
  expect(fhirBundleSchema.parse(await (await get(search)).json()).entry?.map(e => e.resource)).toEqual([current])
  const history = fhirBundleSchema.parse(await (await get(path + '/_history')).json())
  expect(history.entry?.map(e => e.resource.status)).toEqual(['inactive', 'active'])
  expect((await get(path, cookie)).status).toBe(401)
  expect((await get(path, admin)).status).toBe(404)
  for (const suffix of [path, path + '/_history/1', path + '/_history']) expect((await get(suffix, registrarCookie)).status).toBe(404)
  expect(fhirBundleSchema.parse(await (await get(search, registrarCookie)).json()).entry ?? []).toEqual([])
})

it('通道退订审计失败回滚状态、历史及回执，恢复后重试成功', async () => {
  const { runtime, channel, session, cookie, post, read } = await consentSetup()
  const db = runtime.database.driver
  channel.changeConsent(session, { status: 'consented', basis: 'signed-001', expectedVersion: 0 })
  const before = canonicalStateHash(runtime.database)
  db.exec(`CREATE TEMP TRIGGER fail_consent BEFORE INSERT ON audit_log
    WHEN NEW.operation='identity.patient-channel.opt-out' BEGIN SELECT RAISE(ABORT,'test rollback'); END`)
  expect((await post('consent/opt-out', {}, cookie)).status).toBe(500)
  expect(await consentData(await read())).toEqual({ status: 'consented' })
  expect(canonicalStateHash(runtime.database)).toEqual(before)
  db.exec('DROP TRIGGER fail_consent')
  expect((await post('consent/opt-out', {}, cookie)).status).toBe(200)
  expect(canonicalStateHash(runtime.database)).not.toEqual(before)
  expect(db.prepare("SELECT count(*) AS n FROM fhir_history WHERE resource_type='Consent'").get()).toEqual({ n: 2 })
  expect(getTableOwner('patient_channel_consent')).toBe('identity')
  const authorityDatabasePath = runtime.database.databasePath
  const backupPath = authorityDatabasePath + '.backup'
  const destinationPath = authorityDatabasePath + '.restored'
  const snapshot = await backupDatabase(runtime.database, backupPath)
  expect(await restoreDatabase({ authorityDatabasePath, backupPath, destinationPath, busyTimeoutMs: 5000,
    expectedSchemaVersion: expectedSchemaVersion() })).toEqual(snapshot)
  const restored = await boot(destinationPath)
  const port = restored.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT)
  expect(port.consentState(session)).toEqual({ status: 'opted-out', version: 2 })
  expect(() => port.authenticate(cookie.split('=')[1]!)).toThrow()
  expect(() => port.assertAutomaticOutbound(session)).toThrowError(expect.objectContaining({ code: 'PATIENT_CHANNEL_OPTED_OUT' }))
})

it('外发复核要求合法依据，退订使旧授权失效，死亡关闭不可逆', async () => {
  const { channel, session, cookie, post, read } = await consentSetup()
  const check = () => channel.assertAutomaticOutbound(session)
  const grant = (version: number, basis = 'signed-001') => channel.changeConsent(session, { status: 'consented', basis, expectedVersion: version })
  expect(check).toThrowError(expect.objectContaining({ status: 409 }))
  expect(() => grant(0, ' ')).toThrow()
  grant(0)
  expect(check).not.toThrow()
  expect(await consentData(await read())).toEqual({ status: 'consented' })
  expect((await post('consent/opt-out', {}, cookie)).status).toBe(200)
  expect(check).toThrowError(expect.objectContaining({ code: 'PATIENT_CHANNEL_OPTED_OUT', status: 409 }))
  expect(() => grant(1)).toThrow()
  grant(2, 'signed-002')
  channel.closeForDeath(session)
  expect(() => grant(3)).toThrow()
  expect(() => grant(4)).toThrow()
  expect(check).toThrowError(expect.objectContaining({ code: 'PATIENT_CHANNEL_DEATH_CLOSED' }))
  await rejected(await read(), 401)
})

it('退订主体限有效会话与本人，不允许后台、诊前、随访、伪造对象代办', async () => {
  const { runtime, session, channel, registrarCookie } = await consentSetup()
  const { workspaceId, epoch, patientId, sessionId } = session
  const { scenarioRunId } = (await runtime.identity.resolveSessionContext(new Headers({ cookie: registrarCookie }))).actor
  const input = { workspaceId, epoch, scenarioRunId, actorId: 'system:patient-channel',
    operation: 'identity.patient-channel.opt-out', resource: 'patient-channel-consent',
    systemScope: { patientId, requestId: sessionId } }
  for (const actorId of ['actor-system-background', 'actor-previsit-intake-system', 'system:followup']) {
    expect(() => runtime.identity.resolveSystemActor({ ...input, actorId })).toThrow()
  }
  expect(() => runtime.identity.resolveSystemActor({ ...input, resource: 'outpatient-case' })).toThrow()
  expect(() => runtime.identity.resolveSystemActor({ ...input, operation: 'outpatient.case.direct-intake' })).toThrow()
  expect(() => runtime.identity.resolveSystemActor({ ...input, systemScope: undefined })).toThrow()
  expect(() => runtime.identity.resolveSystemActor({ ...input, systemScope: { patientId: 'other', requestId: sessionId } })).toThrow()
  channel.revokePatient(session)
  expect(() => runtime.identity.resolveSystemActor(input)).toThrow()
})

it('全渠道退订在有效会话内幂等，只记一次系统主体审计', async () => {
  const { runtime, read, post, cookie, channel, session } = await consentSetup()
  const optOut = () => post('consent/opt-out', {}, cookie)
  await rejected(await post('consent/opt-out', { patientId: 'other', actorId: 'system:patient-channel' }, cookie), 400)
  await rejected(await post('consent/opt-out', {}, cookie, 'https://wrong.invalid'), 403)
  const responses = await Promise.all([optOut(), optOut()])
  for (const response of [...responses, await read()]) {
    expect(await consentData(response)).toEqual({ status: 'opted-out' })
  }
  expect(runtime.database.driver.prepare(`SELECT actor_id FROM audit_log
    WHERE operation='identity.patient-channel.opt-out'`).all()).toEqual([{ actor_id: 'system:patient-channel' }])
  channel.revokePatient(session)
  await rejected(await optOut(), 401)
})

it('通道同意不从兑换推定，患者只能读本人状态', async () => {
  const { read, runtime } = await consentSetup()
  await rejected(await runtime.app.request(prefix + '/consent'), 401)
  const response = await read()
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await consentData(response)).toEqual({ status: 'pending' })
})

it('未接入拒绝签发；结果及随访从患者资源核对出生日期，失败跨请求，锁定不可换领绕过', async () => {
  const { channel, patient, issue, token, post } = await setup()
  // followup 已由 longitudinal-care 正式注册：无对应工作项拒绝签发，且重复注册 fail-closed
  await rejected(await issue('followup', 'missing-work-item'), 403, 'PATIENT_CHANNEL_SCOPE_DENIED')
  expect(() => channel.registerResolver('followup', () => ({ patientId: patient.id, canIssue: true })))
    .toThrow('Duplicate patient channel resolver: followup')
  for (const kind of ['result'] as const) {
    await rejected(await issue(kind, 'r'), 403, 'PATIENT_CHANNEL_SCOPE_DENIED')
    channel.registerResolver(kind, target => ({ patientId: patient.id, canIssue: target.scopeId !== 'forbidden' }))
    await rejected(await issue(kind, 'forbidden'), 403, 'PATIENT_CHANNEL_SCOPE_DENIED')
    const entryToken = await token(kind, 'r')
    const birthDate = '1990-05-10'
    await rejected(await post('exchange', { entryToken, birthDate }, '', 'https://other.invalid'), 403, 'CSRF_REJECTED')
    await rejected(await post('exchange', { entryToken, verified: true }), 400, 'INVALID_INPUT')
    for (const value of [undefined, '2001-01-01', '2002-02-02', '2003-03-03', '2004-04-04', birthDate]) {
      const response = await post('exchange', { entryToken, birthDate: value })
      const body = await rejected(response, 401, 'PATIENT_CHANNEL_VERIFICATION_FAILED')
      expect(body).not.toContain(birthDate)
    }
    await rejected(await issue(kind, 'r'), 401, 'PATIENT_CHANNEL_VERIFICATION_FAILED')
    const old = await token(kind, 'other')
    const fresh = await token(kind, 'other')
    await rejected(await post('exchange', { entryToken: old, birthDate }), 401, 'PATIENT_CHANNEL_ENTRY_INVALID')
    expect(await sessionData(await post('exchange', { entryToken: fresh, birthDate }))).toMatchObject({ verified: true, scopeKind: kind })
  }
})

it('患者 Cookie 不作职工认证，会话绑定患者、事项与当前轮次，额度独立，吊销立即失效', async () => {
  const { runtime, channel, patient, registration, token, post } = await setup()
  const scopeId = registration.registrationId
  const entryToken = await token('previsit', scopeId)
  const exchanged = await post('exchange', { entryToken })
  await sessionData(exchanged)
  const cookie = exchanged.headers.get('set-cookie')!.split(';')[0]!
  const secret = cookie.slice(cookie.indexOf('=') + 1)
  await rejected(await runtime.app.request('/api/auth/context', { headers: { cookie } }), 401)
  await rejected(await post('verify', { birthDate: '1990-05-10' }, cookie), 403, 'PATIENT_CHANNEL_SCOPE_DENIED')
  const session = channel.authenticate(secret)
  expect(session).toMatchObject({ scopeId, patientId: patient.id, verified: false })
  expect(() => channel.authenticate(secret, { ...session, scopeId: 'other' })).toThrowError(expect.objectContaining({ code: 'PATIENT_CHANNEL_SCOPE_DENIED' }))
  expect(() => channel.authenticate(secret, { ...session, patientId: 'other' })).toThrowError(expect.objectContaining({ status: 403 }))
  const start = Date.now()
  const now = vi.spyOn(Date, 'now').mockReturnValue(start)
  const limit = expect.objectContaining({ status: 429, code: 'PATIENT_CHANNEL_RATE_LIMITED' })
  for (let minute = 0; minute < 10; minute++) {
    now.mockReturnValue(start + minute * 60_000)
    if (minute < 5) {
      for (let i = 0; i < 4; i++) channel.authenticate(secret, session, 'upload')
    }
    expect(() => channel.authenticate(secret, session, 'upload')).toThrowError(limit)
    for (let i = 0; i < 30; i++) channel.authenticate(secret, session, 'write')
    expect(() => channel.authenticate(secret, session, 'write')).toThrowError(limit)
  }
  now.mockReturnValue(start + 600_000)
  expect(() => channel.authenticate(secret, session, 'write')).toThrowError(limit)
  channel.registerResolver('result', () => ({ patientId: patient.id, canIssue: true }))
  const other = await post('exchange', { entryToken: await token('result', 'second'), birthDate: '1990-05-10' })
  await sessionData(other)
  const second = other.headers.get('set-cookie')!.split(';')[0]!.split('=')[1]!
  for (const usage of ['write', 'upload'] as const) expect(channel.authenticate(second, undefined, usage).scopeId).toBe('second')
  channel.revokePatient(session)
  expect(() => channel.authenticate(secret)).toThrowError(expect.objectContaining({ status: 401 }))
})

it('入口与来源分别限流，伪造转发头不能切换来源', async () => {
  const { runtime, registration, token, post } = await setup()
  const entryToken = await token('previsit', registration.registrationId)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now())
  for (let i = 0; i < 6; i++) await rejected(await post('exchange', { entryToken: 'wrong' }), 401, 'PATIENT_CHANNEL_ENTRY_INVALID')
  await rejected(await post('exchange', { entryToken: 'wrong' }), 429, 'PATIENT_CHANNEL_RATE_LIMITED')
  for (let i = 7; i < 60; i++) await rejected(await post('exchange', { entryToken: `wrong${i}` }), 401, 'PATIENT_CHANNEL_ENTRY_INVALID')
  const blocked = await runtime.app.request(`${prefix}/exchange`, { method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.99' }, body: JSON.stringify({ entryToken }) })
  await rejected(blocked, 429, 'PATIENT_CHANNEL_RATE_LIMITED')
})

it('0168 非权威哈希隔离，备份无可复用明文，恢复不复活入口及会话', async () => {
  const { runtime, registration, token, post, patient, channel } = await setup()
  expect(getTableOwner('patient_channel_session')).toBe('identity')
  channel.registerResolver('result', () => ({ patientId: patient.id, canIssue: true }))
  const pending = await token('result', 'sandbox')
  const entryToken = await token('previsit', registration.registrationId)
  const before = canonicalStateHash(runtime.database)
  const response = await post('exchange', { entryToken })
  await sessionData(response)
  const secret = response.headers.get('set-cookie')!.split(';')[0]!.split('=')[1]!
  const authorityDatabasePath = runtime.database.databasePath
  const backupPath = `${authorityDatabasePath}.backup`
  const destinationPath = `${authorityDatabasePath}.restored`
  const snapshot = await backupDatabase(runtime.database, backupPath)
  expect(snapshot.canonicalStateHash).toBe(before)
  const bytes = readFileSync(backupPath)
  for (const value of [entryToken, pending, secret]) expect(bytes.includes(value)).toBe(false)
  expect(await restoreDatabase({ authorityDatabasePath, backupPath, destinationPath, busyTimeoutMs: 5000,
    expectedSchemaVersion: expectedSchemaVersion() })).toEqual(snapshot)
  const restored = openClinMeshDatabase({ databasePath: destinationPath, busyTimeoutMs: 5000 })
  try {
    expect(restored.driver.prepare('SELECT count(*) AS n FROM patient_channel_session WHERE revoked_at IS NULL').get()).toEqual({ n: 0 })
  } finally { restored.close() }
})

it.each(['过期', '备份恢复'])('%s后换领同一事项不能绕过锁定', async mode => {
  const { runtime, channel, patient, token, post, issue } = await setup()
  const resolve = () => ({ patientId: patient.id, canIssue: true })
  channel.registerResolver('result', resolve)
  const entryToken = await token('result', 'locked')
  for (let i = 0; i < 5; i++) {
    await rejected(await post('exchange', { entryToken, birthDate: '2000-01-01' }), 401, 'PATIENT_CHANNEL_VERIFICATION_FAILED')
  }
  await rejected(await issue('result', 'locked'), 401, 'PATIENT_CHANNEL_VERIFICATION_FAILED')
  if (mode === '过期') {
    const actor = (await runtime.identity.resolveSessionContext(new Headers({ cookie: await signIn(runtime, 'registrar@demo.clinmesh.local', password) }))).actor
    const clock = runtime.commands.businessClock
    clock.advanceTo(actor, new Date(Date.parse(clock.now(actor)) + 7 * 86_400_000).toISOString())
    await rejected(await issue('result', 'locked'), 401, 'PATIENT_CHANNEL_VERIFICATION_FAILED')
    return
  }
  const authorityDatabasePath = runtime.database.databasePath
  const backupPath = `${authorityDatabasePath}.backup`
  const destinationPath = `${authorityDatabasePath}.restored`
  const snapshot = await backupDatabase(runtime.database, backupPath)
  expect(await restoreDatabase({ authorityDatabasePath, backupPath, destinationPath, busyTimeoutMs: 5000,
    expectedSchemaVersion: expectedSchemaVersion() })).toEqual(snapshot)
  const restored = await boot(destinationPath)
  restored.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT).registerResolver('result', resolve)
  const cookie = await signIn(restored, 'registrar@demo.clinmesh.local', password)
  await rejected(await restored.app.request(issuePath, { method: 'POST', headers: commandHeaders(cookie),
    body: JSON.stringify({ input: { scopeKind: 'result', scopeId: 'locked' } }),
  }), 401, 'PATIENT_CHANNEL_VERIFICATION_FAILED')
})

it('复诊在兑换后可选核对，挂号失效后即使已核对也不能访问', async () => {
  const { runtime, registration, token, post, channel } = await setup()
  runtime.database.driver.prepare(`INSERT INTO registration
    (workspace_id,epoch,registration_id,case_id,registration_number,patient_id,encounter_id,visit_type_id,visit_date,status,created_at)
    SELECT workspace_id,epoch,'prior',case_id,'prior',patient_id,encounter_id,visit_type_id,'2026-08-23','completed',created_at
    FROM registration WHERE registration_id=?`).run(registration.registrationId)
  const entryToken = await token('previsit', registration.registrationId)
  const response = await post('exchange', { entryToken })
  await sessionData(response)
  const cookie = response.headers.get('set-cookie')!.split(';')[0]!
  const secret = cookie.split('=')[1]!
  expect(channel.authenticate(secret).verified).toBe(false)
  await rejected(await post('verify', { birthDate: '1990-05-11' }, cookie), 401, 'PATIENT_CHANNEL_VERIFICATION_FAILED')
  expect(channel.authenticate(secret).verified).toBe(false)
  expect((await sessionData(await post('verify', { birthDate: '1990-05-10' }, cookie))).verified).toBe(true)
  expect(channel.authenticate(secret).verified).toBe(true)
  runtime.database.driver.prepare("UPDATE registration SET status='cancelled' WHERE registration_id=?").run(registration.registrationId)
  expect(() => channel.authenticate(secret)).toThrowError(expect.objectContaining({ status: 401 }))
  await rejected(await runtime.app.request(prefix + '/documents', {
    method: 'POST',
    headers: { origin, cookie, 'x-patient-page': response.headers.get('x-patient-page')!,
      'content-type': 'image/jpeg', 'idempotency-key': crypto.randomUUID() },
    body: new Uint8Array(jpeg.encode({ data: Buffer.alloc(16), width: 2, height: 2 }).data),
  }), 401, 'PATIENT_CHANNEL_VISIT_ENDED')
})

it('业务时间到就诊日结束和七天边界立即失效，切代后旧入口无效', async () => {
  const { runtime, registration, token, post, channel, patient } = await setup()
  const entryToken = await token('previsit', registration.registrationId)
  const response = await post('exchange', { entryToken })
  await sessionData(response)
  const secret = response.headers.get('set-cookie')!.split(';')[0]!.split('=')[1]!
  const session = channel.authenticate(secret)
  channel.registerResolver('result', () => ({ patientId: patient.id, canIssue: true }))
  const clock = runtime.commands.businessClock
  const start = Date.parse(clock.now(session))
  const result = await token('result', 'report')
  clock.advanceTo(session, session.expiresAt)
  expect(() => channel.authenticate(secret)).toThrowError(expect.objectContaining({ status: 401 }))
  clock.advanceTo(session, new Date(start + 7 * 86_400_000).toISOString())
  await rejected(await post('exchange', { entryToken: result, birthDate: '1990-05-10' }), 401, 'PATIENT_CHANNEL_ENTRY_INVALID')
  const pending = await token('result', 'next')
  runtime.database.driver.prepare('UPDATE workspace SET active_epoch=NULL WHERE workspace_id=?').run(session.workspaceId)
  await rejected(await post('exchange', { entryToken: pending, birthDate: '1990-05-10' }), 401, 'PATIENT_CHANNEL_ENTRY_INVALID')
})

it('live 不提供对讲网页、受限会话读写或切换操作', async () => {
  const { runtime } = await liveSetup()
  const regular = await runtime.app.request('/p/results')
  expect(regular.status).toBe(200)
  expect(await regular.text()).toContain('合成患者入口')
  for (const [method, path] of [
    ['GET', '/p/roleplay'], ['GET', '/api/patient-channel/roleplay'],
    ['POST', '/api/patient-channel/roleplay'], ['POST', '/api/his/v1/admin/consultation-mode'],
  ] as const) {
    expect((await runtime.app.request(path, { method })).status).toBe(404)
  }
})

it('逐项采信原件时核实本人、版本和单位，核验与入账同事务，归档后退出计算', async () => {
  const runtime = await boot()
  const { registration, triage, doctorCookie, caseId, registrarCookie } = await createTriagedCase(runtime, password)
  const { entryToken } = await issued(await runtime.app.request(issuePath, { method: 'POST', headers: commandHeaders(registrarCookie),
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: registration.registrationId } }) }))
  const exchange = await runtime.app.request(`${prefix}/exchange`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ entryToken }) })
  const session = exchange.headers.get('set-cookie')!.split(';')[0]!
  const scope = runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT).authenticate(session.split('=')[1]!)
  const baseline = hospitalProjections(runtime)
  const image = jpeg.encode({ data: Buffer.alloc(16), width: 2, height: 2 }).data
  const uploaded = await runtime.app.request(`${prefix}/documents`, { method: 'POST', headers: { origin, cookie: session,
    'x-document-institution': encodeURIComponent('合成体检中心'), 'x-document-date': '2026-08-23',
    'x-patient-page': scope.sessionId, 'content-type': 'image/jpeg', 'idempotency-key': crypto.randomUUID() }, body: new Uint8Array(image) })
  const { documentId } = documentReceiptSchema.parse(await uploaded.json())
  expect(hospitalProjections(runtime)).toEqual(baseline)
  const path = `/api/his/v1/doctor/cases/${caseId}/external-documents`
  const read = (version: string | number = 1, cookie = doctorCookie) => runtime.app.request(`/api/clinical-evidence/cases/${caseId}/originals/${documentId}/${version}`, { headers: { cookie } })
  await rejected(await read(), 403)
  const start = await runtime.app.request(`/api/his/v1/encounters/${registration.encounterId}/actions/start-first-visit`, {
    method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({ expectedVersions: {
      [`Encounter/${registration.encounterId}`]: '2', [`Task/${triage.doctorTaskId}`]: '1' }, input: {} }),
  })
  expect(start.status).toBe(200)
  const list = () => runtime.app.request(path, { headers: { cookie: doctorCookie } })
  expect(await (await list()).json()).toMatchObject({ documents: [{ documentId, institution: '合成体检中心', date: '2026-08-23' }] })
  const key = crypto.randomUUID()
  const input = { documentId, version: 1, patientId: scope.patientId, metric: '2160-0', value: 1.2, unit: 'mg/dL', page: 1,
    institution: '合成体检中心', date: '2026-08-23', decision: 'adopt', previousFactId: null }
  const review = (patch: object, id = crypto.randomUUID(), cookie = doctorCookie) => runtime.app.request(path + '/review', {
    method: 'POST', headers: { ...commandHeaders(cookie), 'idempotency-key': id }, body: JSON.stringify({ input: { ...input, ...patch } }),
  })
  const facts = async () => {
    const result = await runtime.app.request(`/api/his/v1/outpatient/cases/${caseId}/clinical-fact-ledger`, { headers: { cookie: doctorCookie } })
    return clinicalFactLedgerSchema.parse(await result.json()).facts.filter(item => item.provenance.recordId === 'DocumentReference/' + documentId)
  }
  expect((await review({ unit: 'mmol/L' })).status).toBe(400)
  expect((await review({ patientId: 'another' })).status).toBe(403)
  expect((await review({ version: 2 })).status).toBe(409)
  expect((await review({}, crypto.randomUUID(), registrarCookie)).status).toBe(403)
  expect((await review({ decision: 'ignore' })).status).toBe(200)
  expect(await facts()).toEqual([])
  const db = runtime.database.driver
  db.exec("CREATE TEMP TRIGGER reject_verify BEFORE INSERT ON clinical_fact_verification BEGIN SELECT RAISE(ABORT,'synthetic'); END")
  expect((await review({}, key)).status).toBeGreaterThanOrEqual(400)
  expect(await facts()).toEqual([])
  db.exec('DROP TRIGGER reject_verify')
  const accepted = await review({}, key)
  const result = await accepted.json()
  expect(accepted.status, JSON.stringify(result)).toBe(200)
  expect(await (await review({}, key)).json()).toEqual(result)
  expect(await facts()).toMatchObject([{ eligibleForScoringAndRedLine: true, institutionScope: 'external',
    value: { normalizedValue: { value: 1.2, unit: 'mg/dL' } } }])
  expect((await review({ value: 1.3 })).status).toBe(409)
  expect((await review({ value: 1.3, previousFactId: result.data.factId })).status).toBe(200)
  expect((await facts()).filter(fact => fact.eligibleForScoringAndRedLine)).toMatchObject([{ value: { normalizedValue: { value: 1.3 } } }])
  const originalExpiry = db.prepare('SELECT expires_at FROM patient_document WHERE document_id=?').get(documentId) as { expires_at: number }
  db.prepare('UPDATE patient_document SET expires_at=0 WHERE document_id=?').run(documentId)
  expect((await facts()).some(fact => fact.eligibleForScoringAndRedLine)).toBe(false)
  expect((await review({ metric: '13457-7' })).status).toBe(409)
  db.prepare('UPDATE patient_document SET expires_at=? WHERE document_id=?').run(originalExpiry.expires_at, documentId)
  expect((await runtime.app.request(path + '/archive', { method: 'POST', headers: commandHeaders(doctorCookie),
    body: JSON.stringify({ input: { documentId, version: 1 } }) })).status).toBe(200)
  expect((await facts()).some(fact => fact.eligibleForScoringAndRedLine)).toBe(false)
})

it.each(['前降支近段可见斑块', '未见明显斑块', null])('本次挂号文字原件在接诊后单独核实与采信，缺页仅建人工补件任务 · %s', async finding => {
  const runtime = await boot()
  const { registration, triage, doctorCookie, caseId, registrarCookie } = await createTriagedCase(runtime, password)
  const material = { institution: '合成医院', title: '冠脉 CTA', date: '2026-08-23', page: 2, finding }
  runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT).attachPatientMaterialReader?.(input =>
    input.registrationId === registration.registrationId ? material : undefined)
  const { entryToken } = await issued(await runtime.app.request(issuePath, { method: 'POST', headers: commandHeaders(registrarCookie),
    body: JSON.stringify({ input: { scopeKind: 'previsit', scopeId: registration.registrationId } }) }))
  const exchange = await runtime.app.request(`${prefix}/exchange`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ entryToken }) })
  const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!
  const scope = runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT).authenticate(cookie.split('=')[1]!)
  const headers = { origin, cookie, 'x-patient-page': scope.sessionId, 'idempotency-key': crypto.randomUUID() }
  const available = await runtime.app.request(prefix + '/documents', { headers })
  expect(await available.json()).toMatchObject({ materialTitle: material.title, documents: [] })
  const submit = () => runtime.app.request(prefix + '/documents/material', { method: 'POST', headers })
  const receipt = documentReceiptSchema.parse(await (await submit()).json())
  expect(await (await submit()).json()).toEqual(receipt)
  const path = `/api/his/v1/doctor/cases/${caseId}/external-documents`
  const list = () => runtime.app.request(path, { headers: { cookie: doctorCookie } })
  await rejected(await list(), 403)
  const start = await runtime.app.request(`/api/his/v1/encounters/${registration.encounterId}/actions/start-first-visit`, {
    method: 'POST', headers: commandHeaders(doctorCookie), body: JSON.stringify({ expectedVersions: {
      [`Encounter/${registration.encounterId}`]: '2', [`Task/${triage.doctorTaskId}`]: '1' }, input: {} }),
  })
  expect(start.status).toBe(200)
  expect(await (await list()).json()).toMatchObject({ documents: [{ ...receipt, institution: material.institution, accepted: [] }] })
  const original = await runtime.app.request(`/api/clinical-evidence/cases/${caseId}/originals/${receipt.documentId}/1`, { headers: { cookie: doctorCookie } })
  expect(await original.json()).toEqual({ ...material, patientId: scope.patientId })
  const submitReview = (decision: string, key = crypto.randomUUID()) => runtime.app.request(path + '/review', {
    method: 'POST', headers: { ...commandHeaders(doctorCookie), 'idempotency-key': key },
    body: JSON.stringify({ input: { ...receipt, patientId: scope.patientId, metric: 'external-report-finding', decision, page: material.page } }),
  })
  const facts = async () => {
    const result = await runtime.app.request(`/api/his/v1/outpatient/cases/${caseId}/clinical-fact-ledger`, { headers: { cookie: doctorCookie } })
    return clinicalFactLedgerSchema.parse(await result.json()).facts.filter(item => item.provenance.recordId === 'DocumentReference/' + receipt.documentId)
  }
  expect((await submitReview('adopt')).status).toBe(409)
  if (finding === null) {
    expect((await submitReview('verify')).status).toBe(409)
    expect((await submitReview('request-supplement')).status).toBe(200)
    expect(await (await list()).json()).toMatchObject({ documents: [{ ...receipt, supplementOwner: expect.any(String), accepted: [] }] })
    expect(await facts()).toEqual([])
    return
  }
  expect((await submitReview('verify')).status).toBe(200)
  expect(await facts()).toEqual([])
  const key = crypto.randomUUID()
  const review = await submitReview('adopt', key)
  expect(review.status).toBe(200)
  expect(await (await submitReview('adopt', key)).json()).toEqual(await review.json())
  expect(await facts()).toMatchObject([{ category: 'examination', eligibleForScoringAndRedLine: true,
    provenance: { reportedFact: { subjectId: caseId }, sourceSystemId: 'clinmesh-external-manual-entry' },
    value: { rawText: expect.stringContaining(finding) } }])
})

it('诊前重签拒绝旧票和旧会话，退号只向匹配页面返回结束原因', async () => {
  const { runtime, registration, token, post } = await setup()
  const issue = () => token('previsit', registration.registrationId)
  const old = await issue()
  const exchange = async () => {
    const response = await post('exchange', { entryToken: await issue() })
    await sessionData(response)
    return { cookie: response.headers.get('set-cookie')!.split(';')[0]!, 'x-patient-page': response.headers.get('x-patient-page')! }
  }
  const read = (headers: Record<string, string>) => runtime.app.request(prefix + '/previsit/task', { headers })
  const first = await exchange()
  await rejected(await post('exchange', { entryToken: old }), 401, 'PATIENT_CHANNEL_ENTRY_REPLACED')
  const current = await exchange()
  await rejected(await read(first), 401, 'PATIENT_CHANNEL_ENTRY_REPLACED')
  runtime.database.driver.prepare("UPDATE registration SET status='cancelled' WHERE registration_id=?").run(registration.registrationId)
  await rejected(await read({ ...first, cookie: current.cookie }), 403, 'PATIENT_CHANNEL_SCOPE_DENIED')
  const body = await rejected(await read(current), 401, 'PATIENT_CHANNEL_VISIT_ENDED')
  expect(body).not.toContain(registration.registrationId)
})
