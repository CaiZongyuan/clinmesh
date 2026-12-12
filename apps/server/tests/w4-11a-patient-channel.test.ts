import { backupDatabase, canonicalStateHash, expectedSchemaVersion, openClinMeshDatabase, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'
import { readFileSync } from 'node:fs'
import { getTableOwner } from '../src/kernel/index.ts'
import { PATIENT_CHANNEL_PORT } from '../src/modules/identity/ports.ts'
import { afterEach, expect, it } from 'vitest'
import { z } from 'zod'
import { commandHeaders, createOutpatientWorkflowHarness, createRegisteredCase } from './fixtures/outpatient-workflow-http-helpers.ts'

const harness = createOutpatientWorkflowHarness()
afterEach(harness.cleanup)
const issuePath = '/api/his/v1/identity/patient-channel/entries'
const prefix = '/api/patient-channel'
const origin = 'http://localhost'

it('人类挂号员签发诊前入口，回执不重发令牌，并发兑换只建立一个独立会话', async () => {
  const { runtime, password } = await harness.paymentTestRuntime()
  const { registration, registrarCookie } = await createRegisteredCase(runtime, password)
  const input = { scopeKind: 'previsit', scopeId: registration.registrationId }
  const headers = commandHeaders(registrarCookie)
  const issue = () => runtime.app.request(issuePath, { method: 'POST', headers, body: JSON.stringify({ input }) })
  const response = await issue()
  expect(response.status).toBe(200)
  const { entryToken, data } = z.object({ entryToken: z.string().min(40), data: z.object({ expiresAt: z.string() }) }).parse(await response.json())
  expect(data.expiresAt).toBe('2026-08-24T16:00:00.000Z')
  expect(await (await issue()).json()).not.toHaveProperty('entryToken')
  const exchange = () => runtime.app.request(`${prefix}/exchange`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ entryToken }),
  })
  const responses = await Promise.all([exchange(), exchange()])
  expect(responses.map(r => r.status).sort()).toEqual([200, 401])
  const ok = responses.find(r => r.ok)!
  expect(await ok.json()).toEqual({ ...input, verified: false, expiresAt: data.expiresAt })
  const cookie = ok.headers.get('set-cookie')
  for (const attr of ['Path=/api/patient-channel', 'HttpOnly', 'SameSite=Strict']) expect(cookie).toContain(attr)
  expect(await responses.find(r => !r.ok)!.text()).toContain('PATIENT_CHANNEL_ENTRY_INVALID')
})

async function setup() {
  const { runtime, password } = await harness.paymentTestRuntime()
  const { patient, registration, registrarCookie } = await createRegisteredCase(runtime, password)
  const channel = runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT)
  const issue = async (scopeKind: string, scopeId: string) => runtime.app.request(issuePath, {
    method: 'POST', headers: commandHeaders(registrarCookie), body: JSON.stringify({ input: { scopeKind, scopeId } }),
  })
  const token = async (kind: string, id: string) => z.object({ entryToken: z.string() }).parse(await (await issue(kind, id)).json()).entryToken
  const post = (path: string, input: unknown, cookie = '', source = origin) => runtime.app.request(`${prefix}/${path}`, {
    method: 'POST', headers: { cookie, origin: source, 'content-type': 'application/json' }, body: JSON.stringify(input),
  })
  return { runtime, channel, patient, registration, issue, token, post }
}

it('未接入拒绝签发；结果及随访从患者资源核对出生日期，失败跨请求，锁定不可换领绕过', async () => {
  const { channel, patient, issue, token, post } = await setup()
  for (const kind of ['result', 'followup'] as const) {
    expect((await issue(kind, 'r')).status).toBe(403)
    channel.registerResolver(kind, target => ({ patientId: patient.id, canIssue: target.scopeId !== 'forbidden' }))
    expect((await issue(kind, 'forbidden')).status).toBe(403)
    const entryToken = await token(kind, 'r')
    const birthDate = '1990-05-10'
    expect((await post('exchange', { entryToken, birthDate }, '', 'https://other.invalid')).status).toBe(403)
    expect((await post('exchange', { entryToken, verified: true })).status).toBe(400)
    for (const value of [undefined, '2001-01-01', '2002-02-02', '2003-03-03', '2004-04-04', birthDate]) {
      const response = await post('exchange', { entryToken, birthDate: value })
      expect(response.status).toBe(401)
      const body = await response.text()
      expect(body).toContain('PATIENT_CHANNEL_VERIFICATION_FAILED')
      expect(body).not.toContain(birthDate)
    }
    expect((await issue(kind, 'r')).status).toBe(401)
    const old = await token(kind, 'other')
    const fresh = await token(kind, 'other')
    expect(await (await post('exchange', { entryToken: old, birthDate })).text()).toContain('PATIENT_CHANNEL_ENTRY_INVALID')
    expect(await (await post('exchange', { entryToken: fresh, birthDate })).json()).toMatchObject({ verified: true, scopeKind: kind })
  }
})

it('患者 Cookie 不作职工认证，会话绑定患者、事项与当前轮次，额度独立，吊销立即失效', async () => {
  const { runtime, channel, patient, registration, token, post } = await setup()
  const scopeId = registration.registrationId
  const entryToken = await token('previsit', scopeId)
  const exchanged = await post('exchange', { entryToken })
  const cookie = exchanged.headers.get('set-cookie')!.split(';')[0]!
  const secret = cookie.slice(cookie.indexOf('=') + 1)
  expect((await runtime.app.request('/api/auth/context', { headers: { cookie } })).status).toBe(401)
  expect((await post('verify', { birthDate: '1990-05-10' }, cookie)).status).toBe(403)
  const session = channel.authenticate(secret)
  expect(session).toMatchObject({ scopeId, patientId: patient.id, verified: false })
  expect(() => channel.authenticate(secret, { ...session, scopeId: 'other' })).toThrowError(expect.objectContaining({ code: 'PATIENT_CHANNEL_SCOPE_DENIED' }))
  expect(() => channel.authenticate(secret, { ...session, patientId: 'other' })).toThrowError(expect.objectContaining({ status: 403 }))
  for (let i = 0; i < 4; i++) channel.authenticate(secret, session, 'upload')
  expect(() => channel.authenticate(secret, session, 'upload')).toThrowError(expect.objectContaining({ status: 429 }))
  for (let i = 0; i < 30; i++) channel.authenticate(secret, session, 'write')
  expect(() => channel.authenticate(secret, session, 'write')).toThrowError(expect.objectContaining({ status: 429 }))
  channel.revokePatient(session)
  expect(() => channel.authenticate(secret)).toThrowError(expect.objectContaining({ status: 401 }))
})

it('入口与来源分别限流，伪造转发头不能切换来源', async () => {
  const { runtime, registration, token, post } = await setup()
  const entryToken = await token('previsit', registration.registrationId)
  for (let i = 0; i < 6; i++) expect((await post('exchange', { entryToken: 'wrong' })).status).toBe(401)
  expect((await post('exchange', { entryToken: 'wrong' })).status).toBe(429)
  for (let i = 7; i < 60; i++) await post('exchange', { entryToken: `wrong${i}` })
  const blocked = await runtime.app.request(`${prefix}/exchange`, { method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.99' }, body: JSON.stringify({ entryToken }) })
  expect(blocked.status).toBe(429)
})

it('0168 非权威哈希隔离，备份无可复用明文，恢复不复活入口及会话', async () => {
  const { runtime, registration, token, post, patient, channel } = await setup()
  expect(getTableOwner('patient_channel_session')).toBe('identity')
  channel.registerResolver('roleplay', () => ({ patientId: patient.id, canIssue: true }))
  const pending = await token('roleplay', 'sandbox')
  const entryToken = await token('previsit', registration.registrationId)
  const before = canonicalStateHash(runtime.database)
  const response = await post('exchange', { entryToken })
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

it('复诊在兑换后可选核对，挂号失效后即使已核对也不能访问', async () => {
  const { runtime, registration, token, post, channel } = await setup()
  runtime.database.driver.prepare(`INSERT INTO registration
    (workspace_id,epoch,registration_id,case_id,registration_number,patient_id,encounter_id,visit_type_id,visit_date,status,created_at)
    SELECT workspace_id,epoch,'prior',case_id,'prior',patient_id,encounter_id,visit_type_id,'2026-08-23','completed',created_at
    FROM registration WHERE registration_id=?`).run(registration.registrationId)
  const entryToken = await token('previsit', registration.registrationId)
  const response = await post('exchange', { entryToken })
  const cookie = response.headers.get('set-cookie')!.split(';')[0]!
  const secret = cookie.split('=')[1]!
  expect(channel.authenticate(secret).verified).toBe(false)
  expect((await post('verify', { birthDate: '1990-05-11' }, cookie)).status).toBe(401)
  expect(channel.authenticate(secret).verified).toBe(false)
  expect((await post('verify', { birthDate: '1990-05-10' }, cookie)).status).toBe(200)
  expect(channel.authenticate(secret).verified).toBe(true)
  runtime.database.driver.prepare("UPDATE registration SET status='cancelled' WHERE registration_id=?").run(registration.registrationId)
  expect(() => channel.authenticate(secret)).toThrowError(expect.objectContaining({ status: 401 }))
})

it('业务时间到就诊日结束和七天边界立即失效，切代后旧入口无效', async () => {
  const { runtime, registration, token, post, channel, patient } = await setup()
  const entryToken = await token('previsit', registration.registrationId)
  const response = await post('exchange', { entryToken })
  const secret = response.headers.get('set-cookie')!.split(';')[0]!.split('=')[1]!
  const session = channel.authenticate(secret)
  channel.registerResolver('result', () => ({ patientId: patient.id, canIssue: true }))
  const clock = runtime.commands.businessClock
  const start = Date.parse(clock.now(session))
  const result = await token('result', 'report')
  clock.advanceTo(session, session.expiresAt)
  expect(() => channel.authenticate(secret)).toThrowError(expect.objectContaining({ status: 401 }))
  clock.advanceTo(session, new Date(start + 7 * 86_400_000).toISOString())
  expect(await (await post('exchange', { entryToken: result, birthDate: '1990-05-10' })).text()).toContain('PATIENT_CHANNEL_ENTRY_INVALID')
  const pending = await token('result', 'next')
  runtime.database.driver.prepare('UPDATE workspace SET active_epoch=NULL WHERE workspace_id=?').run(session.workspaceId)
  expect(await (await post('exchange', { entryToken: pending, birthDate: '1990-05-10' })).text()).toContain('PATIENT_CHANNEL_ENTRY_INVALID')
})
