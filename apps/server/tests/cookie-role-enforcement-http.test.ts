import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PRACTITIONER_ROLE_HEADER, apiErrorSchema } from '@clinmesh/contracts/his'
import { commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuditQuery } from '../src/kernel/index.ts'
import { IdentityError } from '../src/modules/identity/index.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'

describe('Cookie session role enforcement and active administrator check', () => {
  it('只记录通过会话、岗位、来源和脱敏合同校验的区块异常', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-section-error-')
    const cookie = await signIn(runtime, password, 'registrar@demo.clinmesh.local')
    const report = {
      type: 'TypeError', message: 'Failed to fetch dynamically imported module',
      componentStack: [{ chunk: 'Abcd1234', line: 2, column: 83 }],
      stack: [], route: '/registration', build: 'Abcd1234',
    }
    const send = (body: unknown, session = cookie, origin = 'http://localhost', role = 'practitioner-role-registrar') =>
      runtime.app.request('/api/his/v1/workspace/errors', {
        method: 'POST', body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', cookie: session, origin, [PRACTITIONER_ROLE_HEADER]: role },
      })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await send(report, '')).status).toBe(401)
      expect((await send(report, cookie, 'https://example.org')).status).toBe(403)
      expect((await send(report, cookie, undefined, '')).status).toBe(400)
      for (const field of ['message', 'route', 'type', 'componentStack', 'stack', 'build', 'patient']) {
        expect((await send({ ...report, [field]: '患者隐私' })).status).toBe(400)
      }
      expect(log).not.toHaveBeenCalled()
      expect((await send(report)).status).toBe(204)
      expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({ event: 'runtime.error', scope: 'workspace', ...report })
    } finally {
      log.mockRestore()
    }
  })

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

  const signIn = async (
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

  it('rejects human Cookie requests and resolveActorContext calls when active role is not allowed by operation catalog, while keeping non-catalog routes unchanged', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-cookie-role-')
    const [cashierCookie, pharmacistCookie, doctorCookie, adminCookie] = await Promise.all([
      signIn(runtime, password, 'cashier@demo.clinmesh.local'),
      signIn(runtime, password, 'pharmacist@demo.clinmesh.local'),
      signIn(runtime, password, 'doctor@demo.clinmesh.local'),
      signIn(runtime, password, 'admin@demo.clinmesh.local'),
    ])

    // Catalog route: catalog.services.search allows only administrator / outpatient-doctor
    const cashierServices = await runtime.app.request('/api/his/v1/catalogs/services?page=1&pageSize=1', {
      headers: { cookie: cashierCookie },
    })
    expect(cashierServices.status).toBe(403)
    expect(apiErrorSchema.parse(await cashierServices.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // Catalog route: catalog.disease-packs.list excludes pharmacist
    const pharmacistDiseasePacks = await runtime.app.request('/api/his/v1/catalogs/disease-packs', {
      headers: { cookie: pharmacistCookie },
    })
    expect(pharmacistDiseasePacks.status).toBe(403)
    expect(apiErrorSchema.parse(await pharmacistDiseasePacks.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // Catalog route: catalog.clinical.read allows only outpatient-doctor
    const cashierClinical = await runtime.app.request('/api/his/v1/catalogs/clinical', {
      headers: { cookie: cashierCookie },
    })
    expect(cashierClinical.status).toBe(403)
    expect(apiErrorSchema.parse(await cashierClinical.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // Catalog route: doctor.queue.list allows only outpatient-doctor
    const pharmacistQueue = await runtime.app.request('/api/his/v1/doctor/queue', {
      headers: { cookie: pharmacistCookie },
    })
    expect(pharmacistQueue.status).toBe(403)
    expect(apiErrorSchema.parse(await pharmacistQueue.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // Allowed role succeeds
    const doctorClinical = await runtime.app.request('/api/his/v1/catalogs/clinical', {
      headers: { cookie: doctorCookie },
    })
    expect(doctorClinical.status).toBe(200)

    // Direct resolveActorContext enforces operation roles for Cookie sessions
    await expect(
      runtime.identity.resolveActorContext(new Headers({ cookie: cashierCookie }), 'doctor.queue.list'),
    ).rejects.toSatisfy((error: unknown) => (
      error instanceof IdentityError
      && error.code === 'ROLE_NOT_ALLOWED'
      && error.status === 403
    ))
    const resolvedDoctor = await runtime.identity.resolveActorContext(
      new Headers({ cookie: doctorCookie }),
      'doctor.queue.list',
    )
    expect(resolvedDoctor.roleCode).toBe('outpatient-doctor')

    // Non-catalog routes preserve existing behavior
    const adminAssets = await runtime.app.request('/api/data/v1/catalog/assets', {
      headers: { cookie: adminCookie },
    })
    expect(adminAssets.status).toBe(200)

    const cashierScenario = await runtime.app.request('/api/sim/v1/scenario-runs/current', {
      headers: { cookie: cashierCookie },
    })
    expect(cashierScenario.status).toBe(200)

    // Regression: medical-insurance role can access inpatient admission list and catalog (allowed by INPATIENT_READERS)
    const medicalInsuranceCookie = await signIn(runtime, password, 'medical-insurance@demo.clinmesh.local')
    const insuranceAdmissions = await runtime.app.request('/api/his/v1/inpatient/admissions', {
      headers: { cookie: medicalInsuranceCookie },
    })
    expect(insuranceAdmissions.status).toBe(200)

    const insuranceInpatientCatalog = await runtime.app.request('/api/his/v1/inpatient/catalog', {
      headers: { cookie: medicalInsuranceCookie },
    })
    expect(insuranceInpatientCatalog.status).toBe(200)

    const insuranceDoctorQueue = await runtime.app.request('/api/his/v1/doctor/queue', {
      headers: { cookie: medicalInsuranceCookie },
    })
    expect(insuranceDoctorQueue.status).toBe(403)
    expect(apiErrorSchema.parse(await insuranceDoctorQueue.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })
  })

  it('rejects Cookie command-receipt lookups when active role is not allowed for targetOperationId and allows the owning role', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-cookie-receipt-role-')
    const [registrarCookie, cashierCookie, doctorCookie] = await Promise.all([
      signIn(runtime, password, 'registrar@demo.clinmesh.local'),
      signIn(runtime, password, 'cashier@demo.clinmesh.local'),
      signIn(runtime, password, 'doctor@demo.clinmesh.local'),
    ])

    const createKey = `cookie-receipt-patient-${randomUUID()}`
    const created = await runtime.app.request('/api/his/v1/patients', {
      body: JSON.stringify({
        expectedVersions: {},
        input: {
          birthDate: '1988-05-12',
          gender: 'male',
          identifier: `CM-RECEIPT-${randomUUID()}`,
          name: '合成回执权限测试患者',
        },
      }),
      headers: {
        'content-type': 'application/json',
        cookie: registrarCookie,
        'idempotency-key': createKey,
        origin: 'http://localhost',
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-registrar',
      },
      method: 'POST',
    })
    expect(created.status).toBe(200)

    // Cashier is not allowed to execute patient.create -> must get 403 ROLE_NOT_ALLOWED (not 404)
    const cashierLookup = await runtime.app.request(
      `/api/his/v1/command-receipts?${new URLSearchParams({ idempotencyKey: createKey, operationId: 'patient.create' })}`,
      { headers: { cookie: cashierCookie } },
    )
    expect(cashierLookup.status).toBe(403)
    expect(apiErrorSchema.parse(await cashierLookup.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // Doctor is not allowed to execute admin.authored-case-pack.prepare (or legacy alias)
    const doctorAdminLookup = await runtime.app.request(
      `/api/his/v1/command-receipts?${new URLSearchParams({ idempotencyKey: createKey, operationId: 'admin.authored-case-pack.prepare' })}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorAdminLookup.status).toBe(403)
    expect(apiErrorSchema.parse(await doctorAdminLookup.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    const doctorLegacyAliasLookup = await runtime.app.request(
      `/api/his/v1/command-receipts?${new URLSearchParams({ idempotencyKey: createKey, operationId: 'synthetic-case.authored-pack.prepare' })}`,
      { headers: { cookie: doctorCookie } },
    )
    expect(doctorLegacyAliasLookup.status).toBe(403)
    expect(apiErrorSchema.parse(await doctorLegacyAliasLookup.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // Unknown or non-catalog internal operationId returns 403 OPERATION_NOT_ALLOWED (never 500)
    for (const invalidOperationId of ['unknown.operation', 'patient.create-synthetic']) {
      const invalidOpLookup = await runtime.app.request(
        `/api/his/v1/command-receipts?${new URLSearchParams({ idempotencyKey: createKey, operationId: invalidOperationId })}`,
        { headers: { cookie: registrarCookie } },
      )
      expect(invalidOpLookup.status).toBe(403)
      expect(apiErrorSchema.parse(await invalidOpLookup.json())).toMatchObject({
        error: { code: 'OPERATION_NOT_ALLOWED' },
      })
    }
    await expect(
      runtime.identity.resolveActorContext(new Headers({ cookie: registrarCookie }), 'unknown.operation'),
    ).rejects.toSatisfy((error: unknown) => (
      error instanceof IdentityError
      && error.code === 'OPERATION_NOT_ALLOWED'
      && error.status === 403
    ))

    // Cross-role receipt lookup targeting read operations returns 403 ROLE_NOT_ALLOWED without polluting target read audits
    for (const readTargetOp of ['doctor.queue.list', 'inpatient.drg.pregroup']) {
      const deniedReadReceipt = await runtime.app.request(
        `/api/his/v1/command-receipts?${new URLSearchParams({ idempotencyKey: createKey, operationId: readTargetOp })}`,
        { headers: { cookie: cashierCookie } },
      )
      expect(deniedReadReceipt.status).toBe(403)
      expect(apiErrorSchema.parse(await deniedReadReceipt.json())).toMatchObject({
        error: { code: 'ROLE_NOT_ALLOWED' },
      })
    }
    const audits = new AuditQuery(runtime.database).list({
      epoch: 'epoch-1',
      workspaceId: 'workspace-demo',
    })
    expect(
      audits.filter(event => event.operation === 'doctor.queue.list' || event.operation === 'inpatient.drg.pregroup'),
    ).toEqual([])

    // Owning registrar role succeeds
    const registrarLookup = await runtime.app.request(
      `/api/his/v1/command-receipts?${new URLSearchParams({ idempotencyKey: createKey, operationId: 'patient.create' })}`,
      { headers: { cookie: registrarCookie } },
    )
    expect(registrarLookup.status).toBe(200)
    expect(commandReceiptLookupSchema.parse(await registrarLookup.json())).toMatchObject({
      idempotencyKey: createKey,
      operationId: 'patient.create',
      status: 'completed',
    })
  })

  it('requires active role to be administrator for resolveAdministratorActor (catalog and non-catalog routes)', async () => {
    const { password, runtime } = await createTestRuntime('clinmesh-admin-active-role-')
    const adminCookie = await signIn(runtime, password, 'admin@demo.clinmesh.local')

    const selectRole = (practitionerRoleId: string, currentHeaderRoleId = 'practitioner-role-administrator') => runtime.app.request('/api/auth/role', {
      body: JSON.stringify({ practitionerRoleId }),
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
        [PRACTITIONER_ROLE_HEADER]: currentHeaderRoleId,
      },
      method: 'POST',
    })

    // Switch admin account's active role to outpatient-doctor (administrator remains in availableRoles)
    expect((await selectRole('practitioner-role-outpatient-doctor')).status).toBe(200)

    // Catalog admin route with doctor request role must reject with 403 ROLE_NOT_ALLOWED
    const catalogAdminDenied = await runtime.app.request('/api/his/v1/admin/disease-packs/exam/run', {
      body: JSON.stringify({}),
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
      },
      method: 'POST',
    })
    expect(catalogAdminDenied.status).toBe(403)
    expect(apiErrorSchema.parse(await catalogAdminDenied.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // Catalog admin route for report correction must also reject with 403 ROLE_NOT_ALLOWED
    const labCorrectDenied = await runtime.app.request(
      `/api/his/v1/laboratory-requests/${randomUUID()}/reports/${randomUUID()}/actions/correct`,
      {
        body: JSON.stringify({
          expectedVersions: {},
          input: {
            conclusion: '合成更正测试',
            expectedRequestVersion: 1,
            reason: '合成测试',
            results: [{ code: '6690-2', value: 9.4 }],
          },
        }),
        headers: {
          'content-type': 'application/json',
          cookie: adminCookie,
          'idempotency-key': `lab-correct-denied-${randomUUID()}`,
          origin: 'http://localhost',
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
        },
        method: 'POST',
      },
    )
    expect(labCorrectDenied.status).toBe(403)
    expect(apiErrorSchema.parse(await labCorrectDenied.json())).toMatchObject({
      error: { code: 'ROLE_NOT_ALLOWED' },
    })

    // Non-catalog path through resolveAdministratorActor must also reject with 403 ROLE_NOT_ALLOWED
    await expect(
      runtime.identity.resolveAdministratorActor(
        new Headers({
          cookie: adminCookie,
          [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-outpatient-doctor',
        }),
        'POST',
        '/api/internal/non-catalog-admin',
      ),
    ).rejects.toSatisfy((error: unknown) => (
      error instanceof IdentityError
      && error.code === 'ROLE_NOT_ALLOWED'
      && error.status === 403
    ))

    // Switch active role back to administrator -> succeeds
    expect((await selectRole('practitioner-role-administrator', 'practitioner-role-outpatient-doctor')).status).toBe(200)

    const catalogAdminAllowed = await runtime.app.request('/api/his/v1/admin/disease-packs/exam/run', {
      body: JSON.stringify({}),
      headers: {
        'content-type': 'application/json',
        cookie: adminCookie,
        origin: 'http://localhost',
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      method: 'POST',
    })
    expect(catalogAdminAllowed.status).toBe(200)

    const resolvedNonCatalogAdmin = await runtime.identity.resolveAdministratorActor(
      new Headers({
        cookie: adminCookie,
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      }),
      'POST',
      '/api/internal/non-catalog-admin',
    )
    expect(resolvedNonCatalogAdmin.roleCode).toBe('administrator')
  }, 30_000)
})
