import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PRACTITIONER_ROLE_HEADER,
  apiErrorSchema,
  sessionContextResponseSchema,
} from '@clinmesh/contracts/his'
import { commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations'
import { SignJWT } from 'jose'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  REQUEST_PRACTITIONER_ROLE_EXEMPT_ENDPOINTS,
  isPractitionerRoleExemptEndpoint,
} from '../src/modules/identity/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { createTestClinMeshRuntime } from './fixtures/test-runtime.ts'

const AUTH_SECRET = 'test-auth-secret-with-at-least-32-characters'
const CURSOR_SECRET = 'test-cursor-secret-with-at-least-32-characters'
const ORIGIN = 'http://localhost'

const auditRoleRowSchema = z.object({
  operation: z.string(),
  practitioner_role_id: z.string().nullable(),
  role_code: z.string(),
})

const receiptRoleRowSchema = z.object({
  operation: z.string(),
  practitioner_role_id: z.string().nullable(),
})

describe('W3-4a request-level practitioner role protocol (X-ClinMesh-Practitioner-Role)', () => {
  const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
  const tempDirs: string[] = []

  const makeTempDir = async (prefix: string) => {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  const bootRuntime = async (
    prefix: string,
    extra: Partial<Parameters<typeof createClinMeshRuntime>[0]> = {},
  ) => {
    const dir = await makeTempDir(prefix)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createTestClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      autoAttachPractitionerRoleHeader: false,
      cursorSecret: CURSOR_SECRET,
      databasePath: join(dir, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: [ORIGIN],
      ...extra,
    })
    runtimes.push(runtime)
    return { dir, password, runtime }
  }

  const signIn = async (
    runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
    password: string,
    email: string,
  ): Promise<string> => {
    const response = await runtime.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({ email, password }),
      headers: {
        'content-type': 'application/json',
        origin: ORIGIN,
      },
      method: 'POST',
    })
    expect(response.status).toBe(200)
    const cookie = response.headers.get('set-cookie')?.split(';', 1)[0]
    expect(cookie).toBeTruthy()
    return cookie!
  }

  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map(runtime => runtime.close()))
    await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { force: true, recursive: true })))
  })

  it('guards the exact closed exempt endpoint list and boundary rules', async () => {
    expect(REQUEST_PRACTITIONER_ROLE_EXEMPT_ENDPOINTS.map(entry => ({
      category: entry.category,
      id: entry.id,
      matchKind: entry.matchKind,
      methods: entry.methods,
      path: entry.path,
    }))).toEqual([
      {
        category: 'login',
        id: 'auth.sign-in.email',
        matchKind: 'exact',
        methods: ['POST'],
        path: '/api/auth/sign-in/email',
      },
      {
        category: 'login',
        id: 'auth.sign-up.email',
        matchKind: 'exact',
        methods: ['POST'],
        path: '/api/auth/sign-up/email',
      },
      {
        category: 'logout',
        id: 'auth.sign-out',
        matchKind: 'exact',
        methods: ['POST'],
        path: '/api/auth/sign-out',
      },
      {
        category: 'session-read',
        id: 'auth.context.read',
        matchKind: 'exact',
        methods: ['GET', 'HEAD'],
        path: '/api/auth/context',
      },
      {
        category: 'session-read',
        id: 'auth.get-session',
        matchKind: 'exact',
        methods: ['GET', 'HEAD'],
        path: '/api/auth/get-session',
      },
      {
        category: 'health-check',
        id: 'system.health',
        matchKind: 'exact',
        methods: ['GET', 'HEAD'],
        path: '/api/health',
      },
      {
        category: 'launch-exchange',
        id: 'launch.context-exchange',
        matchKind: 'exact',
        methods: ['POST'],
        path: '/api/his/v1/launch/context-exchange',
      },
      {
        category: 'staff-activation',
        id: 'auth.staff-activation.complete',
        matchKind: 'exact',
        methods: ['POST'],
        path: '/api/auth/staff-activation/complete',
      },
      {
        category: 'static-assets',
        id: 'web.static-assets',
        matchKind: 'static-non-service-path',
        methods: ['GET', 'HEAD'],
        path: undefined,
      },
    ])

    // Exempt boundaries
    expect(isPractitionerRoleExemptEndpoint('POST', '/api/auth/sign-in/email')).toBe(true)
    expect(isPractitionerRoleExemptEndpoint('POST', '/api/auth/sign-out')).toBe(true)
    expect(isPractitionerRoleExemptEndpoint('GET', '/api/auth/context')).toBe(true)
    expect(isPractitionerRoleExemptEndpoint('GET', '/api/auth/get-session')).toBe(true)
    expect(isPractitionerRoleExemptEndpoint('GET', '/api/health')).toBe(true)
    expect(isPractitionerRoleExemptEndpoint('POST', '/api/his/v1/launch/context-exchange')).toBe(true)
    expect(isPractitionerRoleExemptEndpoint('POST', '/api/auth/staff-activation/complete')).toBe(true)
    expect(isPractitionerRoleExemptEndpoint('GET', '/')).toBe(true)
    expect(isPractitionerRoleExemptEndpoint('GET', '/assets/app.js')).toBe(true)
    expect(isPractitionerRoleExemptEndpoint('HEAD', '/consultation')).toBe(true)

    // Non-exempt boundaries (no prefix bypass or write bypass on static paths)
    expect(isPractitionerRoleExemptEndpoint('POST', '/api/auth/role')).toBe(false)
    expect(isPractitionerRoleExemptEndpoint('POST', '/api/auth/sign-out/extra')).toBe(false)
    expect(isPractitionerRoleExemptEndpoint('POST', '/api/auth/update-user')).toBe(false)
    expect(isPractitionerRoleExemptEndpoint('POST', '/api/his/v1/patients')).toBe(false)
    expect(isPractitionerRoleExemptEndpoint('POST', '/api/his/v1/launch/context-exchange/extra')).toBe(false)
    expect(isPractitionerRoleExemptEndpoint('POST', '/assets/app.js')).toBe(false)
    expect(isPractitionerRoleExemptEndpoint('PUT', '/')).toBe(false)
    expect(isPractitionerRoleExemptEndpoint('GET', '/api/his/v1/doctor/queue')).toBe(false)
    expect(isPractitionerRoleExemptEndpoint('GET', '/fhir/R5/Patient')).toBe(false)

    // Runtime verification of exempt endpoints without X-ClinMesh-Practitioner-Role
    const webRoot = await makeTempDir('clinmesh-w3-4a-webroot-')
    await mkdir(join(webRoot, 'assets'), { recursive: true })
    await writeFile(join(webRoot, 'index.html'), '<!doctype html><html><body>ok</body></html>', 'utf8')
    await writeFile(join(webRoot, 'assets/app.js'), 'console.log("ok")', 'utf8')

    const { password, runtime } = await bootRuntime('clinmesh-w3-4a-exempt-', { webRoot })

    expect((await runtime.app.request('/api/health')).status).toBe(200)
    expect((await runtime.app.request('/')).status).toBe(200)
    expect((await runtime.app.request('/assets/app.js')).status).toBe(200)

    const signUpDisabled = await runtime.app.request('/api/auth/sign-up/email', {
      body: JSON.stringify({ email: 'new@demo.clinmesh.local', name: 'New', password }),
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      method: 'POST',
    })
    expect(signUpDisabled.status).toBe(403)
    expect(apiErrorSchema.parse(await signUpDisabled.json()).error.code).toBe('PUBLIC_SIGN_UP_DISABLED')

    const cookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')
    expect((await runtime.app.request('/api/auth/context', { headers: { cookie } })).status).toBe(200)
    expect((await runtime.app.request('/api/auth/get-session', { headers: { cookie } })).status).toBe(200)

    const launchDisabled = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket: 'dummy' }),
      headers: { 'content-type': 'application/json', cookie, origin: ORIGIN },
      method: 'POST',
    })
    // Exempt from PRACTITIONER_ROLE_REQUIRED -> reaches launch handler (503 LAUNCH_DISABLED)
    expect(launchDisabled.status).toBe(503)
    expect(apiErrorSchema.parse(await launchDisabled.json()).error.code).toBe('LAUNCH_DISABLED')

    const activationInvalid = await runtime.app.request('/api/auth/staff-activation/complete', {
      body: JSON.stringify({ activationCode: 'cmact_invalid_code_value', password: 'NewPassword-2026!' }),
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      method: 'POST',
    })
    // Exempt from PRACTITIONER_ROLE_REQUIRED -> reaches activation handler (400 ACTIVATION_CODE_INVALID)
    expect(activationInvalid.status).toBe(400)
    expect(apiErrorSchema.parse(await activationInvalid.json()).error.code).toBe('ACTIVATION_CODE_INVALID')

    const signOut = await runtime.app.request('/api/auth/sign-out', {
      body: '{}',
      headers: { 'content-type': 'application/json', cookie, origin: ORIGIN },
      method: 'POST',
    })
    expect(signOut.status).toBe(200)
  })

  it('returns 400 PRACTITIONER_ROLE_REQUIRED on authenticated writes missing the header while allowing read fallback to session default', async () => {
    const { password, runtime } = await bootRuntime('clinmesh-w3-4a-missing-header-')
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')
    const registrarCookie = await signIn(runtime, password, 'registrar@demo.clinmesh.local')

    // Unauthenticated write still returns 401 AUTHENTICATION_REQUIRED (never 400 PRACTITIONER_ROLE_REQUIRED)
    const unauthWrite = await runtime.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        expectedVersions: {},
        input: { birthDate: '1990-01-01', gender: 'male', identifier: 'UNAUTH-1', name: '未登录患者' },
      }),
      headers: {
        'content-type': 'application/json',
        'idempotency-key': `unauth-${randomUUID()}`,
        origin: ORIGIN,
      },
      method: 'POST',
    })
    expect(unauthWrite.status).toBe(401)
    expect(apiErrorSchema.parse(await unauthWrite.json()).error.code).toBe('AUTHENTICATION_REQUIRED')

    // Missing header on authenticated writes across HIS, agent-control, model-usage, agents, and /api/auth/role -> 400 PRACTITIONER_ROLE_REQUIRED
    const missingHeaderWrites = [
      {
        body: {
          expectedVersions: {},
          input: { birthDate: '1990-01-01', gender: 'male', identifier: `NO-HDR-${randomUUID()}`, name: '缺头患者' },
        },
        cookie: registrarCookie,
        idempotencyKey: `no-hdr-patient-${randomUUID()}`,
        method: 'POST',
        path: '/api/his/v1/patients',
      },
      {
        body: { name: 'No Header Client' },
        cookie: adminCookie,
        idempotencyKey: `no-hdr-client-${randomUUID()}`,
        method: 'POST',
        path: '/api/agent/v1/clients',
      },
      {
        body: { practitionerRoleId: 'practitioner-role-outpatient-doctor' },
        cookie: adminCookie,
        method: 'POST',
        path: '/api/auth/role',
      },
      {
        body: { detailRetentionDays: 30, summaryRetentionDays: 90 },
        cookie: adminCookie,
        idempotencyKey: `no-hdr-retention-${randomUUID()}`,
        method: 'PUT',
        path: '/api/model-usage/retention',
      },
      {
        body: { mode: 'manual' },
        cookie: adminCookie,
        method: 'PATCH',
        path: '/api/agents/execution-policy',
      },
      {
        body: undefined,
        cookie: adminCookie,
        method: 'DELETE',
        path: '/api/agents/memory/non-existent-memory-id',
      },
    ] as const

    for (const write of missingHeaderWrites) {
      const response = await runtime.app.request(write.path, {
        ...(write.body === undefined ? {} : { body: JSON.stringify(write.body) }),
        headers: {
          'content-type': 'application/json',
          cookie: write.cookie,
          ...('idempotencyKey' in write && write.idempotencyKey ? { 'idempotency-key': write.idempotencyKey } : {}),
          origin: ORIGIN,
        },
        method: write.method,
      })
      expect(response.status, `${write.method} ${write.path}`).toBe(400)
      expect(apiErrorSchema.parse(await response.json()).error.code).toBe('PRACTITIONER_ROLE_REQUIRED')
    }

    // Blank/whitespace-only header on write also returns 400 PRACTITIONER_ROLE_REQUIRED
    const blankHeaderWrite = await runtime.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        expectedVersions: {},
        input: { birthDate: '1990-01-01', gender: 'male', identifier: `BLANK-${randomUUID()}`, name: '空白头患者' },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: registrarCookie,
        'idempotency-key': `blank-hdr-${randomUUID()}`,
        origin: ORIGIN,
        [PRACTITIONER_ROLE_HEADER]: '   ',
      },
      method: 'POST',
    })
    expect(blankHeaderWrite.status).toBe(400)
    expect(apiErrorSchema.parse(await blankHeaderWrite.json()).error.code).toBe('PRACTITIONER_ROLE_REQUIRED')

    // Missing header on GET reads falls back to session default role
    const adminAssets = await runtime.app.request('/api/data/v1/catalog/assets', {
      headers: { cookie: adminCookie },
    })
    expect(adminAssets.status).toBe(200)

    const registrarQueue = await runtime.app.request('/api/his/v1/registrations', {
      headers: { cookie: registrarCookie },
    })
    expect(registrarQueue.status).toBe(200)
  })

  it('rejects unknown, foreign, and deactivated practitionerRoleId headers with 403 ROLE_NOT_ALLOWED', async () => {
    const { password, runtime } = await bootRuntime('clinmesh-w3-4a-invalid-role-')
    const doctorCookie = await signIn(runtime, password, 'doctor@demo.clinmesh.local')
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    // Nonexistent role on GET & POST -> 403 ROLE_NOT_ALLOWED
    const unknownRead = await runtime.app.request('/api/his/v1/doctor/queue', {
      headers: {
        cookie: doctorCookie,
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-does-not-exist',
      },
    })
    expect(unknownRead.status).toBe(403)
    expect(apiErrorSchema.parse(await unknownRead.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // Foreign role (belongs to registrar, not doctor) -> 403 ROLE_NOT_ALLOWED
    const foreignWrite = await runtime.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        expectedVersions: {},
        input: { birthDate: '1990-01-01', gender: 'male', identifier: `FOREIGN-${randomUUID()}`, name: '越权患者' },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: doctorCookie,
        'idempotency-key': `foreign-role-${randomUUID()}`,
        origin: ORIGIN,
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-registrar',
      },
      method: 'POST',
    })
    expect(foreignWrite.status).toBe(403)
    expect(apiErrorSchema.parse(await foreignWrite.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    // Deactivated role (`active = 0`) that belongs to admin -> 403 ROLE_NOT_ALLOWED
    runtime.database.driver.prepare(`
      UPDATE practitioner_role_binding
      SET active = 0
      WHERE workspace_id = 'workspace-demo' AND practitioner_role_id = 'practitioner-role-cashier'
    `).run()

    const deactivatedRead = await runtime.app.request('/api/auth/context', {
      headers: {
        cookie: adminCookie,
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-cashier',
      },
    })
    expect(deactivatedRead.status).toBe(403)
    expect(apiErrorSchema.parse(await deactivatedRead.json()).error.code).toBe('ROLE_NOT_ALLOWED')

    const deactivatedWrite = await runtime.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        expectedVersions: {},
        input: { birthDate: '1990-01-01', gender: 'male', identifier: `DEACT-${randomUUID()}`, name: '停用岗位患者' },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        'idempotency-key': `deactivated-role-${randomUUID()}`,
        origin: ORIGIN,
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-cashier',
      },
      method: 'POST',
    })
    expect(deactivatedWrite.status).toBe(403)
    expect(apiErrorSchema.parse(await deactivatedWrite.json()).error.code).toBe('ROLE_NOT_ALLOWED')
  })

  it('isolates interleaved multi-page requests on one session and records request-resolved practitionerRoleId in audit_log and command_receipt', async () => {
    const { password, runtime } = await bootRuntime('clinmesh-w3-4a-audit-receipt-')
    // admin@demo.clinmesh.local holds all synthetic roles; default session role is administrator.
    const sharedCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    // Tab A acts as outpatient-doctor; Tab B acts as registrar; Tab C acts as administrator — all on the SAME cookie, ZERO /api/auth/role switches!
    const doctorClinicalRead = await runtime.app.request('/api/his/v1/catalogs/clinical', {
      headers: {
        cookie: sharedCookie,
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
      },
    })
    expect(doctorClinicalRead.status).toBe(200)

    const patientKey = `w3-4a-patient-${randomUUID()}`
    const registrarWrite = await runtime.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1991-06-15',
          gender: 'female',
          identifier: `W34A-${randomUUID()}`,
          name: '请求级岗位测试患者',
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: sharedCookie,
        'idempotency-key': patientKey,
        origin: ORIGIN,
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-registrar',
      },
      method: 'POST',
    })
    expect(registrarWrite.status).toBe(200)
    const registrarWriteBody = z.object({ auditId: z.string().min(1) }).parse(await registrarWrite.json())

    const agentClientKey = `w3-4a-client-${randomUUID()}`
    const adminWrite = await runtime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'W3-4a Admin Task Client' }),
      headers: {
        'content-type': 'application/json',
        cookie: sharedCookie,
        'idempotency-key': agentClientKey,
        origin: ORIGIN,
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      method: 'POST',
    })
    expect(adminWrite.status).toBe(200)

    // Session default role was NEVER mutated by either tab's requests
    const defaultContext = sessionContextResponseSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: sharedCookie } })).json(),
    )
    expect(defaultContext.actor.practitionerRoleId).toBe('practitioner-role-administrator')

    // audit_log & command_receipt record each request's own practitioner_role_id
    const patientAudit = auditRoleRowSchema.parse(runtime.database.driver.prepare(`
      SELECT operation, practitioner_role_id, role_code
      FROM audit_log
      WHERE workspace_id = 'workspace-demo' AND audit_id = ?
    `).get(registrarWriteBody.auditId))
    expect(patientAudit).toEqual({
      operation: 'patient.create-synthetic',
      practitioner_role_id: 'practitioner-role-registrar',
      role_code: 'registrar',
    })

    const patientReceipt = receiptRoleRowSchema.parse(runtime.database.driver.prepare(`
      SELECT operation, practitioner_role_id
      FROM command_receipt
      WHERE workspace_id = 'workspace-demo' AND idempotency_key = ?
    `).get(patientKey))
    expect(patientReceipt).toEqual({
      operation: 'patient.create-synthetic',
      practitioner_role_id: 'practitioner-role-registrar',
    })

    const clientAudit = auditRoleRowSchema.parse(runtime.database.driver.prepare(`
      SELECT operation, practitioner_role_id, role_code
      FROM audit_log
      WHERE workspace_id = 'workspace-demo' AND operation = 'agent-client.create'
      ORDER BY sequence DESC LIMIT 1
    `).get())
    expect(clientAudit).toEqual({
      operation: 'agent-client.create',
      practitioner_role_id: 'practitioner-role-administrator',
      role_code: 'administrator',
    })

    const clientReceipt = receiptRoleRowSchema.parse(runtime.database.driver.prepare(`
      SELECT operation, practitioner_role_id
      FROM command_receipt
      WHERE workspace_id = 'workspace-demo' AND idempotency_key = ?
    `).get(agentClientKey))
    expect(clientReceipt).toEqual({
      operation: 'agent-client.create',
      practitioner_role_id: 'practitioner-role-administrator',
    })

    // Command receipt lookup respects X-ClinMesh-Practitioner-Role
    const receiptAsRegistrar = await runtime.app.request(
      `/api/his/v1/command-receipts?${new URLSearchParams({ idempotencyKey: patientKey, operationId: 'patient.create' })}`,
      {
        headers: {
          cookie: sharedCookie,
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-registrar',
        },
      },
    )
    expect(receiptAsRegistrar.status).toBe(200)
    expect(commandReceiptLookupSchema.parse(await receiptAsRegistrar.json()).status).toBe('completed')

    const receiptAsAdmin = await runtime.app.request(
      `/api/his/v1/command-receipts?${new URLSearchParams({ idempotencyKey: patientKey, operationId: 'patient.create' })}`,
      {
        headers: {
          cookie: sharedCookie,
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
        },
      },
    )
    expect(receiptAsAdmin.status).toBe(403)
    expect(apiErrorSchema.parse(await receiptAsAdmin.json()).error.code).toBe('ROLE_NOT_ALLOWED')
  })

  it('keeps Bearer agent grants bound to their grant practitionerRoleId regardless of X-ClinMesh-Practitioner-Role header', async () => {
    const { password, runtime } = await bootRuntime('clinmesh-w3-4a-bearer-agent-')
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')
    const adminHeaders = {
      'content-type': 'application/json',
      cookie: adminCookie,
      origin: ORIGIN,
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
    }

    const clientRes = await runtime.app.request('/api/agent/v1/clients', {
      body: JSON.stringify({ name: 'Bearer Grant Agent' }),
      headers: { ...adminHeaders, 'idempotency-key': `bearer-client-${randomUUID()}` },
      method: 'POST',
    })
    expect(clientRes.status).toBe(200)
    const { agentClientId } = z.object({ agentClientId: z.string() }).parse(await clientRes.json())

    const grantRes = await runtime.app.request('/api/agent/v1/grants', {
      body: JSON.stringify({
        agentClientId,
        operationIds: ['patient.create', 'patient.search'],
        practitionerRoleId: 'practitioner-role-registrar',
        purpose: 'evaluation',
        ttlSeconds: 3600,
      }),
      headers: { ...adminHeaders, 'idempotency-key': `bearer-grant-${randomUUID()}` },
      method: 'POST',
    })
    expect(grantRes.status).toBe(200)
    const { token } = z.object({ token: z.string() }).parse(await grantRes.json())

    // Bearer write WITHOUT X-ClinMesh-Practitioner-Role succeeds!
    const key1 = `agent-no-hdr-${randomUUID()}`
    const writeWithoutHeader = await runtime.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        expectedVersions: {},
        input: { birthDate: '1985-03-04', gender: 'male', identifier: `AGT-1-${randomUUID()}`, name: '智能体患者一' },
      }),
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': key1,
      },
      method: 'POST',
    })
    expect(writeWithoutHeader.status).toBe(200)

    // Bearer write WITH spoofed administrator X-ClinMesh-Practitioner-Role header still executes as grant-bound registrar
    const key2 = `agent-spoof-hdr-${randomUUID()}`
    const writeWithSpoofedHeader = await runtime.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        expectedVersions: {},
        input: { birthDate: '1986-04-05', gender: 'female', identifier: `AGT-2-${randomUUID()}`, name: '智能体患者二' },
      }),
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': key2,
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      method: 'POST',
    })
    expect(writeWithSpoofedHeader.status).toBe(200)

    const spoofedReceipt = receiptRoleRowSchema.parse(runtime.database.driver.prepare(`
      SELECT operation, practitioner_role_id
      FROM command_receipt
      WHERE workspace_id = 'workspace-demo' AND idempotency_key = ?
    `).get(key2))
    expect(spoofedReceipt.practitioner_role_id).toBe('practitioner-role-registrar')
  })

  it('preserves W2-14 launch redirect practitionerRoleId and isolates already-open tabs using their own X-ClinMesh-Practitioner-Role', async () => {
    const hmacSecret = 'test-launch-hmac-secret-at-least-32-characters!'
    const issuer = 'https://his.hospital.local'
    const audience = 'https://clinmesh.hospital.local'
    const { runtime } = await bootRuntime('clinmesh-w3-4a-launch-', {
      launch: {
        allowHmacDegraded: true,
        allowedIssuers: [issuer],
        audience,
        hmacSecrets: [{ kid: 'k1', secret: hmacSecret }],
      },
    })

    // Seed a multi-role clinician with both outpatient-doctor and registrar roles
    const nowIso = new Date().toISOString()
    const nowMs = Date.parse(nowIso)
    const repoCtx = { epoch: 'epoch-1', workspaceId: 'workspace-demo' }
    runtime.database.driver.prepare(`
      INSERT INTO user (id, name, email, email_verified, image, created_at, updated_at)
      VALUES ('user-w3-4a-launch', '陈双岗医生', 'dual-launch@demo.clinmesh.local', 1, NULL, ?, ?)
    `).run(nowMs, nowMs)
    runtime.database.driver.prepare(`
      INSERT INTO workspace_membership (membership_id, workspace_id, user_id, actor_id, status, created_at)
      VALUES ('membership-w3-4a-launch', 'workspace-demo', 'user-w3-4a-launch', 'actor-w3-4a-launch', 'active', ?)
    `).run(nowIso)
    runtime.fhir.create(repoCtx, {
      active: true,
      id: 'practitioner-w3-4a-launch',
      name: [{ text: '陈双岗医生' }],
      resourceType: 'Practitioner',
    })
    for (const entry of [
      { id: 'role-w3-4a-doctor', loc: 'location-outpatient-doctor', org: 'organization-clinmesh', roleCode: 'outpatient-doctor' },
      { id: 'role-w3-4a-registrar', loc: 'location-registrar', org: 'organization-clinmesh', roleCode: 'registrar' },
    ] as const) {
      runtime.database.driver.prepare(`
        INSERT INTO practitioner_role_binding (
          workspace_id, practitioner_role_id, practitioner_id, role_code, organization_id, location_id, active
        ) VALUES ('workspace-demo', ?, 'practitioner-w3-4a-launch', ?, ?, ?, 1)
      `).run(entry.id, entry.roleCode, entry.org, entry.loc)
      runtime.database.driver.prepare(`
        INSERT INTO membership_practitioner_role (membership_id, workspace_id, practitioner_role_id)
        VALUES ('membership-w3-4a-launch', 'workspace-demo', ?)
      `).run(entry.id)
      runtime.fhir.create(repoCtx, {
        active: true,
        code: [{ text: entry.roleCode }],
        id: entry.id,
        location: [{ reference: `Location/${entry.loc}` }],
        organization: { reference: `Organization/${entry.org}` },
        practitioner: { reference: 'Practitioner/practitioner-w3-4a-launch' },
        resourceType: 'PractitionerRole',
      })
    }

    const nowSec = Math.floor(Date.now() / 1_000)
    const ticket = await new SignJWT({
      email: 'dual-launch@demo.clinmesh.local',
      intent: 'outpatient-consultation',
    })
      .setProtectedHeader({ alg: 'HS256', kid: 'k1', typ: 'JWT' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject('practitioner-w3-4a-launch')
      .setJti(`jti-${randomUUID()}`)
      .setIssuedAt(nowSec)
      .setExpirationTime(nowSec + 60)
      .sign(new TextEncoder().encode(hmacSecret))

    const exchangeRes = await runtime.app.request('/api/his/v1/launch/context-exchange', {
      body: JSON.stringify({ ticket }),
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      method: 'POST',
    })
    expect(exchangeRes.status).toBe(303)
    const location = exchangeRes.headers.get('location')
    expect(location).toBeTruthy()
    const redirectUrl = new URL(location!, ORIGIN)
    expect(redirectUrl.pathname).toBe('/consultation')
    expect(redirectUrl.searchParams.get('practitionerRoleId')).toBe('role-w3-4a-doctor')

    const launchedCookie = exchangeRes.headers.get('set-cookie')?.split(';', 1)[0]
    expect(launchedCookie).toBeTruthy()

    // Launched session's default role is the selected launch role
    const defaultSession = sessionContextResponseSchema.parse(
      await (await runtime.app.request('/api/auth/context', { headers: { cookie: launchedCookie! } })).json(),
    )
    expect(defaultSession.actor.practitionerRoleId).toBe('role-w3-4a-doctor')

    // Another already-open tab in the same browser keeps sending its own X-ClinMesh-Practitioner-Role (registrar) and works unaffected!
    const otherTabPatientKey = `other-tab-patient-${randomUUID()}`
    const otherTabWrite = await runtime.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1989-11-20',
          gender: 'male',
          identifier: `OTHER-TAB-${randomUUID()}`,
          name: '并行标签页患者',
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: launchedCookie!,
        'idempotency-key': otherTabPatientKey,
        origin: ORIGIN,
        [PRACTITIONER_ROLE_HEADER]: 'role-w3-4a-registrar',
      },
      method: 'POST',
    })
    expect(otherTabWrite.status).toBe(200)
    const otherTabWriteBody = z.object({ auditId: z.string().min(1) }).parse(await otherTabWrite.json())

    const otherTabAudit = auditRoleRowSchema.parse(runtime.database.driver.prepare(`
      SELECT operation, practitioner_role_id, role_code
      FROM audit_log
      WHERE workspace_id = 'workspace-demo' AND audit_id = ?
    `).get(otherTabWriteBody.auditId))
    expect(otherTabAudit).toEqual({
      operation: 'patient.create-synthetic',
      practitioner_role_id: 'role-w3-4a-registrar',
      role_code: 'registrar',
    })

    // Meanwhile the launched tab continues reading doctor queue with role-w3-4a-doctor
    const launchedTabRead = await runtime.app.request('/api/his/v1/doctor/queue', {
      headers: {
        cookie: launchedCookie!,
        [PRACTITIONER_ROLE_HEADER]: 'role-w3-4a-doctor',
      },
    })
    expect(launchedTabRead.status).toBe(200)
  })
})
