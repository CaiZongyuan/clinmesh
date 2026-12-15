import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fhirBundleSchema, fhirResourceSchema } from '@clinmesh/contracts/fhir'
import {
  PRACTITIONER_ROLE_HEADER,
  apiErrorSchema,
  createPatientResponseSchema,
  patientSearchSchema,
  scenarioCommandResponseSchema,
  scenarioStateSchema,
  serviceCatalogSearchSchema,
  sessionContextSchema,
} from '@clinmesh/contracts/his'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { readServerConfig } from '../src/config.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { addSecondaryInpatientWard } from './fixtures/inpatient-secondary-ward.ts'

const betterAuthErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
})

const betterAuthSignInResponseSchema = z.object({
  redirect: z.literal(false),
  token: z.string().min(1),
  user: z.object({
    email: z.email(),
    id: z.string().min(1),
    name: z.string().min(1),
  }),
})

const betterAuthSignOutResponseSchema = z.object({
  success: z.literal(true),
})

describe('trusted session and Scenario HTTP contract', () => {
  const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
  const temporaryDirectories: string[] = []

  const createTestRuntime = async (prefix: string) => {
    const directory = await mkdtemp(join(tmpdir(), prefix))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)
    return { password, runtime }
  }

  const signInSyntheticAccount = async (
    runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>,
    password: string,
    email: string,
  ): Promise<string> => {
    const response = await runtime.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({ email, password }),
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(response.status).toBe(200)
    return response.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
  }

  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map(runtime => runtime.close()))
    await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true })))
  })

  it('allows a seeded account to obtain only its server-bound role context and rejects public sign-up', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-auth-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)

    const signUpResponse = await runtime.app.request('/api/auth/sign-up/email', {
      body: JSON.stringify({
        email: 'unapproved@demo.clinmesh.local',
        name: '未授权账户',
        password,
      }),
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(signUpResponse.status).toBe(403)

    const signInResponse = await runtime.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({
        email: 'registrar@demo.clinmesh.local',
        password,
      }),
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    expect(signInResponse.status).toBe(200)
    const cookie = signInResponse.headers.get('set-cookie')?.split(';', 1)[0]
    expect(cookie).toBeDefined()

    const contextResponse = await runtime.app.request(
      '/api/auth/context?workspaceId=workspace-forged&epoch=epoch-forged',
      { headers: { cookie: cookie ?? '' } },
    )
    expect(contextResponse.status).toBe(200)
    expect(sessionContextSchema.parse(await contextResponse.json())).toMatchObject({
      actor: {
        actorId: 'actor-registrar',
        epoch: 'epoch-1',
        practitionerId: 'practitioner-registrar',
        practitionerRoleId: 'practitioner-role-registrar',
        roleCode: 'registrar',
        scenarioRunId: 'scenario-run-1',
        workspaceId: 'workspace-demo',
      },
      availableRoles: [{
        code: 'registrar',
        id: 'practitioner-role-registrar',
      }],
      worldMode: 'sandbox',
    })
  })

  it('岗位病区名称读取当前世代的权威Location，缺失位置不移除原岗位权限', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-role-location-')
    await addSecondaryInpatientWard(runtime)
    const cookie = await signInSyntheticAccount(runtime, password, 'ward-nurse@demo.clinmesh.local')
    const location = runtime.fhir.read({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, 'Location', 'ward-surgery')
    runtime.fhir.update({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, { ...location, name: '旧病区权威名称' }, location.meta!.versionId!)
    const get = () => runtime.app.request('/api/auth/context', { headers: { cookie } })
    const before = sessionContextSchema.parse(await (await get()).json())
    expect(before.availableRoles).toEqual([
      expect.objectContaining({ id: 'practitioner-role-ward-nurse', locationName: '住院病区' }),
      expect.objectContaining({ id: 'practitioner-role-ward-nurse-surgery', locationName: '旧病区权威名称' }),
    ])
    // 位置已删除的持久状态fixture；本世代的PractitionerRole仍然有效。
    runtime.database.driver.prepare('UPDATE fhir_resource SET deleted=1 WHERE workspace_id=? AND epoch=? AND resource_type=? AND resource_id=?')
      .run('workspace-demo', 'epoch-1', 'Location', 'ward-surgery')
    const after = sessionContextSchema.parse(await (await get()).json())
    expect(after.actor).toEqual(before.actor)
    expect(after.availableRoles).toHaveLength(2)
    expect(after.availableRoles[0]).toMatchObject({ id: 'practitioner-role-ward-nurse', locationName: '住院病区' })
    expect(after.availableRoles[1]).toEqual({ code: 'ward-nurse', id: 'practitioner-role-ward-nurse-surgery', locationId: 'ward-surgery',
      organizationId: 'organization-inpatient-surgery', practitionerId: 'practitioner-ward-nurse', practitionerName: '合成病区护士' })
  })

  it('当前世代已删除的FHIR岗位不能列为可选、被选择或签发新Grant', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-deleted-role-')
    await addSecondaryInpatientWard(runtime)
    runtime.database.driver.prepare('UPDATE fhir_resource SET deleted=1 WHERE workspace_id=? AND epoch=? AND resource_type=? AND resource_id=?')
      .run('workspace-demo', 'epoch-1', 'PractitionerRole', 'practitioner-role-ward-nurse-surgery')
    const cookie = await signInSyntheticAccount(runtime, password, 'ward-nurse@demo.clinmesh.local')
    const get = () => runtime.app.request('/api/auth/context', { headers: { cookie } })
    const context = sessionContextSchema.parse(await (await get()).json())
    expect(context.availableRoles.map(role => role.id)).toEqual(['practitioner-role-ward-nurse'])
    const selected = await runtime.app.request('/api/auth/role', { method: 'POST', headers: { cookie,
      origin: 'http://localhost', 'content-type': 'application/json', [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-ward-nurse' }, body: JSON.stringify({ practitionerRoleId: 'practitioner-role-ward-nurse-surgery' }) })
    expect(selected.status).toBe(403)
    expect(apiErrorSchema.parse(await selected.json()).error.code).toBe('ROLE_NOT_ALLOWED')
    const admin = await signInSyntheticAccount(runtime, password, 'admin@demo.clinmesh.local')
    const post = (url: string, input: unknown) => runtime.app.request(url, { method: 'POST', headers: { cookie: admin,
      origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(),
      [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator' }, body: JSON.stringify(input) })
    const client = await post('/api/agent/v1/clients', { name: '合成已删除岗位边界' })
    const grant = await post('/api/agent/v1/grants', { agentClientId: (await client.json()).agentClientId,
      operationIds: ['inpatient.admission.list'], practitionerRoleId: 'practitioner-role-ward-nurse-surgery', ttlSeconds: 3600 })
    expect(grant.status).toBe(403)
    expect(apiErrorSchema.parse(await grant.json()).error.code).toBe('ROLE_NOT_ALLOWED')
  })

  it('searches only the indexed Hospital Service catalog with bounded pagination', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-service-catalog-http-')
    const cookie = await signInSyntheticAccount(runtime, password, 'doctor@demo.clinmesh.local')
    const firstResponse = await runtime.app.request(
      `/api/his/v1/catalogs/services?query=${encodeURIComponent('血')}&page=1&pageSize=1`,
      { headers: { cookie } },
    )
    expect(firstResponse.status).toBe(200)
    const first = serviceCatalogSearchSchema.parse(await firstResponse.json())
    expect(first).toMatchObject({
      items: [{
        availableScopes: ['outpatient'],
        billingUnit: { code: 'ITEM', display: '项目' },
        category: { code: 'LABORATORY', display: '检验服务' },
        chargeDefinition: { currency: 'CNY', id: 'charge-definition-hospital-service-cbc' },
        componentServiceIds: [
          'hospital-service-wbc',
          'hospital-service-hgb',
          'hospital-service-rbc',
          'hospital-service-mcv',
          'hospital-service-hct',
        ],
        executingDepartmentId: 'department-laboratory',
        id: 'hospital-service-cbc',
        nationalService: {
          code: 'CM-NHC-SERVICE-CBC',
          id: 'nhc-medical-service:nhc-medical-services-2026-08-28:CM-NHC-SERVICE-CBC',
        },
        requestCatalogItemIds: ['lab-cbc'],
        reportTemplate: '{value}',
        tatMinutes: 20,
      }],
      page: 1,
      pageSize: 1,
      total: 4,
    })
    const secondResponse = await runtime.app.request(
      `/api/his/v1/catalogs/services?query=${encodeURIComponent('血')}&page=2&pageSize=1`,
      { headers: { cookie } },
    )
    expect(serviceCatalogSearchSchema.parse(await secondResponse.json())).toMatchObject({
      items: [{ id: 'hospital-service-hba1c' }],
      page: 2,
      total: 4,
    })
    expect((await runtime.app.request(
      '/api/his/v1/catalogs/services?page=1&pageSize=101',
      { headers: { cookie } },
    )).status).toBe(400)
    const plan = runtime.database.driver.prepare(`
      EXPLAIN QUERY PLAN
      SELECT service_id FROM hospital_service_catalog
      WHERE workspace_id = ? AND epoch = ? AND active = 1
      ORDER BY service_id LIMIT 20
    `).all('workspace-demo', 'epoch-1') as Array<{ detail: string }>
    expect(plan.map(row => row.detail).join('\n')).toContain('hospital_service_catalog_search_idx')
    expect(runtime.database.driver.prepare(`
      SELECT 1 FROM sqlite_schema
      WHERE type = 'table' AND name = 'reference_medical_service'
    `).get()).toBeUndefined()
  })

  it('rejects an untrusted origin without ending the authenticated session', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-untrusted-sign-out-http-')
    const cookie = await signInSyntheticAccount(runtime, password, 'doctor@demo.clinmesh.local')

    const signOutResponse = await runtime.app.request('/api/auth/sign-out', {
      body: '{}',
      headers: {
        'content-type': 'application/json',
        cookie,
        origin: 'https://untrusted.example',
      },
      method: 'POST',
    })
    expect(signOutResponse.status).toBe(403)
    expect(betterAuthErrorSchema.parse(await signOutResponse.json())).toEqual({
      code: 'INVALID_ORIGIN',
      message: 'Invalid origin',
    })

    const contextResponse = await runtime.app.request('/api/auth/context', {
      headers: { cookie },
    })
    expect(contextResponse.status).toBe(200)
    expect(sessionContextSchema.parse(await contextResponse.json()).actor).toMatchObject({
      actorId: 'actor-outpatient-doctor',
      roleCode: 'outpatient-doctor',
    })
  })

  it('allows the documented Vite origin to end a session under the default local configuration', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-vite-sign-out-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const config = readServerConfig({
      CLINMESH_AUTH_SECRET: 'test-auth-secret-with-at-least-32-characters',
      CLINMESH_CURSOR_SECRET: 'test-cursor-secret-with-at-least-32-characters',
      CLINMESH_DATABASE_PATH: join(directory, 'clinmesh.sqlite'),
      CLINMESH_DEMO_PASSWORD: password,
    })
    const runtime = await createClinMeshRuntime({
      authBaseUrl: config.authBaseUrl,
      authSecret: config.authSecret,
      cursorSecret: config.cursorSecret,
      databasePath: config.databasePath,
      demoPassword: config.demoPassword,
      migrationMode: 'apply',
      trustedOrigins: config.trustedOrigins,
    })
    runtimes.push(runtime)

    const signInResponse = await runtime.app.request(`${config.authBaseUrl}/api/auth/sign-in/email`, {
      body: JSON.stringify({
        email: 'doctor@demo.clinmesh.local',
        password,
      }),
      headers: {
        'content-type': 'application/json',
        origin: config.authBaseUrl,
      },
      method: 'POST',
    })
    expect(signInResponse.status).toBe(200)
    expect(betterAuthSignInResponseSchema.parse(await signInResponse.clone().json())).toMatchObject({
      redirect: false,
      user: { email: 'doctor@demo.clinmesh.local' },
    })
    const cookie = signInResponse.headers.get('set-cookie')?.split(';', 1)[0] ?? ''

    const signOutResponse = await runtime.app.request(`${config.authBaseUrl}/api/auth/sign-out`, {
      body: '{}',
      headers: {
        'content-type': 'application/json',
        cookie,
        origin: 'http://127.0.0.1:51888',
      },
      method: 'POST',
    })
    expect(signOutResponse.status).toBe(200)
    expect(betterAuthSignOutResponseSchema.parse(await signOutResponse.json())).toEqual({ success: true })

    const contextResponse = await runtime.app.request(`${config.authBaseUrl}/api/auth/context`, {
      headers: { cookie },
    })
    expect(contextResponse.status).toBe(401)
    expect(apiErrorSchema.parse(await contextResponse.json())).toMatchObject({
      error: { code: 'AUTHENTICATION_REQUIRED' },
    })
  })

  it('lets the Super Administrator select and restore every synthetic Acting Practitioner Context', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-role-http-')
    const cookie = await signInSyntheticAccount(runtime, password, 'admin@demo.clinmesh.local')
    const expectedRoles = [{
      code: 'administrator',
      id: 'practitioner-role-administrator',
      locationId: 'location-administrator', locationName: '合成管理员工作区',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-administrator',
      practitionerName: '合成管理员',
    }, {
      code: 'cashier',
      id: 'practitioner-role-cashier',
      locationId: 'location-cashier', locationName: '合成收费员工作区',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-cashier',
      practitionerName: '合成收费员',
    }, {
      code: 'followup-nurse',
      id: 'practitioner-role-followup-nurse',
      locationId: 'location-followup-nurse', locationName: '合成随访护士工作区',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-followup-nurse',
      practitionerName: '合成随访护士',
    }, {
      code: 'inpatient-doctor', id: 'practitioner-role-inpatient-doctor', locationId: 'ward-general', locationName: '住院病区',
      organizationId: 'organization-inpatient-medicine', practitionerId: 'practitioner-inpatient-doctor', practitionerName: '合成住院医生',
    }, {
      code: 'medical-insurance', id: 'practitioner-role-medical-insurance', locationId: 'location-medical-insurance', locationName: '合成医保办人员工作区',
      organizationId: 'organization-clinmesh', practitionerId: 'practitioner-medical-insurance', practitionerName: '合成医保办人员',
    }, {
      code: 'medical-records', id: 'practitioner-role-medical-records', locationId: 'location-medical-records', locationName: '合成病案人员工作区',
      organizationId: 'organization-clinmesh', practitionerId: 'practitioner-medical-records', practitionerName: '合成病案人员',
    }, {
      code: 'outpatient-doctor',
      id: 'practitioner-role-outpatient-doctor',
      locationId: 'location-outpatient-doctor', locationName: '合成门诊医生工作区',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-outpatient-doctor',
      practitionerName: '合成门诊医生',
    }, {
      code: 'pharmacist',
      id: 'practitioner-role-pharmacist',
      locationId: 'location-pharmacist', locationName: '合成药师工作区',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-pharmacist',
      practitionerName: '合成药师',
    }, {
      code: 'registrar',
      id: 'practitioner-role-registrar',
      locationId: 'location-registrar', locationName: '合成挂号员工作区',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-registrar',
      practitionerName: '合成挂号员',
    }, {
      code: 'triage-nurse',
      id: 'practitioner-role-triage-nurse',
      locationId: 'location-triage-nurse', locationName: '合成分诊护士工作区',
      organizationId: 'organization-clinmesh',
      practitionerId: 'practitioner-triage-nurse',
      practitionerName: '合成分诊护士',
    }, {
      code: 'ward-nurse', id: 'practitioner-role-ward-nurse', locationId: 'ward-general', locationName: '住院病区',
      organizationId: 'organization-inpatient-medicine', practitionerId: 'practitioner-ward-nurse', practitionerName: '合成病区护士',
    }] as const

    const initialContextResponse = await runtime.app.request('/api/auth/context', {
      headers: { cookie },
    })
    expect(initialContextResponse.status).toBe(200)
    const initialContext = sessionContextSchema.parse(await initialContextResponse.json())
    expect(initialContext.availableRoles).toEqual(expectedRoles)

    for (const role of expectedRoles) {
      const selectedResponse = await runtime.app.request('/api/auth/role', {
        body: JSON.stringify({
          actorId: 'actor-forged',
          practitionerId: 'practitioner-forged',
          practitionerRoleId: role.id,
          workspaceId: 'workspace-forged',
        }),
        headers: {
          'content-type': 'application/json',
          cookie,
          origin: 'http://localhost',
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
        },
        method: 'POST',
      })
      expect(selectedResponse.status).toBe(200)
      const expectedActor = {
        actorId: 'actor-administrator',
        locationId: role.locationId,
        organizationId: role.organizationId,
        practitionerId: role.practitionerId,
        practitionerRoleId: role.id,
        roleCode: role.code,
        workspaceId: 'workspace-demo',
      }
      expect(sessionContextSchema.parse(await selectedResponse.json())).toMatchObject({ actor: expectedActor })

      const restoredResponse = await runtime.app.request('/api/auth/context', {
        headers: { cookie },
      })
      expect(restoredResponse.status).toBe(200)
      expect(sessionContextSchema.parse(await restoredResponse.json())).toMatchObject({ actor: expectedActor })
    }
  })

  it('rejects Acting Practitioner selection without a trusted origin', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-role-csrf-http-')
    const cookie = await signInSyntheticAccount(runtime, password, 'registrar@demo.clinmesh.local')
    const csrfResponse = await runtime.app.request('/api/auth/role', {
      body: JSON.stringify({ practitionerRoleId: 'practitioner-role-registrar' }),
      headers: {
        'content-type': 'application/json',
        cookie,
      },
      method: 'POST',
    })
    expect(csrfResponse.status).toBe(403)
    expect(apiErrorSchema.parse(await csrfResponse.json())).toMatchObject({ error: { code: 'CSRF_REJECTED' } })
  })

  it('rejects an Acting Practitioner Context not granted to the account', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-role-forbidden-http-')
    const cookie = await signInSyntheticAccount(runtime, password, 'registrar@demo.clinmesh.local')
    const forbiddenResponse = await runtime.app.request('/api/auth/role', {
      body: JSON.stringify({
        actorId: 'actor-forged',
        practitionerId: 'practitioner-outpatient-doctor',
        practitionerRoleId: 'practitioner-role-outpatient-doctor',
      }),
      headers: {
        'content-type': 'application/json',
        cookie,
        origin: 'http://localhost',
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-registrar',
      },
      method: 'POST',
    })
    expect(forbiddenResponse.status).toBe(403)
    expect(apiErrorSchema.parse(await forbiddenResponse.json())).toMatchObject({ error: { code: 'ROLE_NOT_ALLOWED' } })
  })

  it('rejects invalid Acting Practitioner selection input', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-role-invalid-http-')
    const cookie = await signInSyntheticAccount(runtime, password, 'registrar@demo.clinmesh.local')
    const invalidResponse = await runtime.app.request('/api/auth/role', {
      body: JSON.stringify({ practitionerRoleId: '' }),
      headers: {
        'content-type': 'application/json',
        cookie,
        origin: 'http://localhost',
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-registrar',
      },
      method: 'POST',
    })
    expect(invalidResponse.status).toBe(400)
    expect(apiErrorSchema.parse(await invalidResponse.json())).toMatchObject({ error: { code: 'INVALID_INPUT' } })
  })

  it('records the authenticated administrator and Acting Practitioner in a business AuditEvent', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-acting-audit-http-')
    const cookie = await signInSyntheticAccount(runtime, password, 'admin@demo.clinmesh.local')
    const selectionResponse = await runtime.app.request('/api/auth/role', {
      body: JSON.stringify({ practitionerRoleId: 'practitioner-role-registrar' }),
      headers: {
        'content-type': 'application/json',
        cookie,
        origin: 'http://localhost',
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      method: 'POST',
    })
    expect(selectionResponse.status).toBe(200)

    const createResponse = await runtime.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1990-06-15',
          gender: 'female',
          identifier: `CM-AUDIT-${randomUUID()}`,
          name: '合成审计患者',
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie,
        'idempotency-key': randomUUID(),
        origin: 'http://localhost',
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-registrar',
      },
      method: 'POST',
    })
    expect(createResponse.status).toBe(200)
    const created = createPatientResponseSchema.parse(await createResponse.json())
    const auditResponse = await runtime.app.request(`/fhir/R5/AuditEvent/${created.auditId}`, {
      headers: { cookie },
    })
    expect(auditResponse.status).toBe(200)
    expect(fhirResourceSchema.parse(await auditResponse.json())).toMatchObject({
      agent: expect.arrayContaining([
        expect.objectContaining({
          requestor: true,
          type: { text: 'Authenticated actor' },
          who: {
            identifier: {
              system: 'https://caizongyuan.github.io/clinmesh/identifier/actor',
              value: 'actor-administrator',
            },
          },
        }),
        expect.objectContaining({
          requestor: false,
          role: expect.arrayContaining([expect.objectContaining({
            coding: [expect.objectContaining({
              code: 'practitioner-role-registrar',
            })],
            text: 'registrar',
          })]),
          type: { text: 'Acting practitioner' },
          who: {
            identifier: {
              system: 'https://caizongyuan.github.io/clinmesh/identifier/practitioner',
              value: 'practitioner-registrar',
            },
          },
        }),
      ]),
    })
  })

  it('rejects an idempotency replay after the administrator changes Acting Practitioner Context', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-acting-replay-http-')
    const cookie = await signInSyntheticAccount(runtime, password, 'admin@demo.clinmesh.local')
    let currentRoleId = 'practitioner-role-administrator'
    const selectRole = async (practitionerRoleId: string) => {
      const response = await runtime.app.request('/api/auth/role', {
        body: JSON.stringify({ practitionerRoleId }),
        headers: {
          'content-type': 'application/json',
          cookie,
          origin: 'http://localhost',
          [PRACTITIONER_ROLE_HEADER]: currentRoleId,
        },
        method: 'POST',
      })
      if (response.status === 200) currentRoleId = practitionerRoleId
      return response
    }
    const postCommand = (path: string, body: unknown, idempotencyKey = randomUUID()) => runtime.app.request(path, {
      body: JSON.stringify(body),
      headers: {
        'content-type': 'application/json',
        cookie,
        'idempotency-key': idempotencyKey,
        origin: 'http://localhost',
        [PRACTITIONER_ROLE_HEADER]: currentRoleId,
      },
      method: 'POST',
    })

    // Setup patient and active inpatient stay in ward-general
    expect((await selectRole('practitioner-role-registrar')).status).toBe(200)
    const createdPatient = await postCommand('/api/his/v1/patients', {
      expectedVersions: {},
      input: {
        birthDate: '1990-06-15',
        gender: 'female',
        identifier: `CM-REPLAY-${randomUUID()}`,
        name: '合成重放患者',
      },
    })
    expect(createdPatient.status).toBe(200)
    const patient = createPatientResponseSchema.parse(await createdPatient.json()).data.patient

    const registered = await postCommand('/api/his/v1/inpatient/admissions', {
      input: {
        admissionRoute: 'direct',
        depositFen: 100_000,
        expectedEpoch: 'epoch-1',
        patientId: patient.id,
        patientVersion: patient.versionId,
        wardId: 'ward-general',
      },
    })
    expect(registered.status).toBe(200)
    const admission = z.object({
      data: z.object({
        admission: z.object({ id: z.string(), versionId: z.string() }),
      }),
    }).parse(await registered.json()).data.admission

    // Receive admission and record vital signs as ward-nurse (allowed by inpatient.vital-signs.record)
    expect((await selectRole('practitioner-role-ward-nurse')).status).toBe(200)
    const received = await postCommand(`/api/his/v1/inpatient/admissions/${admission.id}/receive`, {
      input: { bedId: 'bed-general-1', encounterVersion: admission.versionId },
    })
    expect(received.status).toBe(200)
    const receivedAdmission = z.object({
      data: z.object({
        admission: z.object({ id: z.string(), versionId: z.string() }),
      }),
    }).parse(await received.json()).data.admission

    const idempotencyKey = randomUUID()
    const recordVitals = () => postCommand(
      `/api/his/v1/inpatient/admissions/${receivedAdmission.id}/vital-signs`,
      {
        input: {
          bloodPressure: { diastolicMmHg: 78, systolicMmHg: 122 },
          encounterVersion: receivedAdmission.versionId,
          expectedRevision: 0,
          oxygenSaturationPct: 98,
          pulseBpm: 76,
          respirationBpm: 18,
          temperatureC: 36.6,
        },
      },
      idempotencyKey,
    )
    expect((await recordVitals()).status).toBe(200)

    // Switch to inpatient-doctor (also allowed by inpatient.vital-signs.record) and replay with the same key
    expect((await selectRole('practitioner-role-inpatient-doctor')).status).toBe(200)
    const replayResponse = await recordVitals()

    expect(replayResponse.status).toBe(409)
    expect(apiErrorSchema.parse(await replayResponse.json())).toMatchObject({
      error: { code: 'IDEMPOTENCY_KEY_REUSED' },
    })
  })

  it('lets only an administrator reset to one deterministic new Epoch per idempotency key', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-reset-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)

    const signIn = async (email: string): Promise<string> => {
      const response = await runtime.app.request('/api/auth/sign-in/email', {
        body: JSON.stringify({ email, password }),
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost',
        },
        method: 'POST',
      })
      expect(response.status).toBe(200)
      return response.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
    }

    const registrarCookie = await signIn('registrar@demo.clinmesh.local')
    const forbiddenResponse = await runtime.app.request(
      '/api/sim/v1/scenario-runs/scenario-run-1/actions/reset',
      {
        body: '{}',
        headers: {
          'content-type': 'application/json',
          cookie: registrarCookie,
          'idempotency-key': randomUUID(),
          origin: 'http://localhost',
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-registrar',
        },
        method: 'POST',
      },
    )
    expect(forbiddenResponse.status).toBe(403)
    expect(apiErrorSchema.parse(await forbiddenResponse.json())).toMatchObject({ error: { code: 'ROLE_NOT_ALLOWED' } })

    const adminCookie = await signIn('admin@demo.clinmesh.local')
    const missingIdempotencyResponse = await runtime.app.request(
      '/api/sim/v1/scenario-runs/scenario-run-1/actions/reset',
      {
        body: '{}',
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          origin: 'http://localhost',
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
        },
        method: 'POST',
      },
    )
    expect(missingIdempotencyResponse.status).toBe(400)
    expect(apiErrorSchema.parse(await missingIdempotencyResponse.json())).toMatchObject({
      error: { code: 'INVALID_INPUT' },
    })

    const initialResponse = await runtime.app.request('/api/sim/v1/scenario-runs/current', {
      headers: { cookie: adminCookie },
    })
    expect(initialResponse.status).toBe(200)
    const initial = scenarioStateSchema.parse(await initialResponse.json())
    expect(initial).toMatchObject({
      epoch: 'epoch-1',
      scenarioRunId: 'scenario-run-1',
    })
    const stockedMedications = (epoch: string) => runtime.database.driver.prepare(`SELECT c.item_id, l.quantity_on_hand
      FROM outpatient_catalog c JOIN inventory_lot l ON l.workspace_id=c.workspace_id AND l.epoch=c.epoch AND l.medication_id=c.item_id
      WHERE c.workspace_id='workspace-demo' AND c.epoch=? AND c.kind='medication' AND c.active=1
        AND EXISTS(SELECT 1 FROM json_each(c.config_json,'$.availableScopes') WHERE value='outpatient')
        AND EXISTS(SELECT 1 FROM json_each(c.config_json,'$.availableScopes') WHERE value='inpatient') ORDER BY c.item_id`).all(epoch)
    const initialMedications = stockedMedications(initial.epoch)
    expect(initialMedications).toHaveLength(23)
    expect(initialMedications).toContainEqual({ item_id: 'medication-pci-clopidogrel', quantity_on_hand: 1000 })

    const idempotencyKey = randomUUID()
    const reset = (body: unknown = {}) => runtime.app.request(
      `/api/sim/v1/scenario-runs/${initial.scenarioRunId}/actions/reset`,
      {
        body: JSON.stringify(body),
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': idempotencyKey,
          origin: 'http://localhost',
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
        },
        method: 'POST',
      },
    )
    runtime.database.driver.prepare(`
      INSERT INTO coronary_handoff(workspace_id,epoch,scenario_run_id,case_id,actor_id,run_id,participation,mode,stage)
      VALUES (?,?,?,'other-case','other-user','other-run','ai','automatic','unknown')
    `).run(initial.workspaceId, initial.epoch, initial.scenarioRunId)
    const blocked = await reset()
    expect(blocked.status).toBe(409)
    const active = await runtime.app.request('/api/sim/v1/scenario-runs/current', { headers: { cookie: adminCookie } })
    expect(await active.json()).toMatchObject({ epoch: initial.epoch, handoffs: [{ stage: 'unknown', count: 1 }] })
    const ordinary = await runtime.app.request('/api/sim/v1/scenario-runs/current', { headers: { cookie: registrarCookie } })
    expect(await ordinary.json()).not.toHaveProperty('handoffs')
    runtime.database.driver.prepare("UPDATE coronary_handoff SET stage='finished' WHERE case_id='other-case'").run()
    const forged = await reset({ epoch: 'epoch-forged', workspaceId: 'workspace-forged' })
    expect(forged.status).toBe(400)
    expect(apiErrorSchema.parse(await forged.json()).error.code).toBe('INVALID_INPUT')
    const resetResponse = await reset()
    expect(resetResponse.status).toBe(200)
    const resetResult = scenarioCommandResponseSchema.parse(await resetResponse.json())
    expect(resetResult.data).toMatchObject({
      epoch: 'epoch-2',
      initialStateHash: initial.initialStateHash,
      scenarioRunId: 'scenario-run-2',
      workspaceId: 'workspace-demo',
    })

    const replayResponse = await reset()
    expect(replayResponse.status).toBe(200)
    expect(scenarioCommandResponseSchema.parse(await replayResponse.json())).toEqual(resetResult)
    expect(stockedMedications(resetResult.data.epoch)).toEqual(initialMedications)

    const currentResponse = await runtime.app.request('/api/sim/v1/scenario-runs/current', {
      headers: { cookie: adminCookie },
    })
    expect(scenarioStateSchema.parse(await currentResponse.json())).toMatchObject({
      epoch: 'epoch-2',
      initialStateHash: initial.initialStateHash,
      scenarioRunId: 'scenario-run-2',
    })
  })

  it('installs the density Scenario through the administrator seam without accepting an unreviewed golden label', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'clinmesh-install-http-'))
    temporaryDirectories.push(directory)
    const password = `Test-${randomUUID()}-Aa1!`
    const runtime = await createClinMeshRuntime({
      authBaseUrl: 'http://localhost',
      authSecret: 'test-auth-secret-with-at-least-32-characters',
      cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
      databasePath: join(directory, 'clinmesh.sqlite'),
      demoPassword: password,
      migrationMode: 'apply',
      trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)
    const signInResponse = await runtime.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({
        email: 'admin@demo.clinmesh.local',
        password,
      }),
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      method: 'POST',
    })
    const cookie = signInResponse.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
    const install = (kind: string, idempotencyKey = randomUUID()) => runtime.app.request(
      '/api/sim/v1/scenarios/actions/install',
      {
        body: JSON.stringify({ kind }),
        headers: {
          'content-type': 'application/json',
          cookie,
          'idempotency-key': idempotencyKey,
          origin: 'http://localhost',
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
        },
        method: 'POST',
      },
    )

    const goldenResponse = await install('golden')
    expect(goldenResponse.status).toBe(400)
    expect(apiErrorSchema.parse(await goldenResponse.json())).toMatchObject({ error: { code: 'INVALID_INPUT' } })

    const idempotencyKey = randomUUID()
    const densityResponse = await install('density', idempotencyKey)
    expect(densityResponse.status).toBe(200)
    const density = scenarioCommandResponseSchema.parse(await densityResponse.json())
    expect(density.data).toMatchObject({
      epoch: 'epoch-2',
      kind: 'density',
      scenarioId: 'density-fever-outpatient-v3',
      scenarioRunId: 'scenario-run-2',
    })
    expect(scenarioCommandResponseSchema.parse(
      await (await install('density', idempotencyKey)).json(),
    )).toEqual(density)

    const selectRegistrarResponse = await runtime.app.request('/api/auth/role', {
      body: JSON.stringify({ practitionerRoleId: 'practitioner-role-registrar' }),
      headers: {
        'content-type': 'application/json',
        cookie,
        origin: 'http://localhost',
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      method: 'POST',
    })
    expect(selectRegistrarResponse.status).toBe(200)
    const patientPage = async (page: number) => {
      const response = await runtime.app.request(
        `/api/his/v1/patients?query=${encodeURIComponent('合成密度')}&pageSize=25&page=${page}`,
        { headers: { cookie } },
      )
      return {
        body: patientSearchSchema.parse(await response.json()),
        status: response.status,
      }
    }
    const firstPatientPage = await patientPage(1)
    const secondPatientPage = await patientPage(2)
    expect(firstPatientPage).toMatchObject({
      body: { page: 1, pageSize: 25, total: 120 },
      status: 200,
    })
    expect(secondPatientPage).toMatchObject({
      body: { page: 2, pageSize: 25, total: 120 },
      status: 200,
    })
    expect(firstPatientPage.body.items).toHaveLength(25)
    expect(secondPatientPage.body.items).toHaveLength(25)
    expect(new Set([
      ...firstPatientPage.body.items.map(item => item.id),
      ...secondPatientPage.body.items.map(item => item.id),
    ])).toHaveProperty('size', 50)
    const invalidPatientPage = await runtime.app.request(
      `/api/his/v1/patients?query=${encodeURIComponent('合成密度')}&pageSize=25&page=0`,
      { headers: { cookie } },
    )
    expect(invalidPatientPage.status).toBe(400)

    for (const [resourceType, total] of [
      ['Organization', 2],
      ['Location', 20],
      ['Practitioner', 13],
      ['PractitionerRole', 11],
      ['Medication', 24],
    ] as const) {
      const response = await runtime.app.request(
        `/fhir/R5/${resourceType}?_count=20&_total=accurate`,
        { headers: { cookie } },
      )
      expect(response.status).toBe(200)
      expect(fhirBundleSchema.parse(await response.json())).toMatchObject({ total })
    }
    const patientsResponse = await runtime.app.request(
      '/fhir/R5/Patient?_count=25&_total=accurate',
      { headers: { cookie } },
    )
    expect(patientsResponse.status).toBe(200)
    expect(fhirBundleSchema.parse(await patientsResponse.json())).toMatchObject({
      entry: expect.any(Array),
      link: [
        expect.objectContaining({ relation: 'self' }),
        expect.objectContaining({ relation: 'next' }),
      ],
      total: 120,
    })
  })

  it('returns real workspace.world_mode on GET /api/auth/context and POST /api/auth/role without currentWorld injection', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-auth-world-mode-')
    const adminCookie = await signInSyntheticAccount(runtime, password, 'admin@demo.clinmesh.local')

    const sandboxContext = sessionContextSchema.parse(await (await runtime.app.request('/api/auth/context', {
      headers: { cookie: adminCookie },
    })).json())
    expect(sandboxContext.worldMode).toBe('sandbox')

    const sandboxRole = sessionContextSchema.parse(await (await runtime.app.request('/api/auth/role', {
      body: JSON.stringify({ practitionerRoleId: 'practitioner-role-registrar' }),
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      method: 'POST',
    })).json())
    expect(sandboxRole.worldMode).toBe('sandbox')
    expect(sandboxRole.actor.roleCode).toBe('registrar')

    // Flip persisted workspace.world_mode to 'live' directly in SQLite (zero currentWorld override)
    runtime.database.driver.prepare(
      "UPDATE workspace SET world_mode = 'live' WHERE workspace_id = 'workspace-demo'",
    ).run()

    const liveContext = sessionContextSchema.parse(await (await runtime.app.request('/api/auth/context', {
      headers: { cookie: adminCookie },
    })).json())
    expect(liveContext.worldMode).toBe('live')

    const liveRole = sessionContextSchema.parse(await (await runtime.app.request('/api/auth/role', {
      body: JSON.stringify({ practitionerRoleId: 'practitioner-role-administrator' }),
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-registrar',
      },
      method: 'POST',
    })).json())
    expect(liveRole.worldMode).toBe('live')
    expect(liveRole.actor.roleCode).toBe('administrator')
  })
})
