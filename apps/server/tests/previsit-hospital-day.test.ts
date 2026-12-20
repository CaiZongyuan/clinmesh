import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apiErrorSchema, createPatientResponseSchema, directIntakeResponseSchema, registrationCatalogSchema,
  registrationQueueSchema, registrationResponseSchema, workspaceClockSchema,
} from '@clinmesh/contracts/his'
import { patientSessionSchema } from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { createStaffAccountResponseSchema } from '@clinmesh/contracts/staff-accounts'
import { expect, it, type TestContext } from 'vitest'
import { initializeLiveWorld } from '../src/live-init.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { commandHeaders } from './fixtures/outpatient-workflow-http-helpers.ts'
import { rememberCookiePractitionerRole } from './fixtures/request-role.ts'

const origin = 'http://localhost'
const password = 'Synthetic-Hospital-Day-926!'
const json = { origin, 'content-type': 'application/json' }

async function setup(worldMode: 'sandbox' | 'live', { onTestFinished }: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'clinmesh-hospital-day-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const databasePath = join(root, 'main.sqlite')
  const adminEmail = 'admin@synthetic.example'
  const live = worldMode === 'live' && await initializeLiveWorld({
    databasePath, adminEmail, adminDisplayName: '合成管理员', adminPassword: password,
  })
  let instant = '2026-08-24T15:59:59.000Z'
  const options = {
    databasePath, authBaseUrl: origin, trustedOrigins: [origin],
    authSecret: 'synthetic-hospital-day-auth-secret-926', cursorSecret: 'synthetic-hospital-day-cursor-secret-926',
    skipStartupExamVerification: true,
    dataGovernance: { runtimeDataDir: root, syncOnBoot: false },
    migrationMode: 'apply' as const,
  }
  const runtime = live ? await createClinMeshRuntime({
    ...options, now: () => new Date(instant),
    assembly: { capabilityScope: 'specialist-lite', worldMode: 'live',
      enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'cds', 'outpatient'] },
  }) : await createClinMeshRuntime({ ...options, businessNow: () => new Date('2026-08-24T01:00:00Z'), demoPassword: password })
  onTestFinished(() => runtime.close())
  if (live) {
    runtime.fhir.forModule('identity').create(live, {
      resourceType: 'PractitionerRole', id: 'practitioner-role-triage-nurse', active: true,
    })
    runtime.fhir.forModule('hospital-catalog').create(live, {
      resourceType: 'Location', id: 'synthetic-registration', status: 'active', name: '合成挂号处',
      type: [{ coding: [{ code: 'outpatient-registration' }] }],
    })
  }
  const post = (path: string, body: unknown, headers: Record<string, string> = json) =>
    runtime.app.request(path, { method: 'POST', headers, body: JSON.stringify(body) })
  async function login(email: string) {
    const response = await post('/api/auth/sign-in/email', { email, password })
    expect(response.status).toBe(200)
    const cookie = response.headers.get('set-cookie')!.split(';')[0]!
    await rememberCookiePractitionerRole(runtime, cookie)
    return cookie
  }
  async function staff(roleCode: 'registrar' | 'outpatient-doctor') {
    if (!live) return login(`${roleCode === 'registrar' ? 'registrar' : 'doctor'}@demo.clinmesh.local`)
    const email = `${roleCode}@synthetic.example`
    const created = await post('/api/his/v1/identity/staff-accounts', { input: {
      displayName: '合成职工', email, roleAssignments: [{ roleCode, departmentId: live.adminDepartmentId }],
    } }, commandHeaders(admin))
    const { activationCode } = createStaffAccountResponseSchema.parse(await created.json()).data
    expect((await post('/api/auth/staff-activation/complete', { activationCode, password })).status).toBe(200)
    return login(email)
  }
  const admin = live ? await login(adminEmail) : ''
  const registrar = await staff('registrar')
  const doctor = await staff('outpatient-doctor')
  const { actor } = await runtime.identity.resolveSessionContext(new Headers({ cookie: doctor }))
  function setTime(at: string) {
    instant = at
    if (!live) runtime.commands.businessClock.advanceTo(actor, at)
  }
  return { app: runtime.app, post, doctor, registrar, setTime }
}

it.for(['sandbox', 'live'] as const)('%s 按北京时间挂号、签发和兑换诊前入口，零点拒绝昨日入口', async (worldMode, context) => {
  const { app, post, doctor, registrar, setTime } = await setup(worldMode, context)
  const issue = (scopeId: string) => post('/api/his/v1/identity/patient-channel/entries',
    { input: { scopeKind: 'previsit', scopeId } }, commandHeaders(registrar))
  async function issueToken(scopeId: string, expiresAt: string) {
    const response = await issue(scopeId)
    expect(response.status, response.ok ? undefined : apiErrorSchema.parse(await response.json()).error.code).toBe(200)
    const { data, entryToken } = issueEntryResponseSchema.parse(await response.json())
    expect(data.expiresAt).toBe(expiresAt)
    expect(entryToken).toBeTruthy()
    return entryToken!
  }
  const exchange = (entryToken: string) => post('/api/patient-channel/exchange', { entryToken })
  async function createPatient() {
    const created = await post('/api/his/v1/patients', { expectedVersions: {}, input: {
      identifier: `SYN-${randomUUID()}`, name: '合成患者', gender: 'male', birthDate: '1990-05-10',
    } }, commandHeaders(registrar))
    return createPatientResponseSchema.parse(await created.json()).data.patient
  }
  async function expectDateConflict(response: Response) {
    expect(response.status).toBe(409)
    expect(apiErrorSchema.parse(await response.json()).error.code).toBe('CATALOG_CONFLICT')
  }
  let yesterday: { day: string; scopeId: string; entryToken: string; cookie: string } | undefined
  for (const [at, day, expiresAt] of [
    ['2026-08-24T15:59:59.000Z', '2026-08-24', '2026-08-24T16:00:00.000Z'],
    ['2026-08-24T16:00:00.000Z', '2026-08-25', '2026-08-25T16:00:00.000Z'],
    ['2026-08-24T23:59:59.000Z', '2026-08-25', '2026-08-25T16:00:00.000Z'],
    ['2026-08-25T00:00:00.000Z', '2026-08-25', '2026-08-25T16:00:00.000Z'],
  ] as const) {
    setTime(at)
    const clock = await app.request('/api/his/v1/workspace/clock', { headers: { cookie: doctor } })
    const { mode, now } = workspaceClockSchema.parse(await clock.json())
    expect(mode).toBe(worldMode === 'live' ? 'wall' : 'virtual')
    expect(new Date(now).toISOString()).toBe(at)
    const catalogResponse = await app.request('/api/his/v1/catalogs/registration', { headers: { cookie: registrar } })
    const catalog = registrationCatalogSchema.parse(await catalogResponse.json())
    const location = { departmentId: catalog.departments[0]!.id, locationId: catalog.locations[0]!.id }
    const patient = await createPatient()
    const register = (visitDate: string) => post('/api/his/v1/registrations/actions/register', {
      expectedVersions: { [`Patient/${patient.id}`]: patient.versionId },
      input: { ...location, patientId: patient.id,
        visitTypeId: catalog.visitTypes[0]!.id, visitDate },
    }, commandHeaders(registrar))
    if (yesterday) await expectDateConflict(await register(yesterday.day))
    const registered = await register(catalog.virtualDate)
    expect(registered.status, registered.ok ? at : await registered.text()).toBe(200)
    const { registrationId: scopeId } = registrationResponseSchema.parse(await registered.json()).data
    expect(catalog.virtualDate).toBe(day)
    const queue = await app.request('/api/his/v1/registrations', { headers: { cookie: registrar } })
    const registration = registrationQueueSchema.parse(await queue.json()).items.find(item => item.registrationId === scopeId)
    expect(registration?.patient.id).toBe(patient.id)
    expect(registration?.registrationNumber).toContain(`CM-OP-${day.replaceAll('-', '')}-`)
    const session = await exchange(await issueToken(scopeId, expiresAt))
    expect(session.status).toBe(200)
    expect(patientSessionSchema.parse(await session.json())).toMatchObject({ scopeKind: 'previsit', scopeId, expiresAt })

    // 同一业务日另一位患者由医生直入候诊，保留昨日未兑换入口和首位患者的独立会话。
    const other = await createPatient()
    const directIntake = (visitDate?: string) => post('/api/his/v1/outpatient/cases/actions/direct-intake', {
      expectedVersions: { [`Patient/${other.id}`]: other.versionId },
      input: { ...location, patientId: other.id, visitDate },
    }, commandHeaders(doctor))
    if (yesterday) await expectDateConflict(await directIntake(yesterday.day))
    const direct = await directIntake()
    expect(direct.status, direct.ok ? at : await direct.text()).toBe(200)
    const intake = directIntakeResponseSchema.parse(await direct.json()).data
    expect(intake.registrationNumber).toContain(`CM-OP-${day.replaceAll('-', '')}-`)
    expect(intake.registrationId).not.toBe(scopeId)
    const pending = await issueToken(intake.registrationId, expiresAt)
    if (!yesterday) {
      const cookie = session.headers.get('set-cookie')!.split(';')[0]!
      const pageHeaders = { ...json, cookie, 'x-patient-page': session.headers.get('x-patient-page')! }
      const start = await post('/api/patient-channel/previsit', { action: 'start', revision: 0, respondent: 'self' }, pageHeaders)
      expect(await start.json()).toMatchObject({ status: 'active', rounds: 0 })
      const answer = await post('/api/patient-channel/previsit', { action: 'answer', revision: 1, cardId: 'complaint', version: 1, value: '发热' }, pageHeaders)
      expect(await answer.json()).toMatchObject({ status: 'active', rounds: 1 })
      yesterday = { day, scopeId, entryToken: pending, cookie }
    } else {
      const second = await exchange(pending)
      expect(second.status).toBe(200)
      expect(patientSessionSchema.parse(await second.json()).scopeId).toBe(intake.registrationId)
      const stale = await post('/api/patient-channel/verify', { birthDate: '1990-05-10' }, { ...json, cookie: yesterday.cookie })
      expect(stale.status).toBe(401)
      expect(apiErrorSchema.parse(await stale.json()).error.code).toBe('PATIENT_CHANNEL_ENTRY_EXPIRED')
      const denied = await issue(yesterday.scopeId)
      expect(denied.status).toBe(403)
      expect(apiErrorSchema.parse(await denied.json()).error.code).toBe('PATIENT_CHANNEL_SCOPE_DENIED')
      const expired = await exchange(yesterday.entryToken)
      expect(expired.status).toBe(401)
      expect(apiErrorSchema.parse(await expired.json()).error.code).toBe('PATIENT_CHANNEL_ENTRY_EXPIRED')
    }
  }
})
