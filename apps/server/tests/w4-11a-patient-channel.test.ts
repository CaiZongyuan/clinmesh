import { backupDatabase, canonicalStateHash, expectedSchemaVersion, openClinMeshDatabase, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { apiErrorSchema } from '@clinmesh/contracts/his'
import { patientSessionSchema } from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { getTableOwner } from '../src/kernel/index.ts'
import { PATIENT_CHANNEL_PORT } from '../src/modules/identity/ports.ts'
import { afterEach, expect, it, vi } from 'vitest'
import { commandHeaders, createRegisteredCase, signIn } from './fixtures/outpatient-workflow-http-helpers.ts'

const roots: string[] = []
const runtimes: Awaited<ReturnType<typeof createClinMeshRuntime>>[] = []
const issuePath = '/api/his/v1/identity/patient-channel/entries'
const prefix = '/api/patient-channel'
const origin = 'http://localhost'
const password = 'Test-patient-channel-897-Aa1!'

afterEach(async () => {
  vi.restoreAllMocks()
  for (const runtime of runtimes.splice(0)) await runtime.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function boot(path?: string) {
  if (!path) roots.push(mkdtempSync(join(tmpdir(), 'clinmesh-patient-channel-')))
  const runtime = await createClinMeshRuntime({
    databasePath: path ?? join(roots.at(-1)!, 'main.sqlite'), migrationMode: 'apply',
    authBaseUrl: origin, trustedOrigins: [origin], demoPassword: password,
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
  })
  runtimes.push(runtime)
  return runtime
}

async function issued(response: Response) {
  expect(response.status).toBe(200)
  const receipt = issueEntryResponseSchema.parse(await response.json())
  expect(receipt.entryToken?.length).toBeGreaterThanOrEqual(40)
  return { ...receipt, entryToken: receipt.entryToken! }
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
  const { entryToken, ...receipt } = await issued(response)
  const { data } = receipt
  expect(data.expiresAt).toBe('2026-08-24T16:00:00.000Z')
  const replay = await issue()
  expect(replay.status).toBe(200)
  const body = await replay.json()
  expect(body).not.toHaveProperty('entryToken')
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

async function setup() {
  const runtime = await boot()
  const { patient, registration, registrarCookie } = await createRegisteredCase(runtime, password)
  const channel = runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT)
  const issue = async (scopeKind: string, scopeId: string) => runtime.app.request(issuePath, {
    method: 'POST', headers: commandHeaders(registrarCookie), body: JSON.stringify({ input: { scopeKind, scopeId } }),
  })
  const token = async (kind: string, id: string) => (await issued(await issue(kind, id))).entryToken
  const post = (path: string, input: unknown, cookie = '', source = origin) => runtime.app.request(`${prefix}/${path}`, {
    method: 'POST', headers: { cookie, origin: source, 'content-type': 'application/json' }, body: JSON.stringify(input),
  })
  return { runtime, channel, patient, registration, issue, token, post }
}

it('未接入拒绝签发；结果及随访从患者资源核对出生日期，失败跨请求，锁定不可换领绕过', async () => {
  const { channel, patient, issue, token, post } = await setup()
  for (const kind of ['result', 'followup'] as const) {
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
  channel.registerResolver('roleplay', () => ({ patientId: patient.id, canIssue: true }))
  const other = await post('exchange', { entryToken: await token('roleplay', 'second') })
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
  channel.registerResolver('roleplay', () => ({ patientId: patient.id, canIssue: true }))
  const pending = await token('roleplay', 'sandbox')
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
