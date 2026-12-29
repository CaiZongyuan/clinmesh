import { canonicalStateHash } from '../src/infrastructure/sqlite/database.ts'
import { closureListResponseSchema } from '@clinmesh/contracts/longitudinal-care'
import { createReferenceNarrowPortAdapterSuite } from '../src/adapters/index.ts'
import { patientSessionSchema } from '@clinmesh/contracts/patient-channel'
import { issueEntryResponseSchema } from '@clinmesh/contracts/patient-channel-issue'
import { personalItemsResponseSchema } from '@clinmesh/contracts/clinical-proposal'
import { PATIENT_CHANNEL_PORT } from '../src/modules/identity/ports.ts'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentCapabilitiesManifestSchema } from '@clinmesh/contracts/agent-capabilities'
import { clinicalFactLedgerSchema } from '@clinmesh/contracts/clinical-fact-ledger'
import {
  ingestExternalReportResponseSchema,
  listExternalReportReceiptsResponseSchema,
} from '@clinmesh/contracts/external-reports'
import {
  P01_FHIR_EXPOSED_RESOURCES,
  P02_FHIR_EXPOSED_RESOURCES,
  capabilityStatementSchema,
  fhirBundleSchema,
  fhirCapabilityRegistry,
  fhirResourceSchema,
  operationOutcomeSchema,
} from '@clinmesh/contracts/fhir'
import {
  apiErrorSchema,
  clinicalDocumentDraftResponseSchema,
  clinicalDocumentSignPreviewResponseSchema,
  clinicalDocumentSignResponseSchema,
  createPatientResponseSchema,
  directIntakeResponseSchema,
  doctorCaseDetailSchema,
  registrationCatalogSchema,
  sessionContextSchema,
  workspaceClockSchema,
} from '@clinmesh/contracts/his'
import {
  activeHisOperationsResponseSchema,
  getHisOperation,
} from '@clinmesh/contracts/his-operations'
import { inpatientListSchema } from '@clinmesh/contracts/inpatient'
import {
  ASSEMBLY_PRESET_IDS,
  CAPABILITY_PORT_KEYS,
  DEPLOYMENT_POLICY_KEYS,
  capabilityMatrixResponseSchema,
} from '@clinmesh/contracts/runtime-assembly'
import {
  createStaffAccountResponseSchema,
  staffActivationCompleteResponseSchema,
} from '@clinmesh/contracts/staff-accounts'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  BusinessClockError,
  DEPLOYMENT_POLICY_PORT,
  LiveWorldInitError,
  OPTIONAL_PLUGIN_MODULE_IDS,
  RuntimeAssemblyStore,
  WorldModeBootError,
  WorkspaceRepository,
  applyMigrations,
  createDefaultRuntimeAssemblyProfile,
  getPresetDefaultEnabledModuleIds,
  openClinMeshDatabase,
  provenanceAgents,
  type ClinMeshModuleId,
} from '../src/kernel/index.ts'
import { initializeLiveWorld } from '../src/live-init.ts'
import {
  createClinMeshRuntime,
  createClinMeshServerRuntime,
  type ClinMeshFullRuntime,
  type ClinMeshSliceRuntime,
} from '../src/runtime.ts'
import { structuredClinicalDocument } from './fixtures/outpatient-workflow-http-helpers.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'
import { practitionerRoleHeader, rememberCookiePractitionerRole } from './fixtures/request-role.ts'

const ORIGIN = 'http://localhost'
const AUTH_SECRET = 'w2-18-preset-matrix-auth-secret-32-chars-min'
const CURSOR_SECRET = 'w2-18-preset-matrix-cursor-secret-32-chars-min'
const SANDBOX_PASSWORD = 'W2-18-Sandbox-Password-2026!'
const LIVE_ADMIN_PASSWORD = 'W2-18-Live-Admin-Password-2026!'
const LIVE_DOCTOR_PASSWORD = 'W2-18-Live-Doctor-Password-2026!'

const P03_WITH_OUTPATIENT_FHIR_RESOURCES = [
  ...new Set([...P02_FHIR_EXPOSED_RESOURCES, ...P01_FHIR_EXPOSED_RESOURCES]),
].toSorted()

type AnyRuntime = Pick<ClinMeshSliceRuntime, 'app' | 'close'> | Pick<ClinMeshFullRuntime, 'app' | 'close'>

function fileSha256(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

async function signIn(
  app: AnyRuntime['app'],
  email: string,
  password: string,
): Promise<{ readonly status: number; readonly cookie: string }> {
  const response = await app.request('/api/auth/sign-in/email', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
    },
    body: JSON.stringify({ email, password }),
  })
  const cookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
  if (response.status === 200 && cookie.length > 0) {
    await rememberCookiePractitionerRole({ app }, cookie)
  }
  return { status: response.status, cookie }
}

function commandHeaders(cookie: string, idempotencyKey = randomUUID()): Record<string, string> {
  return {
    'content-type': 'application/json',
    cookie,
    'idempotency-key': idempotencyKey,
    origin: ORIGIN,
    ...practitionerRoleHeader(cookie),
  }
}

async function expectRouteModuleDisabled(
  app: AnyRuntime['app'],
  cookie: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<void> {
  const response = await app.request(path, {
    method,
    headers: {
      cookie,
      origin: ORIGIN,
      ...practitionerRoleHeader(cookie),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  expect(response.status, `${method} ${path} must return 503 MODULE_DISABLED`).toBe(503)
  expect(apiErrorSchema.parse(await response.json()).error.code).toBe('MODULE_DISABLED')
}

async function expectOperationAndAgentSurfaceShrunk(
  app: AnyRuntime['app'],
  cookie: string,
  bootedModules: readonly ClinMeshModuleId[],
  worldMode: 'sandbox' | 'live',
  expectedHiddenOwners: readonly ClinMeshModuleId[],
): Promise<void> {
  const allowedOwners = new Set<string>(['kernel', ...bootedModules])
  const hiddenSet = new Set<string>(expectedHiddenOwners)

  const opsRes = await app.request('/api/his/v1/operations', { headers: { cookie } })
  expect(opsRes.status, await opsRes.clone().text()).toBe(200)
  const opsBody = activeHisOperationsResponseSchema.parse(await opsRes.json())
  expect(opsBody.worldMode).toBe(worldMode)
  expect(opsBody.bootedModules).toEqual(bootedModules)
  expect(opsBody.operations.length).toBeGreaterThan(0)
  for (const op of opsBody.operations) {
    expect(allowedOwners.has(op.ownerModule), `operation ${op.id} owned by ${op.ownerModule} must not be exposed`).toBe(true)
    expect(hiddenSet.has(op.ownerModule), `disabled owner ${op.ownerModule} must be hidden from operations`).toBe(false)
    expect(op.worlds, `operation ${op.id} must support ${worldMode}`).toContain(worldMode)
  }

  const capRes = await app.request('/api/agents/capabilities', { headers: { cookie } })
  expect(capRes.status, await capRes.clone().text()).toBe(200)
  const manifest = agentCapabilitiesManifestSchema.parse(await capRes.json())
  const exposedOpIds = [
    ...manifest.confirmationOperations.map(item => item.operationId),
    ...manifest.sampleDefaultAllowedOperations.map(item => item.operationId),
  ]
  for (const opId of exposedOpIds) {
    const def = getHisOperation(opId)
    expect(def, `catalog op ${opId}`).toBeDefined()
    expect(allowedOwners.has(def!.ownerModule), `agent tool ${opId} owned by disabled ${def!.ownerModule} must be hidden`).toBe(true)
    expect(hiddenSet.has(def!.ownerModule)).toBe(false)
    expect(def!.worlds).toContain(worldMode)
  }
}

async function expectFhirResourceRejected(
  app: AnyRuntime['app'],
  cookie: string,
  resourceType: string,
  resourceId = 'missing-id',
): Promise<void> {
  const searchRes = await app.request(`/fhir/R5/${resourceType}`, { headers: { cookie } })
  expect(searchRes.status, `GET /fhir/R5/${resourceType} must be rejected`).toBe(400)
  expect(searchRes.headers.get('content-type')).toContain('application/fhir+json')
  expect(operationOutcomeSchema.parse(await searchRes.json()).issue[0]?.code).toBe('not-supported')

  const readRes = await app.request(`/fhir/R5/${resourceType}/${resourceId}`, { headers: { cookie } })
  expect(readRes.status, `GET /fhir/R5/${resourceType}/${resourceId} must be rejected`).toBe(400)
  expect(operationOutcomeSchema.parse(await readRes.json()).issue[0]?.code).toBe('not-supported')

  const historyRes = await app.request(`/fhir/R5/${resourceType}/${resourceId}/_history`, { headers: { cookie } })
  expect(historyRes.status, `GET /fhir/R5/${resourceType}/${resourceId}/_history must be rejected`).toBe(400)
  expect(operationOutcomeSchema.parse(await historyRes.json()).issue[0]?.code).toBe('not-supported')

  const vreadRes = await app.request(`/fhir/R5/${resourceType}/${resourceId}/_history/1`, { headers: { cookie } })
  expect(vreadRes.status, `GET /fhir/R5/${resourceType}/${resourceId}/_history/1 must be rejected`).toBe(400)
  expect(operationOutcomeSchema.parse(await vreadRes.json()).issue[0]?.code).toBe('not-supported')
}

function assertCapabilityStatementTargetsClosed(
  statement: ReturnType<typeof capabilityStatementSchema.parse>,
  expectedResourceTypes: readonly string[],
): void {
  const resources = statement.rest[0]?.resource ?? []
  const declaredTypes = resources.map(item => item.type)
  expect([...declaredTypes].toSorted()).toEqual([...expectedResourceTypes].toSorted())
  const declaredSet = new Set(declaredTypes)
  for (const resource of resources) {
    for (const searchParam of resource.searchParam ?? []) {
      if (searchParam.target !== undefined) {
        expect(searchParam.target.length).toBeGreaterThan(0)
        for (const target of searchParam.target) {
          expect(
            declaredSet.has(target),
            `CapabilityStatement ${resource.type}.${searchParam.name} references unexposed target ${target}`,
          ).toBe(true)
        }
      }
    }
  }
}

async function createAndActivateLiveDoctor(
  runtime: ClinMeshSliceRuntime,
  adminCookie: string,
  input: { readonly email: string; readonly displayName: string; readonly departmentId: string; readonly roleCode?: 'pharmacist' },
): Promise<{ readonly actorId: string; readonly doctorCookie: string; readonly practitionerId: string; readonly practitionerRoleId: string; readonly locationId: string }> {
  const createRes = await runtime.app.request('/api/his/v1/identity/staff-accounts', {
    method: 'POST',
    headers: commandHeaders(adminCookie),
    body: JSON.stringify({
      input: {
        email: input.email,
        displayName: input.displayName,
        roleAssignments: [{ roleCode: input.roleCode ?? 'outpatient-doctor', departmentId: input.departmentId }],
      },
    }),
  })
  expect(createRes.status, await createRes.clone().text()).toBe(200)
  const created = createStaffAccountResponseSchema.parse(await createRes.json()).data
  expect(created.activationCode).toBeTruthy()
  const roleBinding = created.roles[0]!

  const activateRes = await runtime.app.request('/api/auth/staff-activation/complete', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({
      activationCode: created.activationCode,
      password: LIVE_DOCTOR_PASSWORD,
    }),
  })
  expect(activateRes.status, await activateRes.clone().text()).toBe(200)
  staffActivationCompleteResponseSchema.parse(await activateRes.json())

  const doctorLogin = await signIn(runtime.app, input.email, LIVE_DOCTOR_PASSWORD)
  expect(doctorLogin.status).toBe(200)
  return {
    actorId: created.actorId,
    doctorCookie: doctorLogin.cookie,
    practitionerId: created.practitionerId,
    practitionerRoleId: roleBinding.practitionerRoleId,
    locationId: roleBinding.locationId,
  }
}

async function assertLiveWorldInvariants(
  runtime: ClinMeshSliceRuntime,
  adminCookie: string,
  workspaceId: string,
  epoch: string,
  scenarioRunId: string,
): Promise<void> {
  expect(runtime.worldMode).toBe('live')
  expect(runtime.businessClock.mode).toBe('wall')
  expect(() => runtime.businessClock.advanceTo(
    { workspaceId, epoch, scenarioRunId },
    '2026-12-10T08:00:00.000Z',
  )).toThrow(BusinessClockError)

  const clockRes = await runtime.app.request('/api/his/v1/workspace/clock', {
    headers: { cookie: adminCookie },
  })
  expect(clockRes.status).toBe(200)
  expect(workspaceClockSchema.parse(await clockRes.json()).mode).toBe('wall')

  const capsRes = await runtime.app.request('/api/assembly/v1/capabilities', {
    headers: { cookie: adminCookie },
  })
  expect(capsRes.status).toBe(200)
  const caps = capabilityMatrixResponseSchema.parse(await capsRes.json())
  expect(caps.items).toHaveLength(CAPABILITY_PORT_KEYS.length)
  expect(caps.deploymentPolicy).toHaveLength(DEPLOYMENT_POLICY_KEYS.length)
  for (const policyItem of caps.deploymentPolicy) {
    expect(policyItem.allowed, `live default deploymentPolicy ${policyItem.item} must be false`).toBe(false)
  }
  expect(runtime.resolvePort(DEPLOYMENT_POLICY_PORT).getPolicy()).toMatchObject({
    externalLlm: false,
    cloudAndBrowserVoice: false,
    remoteDistribution: false,
    localFileExport: false,
    pluginWriteBusinessDb: false,
    byokModelKeys: false,
    localCliCredentials: false,
    externalAgentGrants: false,
  })

  // Zero synthetic accounts or synthetic hospital resources
  for (const demoEmail of ['admin@demo.clinmesh.local', 'doctor@demo.clinmesh.local', 'registrar@demo.clinmesh.local']) {
    const attempt = await signIn(runtime.app, demoEmail, SANDBOX_PASSWORD)
    expect(attempt.status, `synthetic account ${demoEmail} must not exist in live`).not.toBe(200)
  }
  expect(runtime.fhir.exists({ workspaceId, epoch }, 'Organization', 'organization-clinmesh')).toBe(false)
  expect(new WorkspaceRepository(runtime.database).getWorkspaceState('workspace-demo')).toBeUndefined()

  // Simulation & director console routes are strictly blocked with 503 MODULE_DISABLED
  for (const [method, path, body] of [
    ['GET', '/api/sim/v1/scenario-runs/current', undefined],
    ['POST', '/api/sim/v1/scenario-runs/current/actions/advance-time', { minutes: 10 }],
    ['POST', '/api/sim/v1/scenario-runs/current/actions/reset', {}],
    ['GET', '/api/sim/v1/scenarios', undefined],
  ] as const) {
    await expectRouteModuleDisabled(runtime.app, adminCookie, method, path, body)
  }
}

describe('W2-18: 5-preset real boot test matrix, FHIR slice pruning, and live world boot enablement', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
    return dir
  }

  it('Preset 1 (full-hospital: sandbox × full-hospital) boots with zero regression across all 28 FHIR resources, capabilities, clock, and disabled plugin guards', async () => {
    expect([...ASSEMBLY_PRESET_IDS]).toEqual(['full-hospital', 'specialist-lite', 'p-01', 'p-02', 'p-03', 'previsit-only'])

    const dir = await makeTempDir('clinmesh-w2-18-preset-1-')
    const dbPath = join(dir, 'full-hospital.sqlite')
    const defaultModules = getPresetDefaultEnabledModuleIds({ preset: 'full-hospital' })

    const runtime = await createClinMeshRuntime({
      assembly: {
        preset: 'full-hospital',
        worldMode: 'sandbox',
        capabilityScope: 'full-hospital',
        enabledModules: defaultModules,
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: dbPath,
      databaseSynchronous: 'NORMAL',
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      demoPassword: SANDBOX_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
    })
    cleanups.push(() => runtime.close())

    expect(runtime.worldMode).toBe('sandbox')
    expect([...runtime.bootedModules].toSorted()).toEqual([...defaultModules].toSorted())
    expect(runtime.activeProfile.preset).toBe('full-hospital')

    const adminLogin = await signIn(runtime.app, 'admin@demo.clinmesh.local', SANDBOX_PASSWORD)
    const registrarLogin = await signIn(runtime.app, 'registrar@demo.clinmesh.local', SANDBOX_PASSWORD)
    const inpatientDocLogin = await signIn(runtime.app, 'inpatient-doctor@demo.clinmesh.local', SANDBOX_PASSWORD)
    expect(adminLogin.status).toBe(200)
    expect(registrarLogin.status).toBe(200)
    expect(inpatientDocLogin.status).toBe(200)

    // Capabilities & virtual clock
    const caps = capabilityMatrixResponseSchema.parse(
      await (await runtime.app.request('/api/assembly/v1/capabilities', { headers: { cookie: adminLogin.cookie } })).json(),
    )
    expect(caps.items).toHaveLength(11)
    expect(caps.deploymentPolicy).toHaveLength(8)
    expect(caps.plugins.find(p => p.moduleId === 'fhir-interop')?.enabled).toBe(true)
    expect(caps.plugins.find(p => p.moduleId === 'lakehouse')?.enabled).toBe(false)

    const clock = workspaceClockSchema.parse(
      await (await runtime.app.request('/api/his/v1/workspace/clock', { headers: { cookie: adminLogin.cookie } })).json(),
    )
    expect(clock.mode).toBe('virtual')

    // 5 default-OFF optional plugins return 503 MODULE_DISABLED
    for (const [method, path] of [
      ['GET', '/api/open-artifact/status'],
      ['GET', '/api/data/v1/remotes'],
      ['GET', '/api/data/v1/lakehouse/status'],
      ['GET', '/api/agent/mirage/v1/status'],
      ['GET', '/api/medical-spatial/v1/status'],
    ] as const) {
      await expectRouteModuleDisabled(runtime.app, adminLogin.cookie, method, path)
    }

    await expectOperationAndAgentSurfaceShrunk(
      runtime.app,
      adminLogin.cookie,
      runtime.bootedModules,
      'sandbox',
      ['collaboration-canvas', 'remote-distribution', 'lakehouse', 'agent-mirage', 'medical-spatial'],
    )

    // Core full-hospital smoke: registration catalog, patient create, inpatient list
    const regCatalogRes = await runtime.app.request('/api/his/v1/catalogs/registration', {
      headers: { cookie: registrarLogin.cookie },
    })
    expect(regCatalogRes.status).toBe(200)
    expect(registrationCatalogSchema.parse(await regCatalogRes.json()).departments.length).toBeGreaterThan(0)

    const createPatientRes = await runtime.app.request('/api/his/v1/patients', {
      method: 'POST',
      headers: commandHeaders(registrarLogin.cookie),
      body: JSON.stringify({
        expectedVersions: {},
        input: { name: '全院冒烟患者', gender: 'female', birthDate: '1980-03-15', identifier: `FH-${randomUUID()}` },
      }),
    })
    expect(createPatientRes.status, await createPatientRes.clone().text()).toBe(200)
    const createdPatient = createPatientResponseSchema.parse(await createPatientRes.json()).data.patient

    const inpatientRes = await runtime.app.request('/api/his/v1/inpatient/admissions', {
      headers: { cookie: inpatientDocLogin.cookie },
    })
    expect(inpatientRes.status).toBe(200)
    inpatientListSchema.parse(await inpatientRes.json())

    // FHIR metadata exposes ALL 28 resources with zero regression
    const metadataRes = await runtime.app.request('/fhir/R5/metadata', { headers: { cookie: adminLogin.cookie } })
    expect(metadataRes.status).toBe(200)
    const statement = capabilityStatementSchema.parse(await metadataRes.json())
    assertCapabilityStatementTargetsClosed(
      statement,
      fhirCapabilityRegistry.resources.map(entry => entry.type),
    )
    const adminFhirPatientRes = await runtime.app.request(`/fhir/R5/Patient/${createdPatient.id}`, {
      headers: { cookie: adminLogin.cookie },
    })
    expect(adminFhirPatientRes.status).toBe(404)
    const fhirPatientRes = await runtime.app.request(`/fhir/R5/Patient/${createdPatient.id}`, {
      headers: { cookie: registrarLogin.cookie },
    })
    expect(fhirPatientRes.status).toBe(200)
    expect(fhirResourceSchema.parse(await fhirPatientRes.json()).id).toBe(createdPatient.id)
  }, 45_000)

  it('Preset 2 (specialist-lite: sandbox × specialist-lite) boots with 8 plugins off by default, guards disabled domains, passes direct-intake smoke, and prunes Task/Account when fhir-interop is enabled', async () => {
    const dir = await makeTempDir('clinmesh-w2-18-preset-2-')
    const dbPath = join(dir, 'specialist-lite.sqlite')
    const defaultModules = getPresetDefaultEnabledModuleIds({ preset: 'specialist-lite' })

    const slice = await createClinMeshRuntime({
      assembly: {
        preset: 'specialist-lite',
        worldMode: 'sandbox',
        capabilityScope: 'specialist-lite',
        enabledModules: defaultModules,
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: dbPath,
      databaseSynchronous: 'NORMAL',
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      demoPassword: SANDBOX_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
    })

    let patientId: string
    let encounterId: string
    let initialTaskId: string
    let accountId: string

    try {
      expect(slice.worldMode).toBe('sandbox')
      for (const pluginId of OPTIONAL_PLUGIN_MODULE_IDS) {
        expect(slice.bootedModules).not.toContain(pluginId)
      }

      const adminLogin = await signIn(slice.app, 'admin@demo.clinmesh.local', SANDBOX_PASSWORD)
      const registrarLogin = await signIn(slice.app, 'registrar@demo.clinmesh.local', SANDBOX_PASSWORD)
      const doctorLogin = await signIn(slice.app, 'doctor@demo.clinmesh.local', SANDBOX_PASSWORD)
      expect(adminLogin.status).toBe(200)
      expect(registrarLogin.status).toBe(200)
      expect(doctorLogin.status).toBe(200)

      // Capabilities & virtual clock
      const caps = capabilityMatrixResponseSchema.parse(
        await (await slice.app.request('/api/assembly/v1/capabilities', { headers: { cookie: adminLogin.cookie } })).json(),
      )
      expect(caps.items).toHaveLength(11)
      expect(caps.plugins.every(p => p.enabled === false)).toBe(true)

      const clock = workspaceClockSchema.parse(
        await (await slice.app.request('/api/his/v1/workspace/clock', { headers: { cookie: adminLogin.cookie } })).json(),
      )
      expect(clock.mode).toBe('virtual')

      // Closed domains & optional plugins (including /fhir/R5/*) return 503 MODULE_DISABLED
      for (const [method, path] of [
        ['GET', '/fhir/R5/metadata'],
        ['GET', '/fhir/R5/Patient'],
        ['GET', '/api/voice/config'],
        ['GET', '/api/his/v1/inpatient/admissions'],
        ['GET', '/api/his/v1/pharmacy/queue'],
        ['GET', '/api/his/v1/billing/cases/case-1'],
        ['GET', '/api/his/v1/doctor/cases/case-1/reference-catalogs/laboratory'],
        ['GET', '/api/his/v1/imaging-studies/study-1'],
      ] as const) {
        await expectRouteModuleDisabled(slice.app, adminLogin.cookie, method, path)
      }

      await expectOperationAndAgentSurfaceShrunk(
        slice.app,
        adminLogin.cookie,
        slice.bootedModules,
        'sandbox',
        ['inpatient', 'pharmacy', 'billing', 'diagnostics', 'fhir-interop', 'drg-cn', 'voice'],
      )

      // Core outpatient direct-intake smoke (creates Encounter + internal Task & Account)
      const patientRes = await slice.app.request('/api/his/v1/patients', {
        method: 'POST',
        headers: commandHeaders(registrarLogin.cookie),
        body: JSON.stringify({
          expectedVersions: {},
          input: { name: '专科轻切面患者', gender: 'male', birthDate: '1975-06-20', identifier: `SL-${randomUUID()}` },
        }),
      })
      expect(patientRes.status).toBe(200)
      const patient = createPatientResponseSchema.parse(await patientRes.json()).data.patient
      patientId = patient.id

      const regCatalog = registrationCatalogSchema.parse(
        await (await slice.app.request('/api/his/v1/catalogs/registration', { headers: { cookie: registrarLogin.cookie } })).json(),
      )
      const doctorSession = sessionContextSchema.parse(
        await (await slice.app.request('/api/auth/context', { headers: { cookie: doctorLogin.cookie } })).json(),
      )
      const intakeRes = await slice.app.request('/api/his/v1/outpatient/cases/actions/direct-intake', {
        method: 'POST',
        headers: commandHeaders(doctorLogin.cookie),
        body: JSON.stringify({
          expectedVersions: { [`Patient/${patient.id}`]: patient.versionId },
          input: {
            departmentId: regCatalog.departments[0]!.id,
            locationId: doctorSession.actor.locationId,
            patientId: patient.id,
          },
        }),
      })
      expect(intakeRes.status, await intakeRes.clone().text()).toBe(200)
      const intake = directIntakeResponseSchema.parse(await intakeRes.json()).data
      encounterId = intake.encounterId
      initialTaskId = intake.initialTaskId
      const accountRef = slice.fhir.listActiveByType({ workspaceId: 'workspace-demo', epoch: 'epoch-1' }, 'Account')[0]
      expect(accountRef).toBeDefined()
      accountId = accountRef!.id

      const caseDetailRes = await slice.app.request(`/api/his/v1/doctor/cases/${intake.caseId}`, {
        headers: { cookie: doctorLogin.cookie },
      })
      expect(caseDetailRes.status).toBe(200)
      expect(doctorCaseDetailSchema.parse(await caseDetailRes.json()).caseId).toBe(intake.caseId)
    } finally {
      await slice.close()
    }

    // Reboot same specialist-lite slice with fhir-interop enabled -> Task/Account & closed modules strictly pruned
    const fhirSlice = await createClinMeshRuntime({
      assembly: {
        preset: 'specialist-lite',
        worldMode: 'sandbox',
        capabilityScope: 'specialist-lite',
        enabledModules: [...defaultModules, 'fhir-interop'],
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: dbPath,
      databaseSynchronous: 'NORMAL',
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      demoPassword: SANDBOX_PASSWORD,
      migrationMode: 'verify',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
    })
    cleanups.push(() => fhirSlice.close())

    const doctorLogin = await signIn(fhirSlice.app, 'doctor@demo.clinmesh.local', SANDBOX_PASSWORD)
    const meta = capabilityStatementSchema.parse(
      await (await fhirSlice.app.request('/fhir/R5/metadata', { headers: { cookie: doctorLogin.cookie } })).json(),
    )
    assertCapabilityStatementTargetsClosed(meta, P03_WITH_OUTPATIENT_FHIR_RESOURCES)

    // Readable exposed resources
    expect((await fhirSlice.app.request(`/fhir/R5/Patient/${patientId}`, { headers: { cookie: doctorLogin.cookie } })).status).toBe(200)
    expect((await fhirSlice.app.request(`/fhir/R5/Encounter/${encounterId}`, { headers: { cookie: doctorLogin.cookie } })).status).toBe(200)

    // Internal-only Task & Account and closed-module resources strictly rejected even when stored in SQLite
    await expectFhirResourceRejected(fhirSlice.app, doctorLogin.cookie, 'Task', initialTaskId)
    await expectFhirResourceRejected(fhirSlice.app, doctorLogin.cookie, 'Account', accountId)
    for (const blocked of ['ChargeItem', 'MedicationRequest', 'Procedure', 'Specimen', 'ImagingStudy', 'Bundle', 'Provenance', 'AuditEvent'] as const) {
      await expectFhirResourceRejected(fhirSlice.app, doctorLogin.cookie, blocked)
    }
  }, 45_000)

  it('Preset 3 (P-01: live × specialist-lite) boots initialized live DB, completes direct-intake & signed Composition workflow, and exposes exact 10 P-01 FHIR resources (signed-only Composition, no Task/Account/DiagnosticReport/ServiceRequest)', async () => {
    const dir = await makeTempDir('clinmesh-w2-18-preset-p01-')
    const dbPath = join(dir, 'live-p01.sqlite')
    const init = await initializeLiveWorld({
      databasePath: dbPath,
      adminEmail: 'admin@p01-clinic.example',
      adminDisplayName: 'P01 院管',
      adminPassword: LIVE_ADMIN_PASSWORD,
      hospitalOrganizationId: 'org-p01-hospital',
      hospitalName: '心内协作专科医院',
      departments: [{ id: 'dept-cardiology', name: '心内科' }],
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
    })

    const p01Modules = getPresetDefaultEnabledModuleIds({ preset: 'p-01' })
    const runtime = await createClinMeshRuntime({
      assembly: {
        preset: 'p-01',
        worldMode: 'live',
        capabilityScope: 'specialist-lite',
        enabledModules: p01Modules,
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: dbPath,
      databaseSynchronous: 'NORMAL',
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      migrationMode: 'verify',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
    })

    const repoCtx = { workspaceId: init.workspaceId, epoch: init.epoch }
    const patientId = 'pat-p01-live-001'
    let encounterId = ''
    let initialTaskId = ''
    let accountId = ''
    let signedCompositionId = ''
    let doctorPractitionerId = ''
    let doctorPractitionerRoleId = ''

    try {
      for (const pluginId of OPTIONAL_PLUGIN_MODULE_IDS) {
        expect(runtime.bootedModules).not.toContain(pluginId)
      }

      const adminLogin = await signIn(runtime.app, 'admin@p01-clinic.example', LIVE_ADMIN_PASSWORD)
      expect(adminLogin.status).toBe(200)
      await assertLiveWorldInvariants(runtime, adminLogin.cookie, init.workspaceId, init.epoch, init.scenarioRunId)

      // P-01 能力矩阵必须以 link 后真实端口注册表为准：仅 3 个内置已接端口为 internal，
      // patient-channel 与 external-clinical-write（以及未启用的域端口）均必须如实报告 unconnected。
      const p01Caps = capabilityMatrixResponseSchema.parse(
        await (await runtime.app.request('/api/assembly/v1/capabilities', {
          headers: { cookie: adminLogin.cookie },
        })).json(),
      )
      const p01PortMap = new Map(p01Caps.items.map(item => [item.portKey, item]))
      expect(p01PortMap.get('staff-identity')?.provider).toBe('internal')
      expect(p01PortMap.get('patient-encounter-feed')?.provider).toBe('internal')
      expect(p01PortMap.get('external-evidence-source')?.provider).toBe('internal')
      for (const unconnectedPortKey of [
        'patient-channel',
        'external-clinical-write',
        'service-request-feed',
        'diagnostic-report-feed',
        'critical-alert-status',
        'medication-list',
        'payment-gate-policy',
        'charge-capture',
      ] as const) {
        expect(p01PortMap.get(unconnectedPortKey)?.provider, unconnectedPortKey).toBe('unconnected')
        expect(p01PortMap.get(unconnectedPortKey)?.readOnly, unconnectedPortKey).toBe(true)
      }

      // Closed modules & /fhir/R5/* (default OFF) return 503 MODULE_DISABLED
      for (const [method, path] of [
        ['GET', '/fhir/R5/metadata'],
        ['GET', '/fhir/R5/Patient'],
        ['GET', '/api/his/v1/inpatient/admissions'],
        ['GET', '/api/his/v1/pharmacy/queue'],
        ['GET', '/api/his/v1/billing/cases/case-1'],
        ['GET', '/api/his/v1/doctor/cases/case-1/reference-catalogs/laboratory'],
        ['GET', '/api/his/v1/imaging-studies/study-1'],
        ['GET', '/api/voice/config'],
      ] as const) {
        await expectRouteModuleDisabled(runtime.app, adminLogin.cookie, method, path)
      }

      await expectOperationAndAgentSurfaceShrunk(
        runtime.app,
        adminLogin.cookie,
        runtime.bootedModules,
        'live',
        ['inpatient', 'pharmacy', 'billing', 'diagnostics', 'case-simulation', 'fhir-interop'],
      )

      // Admin provisions real outpatient-doctor; doctor performs P-01 direct-intake + clinical document signing
      const doctor = await createAndActivateLiveDoctor(runtime, adminLogin.cookie, {
        email: 'doctor@p01-clinic.example',
        displayName: '林心内医生',
        departmentId: 'dept-cardiology',
      })
      doctorPractitionerId = doctor.practitionerId
      doctorPractitionerRoleId = doctor.practitionerRoleId

      const patientResource = runtime.fhir.forModule('outpatient').create(repoCtx, {
        resourceType: 'Patient',
        id: patientId,
        active: true,
        identifier: [{ system: 'urn:p01-hospital:mrn', value: 'MRN-P01-001' }],
        name: [{ text: '真实门诊测试患者' }],
        gender: 'female',
        birthDate: '1971-04-12',
      })

      const issue = (scopeKind: string, scopeId = 'p01') => runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
        method: 'POST', headers: commandHeaders(doctor.doctorCookie),
        body: JSON.stringify({ input: { scopeKind, scopeId } }),
      })
      const unavailable = await issue('result')
      expect((await issue('result', 'closure/' + randomUUID())).status).toBe(403)
      expect(unavailable.status).toBe(403)
      expect(apiErrorSchema.parse(await unavailable.json()).error.code).toBe('PATIENT_CHANNEL_SCOPE_DENIED')
      const channel = runtime.moduleHost.ports.resolve(PATIENT_CHANNEL_PORT)
      channel.registerResolver('roleplay', () => ({ patientId, canIssue: true }))
      const roleplay = await issue('roleplay')
      expect(roleplay.status).toBe(403)
      expect(apiErrorSchema.parse(await roleplay.json()).error.code).toBe('PATIENT_CHANNEL_SCOPE_DENIED')
      channel.registerResolver('result', () => ({ patientId, canIssue: true }))
      const issued = await issue('result')
      expect(issued.status).toBe(200)
      const { entryToken, data } = issueEntryResponseSchema.parse(await issued.json())
      expect(entryToken).toBeTruthy()
      const exchange = await runtime.app.request('/api/patient-channel/exchange', {
        method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ entryToken, birthDate: '1971-04-12' }),
      })
      expect(exchange.status).toBe(200)
      expect(patientSessionSchema.parse(await exchange.json())).toEqual({
        scopeKind: 'result', scopeId: 'p01', verified: true, expiresAt: data.expiresAt,
      })
      expect(exchange.headers.get('set-cookie')).toContain('Secure')

      const intakeRes = await runtime.app.request('/api/his/v1/outpatient/cases/actions/direct-intake', {
        method: 'POST',
        headers: commandHeaders(doctor.doctorCookie),
        body: JSON.stringify({
          expectedVersions: { [`Patient/${patientId}`]: patientResource.meta?.versionId ?? '1' },
          input: {
            departmentId: 'dept-cardiology',
            initialStatus: 'first-visit',
            locationId: doctor.locationId,
            patientId,
          },
        }),
      })
      expect(intakeRes.status, await intakeRes.clone().text()).toBe(200)
      const intake = directIntakeResponseSchema.parse(await intakeRes.json()).data
      encounterId = intake.encounterId
      initialTaskId = intake.initialTaskId
      accountId = runtime.fhir.listActiveByType(repoCtx, 'Account')[0]!.id

      const caseDetailRes = await runtime.app.request(`/api/his/v1/doctor/cases/${intake.caseId}`, {
        headers: { cookie: doctor.doctorCookie },
      })
      expect(caseDetailRes.status).toBe(200)
      expect(doctorCaseDetailSchema.parse(await caseDetailRes.json()).caseId).toBe(intake.caseId)

      const ledgerRes = await runtime.app.request(`/api/his/v1/outpatient/cases/${intake.caseId}/clinical-fact-ledger`, {
        headers: { cookie: doctor.doctorCookie },
      })
      expect(ledgerRes.status).toBe(200)
      clinicalFactLedgerSchema.parse(await ledgerRes.json())

      // Save structured clinical document draft, preview, and sign -> creates signed Composition
      const encVersions = { [`Encounter/${encounterId}`]: intake.encounterVersion }
      const draftRes = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/clinical-document/draft`, {
        method: 'PUT',
        headers: commandHeaders(doctor.doctorCookie),
        body: JSON.stringify({
          expectedVersions: encVersions,
          input: { document: structuredClinicalDocument, expectedDraftVersion: 0 },
        }),
      })
      expect(draftRes.status, await draftRes.clone().text()).toBe(200)
      const draft = clinicalDocumentDraftResponseSchema.parse(await draftRes.json()).data

      const previewRes = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/clinical-document/actions/preview-sign`, {
        method: 'POST',
        headers: commandHeaders(doctor.doctorCookie),
        body: JSON.stringify({
          expectedVersions: encVersions,
          input: { expectedDraftVersion: draft.draftVersion },
        }),
      })
      expect(previewRes.status, await previewRes.clone().text()).toBe(200)
      const preview = clinicalDocumentSignPreviewResponseSchema.parse(await previewRes.json()).data

      const signRes = await runtime.app.request(`/api/his/v1/encounters/${encounterId}/clinical-document/actions/sign`, {
        method: 'POST',
        headers: commandHeaders(doctor.doctorCookie),
        body: JSON.stringify({
          expectedVersions: encVersions,
          input: { commitToken: preview.commitToken, previewId: preview.previewId },
        }),
      })
      expect(signRes.status, await signRes.clone().text()).toBe(200)
      signedCompositionId = clinicalDocumentSignResponseSchema.parse(await signRes.json()).data.compositionId

      // Seed an unsigned preliminary Composition directly into storage to prove defense-in-depth hides unsigned drafts
      runtime.fhir.forModule('outpatient').createImmutable(repoCtx, {
        resourceType: 'Composition',
        id: 'comp-unsigned-draft-guard',
        status: 'preliminary',
        type: { text: 'Unsigned draft must never be exposed' },
        subject: [{ reference: `Patient/${patientId}` }],
        encounter: { reference: `Encounter/${encounterId}` },
        date: '2026-12-09T02:00:00Z',
        author: [{ reference: `PractitionerRole/${doctorPractitionerRoleId}` }],
        title: '未签署草稿',
      })
    } finally {
      await runtime.close()
    }

    // Reboot P-01 with fhir-interop enabled and verify exact 10-resource P-01 FHIR surface
    const p01Fhir = await createClinMeshRuntime({
      assembly: {
        preset: 'p-01',
        worldMode: 'live',
        capabilityScope: 'specialist-lite',
        enabledModules: [...p01Modules, 'fhir-interop'],
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: dbPath,
      databaseSynchronous: 'NORMAL',
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      migrationMode: 'verify',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
    })
    cleanups.push(() => p01Fhir.close())

    const doctorLogin = await signIn(p01Fhir.app, 'doctor@p01-clinic.example', LIVE_DOCTOR_PASSWORD)
    expect(doctorLogin.status).toBe(200)

    const metadataRes = await p01Fhir.app.request('/fhir/R5/metadata', { headers: { cookie: doctorLogin.cookie } })
    expect(metadataRes.status).toBe(200)
    const statement = capabilityStatementSchema.parse(await metadataRes.json())
    assertCapabilityStatementTargetsClosed(statement, P01_FHIR_EXPOSED_RESOURCES)

    // P-01 allowed resources are readable
    for (const path of [
      `/fhir/R5/Patient/${patientId}`,
      `/fhir/R5/Practitioner/${doctorPractitionerId}`,
      `/fhir/R5/PractitionerRole/${doctorPractitionerRoleId}`,
      '/fhir/R5/Organization/dept-cardiology',
      `/fhir/R5/Encounter/${encounterId}`,
      `/fhir/R5/Composition/${signedCompositionId}`,
      `/fhir/R5/Condition?patient=${encodeURIComponent(`Patient/${patientId}`)}`,
      `/fhir/R5/AllergyIntolerance?patient=${encodeURIComponent(`Patient/${patientId}`)}`,
      `/fhir/R5/Observation?encounter=${encodeURIComponent(`Encounter/${encounterId}`)}`,
      `/fhir/R5/DocumentReference?patient=${encodeURIComponent(`Patient/${patientId}`)}`,
    ]) {
      const res = await p01Fhir.app.request(path, { headers: { cookie: doctorLogin.cookie } })
      expect(res.status, `P-01 GET ${path} must succeed`).toBe(200)
    }

    // Unsigned Composition draft is NEVER exposed on read, vread, history, or search
    expect((await p01Fhir.app.request('/fhir/R5/Composition/comp-unsigned-draft-guard', { headers: { cookie: doctorLogin.cookie } })).status).toBe(404)
    expect((await p01Fhir.app.request('/fhir/R5/Composition/comp-unsigned-draft-guard/_history/1', { headers: { cookie: doctorLogin.cookie } })).status).toBe(404)
    const unsignedHistoryRes = await p01Fhir.app.request('/fhir/R5/Composition/comp-unsigned-draft-guard/_history', {
      headers: { cookie: doctorLogin.cookie },
    })
    expect(unsignedHistoryRes.status).toBe(200)
    const unsignedHistory = fhirBundleSchema.parse(await unsignedHistoryRes.json())
    expect(unsignedHistory.type).toBe('history')
    expect(unsignedHistory.total).toBe(0)
    expect(unsignedHistory.entry ?? []).toEqual([])
    const compSearch = fhirBundleSchema.parse(
      await (await p01Fhir.app.request('/fhir/R5/Composition?_total=accurate', { headers: { cookie: doctorLogin.cookie } })).json(),
    )
    expect(compSearch.total).toBe(1)
    expect(compSearch.entry?.map(e => e.resource.id)).toEqual([signedCompositionId])

    // Unauthenticated callers receive 401 (login) on unexposed Task / ServiceRequest GET & PUT (no slice probing leak)
    for (const [method, path] of [
      ['GET', '/fhir/R5/Task'],
      ['GET', `/fhir/R5/Task/${initialTaskId}`],
      ['PUT', `/fhir/R5/Task/${initialTaskId}`],
      ['GET', '/fhir/R5/ServiceRequest'],
      ['GET', '/fhir/R5/ServiceRequest/sr-probe-1'],
      ['PUT', '/fhir/R5/ServiceRequest/sr-probe-1'],
    ] as const) {
      const unauthRes = await p01Fhir.app.request(path, {
        method,
        ...(method === 'PUT'
          ? {
              headers: { 'content-type': 'application/fhir+json' },
              body: JSON.stringify({ resourceType: 'Task', id: 'probe' }),
            }
          : {}),
      })
      expect(unauthRes.status, `Unauthenticated ${method} ${path} must return 401`).toBe(401)
      expect(operationOutcomeSchema.parse(await unauthRes.json()).issue[0]?.code).toBe('login')
    }

    // Authenticated PUT returns a uniform slice-agnostic 405 not-supported regardless of exposure
    const putExposed = await p01Fhir.app.request(`/fhir/R5/Patient/${patientId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/fhir+json', cookie: doctorLogin.cookie, ...practitionerRoleHeader(doctorLogin.cookie) },
      body: JSON.stringify({ resourceType: 'Patient', id: patientId }),
    })
    const putUnexposed = await p01Fhir.app.request(`/fhir/R5/Task/${initialTaskId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/fhir+json', cookie: doctorLogin.cookie, ...practitionerRoleHeader(doctorLogin.cookie) },
      body: JSON.stringify({ resourceType: 'Task', id: initialTaskId }),
    })
    expect(putExposed.status).toBe(405)
    expect(putUnexposed.status).toBe(405)
    const exposedOutcome = operationOutcomeSchema.parse(await putExposed.json())
    const unexposedOutcome = operationOutcomeSchema.parse(await putUnexposed.json())
    expect(exposedOutcome.issue[0]?.code).toBe('not-supported')
    expect(unexposedOutcome.issue[0]?.diagnostics).toBe(exposedOutcome.issue[0]?.diagnostics)

    // Strict reference search parameter validation in P-01: reject leading '/', missing '/', and comma-separated values
    for (const badRef of [`/Patient/${patientId}`, patientId, `Patient/${patientId},Patient/other`]) {
      const badRefRes = await p01Fhir.app.request(
        `/fhir/R5/Condition?patient=${encodeURIComponent(badRef)}`,
        { headers: { cookie: doctorLogin.cookie } },
      )
      expect(badRefRes.status, `Malformed reference ${badRef} must return 400`).toBe(400)
      expect(operationOutcomeSchema.parse(await badRefRes.json()).issue[0]?.code).toBe('invalid')
    }

    // Live system actors resolve the real initialized hospital Organization ID (never non-existent organization-clinmesh)
    const systemActor = p01Fhir.identity.resolveSystemActor({
      workspaceId: init.workspaceId,
      epoch: init.epoch,
      scenarioRunId: init.scenarioRunId,
      actorId: 'actor-system-background',
      operation: 'outpatient.case.direct-intake',
      resource: 'outpatient-case',
    })
    expect(systemActor.organizationId).toBe('org-p01-hospital')
    expect(systemActor.organizationId).not.toBe('organization-clinmesh')

    // Task, Account, P-02-only resources (ServiceRequest/DiagnosticReport), and closed-module resources are rejected
    await expectFhirResourceRejected(p01Fhir.app, doctorLogin.cookie, 'Task', initialTaskId)
    await expectFhirResourceRejected(p01Fhir.app, doctorLogin.cookie, 'Account', accountId)
    for (const blocked of [
      'ServiceRequest',
      'DiagnosticReport',
      'ChargeItem',
      'MedicationRequest',
      'MedicationDispense',
      'MedicationAdministration',
      'Procedure',
      'Specimen',
      'ImagingStudy',
      'Bundle',
      'Provenance',
      'AuditEvent',
      'Location',
      'InventoryItem',
    ] as const) {
      await expectFhirResourceRejected(p01Fhir.app, doctorLogin.cookie, blocked)
    }
  }, 45_000)

  it.each(['p-02','p-03'] as const)('W4-6b %s 订阅医院申请，责任医生按组织追踪无原就诊闭环', async preset => {
    const root = process.env.CLINMESH_TEST_PATIENT_ROOT
    const browser = root ? await (await import('./patient-browser.ts')).patientBrowser() : undefined
    const dir = await makeTempDir('clinmesh-inbound-')
    const databasePath = join(dir, 'live.sqlite')
    const adminEmail = 'admin@clinic.example'
    const { workspaceId, epoch } = await initializeLiveWorld({
      databasePath, adminEmail, adminDisplayName: '院管', adminPassword: LIVE_ADMIN_PASSWORD,
      hospitalOrganizationId: 'hospital', hospitalName: '测试医院',
      departments: [{ id: 'clinic', name: '门诊' }], passwordHasher: FAST_TEST_PASSWORD_HASHER,
    })
    const scope = { workspaceId, epoch }
    const suite = createReferenceNarrowPortAdapterSuite()
    const runtime = await createClinMeshRuntime({
      assembly: { preset, worldMode: 'live', capabilityScope: 'specialist-lite',
        enabledModules: getPresetDefaultEnabledModuleIds({ preset }), externalPorts: suite.bindings },
      authBaseUrl: ORIGIN, authSecret: AUTH_SECRET, cursorSecret: CURSOR_SECRET, databasePath,
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false }, migrationMode: 'verify',
      // 通用血常规闭环不依赖专病包，避免首次预装为制品考试再迁移一份空库。
      includeBuiltinDraftDiseasePacks: false,
      passwordHasher: FAST_TEST_PASSWORD_HASHER, skipStartupExamVerification: true, trustedOrigins: browser ? [ORIGIN, browser.origin] : [ORIGIN], ...(root && { patientRoot: root }),
    })
    try {
      const admin = await signIn(runtime.app, adminEmail, LIVE_ADMIN_PASSWORD)
      const doctor = await createAndActivateLiveDoctor(runtime, admin.cookie, {
        email: 'doctor@clinic.example', displayName: '合成医生', departmentId: 'clinic',
      })
      const { actorId, practitionerId, practitionerRoleId } = doctor
      suite.staffIdentity.upsertStaff({ actorId, practitionerId, displayName: '合成医生', active: true,
        externalStaffId: 'D1', roles: [{ practitionerRoleId, active: true, roleCode: 'outpatient-doctor', departmentId: 'clinic' }] })
      runtime.fhir.forModule('clinical-evidence').create(scope, {
        resourceType: 'Patient', id: 'pat', active: true, birthDate: '2000-01-01', identifier: [{ system: 'urn:mrn', value: '123' }],
      })
      const sourceSystem = 'his'
      const order = { sourceSystem, placerOrderNo: 'A', externalPatientId: 'urn:mrn|123',
        category: 'laboratory', status: 'active', serviceCode: 'CBC', serviceDisplay: '血常规',
        responsibleStaffId: 'D1', authoredOn: '2026-12-08T10:00:00.000Z' } as const
      const poll = () => runtime.inboundReliability.pollSource({ ...scope, portKey: 'service-request-feed', sourceSystem })
      suite.serviceRequestFeed.emitEvent({ sourceSystem, sourceId: 'A', payload: order })
      expect(await poll(), JSON.stringify(runtime.inboundReliability.listDeadLetters(scope))).toMatchObject({ processedCount: 1 })
      async function list() {
        const response = await runtime.app.request('/api/his/v1/longitudinal/closures', { headers: commandHeaders(doctor.doctorCookie) })
        return closureListResponseSchema.parse(await response.json()).closures
      }
      const rows = await list()
      expect(rows).toMatchObject([{ patientId: 'pat', ownerRoleId: practitionerRoleId,
        organizationId: 'clinic', originEncounterId: null, status: 'awaiting-report', pendingRequestIds: [expect.any(String)] }])
      const request = rows[0]!.pendingRequestIds[0]!
      expect(runtime.fhir.read(scope, 'ServiceRequest', request)).toMatchObject({ identifier: [{ value: 'A' }] })
      expect(runtime.fhir.read(scope, 'Task', rows[0]!.taskId)).toMatchObject({
        meta: { versionId: '1' }, owner: { reference: 'PractitionerRole/' + practitionerRoleId },
      })
      async function report(no: string | undefined, status: 'partial' | 'final' | 'amended' | 'corrected' | 'appended' | 'entered-in-error', revision: number, key = 'L1', serviceRequestId?: string, externalPatientId = String(order.externalPatientId)) {
        suite.diagnosticReportFeed.emitReportRevision({
          action: status === 'entered-in-error' ? 'retract' : status === 'appended' ? 'append' : status === 'amended' ? 'amend' : status === 'corrected' ? 'correct' : 'create',
          sourceRevision: String(revision), payload: { sourceSystem: 'lis', fillerReportNo: key,
            ...(no ? { placerOrderNo: no } : {}), ...(serviceRequestId ? { serviceRequestId } : {}),
            externalPatientId,
            category: 'laboratory', reportStatus: status, conclusionText: status === 'appended' ? '追加结果' : '合成结果', observations: [] },
        })
        const result = await runtime.inboundReliability.pollSource({ ...scope, portKey: 'diagnostic-report-feed', sourceSystem: 'lis' })
        expect(result, JSON.stringify(runtime.inboundReliability.listDeadLetters(scope))).toMatchObject({ processedCount: 1 })
      }
      async function receipts(query = '') {
        const res = await runtime.app.request('/api/his/v1/evidence/external-reports' + query, { headers: commandHeaders(admin.cookie) })
        return z.object({ items: z.array(z.record(z.string(), z.unknown())) }).parse(await res.json()).items
      }
      await report('A', 'final', 1)
      expect(await receipts()).toMatchObject([{ placerOrderNo: 'A', serviceRequestId: request, orphanQueued: false }])
      expect(await list()).toMatchObject([{ status: 'pending-review', pendingRequestIds: [],
        reports: [{ reportVersion: 1, pendingReview: true }] }])
      const first = (await list())[0]!.reports[0]!
      const review = (key = randomUUID(), patientId = 'pat', reportVersion = 1) => runtime.app.request(
        `/api/his/v1/longitudinal/closures/${rows[0]!.closureId}/actions/review`, {
          method: 'POST', headers: commandHeaders(doctor.doctorCookie, key),
          body: JSON.stringify({ expectedVersions: { [`DiagnosticReport/${first.reportId}`]: String(reportVersion) },
            input: { patientId, reportId: first.reportId, reportVersion } }),
        })
      expect((await review(randomUUID(), 'another')).status).toBe(403)
      const itemPath = '/api/his/v1/clinical-changesets/my-items'
      const items = async () => personalItemsResponseSchema.parse(await (await runtime.app.request(itemPath,
        { headers: commandHeaders(doctor.doctorCookie) })).json()).items
      const reviewItems = await items()
      expect(reviewItems).toMatchObject([{ kind: 'closure-review', target: { reference: rows[0]!.closureId + '/' + first.reportId, revision: 1 } }])
      const detail = await runtime.app.request('/api/his/v1/longitudinal/closures/' + rows[0]!.closureId,
        { headers: commandHeaders(doctor.doctorCookie) })
      expect(await detail.json()).toMatchObject({ closure: { reviewTasks: [{ reportId: first.reportId, reportVersion: 1, conclusion: '合成结果' }] } })
      const key1 = randomUUID()
      const responses = await Promise.all([review(key1), review(key1), review()])
      for (const r of responses) expect(r.status, await r.clone().text()).toBe(200)
      const data = await Promise.all(responses.map(async r => z.object({ data: z.record(z.string(), z.unknown()) }).parse(await r.json()).data))
      expect(data[0]).toMatchObject({ reportVersion: 1, reviewedByRoleId: practitionerRoleId })
      expect(data).toEqual([data[0], data[0], data[0]])
      expect(await items()).toEqual([])
      expect((await runtime.app.request(itemPath + '?key=' + reviewItems[0]!.key, { headers: commandHeaders(doctor.doctorCookie) })).status).toBe(404)
      expect(runtime.fhir.read(scope, 'Task', rows[0]!.taskId)).toMatchObject({ meta: { versionId: '3' },
        note: [{ authorReference: { reference: 'PractitionerRole/' + practitionerRoleId } }] })
      expect((await list())[0]!.reports[0]!.pendingReview).toBe(false)
      await report('A', 'amended', 2)
      await report('A', 'corrected', 3)
      expect((await review()).status).toBe(409)
      expect((await review(key1)).status).toBe(409)
      expect(await items()).toMatchObject([{ kind: 'closure-review', target: { revision: 3 } }])
      expect((await list())[0]!.reports).toMatchObject([
        { reportStatus: 'final', pendingReview: false },
        { reportStatus: 'amended', pendingReview: false },
        { reportStatus: 'corrected', reportVersion: 3, pendingReview: true },
      ])
      await report('A', 'appended', 4)
      expect((await review(randomUUID(), 'pat', 3)).status).toBe(409)
      expect(await items()).toMatchObject([{ kind: 'closure-review', target: {
        reference: rows[0]!.closureId + '/' + first.reportId, revision: 4,
      } }])
      const appended = { reportId: first.reportId, reportVersion: 4, reportStatus: 'appended' }
      expect((await list())[0]!.reviewTasks).toMatchObject([appended])
      const latest = await runtime.app.request('/api/his/v1/longitudinal/closures/' + rows[0]!.closureId,
        { headers: commandHeaders(doctor.doctorCookie) })
      expect(await latest.json()).toMatchObject({ closure: { reviewTasks: [{ ...appended, conclusion: '追加结果' }] } })
      const approval = await review(randomUUID(), 'pat', 4)
      expect(approval.status, await approval.clone().text()).toBe(200)
      expect(await approval.json()).toMatchObject({ data: { reportVersion: 4, reviewedByRoleId: practitionerRoleId } })
      expect(await items()).toEqual([])
      // Live 不允许切换 Epoch，仅在临时库构造历史同人同号申请。
      const historical = { workspaceId, epoch: 'historical' }
      runtime.database.driver.prepare(`INSERT INTO workspace_epoch
        (workspace_id, epoch, state, scenario_id, created_at, activated_at, closed_at)
        VALUES (?, ?, 'closed', 'historical', ?, ?, ?)`)
        .run(workspaceId, historical.epoch, order.authoredOn, order.authoredOn, order.authoredOn)
      runtime.fhir.forModule('clinical-evidence').create(historical, {
        resourceType: 'Patient', id: 'pat', active: true, identifier: [{ system: 'urn:mrn', value: '123' }],
      })
      runtime.fhir.forModule('longitudinal-care').create(historical, {
        resourceType: 'ServiceRequest', id: 'historical-B', status: 'active', intent: 'order',
        subject: { reference: 'Patient/pat' }, identifier: [{ system: 'urn:clinmesh:placer-order', value: 'B' }],
      })
      await report('B', 'partial', 1, 'early')
      expect(await receipts('?orphanOnly=true')).toMatchObject([{ fillerReportNo: 'early', placerOrderNo: 'B' }])
      await report(undefined, 'final', 1, 'missing')
      expect(await receipts('?orphanOnly=true')).toHaveLength(2)
      function send(no: string, status: typeof order.status | 'revoked' | 'entered-in-error' | 'completed' = 'active') {
        suite.serviceRequestFeed.emitEvent({ sourceSystem, sourceId: no, payload: { ...order, status, placerOrderNo: no } })
      }
      send('B')
      send('B')
      expect(await poll(), JSON.stringify(runtime.inboundReliability.listDeadLetters(scope))).toMatchObject({ processedCount: 2 })
      expect(await receipts('?orphanOnly=true')).toMatchObject([{ fillerReportNo: 'missing' }])
      const partial = (await list()).find(c => c.status === 'partial-reported')!
      const currentRequest = partial.pendingRequestIds[0]!
      expect(currentRequest).not.toBe('historical-B')
      expect(runtime.fhir.read(scope, 'ServiceRequest', currentRequest)).toMatchObject({ identifier: [{ value: 'B' }] })
      expect(await receipts()).toContainEqual(expect.objectContaining({ fillerReportNo: 'early', serviceRequestId: currentRequest }))
      expect(partial).toMatchObject({ pendingRequestIds: [expect.any(String)], reports: [{ reportStatus: 'partial' }] })
      expect(runtime.fhir.read(scope, 'Task', partial.taskId).meta?.versionId).toBe('2')
      expect(await list()).toHaveLength(2)
      send('C')
      await poll()
      const waiting = (await list()).find(c => c.status === 'awaiting-report')!
      send('A', 'completed')
      send('B', 'revoked')
      send('C', 'entered-in-error')
      await poll()
      expect(runtime.fhir.read(scope, 'ServiceRequest', request).status).toBe('completed')
      expect(runtime.fhir.read(scope, 'Task', rows[0]!.taskId)).toMatchObject({ businessStatus: { text: 'pending-review' } })
      expect(runtime.fhir.read(scope, 'Task', waiting.taskId)).toMatchObject({ status: 'cancelled' })
      expect(runtime.fhir.vread(scope, 'Task', partial.taskId, '2')).toMatchObject({ businessStatus: { text: 'partial-reported' } })
      expect((await list()).find(c => c.taskId === partial.taskId)).toMatchObject({
        status: 'pending-review', cancelledRequestIds: partial.pendingRequestIds, pendingRequestIds: [],
        reports: [{ reportStatus: 'partial', pendingReview: true }],
      })
      runtime.fhir.forModule('clinical-evidence').create(scope, {
        resourceType: 'Patient', id: 'other', active: true, identifier: [{ system: 'urn:mrn', value: '456' }],
      })
      suite.serviceRequestFeed.emitEvent({ sourceSystem, sourceId: 'other',
        payload: { ...order, externalPatientId: 'urn:mrn|456' } })
      expect(await poll()).toMatchObject({ processedCount: 1 })
      await report('A', 'final', 1, 'same-no')
      expect(await receipts()).toContainEqual(expect.objectContaining({ fillerReportNo: 'same-no', serviceRequestId: request }))
      await report(undefined, 'amended', 2, 'same-no')
      suite.serviceRequestFeed.emitEvent({ sourceSystem: 'his2', sourceId: 'A', payload: { ...order, sourceSystem: 'his2' } })
      expect(await runtime.inboundReliability.pollSource({ ...scope, portKey: 'service-request-feed', sourceSystem: 'his2' }))
        .toMatchObject({ processedCount: 1 })
      await report('A', 'corrected', 5)
      const revisions = await receipts()
      const original = (await list()).find(c => c.closureId === rows[0]!.closureId)!
      for (const [key, no, version, status] of [
        ['same-no', null, 2, 'amended'],
        ['L1', 'A', 5, 'corrected'],
      ] as const) {
        const receipt = revisions.find(r => r.fillerReportNo === key)!
        expect.soft(receipt).toMatchObject({
          placerOrderNo: no, diagnosticReportVersion: version, serviceRequestId: request, orphanQueued: false,
        })
        const reportId = z.string().parse(receipt.diagnosticReportId)
        expect.soft(runtime.fhir.read(scope, 'DiagnosticReport', reportId).basedOn)
          .toEqual([{ reference: 'ServiceRequest/' + request }])
        expect.soft(original.reports.filter(r => r.reportId === reportId && r.pendingReview)).toMatchObject([
          { reportVersion: version, reportStatus: status, serviceRequestIds: [request] },
        ])
      }
      await report('A', 'final', 1, 'ambiguous')
      expect(await receipts('?orphanOnly=true')).toContainEqual(expect.objectContaining({ fillerReportNo: 'ambiguous' }))
      suite.serviceRequestFeed.emitEvent({ sourceSystem: 'his2', sourceId: 'A',
        payload: { ...order, sourceSystem: 'his2', status: 'revoked' } })
      expect(await runtime.inboundReliability.pollSource({ ...scope, portKey: 'service-request-feed', sourceSystem: 'his2' }))
        .toMatchObject({ processedCount: 1 })
      await report('A', 'final', 1, 'late-after-revocation')
      expect(await receipts('?orphanOnly=true')).toContainEqual(expect.objectContaining({ fillerReportNo: 'late-after-revocation' }))
      expect(await receipts()).toContainEqual(expect.objectContaining({ fillerReportNo: 'same-no', serviceRequestId: request }))
      await report(undefined, 'final', 1, 'missing-with-id', request)
      expect(await receipts('?orphanOnly=true')).toContainEqual(expect.objectContaining({ fillerReportNo: 'missing-with-id' }))
      const orphan = (await receipts()).find(row => row.fillerReportNo === 'missing')!
      const claim = (key = randomUUID(), patientId = 'pat', receiptId = orphan.receiptId, cookie = doctor.doctorCookie) =>
        runtime.app.request('/api/his/v1/longitudinal/closures/claim-orphan', {
          method: 'POST', headers: commandHeaders(cookie, key), body: JSON.stringify({ input: { patientId, receiptId } }),
        })
      expect((await claim(randomUUID(), 'pat', orphan.receiptId, admin.cookie)).status).toBe(403)
      expect((await claim(randomUUID(), 'other')).status).toBe(409)
      expect((await claim(randomUUID(), 'pat', revisions.find(row => row.fillerReportNo === 'L1')!.receiptId)).status).toBe(409)
      const keys = [randomUUID(), randomUUID()]
      const attempts = await Promise.all(keys.map(key => claim(key)))
      expect(attempts.map(response => response.status).sort()).toEqual([200, 409])
      const winner = attempts.findIndex(response => response.ok)
      const result = z.object({ data: z.object({ closureId: z.string() }) }).parse(await attempts[winner]!.json())
      expect(await (await claim(keys[winner])).json()).toMatchObject(result)
      expect(await receipts('?orphanOnly=true')).not.toContainEqual(expect.objectContaining({ receiptId: orphan.receiptId }))
      expect(await receipts()).toContainEqual(expect.objectContaining({ receiptId: orphan.receiptId, orphanQueued: false }))
      expect((await list()).filter(row => row.closureId === result.data.closureId)).toMatchObject([{
        kind: 'orphan-unmatched', status: 'pending-review', reports: [{ reportId: orphan.diagnosticReportId, serviceRequestIds: [] }],
      }])
      await report(undefined, 'amended', 2, 'missing')
      expect(await receipts('?orphanOnly=true')).not.toContainEqual(expect.objectContaining({ fillerReportNo: 'missing' }))
      expect((await list()).find(row => row.closureId === result.data.closureId)?.reports).toMatchObject([
        { reportVersion: 1, pendingReview: false }, { reportVersion: 2, pendingReview: true },
      ])
      const queue = await runtime.app.request('/api/his/v1/evidence/external-reports?orphanOnly=true', { headers: commandHeaders(admin.cookie) })
      expect(await queue.json()).toMatchObject({ totalCount: 3, orphanCount: 3 })
      expect(runtime.fhir.readSourceModule(scope, 'ServiceRequest', request)).toBe('longitudinal-care')
      send('partial-review')
      await poll()
      await report('partial-review', 'partial', 1, 'partial-lab')
      const open = (await list()).find(c => c.status === 'partial-reported')!
      const early = open.reports[0]!
      const confirmed = await runtime.app.request(`/api/his/v1/longitudinal/closures/${open.closureId}/actions/review`, {
        method: 'POST', headers: commandHeaders(doctor.doctorCookie),
        body: JSON.stringify({ expectedVersions: { [`DiagnosticReport/${early.reportId}`]: '1' },
          input: { patientId: open.patientId, reportId: early.reportId, reportVersion: 1 } }),
      })
      expect(confirmed.status, await confirmed.clone().text()).toBe(200)
      expect((await list()).find(c => c.closureId === open.closureId)).toMatchObject({
        status: 'partial-reported', pendingRequestIds: open.pendingRequestIds, reports: [{ pendingReview: false }], reviewTasks: [],
      })
      let selectedClosureId = open.closureId
      const partialState = async () => (await list()).find(row => row.closureId === selectedClosureId)!
      const stage = async (operation: string, body: unknown) => runtime.app.request(`/api/his/v1/longitudinal/closures/${selectedClosureId}/actions/${operation}`, {
        method: 'POST', headers: commandHeaders(doctor.doctorCookie), body: JSON.stringify(body),
      })
      const target = async () => {
        const { revision, changeset, patientId } = await partialState()
        return { revision, patientId, changesetId: changeset!.changesetId, rev: changeset!.rev }
      }
      const prepare = async (actions: unknown[]) => {
        const edit = await stage('edit', { ...await target(), actions })
        expect(edit.status, await edit.clone().text()).toBe(200)
        return stage('preview', await target())
      }
      const release = { kind: 'release', explanation: '首批合成说明', nextStep: '等待余项', notify: true, needsFollowup: false,
        reports: [{ reportId: early.reportId, reportVersion: 1 }], pendingRequestIds: open.pendingRequestIds }
      expect((await prepare([{ ...release, pendingRequestIds: [] }])).status).toBe(409)
      expect((await prepare([release])).status).toBe(200)
      const applied = await stage('apply', await target())
      expect(applied.status, await applied.clone().text()).toBe(200)
      const releaseId = (await partialState()).releases![0]!.releaseId
      const issueResult = () => runtime.app.request('/api/his/v1/identity/patient-channel/entries', {
        method: 'POST', headers: commandHeaders(doctor.doctorCookie),
        body: JSON.stringify({ input: { scopeKind: 'result', scopeId: `closure/${selectedClosureId}` } }),
      })
      if (browser) {
        runtime.fhir.forModule('clinical-evidence').create(scope, {
          resourceType: 'Patient', id: 'second', active: true, birthDate: '2001-01-01', identifier: [{ system: 'urn:mrn', value: '789' }],
        })
        const externalPatientId = 'urn:mrn|789'
        suite.serviceRequestFeed.emitEvent({ sourceSystem, sourceId: 'entry-second', payload: { ...order, placerOrderNo: 'entry-second', externalPatientId } })
        await poll()
        const other = (await list()).find(row => row.patientId === 'second')!
        selectedClosureId = other.closureId
        for (const [status, key, explanation] of [
          ['partial', 'other-lab', '另一份合成说明'], ['final', 'final-lab', '第二份合成说明'],
        ] as const) {
          await report('entry-second', status, 1, key, undefined, externalPatientId)
          const state = await partialState()
          const second = state.reviewTasks[0]!
          expect((await stage('review', { expectedVersions: { [`DiagnosticReport/${second.reportId}`]: '1' },
            input: { reportId: second.reportId, reportVersion: 1, patientId: other.patientId } })).status).toBe(200)
          expect((await prepare([{ ...release, explanation, pendingRequestIds: state.pendingRequestIds,
            reports: [{ reportId: second.reportId, reportVersion: 1 }] }])).status).toBe(200)
          expect((await stage('apply', await target())).status).toBe(200)
        }
        const pair = (await partialState()).releases!
        await browser.check(runtime.app.fetch, async otherPatient => {
          selectedClosureId = otherPatient ? other.closureId : open.closureId
          const issued = await issueResult()
          expect(issued.status).toBe(200)
          const path = issueEntryResponseSchema.safeParse(await issued.json())
          if (!path.success || !path.data.entryPath) throw new Error('未取得患者入口')
          return path.data.entryPath
        }, otherPatient => otherPatient ? report('entry-second', 'corrected', 2, 'other-lab', undefined, externalPatientId)
          : report('partial-review', 'corrected', 2, 'partial-lab'))
        const notes = z.array(z.object({ text: z.string() })).parse(runtime.fhir.read(scope, 'Task', other.taskId).note)
        const confirmations = notes.filter(note => note.text.includes('"kind":"confirmation"'))
        expect(confirmations).toEqual([{ text: expect.stringContaining(pair[1]!.releaseId) }])
        return
      }
      const issue = await issueResult()
      expect(issue.status).toBe(200)
      const { entryToken } = issueEntryResponseSchema.parse(await issue.json())
      const exchange = await runtime.app.request('/api/patient-channel/exchange', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ entryToken, birthDate: '2000-01-01' }) })
      expect(exchange.status).toBe(200)
      const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!
      const resultPath = '/api/patient-channel/results'
      const pageId = exchange.headers.get('x-patient-page')!
      const view = (id: string) => runtime.app.request(resultPath, { headers: { cookie, 'x-patient-page': id } })
      expect((await view(randomUUID())).status).toBe(403)
      const patientView = async () => (await view(pageId)).json()
      expect(await patientView()).toEqual({ progress: [{ title: '血常规', state: 'pending' }], releases: [{ releaseId, explanation: '首批合成说明', nextStep: '等待余项',
        reports: [{ ...release.reports[0], title: '血常规' }], doctor: '合成医生', pending: ['血常规'], canConfirm: true, confirmed: false }] })
      const readTask = runtime.fhir.read(scope, 'Task', open.taskId)
      expect((await partialState()).releases).toMatchObject([{ releaseId, readAt: expect.any(String), contact: 'pending' }])
      expect(await patientView()).toMatchObject({ releases: [{ releaseId, confirmed: false }] })
      expect(runtime.fhir.read(scope, 'Task', open.taskId)).toEqual(readTask)
      const confirmation = { releaseId, expectedReports: release.reports }
      const confirm = (body: unknown = confirmation, page = pageId, origin = ORIGIN) => runtime.app.request(resultPath + '/confirm', {
        method: 'POST', headers: { cookie, origin, 'x-patient-page': page, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      expect((await confirm(confirmation, randomUUID())).status).toBe(403)
      expect((await confirm(confirmation, pageId, 'https://invalid.example')).status).toBe(403)
      expect((await confirm({ ...confirmation, patientId: open.patientId })).status).toBe(400)
      expect((await confirm({ releaseId })).status).toBe(400)
      expect((await confirm({ releaseId, expectedReports: [{ reportId: early.reportId, reportVersion: 2 }] })).status).toBe(409)
      expect(runtime.fhir.read(scope, 'Task', open.taskId)).toEqual(readTask)
      const db = runtime.database.driver
      const beforeFailure = canonicalStateHash(runtime.database)
      db.exec(`CREATE TEMP TRIGGER fail_confirmation BEFORE INSERT ON audit_log
        WHEN NEW.operation='longitudinal.result.confirm' BEGIN SELECT RAISE(ABORT,'test rollback'); END`)
      try {
        expect((await confirm()).status).toBe(500)
        expect(canonicalStateHash(runtime.database)).toBe(beforeFailure)
      } finally { db.exec('DROP TRIGGER fail_confirmation') }
      const receipt = await confirm()
      expect(receipt.status).toBe(200)
      expect(await receipt.json()).toEqual({ releaseId, confirmed: true })
      const confirmedTask = runtime.fhir.read(scope, 'Task', open.taskId)
      expect(await (await confirm()).json()).toEqual({ releaseId, confirmed: true })
      expect(runtime.fhir.read(scope, 'Task', open.taskId)).toEqual(confirmedTask)
      expect(confirmedTask.note).toContainEqual(expect.objectContaining({ authorReference: { reference: 'Patient/pat' },
        text: expect.stringContaining('"releaseId":"' + releaseId + '"') }))
      expect(db.prepare(`SELECT a.actor_id, e.reference FROM audit_log a JOIN command_receipt c USING (workspace_id,epoch,audit_id)
        JOIN command_effect e USING (workspace_id,epoch,actor_id,operation,idempotency_key)
        WHERE a.operation='longitudinal.result.confirm' AND c.idempotency_key=?`).all('result-' + releaseId))
        .toEqual([{ actor_id: 'system:patient-channel', reference: 'Task/' + open.taskId }])
      expect(await partialState()).toMatchObject({ status: 'partial-reported', releases: [{ contact: 'patient-confirmed' }] })
      expect((await prepare([{ kind: 'finish', resolution: 'patient-informed-confirmed' }])).status).toBe(422)
      await report('partial-review', 'final', 1, 'later-lab')
      expect(await patientView()).toEqual({ progress: [{ title: '血常规', state: 'received' }], releases: [{ releaseId, explanation: '首批合成说明', nextStep: '等待余项',
        reports: [{ ...release.reports[0], title: '血常规' }], doctor: '合成医生', pending: ['血常规'], canConfirm: false, confirmed: true }] })
      expect((await list()).find(c => c.closureId === open.closureId)).toMatchObject({
        status: 'pending-review', pendingRequestIds: [], reviewTasks: [{ reportStatus: 'final' }],
      })
      const later = (await partialState()).reviewTasks[0]!
      const reviewLater = await runtime.app.request(`/api/his/v1/longitudinal/closures/${open.closureId}/actions/review`, {
        method: 'POST', headers: commandHeaders(doctor.doctorCookie), body: JSON.stringify({
          expectedVersions: { [`DiagnosticReport/${later.reportId}`]: '1' },
          input: { patientId: open.patientId, reportId: later.reportId, reportVersion: 1 },
        }),
      })
      expect(reviewLater.status).toBe(200)
      const nextRelease = { ...release, reports: [{ reportId: later.reportId, reportVersion: 1 }],
        pendingRequestIds: [], explanation: '第二批合成说明', notify: false }
      expect((await prepare([nextRelease])).status).toBe(200)
      const stale = await target()
      await report('partial-review', 'corrected', 2, 'partial-lab')
      expect((await stage('apply', stale)).status).toBe(409)
      expect(await patientView()).toEqual({ progress: [{ title: '血常规', state: 'received' }], releases: [] })
      expect((await confirm()).status).toBe(409)
      expect(await partialState()).toMatchObject({ status: 'reopened-by-amendment', contact: 'not-required',
        recalls: [{ releaseId, reportId: early.reportId, reportVersion: 1, replacementVersion: 2 }] })
      expect((await prepare([{ kind: 'recall', releaseId, note: '合成追回记录' }, nextRelease])).status).toBe(200)
      expect((await stage('apply', await target())).status).toBe(200)
      expect(await partialState()).toMatchObject({ status: 'pending-review', recalls: [], releases: [{ explanation: '第二批合成说明' }] })
      const corrected = (await partialState()).reviewTasks[0]!
      const reviewCorrected = await runtime.app.request(`/api/his/v1/longitudinal/closures/${open.closureId}/actions/review`, {
        method: 'POST', headers: commandHeaders(doctor.doctorCookie), body: JSON.stringify({
          expectedVersions: { [`DiagnosticReport/${corrected.reportId}`]: '2' },
          input: { patientId: open.patientId, reportId: corrected.reportId, reportVersion: 2 },
        }),
      })
      expect(reviewCorrected.status).toBe(200)
      expect((await prepare([{ ...release, explanation: '更正说明', needsFollowup: true, pendingRequestIds: [],
        reports: [{ reportId: corrected.reportId, reportVersion: 2 }] }])).status).toBe(200)
      expect((await stage('apply', await target())).status).toBe(200)
      const latestId = (await partialState()).releases!.at(-1)!.releaseId
      const updated = await partialState()
      expect(await patientView()).toMatchObject({ releases: [
        { canConfirm: false, confirmed: false }, { canConfirm: true, confirmed: false },
      ] })
      expect((await confirm({ releaseId: updated.releases![0]!.releaseId, expectedReports: nextRelease.reports })).status).toBe(409)
      const contact = { kind: 'contact', releaseId: latestId, contact: 'phone-verified', note: '已电话核对更正内容' }
      const disposition = { kind: 'disposition', releaseId: latestId, responsibility: 'transferred', note: '专科接诊', acceptedBy: '合成专科医生' }
      const finish = { kind: 'finish', resolution: 'transferred-to-specialist-or-inpatient', resolutionNote: '专科承接' }
      expect((await prepare([finish, disposition])).status).toBe(409)
      expect((await prepare([{ ...contact, contact: 'patient-read' }, disposition, finish])).status).toBe(422)
      expect((await prepare([contact, finish])).status).toBe(422)
      expect((await prepare([contact, disposition, finish])).status).toBe(200)
      expect((await stage('apply', await target())).status).toBe(200)
      expect(await partialState()).toMatchObject({ status: 'closed', resolution: finish.resolution, resolvedByRoleId: practitionerRoleId,
        releases: [{ responsibility: 'resolved' }, { responsibility: 'transferred', acceptedBy: '合成专科医生' }] })
      expect((await partialState()).changeset).toBeUndefined()
      expect(runtime.fhir.read(scope, 'Task', open.taskId)).toMatchObject({ status: 'completed', businessStatus: { text: 'closed' } })
      await report('partial-review', 'amended', 3, 'partial-lab')
      expect(await partialState()).toMatchObject({ status: 'reopened-by-amendment', resolution: null, resolvedByRoleId: null,
        releases: [{ explanation: '第二批合成说明' }], recalls: [{ releaseId: latestId }] })
      expect(await patientView()).toMatchObject({ releases: [{ explanation: '第二批合成说明' }] })
      const readOnlyId = (await partialState()).releases![0]!.releaseId
      await report('partial-review', 'entered-in-error', 2, 'later-lab')
      expect((await partialState()).recalls).toContainEqual(expect.objectContaining({ releaseId: readOnlyId }))
      await report('partial-review', 'entered-in-error', 4, 'partial-lab')
      expect(await patientView()).toEqual({ progress: [{ title: '血常规', state: 'pending' }], releases: [] })
      expect(await partialState()).toMatchObject({ status: 'reopened-by-amendment', pendingRequestIds: open.pendingRequestIds, reviewTasks: [] })
      send('partial-review', 'revoked')
      await poll()
      expect(await partialState()).toMatchObject({ pendingRequestIds: [], cancelledRequestIds: open.pendingRequestIds,
        recalls: [{ releaseId: latestId }, { releaseId: readOnlyId }], changeset: { changesetId: expect.any(String) } })
      for (const recalled of [latestId, readOnlyId]) {
        expect((await prepare([{ kind: 'recall', releaseId: recalled, note: '已追回错误报告' }])).status).toBe(200)
        expect((await stage('apply', await target())).status).toBe(200)
      }
      expect(await partialState()).toMatchObject({ status: 'cancelled', recalls: [], releases: [] })
      expect((await partialState()).changeset).toBeUndefined()
      expect(runtime.fhir.read(scope, 'Task', open.taskId)).toMatchObject({ status: 'cancelled', businessStatus: { text: 'cancelled' } })
      send('invalid-only')
      await poll()
      await report('invalid-only', 'partial', 1, 'invalid-lab')
      selectedClosureId = (await list()).find(row => row.status === 'partial-reported')!.closureId
      await report('invalid-only', 'entered-in-error', 2, 'invalid-lab')
      send('invalid-only', 'revoked')
      await poll()
      expect(await partialState()).toMatchObject({ status: 'cancelled', reports: [{ superseded: true }, { reportStatus: 'entered-in-error' }] })
      expect((await partialState()).changeset).toBeUndefined()
      send('append-review')
      await poll()
      await report('append-review', 'partial', 1, 'append-lab')
      const pending = (await list()).find(c => c.status === 'partial-reported')!
      selectedClosureId = pending.closureId
      const signCurrent = async (needsFollowup: boolean, notify = false) => {
        const { reviewTasks, patientId, pendingRequestIds } = await partialState()
        const { reportId, reportVersion } = reviewTasks[0]!
        expect((await stage('review', { expectedVersions: { [`DiagnosticReport/${reportId}`]: String(reportVersion) },
          input: { reportId, reportVersion, patientId } })).status).toBe(200)
        expect((await prepare([{ ...release, reports: [{ reportId, reportVersion }], pendingRequestIds,
          needsFollowup, notify }])).status).toBe(200)
        expect((await stage('apply', await target())).status).toBe(200)
      }
      await signCurrent(true, true)
      const previousRelease = (await partialState()).releases![0]!.releaseId
      await report('append-review', 'appended', 2, 'append-lab')
      expect((await list()).find(c => c.closureId === pending.closureId)).toMatchObject({
        status: 'pending-review', pendingRequestIds: [],
        reviewTasks: [{ reportId: pending.reports[0]!.reportId, reportVersion: 2, reportStatus: 'appended' }],
      })
      await signCurrent(false, true)
      const appendEntry = issueEntryResponseSchema.parse(await (await issueResult()).json())
      const appendSession = await runtime.app.request('/api/patient-channel/exchange', { method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ entryToken: appendEntry.entryToken, birthDate: '2000-01-01' }) })
      expect(appendSession.status).toBe(200)
      const appendHeaders = { cookie: appendSession.headers.get('set-cookie')!.split(';')[0]!, 'x-patient-page': appendSession.headers.get('x-patient-page')! }
      const appendedView = async () => (await runtime.app.request(resultPath, { headers: appendHeaders })).json()
      expect(await appendedView()).toMatchObject({ releases: [
        { canConfirm: true, reports: [{ reportVersion: 1 }] }, { canConfirm: true, reports: [{ reportVersion: 2 }] },
      ] })
      const pair = (await partialState()).releases!
      const confirmOne = (item: typeof pair[number]) => runtime.app.request(resultPath + '/confirm', {
        method: 'POST', headers: { ...appendHeaders, origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ releaseId: item.releaseId, expectedReports: item.reports }),
      })
      expect((await confirmOne(pair[0]!)).status).toBe(200)
      expect(await appendedView()).toMatchObject({ releases: [{ confirmed: true }, { canConfirm: true, confirmed: false }] })
      expect((await confirmOne(pair[1]!)).status).toBe(200)
      expect(await partialState()).toMatchObject({ status: 'action-scheduled', releases: [
        { responsibility: 'open', contact: 'patient-confirmed' }, { responsibility: 'resolved', contact: 'patient-confirmed' },
      ] })
      expect((await prepare([finish])).status).toBe(422)
      expect((await prepare([{ ...disposition, releaseId: previousRelease }, finish])).status).toBe(200)
      expect((await stage('apply', await target())).status).toBe(200)
      send('cancel-last')
      await poll()
      await report('cancel-last', 'partial', 1, 'cancel-lab')
      selectedClosureId = (await list()).find(row => row.status === 'partial-reported')!.closureId
      await signCurrent(false)
      send('cancel-last', 'revoked')
      await poll()
      expect(await partialState()).toMatchObject({ status: 'closed', resolution: 'normal-no-contact-needed', resolvedByRoleId: practitionerRoleId })
      expect((await partialState()).changeset).toBeUndefined()
      expect(runtime.fhir.read(scope, 'Task', (await partialState()).taskId).status).toBe('completed')
      const initialEntry = await issueResult()
      expect(initialEntry.status, await initialEntry.clone().text()).toBe(200)
      const renewed = issueEntryResponseSchema.parse(await (await issueResult()).json())
      expect(renewed.entryToken).not.toBe(issueEntryResponseSchema.parse(await initialEntry.json()).entryToken)
      const renewedSession = await runtime.app.request('/api/patient-channel/exchange', { method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ entryToken: renewed.entryToken, birthDate: '2000-01-01' }) })
      expect(renewedSession.status).toBe(200)
      const closedResults = await runtime.app.request(resultPath, { headers: { 'x-patient-page': renewedSession.headers.get('x-patient-page')!, cookie: renewedSession.headers.get('set-cookie')!.split(';')[0]! } })
      expect(await closedResults.json()).toMatchObject({ releases: [{ explanation: '首批合成说明' }] })
      expect((await partialState()).changeset).toBeUndefined()
      selectedClosureId = result.data.closureId
      const orphanEntry = issueEntryResponseSchema.parse(await (await issueResult()).json())
      const orphanSession = await runtime.app.request('/api/patient-channel/exchange', { method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ entryToken: orphanEntry.entryToken, birthDate: '2000-01-01' }) })
      expect(orphanSession.status).toBe(200)
      const orphanView = async () => (await runtime.app.request(resultPath, { headers: {
        'x-patient-page': orphanSession.headers.get('x-patient-page')!, cookie: orphanSession.headers.get('set-cookie')!.split(';')[0]!,
      } })).json()
      const orphanProgress = [{ title: '检查报告', state: 'received' }]
      expect(await orphanView()).toEqual({ progress: orphanProgress, releases: [] })
      const orphanVersion = { reportId: orphan.diagnosticReportId, reportVersion: 2 }
      const linkedFollowup = await runtime.app.request('/api/his/v1/longitudinal/closures/abnormal-followup', {
        method: 'POST', headers: commandHeaders(doctor.doctorCookie),
        body: JSON.stringify({ input: { closureId: selectedClosureId, patientId: 'pat', priority: 'high', ...orphanVersion } }),
      })
      expect(linkedFollowup.status).toBe(200)
      const followupId = z.object({ data: z.object({ closureId: z.string() }) }).parse(await linkedFollowup.json()).data.closureId
      await signCurrent(false)
      expect(await orphanView()).toMatchObject({ progress: orphanProgress, releases: [{ reports: [orphanVersion] }] })
      const closedOrphan = await partialState()
      expect(closedOrphan).toMatchObject({ status: 'closed', releases: [{ reports: [{ reportVersion: 2 }] }] })
      selectedClosureId = followupId
      expect((await prepare([{ ...release, reports: [orphanVersion], pendingRequestIds: [], notify: false }])).status).toBe(200)
      expect((await stage('apply', await target())).status).toBe(200)
      expect(await partialState()).toMatchObject({ status: 'closed', releases: [{ reports: [orphanVersion] }] })
      await report(undefined, 'corrected', 3, 'missing')
      expect(await orphanView()).toEqual({ progress: orphanProgress, releases: [] })
      expect(await partialState()).toMatchObject({ status: 'reopened-by-amendment', releases: [], reviewTasks: [],
        reports: [{ ...orphanVersion, superseded: true }, { reportVersion: 3, pendingReview: true }] })
      expect(runtime.fhir.read(scope, 'Task', followupId)).toMatchObject({ status: 'in-progress' })
      selectedClosureId = result.data.closureId
      expect(await partialState()).toMatchObject({ status: 'reopened-by-amendment', releases: [],
        reviewTasks: [{ reportId: orphan.diagnosticReportId, reportVersion: 3 }], changeset: { changesetId: expect.any(String) } })
      expect(runtime.fhir.read(scope, 'Task', closedOrphan.taskId)).toMatchObject({ status: 'in-progress',
        focus: { reference: `DiagnosticReport/${orphan.diagnosticReportId}` } })
      await signCurrent(false, true)
      const latestRelease = (await partialState()).releases![0]!
      const payload = { releaseId: latestRelease.releaseId, expectedReports: latestRelease.reports }
      const acknowledge = (response: Response, page = response.headers.get('x-patient-page')!) =>
        runtime.app.request(resultPath + '/confirm', { method: 'POST', headers: { 'x-patient-page': page,
          cookie: response.headers.get('set-cookie')!.split(';')[0]!, origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify(payload) })
      expect((await acknowledge(renewedSession)).status).toBe(409)
      const replacement = issueEntryResponseSchema.parse(await (await issueResult()).json())
      const currentSession = await runtime.app.request('/api/patient-channel/exchange', { method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ entryToken: replacement.entryToken, birthDate: '2000-01-01' }) })
      expect(currentSession.status).toBe(200)
      expect((await acknowledge(orphanSession)).status).toBe(401)
      expect((await acknowledge(currentSession, orphanSession.headers.get('x-patient-page')!)).status).toBe(403)
      expect((await acknowledge(currentSession)).status).toBe(200)
      expect(await partialState()).toMatchObject({ status: 'action-scheduled', resolution: null,
        releases: [{ contact: 'patient-confirmed' }], recalls: [{ releaseId: closedOrphan.releases![0]!.releaseId }] })
      expect((await prepare([{ kind: 'recall', releaseId: closedOrphan.releases![0]!.releaseId, note: '已追回原说明' }])).status).toBe(200)
      expect((await stage('apply', await target())).status).toBe(200)
      expect(await partialState()).toMatchObject({ status: 'closed', resolution: 'patient-informed-confirmed', resolvedByRoleId: practitionerRoleId })
      expect(runtime.fhir.read(scope, 'Task', closedOrphan.taskId).status).toBe('completed')
      expect((await acknowledge(currentSession)).status).toBe(200)
      const beforeRetry = await list()
      const role = { practitionerRoleId, active: true, roleCode: 'outpatient-doctor', departmentId: 'clinic' }
      const staff = { actorId, practitionerId, active: true, displayName: '合成医生', externalStaffId: 'D2' }
      suite.serviceRequestFeed.emitEvent({ sourceSystem, sourceId: 'noPatient',
        payload: { ...order, externalPatientId: 'urn:mrn|unmatched' } })
      await poll()
      suite.staffIdentity.upsertStaff({ ...staff, roles: [role, { ...role, practitionerRoleId: 'extra' }] })
      for (const [no, overrides] of Object.entries({
        noOwner: { responsibleStaffId: undefined, requesterStaffId: 'D1' },
        ambiguous: { responsibleStaffId: 'D2' },
      })) {
        suite.serviceRequestFeed.emitEvent({ sourceSystem, sourceId: no, payload: { ...order, placerOrderNo: no, ...overrides } })
      }
      expect(await poll()).toMatchObject({ processedCount: 0 })
      const errors = runtime.inboundReliability.listDeadLetters(scope).items
      expect(errors).toHaveLength(3)
      expect(errors).toContainEqual(expect.objectContaining({ failureKind: 'patient-unmatched' }))
      expect(errors).toContainEqual(expect.objectContaining({ failureSummary: '申请缺少责任职工' }))
      const ambiguous = errors.find(item => item.failureSummary.includes('不唯一'))!
      suite.staffIdentity.upsertStaff({ ...staff, roles: [role] })
      const retry = await runtime.app.request('/api/his/v1/inbound/dead-letters/' + ambiguous.deadLetterId + '/actions/retry', {
        method: 'POST', headers: commandHeaders(admin.cookie), body: JSON.stringify({ input: {} }),
      })
      expect(await retry.json()).toMatchObject({ data: { outcome: 'resolved' } })
      expect((await list()).filter(c => c.status === 'awaiting-report' && !beforeRetry.some(b => b.closureId === c.closureId))).toHaveLength(1)
      for (const externalPatientId of ['123', 'unknown']) {
        suite.patientEncounterFeed.emitEvent({ sourceSystem, sourceId: externalPatientId,
          payload: { sourceSystem, externalPatientId, patientIdentifierSystem: 'urn:mrn', eventType: 'patient-upserted' } })
      }
      expect(await runtime.inboundReliability.pollSource({ ...scope, portKey: 'patient-encounter-feed', sourceSystem }))
        .toMatchObject({ processedCount: 1 })
      expect(runtime.fhir.listActiveByType(scope, 'Patient')).toHaveLength(2)
      const pharmacist = await createAndActivateLiveDoctor(runtime, admin.cookie, {
        email: 'pharmacist@clinic.example', displayName: '合成药师', departmentId: 'clinic', roleCode: 'pharmacist',
      })
      suite.staffIdentity.upsertStaff({ actorId: pharmacist.actorId, practitionerId: pharmacist.practitionerId,
        externalStaffId: 'P1', active: true, displayName: '合成药师',
        roles: [{ ...role, practitionerRoleId: pharmacist.practitionerRoleId, roleCode: 'pharmacist' }] })
      const tasks = runtime.fhir.listActiveByType(scope, 'Task')
      suite.serviceRequestFeed.emitEvent({ sourceSystem, sourceId: 'P',
        payload: { ...order, placerOrderNo: 'P', responsibleStaffId: 'P1' } })
      expect(await poll()).toMatchObject({ processedCount: 0 })
      expect(runtime.inboundReliability.listDeadLetters(scope).items).toContainEqual(
        expect.objectContaining({ failureKind: 'handler-error', failureSummary: '责任岗位不能担任检查结果闭环主诊' }))
      expect(runtime.fhir.listActiveByType(scope, 'Task')).toEqual(tasks)
    } finally {
      await runtime.close()
    }
  }, 45_000)

  it('Preset 4 (P-02: live × specialist-lite) boots initialized live DB, runs external report ingestion + fact ledger smoke, and exposes exact 7 P-02 FHIR resources with pruned encounter searchParam', async () => {
    const dir = await makeTempDir('clinmesh-w2-18-preset-p02-')
    const dbPath = join(dir, 'live-p02.sqlite')
    const init = await initializeLiveWorld({
      databasePath: dbPath,
      adminEmail: 'admin@p02-clinic.example',
      adminDisplayName: 'P02 院管',
      adminPassword: LIVE_ADMIN_PASSWORD,
      hospitalOrganizationId: 'org-p02-hospital',
      hospitalName: '检查闭环专科医院',
      departments: [{ id: 'dept-pulmonary', name: '呼吸内科' }],
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
    })

    const p02Modules = getPresetDefaultEnabledModuleIds({ preset: 'p-02' })
    const runtime = await createClinMeshRuntime({
      assembly: {
        preset: 'p-02',
        worldMode: 'live',
        capabilityScope: 'specialist-lite',
        enabledModules: p02Modules,
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: dbPath,
      databaseSynchronous: 'NORMAL',
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      migrationMode: 'verify',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
    })

    const repoCtx = { workspaceId: init.workspaceId, epoch: init.epoch }
    const patientId = 'pat-p02-live-001'
    const serviceRequestId = 'sr-p02-live-001'
    let diagnosticReportId = ''
    let observationId = ''
    let documentReferenceId = ''
    let doctorPractitionerId = ''

    try {
      for (const pluginId of OPTIONAL_PLUGIN_MODULE_IDS) {
        expect(runtime.bootedModules).not.toContain(pluginId)
      }
      expect(runtime.bootedModules).not.toContain('outpatient')

      const adminLogin = await signIn(runtime.app, 'admin@p02-clinic.example', LIVE_ADMIN_PASSWORD)
      expect(adminLogin.status).toBe(200)
      await assertLiveWorldInvariants(runtime, adminLogin.cookie, init.workspaceId, init.epoch, init.scenarioRunId)

      // Closed modules (including outpatient & /fhir/R5/*) return 503 MODULE_DISABLED
      for (const [method, path] of [
        ['GET', '/fhir/R5/metadata'],
        ['GET', '/api/his/v1/doctor/queue'],
        ['POST', '/api/his/v1/outpatient/cases/actions/direct-intake'],
        ['GET', '/api/his/v1/inpatient/admissions'],
        ['GET', '/api/his/v1/pharmacy/queue'],
        ['GET', '/api/his/v1/billing/cases/case-1'],
        ['GET', '/api/his/v1/doctor/cases/case-1/reference-catalogs/laboratory'],
        ['GET', '/api/his/v1/imaging-studies/study-1'],
      ] as const) {
        await expectRouteModuleDisabled(runtime.app, adminLogin.cookie, method, path, method === 'POST' ? {} : undefined)
      }

      await expectOperationAndAgentSurfaceShrunk(
        runtime.app,
        adminLogin.cookie,
        runtime.bootedModules,
        'live',
        ['outpatient', 'inpatient', 'pharmacy', 'billing', 'diagnostics', 'case-simulation', 'fhir-interop'],
      )

      const doctor = await createAndActivateLiveDoctor(runtime, adminLogin.cookie, {
        email: 'doctor@p02-clinic.example',
        displayName: '周呼吸医生',
        departmentId: 'dept-pulmonary',
      })
      doctorPractitionerId = doctor.practitionerId

      // Patient & ServiceRequest present in workspace; ingest external report with DocumentReference
      runtime.fhir.forModule('clinical-evidence').create(repoCtx, {
        resourceType: 'Patient',
        id: patientId,
        active: true,
        identifier: [{ system: 'urn:p02-hospital:mrn', value: 'MRN-P02-001' }],
        name: [{ text: '检查闭环患者' }],
        gender: 'male',
        birthDate: '1964-08-19',
      })
      runtime.fhir.forModule('diagnostics').create(repoCtx, {
        resourceType: 'ServiceRequest',
        id: serviceRequestId,
        status: 'active',
        intent: 'order',
        subject: { reference: `Patient/${patientId}` },
        code: { concept: { text: '低剂量胸部 CT' } },
      })
      const p02Actor = runtime.database.driver.prepare(`
        SELECT actor_id FROM workspace_actor WHERE workspace_id = ? LIMIT 1
      `).get(repoCtx.workspaceId) as { actor_id: string }
      runtime.database.driver.prepare(`
        INSERT INTO diagnostic_closure (
          workspace_id, epoch, closure_id, task_id, patient_id, origin_encounter_id,
          organization_id, owner_role_id, kind, status, contact, release_events_json,
          revision, created_at, updated_at
        ) VALUES (
          ?, ?, 'dc-p02-1', 'task-dc-p02-1', ?, NULL,
          'dept-pulmonary', ?, 'external-order-tracking', 'pending-review', 'not-required', '[]',
          1, '2026-12-09T02:00:00.000Z', '2026-12-09T02:00:00.000Z'
        )
      `).run(repoCtx.workspaceId, repoCtx.epoch, patientId, doctor.practitionerRoleId)
      runtime.database.driver.prepare(`
        INSERT INTO care_team_assignment (
          workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
          team_role, organization_id, location_id, practitioner_role_id, status,
          readonly_until, source_kind, source_reference, transferred_from_practitioner_role_id,
          assigned_by_actor_id, assigned_at, ended_at
        ) VALUES
          (?, ?, ?, ?, 'patient', ?, 'outpatient-attending', 'dept-pulmonary', NULL, ?, 'active', NULL, 'external-sync', ?, NULL, ?, ?, NULL),
          (?, ?, ?, ?, 'diagnostic-closure', 'dc-p02-1', 'outpatient-attending', 'dept-pulmonary', NULL, ?, 'active', NULL, 'diagnostic-closure-open', 'Task/task-dc-p02-1', NULL, ?, ?, NULL)
      `).run(
        repoCtx.workspaceId,
        repoCtx.epoch,
        `cta-p02-${patientId}`,
        patientId,
        patientId,
        doctor.practitionerRoleId,
        `Patient/${patientId}`,
        p02Actor.actor_id,
        '2026-12-09T02:00:00.000Z',
        repoCtx.workspaceId,
        repoCtx.epoch,
        `cta-p02-dc-${patientId}`,
        patientId,
        doctor.practitionerRoleId,
        p02Actor.actor_id,
        '2026-12-09T02:00:00.000Z',
      )

      const ingestRes = await runtime.app.request('/api/his/v1/evidence/external-reports/ingest', {
        method: 'POST',
        headers: commandHeaders(adminLogin.cookie),
        body: JSON.stringify({
          ingestionChannel: 'external-evidence-source',
          sourceSystem: 'hospital-pacs',
          fillerReportNo: 'PACS-P02-001',
          sourceRevision: 'v1',
          patientId,
          category: 'imaging',
          reportStatus: 'final',
          issuedAt: '2026-12-09T02:10:00+08:00',
          conclusionText: '右肺中叶 7mm 实性结节，建议 3 个月复查',
          observations: [
            {
              code: 'CT-NODULE-MM',
              codeSystem: 'urn:p02-hospital:imaging',
              display: '肺结节最大径',
              status: 'final',
              valueQuantity: { value: 7, unit: 'mm' },
            },
          ],
          documentReference: {
            contentType: 'application/pdf',
            title: '胸部CT报告原件.pdf',
            hashSha256: 'a'.repeat(64),
            size: 16_384,
          },
        }),
      })
      expect(ingestRes.status, await ingestRes.clone().text()).toBe(200)
      const ingested = ingestExternalReportResponseSchema.parse(await ingestRes.json()).data
      diagnosticReportId = ingested.diagnosticReportId!
      observationId = ingested.observationIds[0]!
      documentReferenceId = ingested.documentReferenceId!

      const receiptsRes = await runtime.app.request(`/api/his/v1/evidence/external-reports?patientId=${patientId}`, {
        headers: { cookie: doctor.doctorCookie },
      })
      expect(receiptsRes.status).toBe(200)
      expect(listExternalReportReceiptsResponseSchema.parse(await receiptsRes.json()).items).toHaveLength(1)

      const ledgerRes = await runtime.app.request(
        `/api/his/v1/patients/${patientId}/clinical-fact-ledger?subjectKind=diagnostic-closure&subjectId=dc-p02-1`,
        { headers: { cookie: doctor.doctorCookie } },
      )
      expect(ledgerRes.status).toBe(200)
      const ledger = clinicalFactLedgerSchema.parse(await ledgerRes.json())
      expect(ledger.facts.some(fact => fact.itemCode.code === 'CT-NODULE-MM')).toBe(true)
    } finally {
      await runtime.close()
    }

    // Reboot P-02 with fhir-interop enabled -> exact 7 P-02 FHIR resources & encounter searchParam pruned
    const p02Fhir = await createClinMeshRuntime({
      assembly: {
        preset: 'p-02',
        worldMode: 'live',
        capabilityScope: 'specialist-lite',
        enabledModules: [...p02Modules, 'fhir-interop'],
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: dbPath,
      databaseSynchronous: 'NORMAL',
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      migrationMode: 'verify',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
    })
    cleanups.push(() => p02Fhir.close())

    const doctorLogin = await signIn(p02Fhir.app, 'doctor@p02-clinic.example', LIVE_DOCTOR_PASSWORD)
    expect(doctorLogin.status).toBe(200)

    const metaRes = await p02Fhir.app.request('/fhir/R5/metadata', { headers: { cookie: doctorLogin.cookie } })
    expect(metaRes.status).toBe(200)
    const statement = capabilityStatementSchema.parse(await metaRes.json())
    assertCapabilityStatementTargetsClosed(statement, P02_FHIR_EXPOSED_RESOURCES)

    // Encounter is unexposed in P-02 -> encounter searchParam pruned and rejected on search
    for (const resourceType of ['Observation', 'ServiceRequest', 'DiagnosticReport', 'DocumentReference'] as const) {
      const resourceEntry = statement.rest[0]!.resource!.find(item => item.type === resourceType)!
      expect(resourceEntry.searchParam?.map(param => param.name)).toEqual(['patient'])
      const rejectedEncounterSearch = await p02Fhir.app.request(
        `/fhir/R5/${resourceType}?encounter=${encodeURIComponent('Encounter/enc-1')}`,
        { headers: { cookie: doctorLogin.cookie } },
      )
      expect(rejectedEncounterSearch.status).toBe(400)
      expect(operationOutcomeSchema.parse(await rejectedEncounterSearch.json()).issue[0]?.code).toBe('not-supported')
    }

    // All 7 P-02 resources are readable
    for (const path of [
      `/fhir/R5/Patient/${patientId}`,
      `/fhir/R5/Practitioner/${doctorPractitionerId}`,
      `/fhir/R5/ServiceRequest/${serviceRequestId}`,
      `/fhir/R5/DiagnosticReport/${diagnosticReportId}`,
      `/fhir/R5/Observation/${observationId}`,
      `/fhir/R5/DocumentReference/${documentReferenceId}`,
    ]) {
      const res = await p02Fhir.app.request(path, { headers: { cookie: doctorLogin.cookie } })
      expect(res.status, `P-02 GET ${path} must succeed`).toBe(200)
    }

    // P-01-only resources, Task/Account, and closed modules are rejected
    for (const blocked of [
      'Encounter',
      'Condition',
      'AllergyIntolerance',
      'Composition',
      'PractitionerRole',
      'Organization',
      'Task',
      'Account',
      'ChargeItem',
      'MedicationRequest',
      'Procedure',
      'Specimen',
      'ImagingStudy',
      'Bundle',
      'Provenance',
      'AuditEvent',
    ] as const) {
      await expectFhirResourceRejected(p02Fhir.app, doctorLogin.cookie, blocked)
    }
  }, 45_000)

  it('Preset 5 (P-03: live × specialist-lite) boots both without outpatient (matches P-02 FHIR surface) and with outpatient (merges P-02 ∪ P-01 FHIR resources while keeping Task/Account excluded)', async () => {
    const dir = await makeTempDir('clinmesh-w2-18-preset-p03-')
    const dbPath = join(dir, 'live-p03.sqlite')
    const init = await initializeLiveWorld({
      databasePath: dbPath,
      adminEmail: 'admin@p03-clinic.example',
      adminDisplayName: 'P03 院管',
      adminPassword: LIVE_ADMIN_PASSWORD,
      hospitalOrganizationId: 'org-p03-hospital',
      hospitalName: '慢病随访专科医院',
      departments: [{ id: 'dept-endocrinology', name: '内分泌科' }],
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
    })

    const p03BaseModules = getPresetDefaultEnabledModuleIds({ preset: 'p-03', includeOutpatient: false })
    const p03WithOutpatientModules = getPresetDefaultEnabledModuleIds({ preset: 'p-03', includeOutpatient: true })
    expect(p03BaseModules).toEqual(['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'cds', 'clinical-proposal', 'longitudinal-care', 'agent-runtime'])
    expect(p03WithOutpatientModules).toEqual([
      'identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'cds', 'outpatient', 'clinical-proposal', 'longitudinal-care', 'agent-runtime',
    ])

    const repoCtx = { workspaceId: init.workspaceId, epoch: init.epoch }
    const patientId = 'pat-p03-live-001'
    let doctorLocationId = ''

    // Phase 5A: P-03 default (no outpatient, all 8 optional plugins OFF)
    const baseRuntime = await createClinMeshRuntime({
      assembly: {
        preset: 'p-03',
        worldMode: 'live',
        capabilityScope: 'specialist-lite',
        enabledModules: p03BaseModules,
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: dbPath,
      databaseSynchronous: 'NORMAL',
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      migrationMode: 'verify',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
    })
    try {
      const adminLogin = await signIn(baseRuntime.app, 'admin@p03-clinic.example', LIVE_ADMIN_PASSWORD)
      expect(adminLogin.status).toBe(200)
      await assertLiveWorldInvariants(baseRuntime, adminLogin.cookie, init.workspaceId, init.epoch, init.scenarioRunId)

      await expectRouteModuleDisabled(baseRuntime.app, adminLogin.cookie, 'GET', '/fhir/R5/metadata')
      await expectRouteModuleDisabled(baseRuntime.app, adminLogin.cookie, 'GET', '/api/his/v1/doctor/queue')
      await expectOperationAndAgentSurfaceShrunk(
        baseRuntime.app,
        adminLogin.cookie,
        baseRuntime.bootedModules,
        'live',
        ['outpatient', 'inpatient', 'pharmacy', 'billing', 'diagnostics', 'case-simulation', 'fhir-interop'],
      )

      const doctor = await createAndActivateLiveDoctor(baseRuntime, adminLogin.cookie, {
        email: 'doctor@p03-clinic.example',
        displayName: '吴随访医生',
        departmentId: 'dept-endocrinology',
      })
      doctorLocationId = doctor.locationId

      baseRuntime.fhir.forModule('clinical-evidence').create(repoCtx, {
        resourceType: 'Patient',
        id: patientId,
        active: true,
        identifier: [{ system: 'urn:p03-hospital:mrn', value: 'MRN-P03-001' }],
        name: [{ text: '随访只读核验患者' }],
        gender: 'female',
        birthDate: '1968-11-03',
      })
      const p03Actor = baseRuntime.database.driver.prepare(`
        SELECT actor_id FROM workspace_actor WHERE workspace_id = ? LIMIT 1
      `).get(repoCtx.workspaceId) as { actor_id: string }
      const p03Goals = ['糖化血红蛋白达标']
      baseRuntime.database.driver.transaction(() => {
        baseRuntime.database.driver.prepare(`
          INSERT INTO care_plan (
            workspace_id, epoch, plan_id, fhir_id, patient_id, origin_encounter_id,
            author_role_id, organization_id, status, current_version, effective_at,
            pack_id, pack_version, protocol_id, protocol_version, goals_json
          ) VALUES (
            ?, ?, 'cp-p03-1', 'cp-p03-1', ?, NULL,
            ?, 'dept-endocrinology', 'active', 1, '2026-12-09T02:00:00.000Z',
            'pack-endocrinology', '1.0.0', 'proto-dm', '1.0.0', ?
          )
        `).run(repoCtx.workspaceId, repoCtx.epoch, patientId, doctor.practitionerRoleId, JSON.stringify(p03Goals))
        baseRuntime.database.driver.prepare(`
          INSERT INTO care_plan_revision (
            workspace_id, epoch, plan_id, version, snapshot_json, author_role_id, revision_reason, created_at
          ) VALUES (
            ?, ?, 'cp-p03-1', 1, ?, ?, '初始激活糖尿病随访计划', '2026-12-09T02:00:00.000Z'
          )
        `).run(
          repoCtx.workspaceId,
          repoCtx.epoch,
          JSON.stringify({
            planId: 'cp-p03-1',
            version: 1,
            kind: 'activate',
            status: 'active',
            effectiveAt: '2026-12-09T02:00:00.000Z',
            reason: '初始激活糖尿病随访计划',
            patientId,
            originEncounterId: null,
            subjectKind: 'patient',
            subjectId: patientId,
            organizationId: 'dept-endocrinology',
            authorRoleId: doctor.practitionerRoleId,
            attendingRoleId: doctor.practitionerRoleId,
            decisionId: 'dec-p03-1',
            bindingRevision: 1,
            packId: 'pack-endocrinology',
            packVersion: '1.0.0',
            goals: p03Goals,
            contentHash: 'b'.repeat(64),
            protocol: {
              id: 'proto-dm',
              version: '1.0.0',
              titleZh: '糖尿病随访方案',
              applicableStageIds: ['stage-1'],
              candidateTimepoints: [{ id: 'tp-1' }],
              abnormalityRules: [{ id: 'abn-1' }],
              escalationThresholds: [{ id: 'esc-1' }],
              exitConditions: [{ id: 'exit-1' }],
              referralConditions: [{ id: 'ref-1' }],
              derivedInputs: [],
              educationNodes: [],
              mandatoryInPersonTimepointIds: [],
            },
          }),
          doctor.practitionerRoleId,
        )
      })()
      baseRuntime.database.driver.prepare(`
        INSERT INTO care_team_assignment (
          workspace_id, epoch, assignment_id, patient_id, subject_kind, subject_id,
          team_role, organization_id, location_id, practitioner_role_id, status,
          readonly_until, source_kind, source_reference, transferred_from_practitioner_role_id,
          assigned_by_actor_id, assigned_at, ended_at
        ) VALUES (?, ?, ?, ?, 'care-plan', 'cp-p03-1', 'outpatient-attending', 'dept-endocrinology', NULL, ?, 'active', NULL, 'external-sync', ?, NULL, ?, ?, NULL)
      `).run(
        repoCtx.workspaceId,
        repoCtx.epoch,
        `cta-p03-${patientId}`,
        patientId,
        doctor.practitionerRoleId,
        `Patient/${patientId}`,
        p03Actor.actor_id,
        '2026-12-09T02:00:00.000Z',
      )

      const ingestRes = await baseRuntime.app.request('/api/his/v1/evidence/external-reports/ingest', {
        method: 'POST',
        headers: commandHeaders(adminLogin.cookie),
        body: JSON.stringify({
          ingestionChannel: 'external-evidence-source',
          sourceSystem: 'community-lab',
          fillerReportNo: 'LAB-P03-HBA1C',
          sourceRevision: 'v1',
          patientId,
          category: 'laboratory',
          reportStatus: 'final',
          issuedAt: '2026-12-09T02:20:00+08:00',
          conclusionText: 'HbA1c 6.8%',
          observations: [
            {
              code: '4548-4',
              codeSystem: 'http://loinc.org',
              display: '糖化血红蛋白',
              status: 'final',
              valueQuantity: { value: 6.8, unit: '%' },
            },
          ],
        }),
      })
      expect(ingestRes.status).toBe(200)

      // Follow-up read-only verification smoke via care-plan ledger + receipts
      const ledgerRes = await baseRuntime.app.request(
        `/api/his/v1/patients/${patientId}/clinical-fact-ledger?subjectKind=care-plan&subjectId=cp-p03-1`,
        { headers: { cookie: doctor.doctorCookie } },
      )
      expect(ledgerRes.status).toBe(200)
      const ledger = clinicalFactLedgerSchema.parse(await ledgerRes.json())
      expect(ledger.subjectKind).toBe('care-plan')
      expect(ledger.facts.some(f => f.itemCode.code === '4548-4')).toBe(true)
    } finally {
      await baseRuntime.close()
    }

    // Phase 5B: P-03 WITHOUT outpatient + fhir-interop -> exact 7 P-02 FHIR resources
    const p03NoOutpatientFhir = await createClinMeshRuntime({
      assembly: {
        preset: 'p-03',
        worldMode: 'live',
        capabilityScope: 'specialist-lite',
        enabledModules: [...p03BaseModules, 'fhir-interop'],
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: dbPath,
      databaseSynchronous: 'NORMAL',
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      migrationMode: 'verify',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
    })
    try {
      const doctorLogin = await signIn(p03NoOutpatientFhir.app, 'doctor@p03-clinic.example', LIVE_DOCTOR_PASSWORD)
      const statement = capabilityStatementSchema.parse(
        await (await p03NoOutpatientFhir.app.request('/fhir/R5/metadata', { headers: { cookie: doctorLogin.cookie } })).json(),
      )
      assertCapabilityStatementTargetsClosed(statement, P02_FHIR_EXPOSED_RESOURCES)
      await expectFhirResourceRejected(p03NoOutpatientFhir.app, doctorLogin.cookie, 'Encounter')
      await expectFhirResourceRejected(p03NoOutpatientFhir.app, doctorLogin.cookie, 'Composition')
      await expectFhirResourceRejected(p03NoOutpatientFhir.app, doctorLogin.cookie, 'Task')
      await expectFhirResourceRejected(p03NoOutpatientFhir.app, doctorLogin.cookie, 'Account')
    } finally {
      await p03NoOutpatientFhir.close()
    }

    // Phase 5C: P-03 WITH outpatient + fhir-interop -> exact P-02 ∪ P-01 (13 resources), outpatient workflow live, Task/Account still excluded
    const p03OutpatientFhir = await createClinMeshRuntime({
      assembly: {
        preset: 'p-03',
        worldMode: 'live',
        capabilityScope: 'specialist-lite',
        enabledModules: [...p03WithOutpatientModules, 'fhir-interop'],
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: dbPath,
      databaseSynchronous: 'NORMAL',
      dataGovernance: { runtimeDataDir: dir, syncOnBoot: false },
      migrationMode: 'verify',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
    })
    cleanups.push(() => p03OutpatientFhir.close())

    const doctorLogin = await signIn(p03OutpatientFhir.app, 'doctor@p03-clinic.example', LIVE_DOCTOR_PASSWORD)
    expect(doctorLogin.status).toBe(200)

    const intakeRes = await p03OutpatientFhir.app.request('/api/his/v1/outpatient/cases/actions/direct-intake', {
      method: 'POST',
      headers: commandHeaders(doctorLogin.cookie),
      body: JSON.stringify({
        expectedVersions: { [`Patient/${patientId}`]: '1' },
        input: {
          departmentId: 'dept-endocrinology',
          locationId: doctorLocationId,
          patientId,
        },
      }),
    })
    expect(intakeRes.status, await intakeRes.clone().text()).toBe(200)
    const intake = directIntakeResponseSchema.parse(await intakeRes.json()).data

    const statement = capabilityStatementSchema.parse(
      await (await p03OutpatientFhir.app.request('/fhir/R5/metadata', { headers: { cookie: doctorLogin.cookie } })).json(),
    )
    assertCapabilityStatementTargetsClosed(statement, P03_WITH_OUTPATIENT_FHIR_RESOURCES)
    expect(
      statement.rest[0]!.resource!.find(item => item.type === 'Observation')?.searchParam?.map(param => param.name),
    ).toEqual(['patient', 'encounter'])

    expect((await p03OutpatientFhir.app.request(`/fhir/R5/Encounter/${intake.encounterId}`, { headers: { cookie: doctorLogin.cookie } })).status).toBe(200)
    expect((await p03OutpatientFhir.app.request(`/fhir/R5/DiagnosticReport?patient=${encodeURIComponent(`Patient/${patientId}`)}`, { headers: { cookie: doctorLogin.cookie } })).status).toBe(200)

    await expectFhirResourceRejected(p03OutpatientFhir.app, doctorLogin.cookie, 'Task', intake.initialTaskId)
    await expectFhirResourceRejected(p03OutpatientFhir.app, doctorLogin.cookie, 'Account')
    await expectFhirResourceRejected(p03OutpatientFhir.app, doctorLogin.cookie, 'ChargeItem')
    await expectFhirResourceRejected(p03OutpatientFhir.app, doctorLogin.cookie, 'MedicationRequest')
    await expectFhirResourceRejected(p03OutpatientFhir.app, doctorLogin.cookie, 'Procedure')
  }, 45_000)

  it('preserves all fail-closed zero-write live boot guards and prunes Provenance.target in partial full-hospital slices', async () => {
    const dir = await makeTempDir('clinmesh-w2-18-guards-and-partial-fhir-')

    // 1. Existing live DB without administrator -> LIVE_ADMINISTRATOR_REQUIRED with strictly zero file mutations
    const noAdminDb = join(dir, 'live-no-admin.sqlite')
    {
      const db = openClinMeshDatabase({ databasePath: noAdminDb, busyTimeoutMs: 5_000 })
      try {
        applyMigrations(db)
        new WorkspaceRepository(db).install({
          createdAt: '2026-12-09T02:00:00.000Z',
          epoch: 'epoch-live',
          scenarioId: 'live-clinical-baseline-v1',
          scenarioRunId: 'live-run-1',
          workspaceId: 'workspace-live',
          workspaceName: '缺管理员真实库',
          worldMode: 'live',
        })
      } finally {
        db.close()
      }
    }
    const noAdminHashBefore = fileSha256(noAdminDb)
    const noAdminMtimeBefore = statSync(noAdminDb).mtimeMs
    await expect(createClinMeshRuntime({
      assembly: {
        preset: 'p-01',
        worldMode: 'live',
        capabilityScope: 'specialist-lite',
        enabledModules: getPresetDefaultEnabledModuleIds({ preset: 'p-01' }),
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: noAdminDb,
      dataGovernance: { syncOnBoot: false },
      migrationMode: 'apply',
      trustedOrigins: [ORIGIN],
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof WorldModeBootError && error.code === 'LIVE_ADMINISTRATOR_REQUIRED',
    )
    expect(fileSha256(noAdminDb)).toBe(noAdminHashBefore)
    expect(statSync(noAdminDb).mtimeMs).toBe(noAdminMtimeBefore)
    expect(existsSync(`${noAdminDb}-wal`)).toBe(false)
    expect(existsSync(`${noAdminDb}-shm`)).toBe(false)

    // 2. WORLD_MODE_MISMATCH (live DB booted with sandbox config) -> zero writes
    const liveValidDb = join(dir, 'live-valid.sqlite')
    await initializeLiveWorld({
      databasePath: liveValidDb,
      adminEmail: 'admin@guard.example',
      adminDisplayName: '守卫管理员',
      adminPassword: LIVE_ADMIN_PASSWORD,
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
    })
    const liveValidHashBefore = fileSha256(liveValidDb)
    await expect(createClinMeshRuntime({
      assembly: {
        preset: 'specialist-lite',
        worldMode: 'sandbox',
        capabilityScope: 'specialist-lite',
        enabledModules: getPresetDefaultEnabledModuleIds({ preset: 'specialist-lite' }),
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: liveValidDb,
      dataGovernance: { syncOnBoot: false },
      demoPassword: SANDBOX_PASSWORD,
      migrationMode: 'apply',
      trustedOrigins: [ORIGIN],
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof WorldModeBootError && error.code === 'WORLD_MODE_MISMATCH',
    )
    expect(fileSha256(liveValidDb)).toBe(liveValidHashBefore)

    // 3. LIVE_FULL_HOSPITAL_NOT_ALLOWED & LIVE_DEMO_PASSWORD_FORBIDDEN -> zero writes
    const fullHospitalProfilePath = join(dir, 'bad-live-full.json')
    writeFileSync(fullHospitalProfilePath, JSON.stringify({
      ...createDefaultRuntimeAssemblyProfile({
        worldMode: 'sandbox',
        capabilityScope: 'full-hospital',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance'],
      }),
      worldMode: 'live',
      capabilityScope: 'full-hospital',
    }), 'utf8')
    const untouchedDb = join(dir, 'untouched.sqlite')
    await expect(createClinMeshRuntime({
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: untouchedDb,
      dataGovernance: { runtimeAssemblyPath: fullHospitalProfilePath, syncOnBoot: false },
      migrationMode: 'apply',
      trustedOrigins: [ORIGIN],
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof WorldModeBootError && error.code === 'LIVE_FULL_HOSPITAL_NOT_ALLOWED',
    )
    expect(existsSync(untouchedDb)).toBe(false)

    await expect(createClinMeshRuntime({
      assembly: {
        preset: 'p-02',
        worldMode: 'live',
        capabilityScope: 'specialist-lite',
        enabledModules: getPresetDefaultEnabledModuleIds({ preset: 'p-02' }),
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: liveValidDb,
      dataGovernance: { syncOnBoot: false },
      demoPassword: SANDBOX_PASSWORD,
      migrationMode: 'verify',
      trustedOrigins: [ORIGIN],
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof WorldModeBootError && error.code === 'LIVE_DEMO_PASSWORD_FORBIDDEN',
    )
    expect(fileSha256(liveValidDb)).toBe(liveValidHashBefore)

    // 4. Partial full-hospital slice prunes Provenance.target & blocks unexposed reference target queries
    const partialDb = join(dir, 'partial-full.sqlite')
    const partialRuntime = await createClinMeshRuntime({
      assembly: {
        worldMode: 'sandbox',
        capabilityScope: 'full-hospital',
        enabledModules: ['identity', 'hospital-catalog', 'data-governance', 'clinical-evidence', 'fhir-interop'],
      },
      authBaseUrl: ORIGIN,
      authSecret: AUTH_SECRET,
      cursorSecret: CURSOR_SECRET,
      databasePath: partialDb,
      databaseSynchronous: 'NORMAL',
      dataGovernance: { runtimeDataDir: join(dir, 'partial-data'), syncOnBoot: false },
      demoPassword: SANDBOX_PASSWORD,
      migrationMode: 'apply',
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
      skipStartupExamVerification: true,
      trustedOrigins: [ORIGIN],
    })
    cleanups.push(() => partialRuntime.close())

    const adminLogin = await signIn(partialRuntime.app, 'admin@demo.clinmesh.local', SANDBOX_PASSWORD)
    const meta = capabilityStatementSchema.parse(
      await (await partialRuntime.app.request('/fhir/R5/metadata', { headers: { cookie: adminLogin.cookie } })).json(),
    )
    const declaredTypes = meta.rest[0]!.resource!.map(entry => entry.type)
    assertCapabilityStatementTargetsClosed(meta, declaredTypes)

    const provenanceTargets = meta.rest[0]!.resource!
      .find(entry => entry.type === 'Provenance')
      ?.searchParam?.find(param => param.name === 'target')
      ?.target ?? []
    expect(provenanceTargets).toContain('Observation')
    expect(provenanceTargets).not.toContain('Specimen')
    expect(provenanceTargets).not.toContain('Task')
    expect(provenanceTargets).not.toContain('Bundle')

    const blockedTargetQuery = await partialRuntime.app.request(
      `/fhir/R5/Provenance?target=${encodeURIComponent('Specimen/spec-1')}`,
      { headers: { cookie: adminLogin.cookie } },
    )
    expect(blockedTargetQuery.status).toBe(400)
    expect(operationOutcomeSchema.parse(await blockedTargetQuery.json()).issue[0]?.code).toBe('not-supported')

    const allowedTargetQuery = await partialRuntime.app.request(
      `/fhir/R5/Provenance?target=${encodeURIComponent('Observation/obs-1')}`,
      { headers: { cookie: adminLogin.cookie } },
    )
    expect(allowedTargetQuery.status).toBe(200)

    for (const invalidTarget of ['/Observation/obs-1', 'obs-1', 'Observation/obs-1,Specimen/spec-1']) {
      const invalidTargetRes = await partialRuntime.app.request(
        `/fhir/R5/Provenance?target=${encodeURIComponent(invalidTarget)}`,
        { headers: { cookie: adminLogin.cookie } },
      )
      expect(invalidTargetRes.status, `Provenance?target=${invalidTarget} must return 400`).toBe(400)
      expect(operationOutcomeSchema.parse(await invalidTargetRes.json()).issue[0]?.code).toBe('invalid')
    }
  }, 45_000)

  it('boots persisted P-01 & P-02 runtime-assembly.json directly via createClinMeshServerRuntime without inflating disabled modules, supports live PUT /api/assembly/v1/profile plugin toggles, and fails closed on legacy createClinMeshRuntime', async () => {
    for (const preset of ['p-01', 'p-02'] as const) {
      const dir = await makeTempDir(`clinmesh-w2-18-server-entry-${preset}-`)
      const dbPath = join(dir, `${preset}.sqlite`)
      const assemblyPath = join(dir, 'runtime-assembly.json')
      const expectedDefaultModules = getPresetDefaultEnabledModuleIds({ preset })

      const init = await initializeLiveWorld({
        databasePath: dbPath,
        adminEmail: `admin@${preset}-server.example`,
        adminDisplayName: `${preset} 生产入口管理员`,
        adminPassword: LIVE_ADMIN_PASSWORD,
        hospitalOrganizationId: `org-${preset}-server`,
        hospitalName: `${preset} 协作医院`,
        passwordHasher: FAST_TEST_PASSWORD_HASHER,
      })

      const store = new RuntimeAssemblyStore({ filePath: assemblyPath })
      store.write(createDefaultRuntimeAssemblyProfile({
        preset,
        now: () => new Date('2026-12-09T02:00:00.000Z'),
      }))

      // Legacy non-slice createClinMeshRuntime MUST fail closed BEFORE ModuleHost.boot with ZERO mutation to runtime-assembly.json
      const assemblyHashBeforeLegacy = fileSha256(assemblyPath)
      const assemblyMtimeBeforeLegacy = statSync(assemblyPath).mtimeMs
      await expect(createClinMeshRuntime({
        authBaseUrl: ORIGIN,
        authSecret: AUTH_SECRET,
        cursorSecret: CURSOR_SECRET,
        databasePath: dbPath,
        dataGovernance: { runtimeDataDir: dir, runtimeAssemblyPath: assemblyPath, syncOnBoot: false },
        migrationMode: 'verify',
        passwordHasher: FAST_TEST_PASSWORD_HASHER,
        skipStartupExamVerification: true,
        trustedOrigins: [ORIGIN],
      })).rejects.toThrow(/SLICE_OR_SERVER_RUNTIME_REQUIRED/)
      expect(fileSha256(assemblyPath)).toBe(assemblyHashBeforeLegacy)
      expect(statSync(assemblyPath).mtimeMs).toBe(assemblyMtimeBeforeLegacy)

      // Exact server entry helper used by apps/server/src/index.ts (NO hardcoded enabledModules)
      const serverRuntime = await createClinMeshServerRuntime({
        authBaseUrl: ORIGIN,
        authSecret: AUTH_SECRET,
        cursorSecret: CURSOR_SECRET,
        databasePath: dbPath,
        databaseSynchronous: 'NORMAL',
        dataGovernance: { runtimeDataDir: dir, runtimeAssemblyPath: assemblyPath, syncOnBoot: false },
        migrationMode: 'verify',
        passwordHasher: FAST_TEST_PASSWORD_HASHER,
        skipStartupExamVerification: true,
        trustedOrigins: [ORIGIN],
      })
      try {
        expect(serverRuntime.worldMode).toBe('live')
        expect(serverRuntime.voice).toBeUndefined()
        expect([...serverRuntime.bootedModules].toSorted()).toEqual([...expectedDefaultModules].toSorted())
        expect(serverRuntime.activeProfile.preset).toBe(preset)

        // runtime-assembly.json MUST NOT be mutated to enable disabled domain modules
        const persistedAfterBoot = store.read()!
        expect(persistedAfterBoot.preset).toBe(preset)
        expect(persistedAfterBoot.worldMode).toBe('live')
        expect(persistedAfterBoot.capabilityScope).toBe('specialist-lite')
        expect([...persistedAfterBoot.enabledModules].toSorted()).toEqual([...expectedDefaultModules].toSorted())
        for (const forbiddenDomain of ['billing', 'diagnostics', 'pharmacy', 'inpatient', 'case-simulation'] as const) {
          expect(persistedAfterBoot.enabledModules).not.toContain(forbiddenDomain)
        }
        if (preset === 'p-02') {
          expect(persistedAfterBoot.enabledModules).not.toContain('outpatient')
        }

        const adminLogin = await signIn(serverRuntime.app, `admin@${preset}-server.example`, LIVE_ADMIN_PASSWORD)
        expect(adminLogin.status).toBe(200)

        // Disabled domain & optional module routes return 503 MODULE_DISABLED
        await expectRouteModuleDisabled(serverRuntime.app, adminLogin.cookie, 'GET', '/api/his/v1/inpatient/admissions')
        await expectRouteModuleDisabled(serverRuntime.app, adminLogin.cookie, 'GET', '/api/his/v1/billing/cases/case-1')
        await expectRouteModuleDisabled(serverRuntime.app, adminLogin.cookie, 'GET', '/api/sim/v1/scenarios')
        await expectRouteModuleDisabled(serverRuntime.app, adminLogin.cookie, 'GET', '/fhir/R5/metadata')
        if (preset === 'p-02') {
          await expectRouteModuleDisabled(serverRuntime.app, adminLogin.cookie, 'GET', '/api/his/v1/doctor/queue')
        }

        // Default no-`--department` init: in P-01 a hospital-wide outpatient doctor assigned to hospitalOrganizationId can direct-intake cleanly!
        if (preset === 'p-01') {
          const hospitalDoctor = await createAndActivateLiveDoctor(serverRuntime, adminLogin.cookie, {
            email: 'hospital-wide-doctor@p01-server.example',
            displayName: '全院门诊医生',
            departmentId: init.hospitalOrganizationId,
          })
          const repoCtx = { workspaceId: init.workspaceId, epoch: init.epoch }
          const patRes = serverRuntime.fhir.forModule('outpatient').create(repoCtx, {
            resourceType: 'Patient',
            id: 'pat-default-nodept-1',
            active: true,
            name: [{ text: '无自定义科室直入患者' }],
            gender: 'male',
            birthDate: '1982-05-01',
          })
          const intakeRes = await serverRuntime.app.request('/api/his/v1/outpatient/cases/actions/direct-intake', {
            method: 'POST',
            headers: commandHeaders(hospitalDoctor.doctorCookie),
            body: JSON.stringify({
              expectedVersions: { [`Patient/${patRes.id}`]: patRes.meta?.versionId ?? '1' },
              input: {
                departmentId: init.hospitalOrganizationId,
                locationId: hospitalDoctor.locationId,
                patientId: patRes.id,
              },
            }),
          })
          expect(intakeRes.status, await intakeRes.clone().text()).toBe(200)
          directIntakeResponseSchema.parse(await intakeRes.json())

          // Verify system actor in live uses the real initialized hospital Organization ID in AuditEvent & Provenance
          const lisActor = serverRuntime.identity.resolveSystemActor({
            workspaceId: init.workspaceId,
            epoch: init.epoch,
            scenarioRunId: init.scenarioRunId,
            actorId: 'actor-lis-system',
            operation: 'evidence.external-report.ingest',
            resource: 'external-report',
          })
          expect(lisActor.organizationId).toBe(init.hospitalOrganizationId)
          expect(lisActor.organizationId).not.toBe('organization-clinmesh')
          const sysProvenanceAgents = provenanceAgents(lisActor, 'system-ingest')
          expect(JSON.stringify(sysProvenanceAgents)).toContain(`Organization/${init.hospitalOrganizationId}`)
          expect(JSON.stringify(sysProvenanceAgents)).not.toContain('organization-clinmesh')
          const sysCommandReceipt = serverRuntime.commands.execute({
            context: lisActor,
            dataSchema: z.object({ ok: z.boolean() }),
            expectedVersions: {},
            idempotencyKey: `live-sys-audit-${randomUUID()}`,
            input: { source: 'lis-probe' },
            operation: 'evidence.external-report.ingest',
          }, () => ({ data: { ok: true }, effects: [] }))
          const sysAuditEvent = serverRuntime.fhir.read(repoCtx, 'AuditEvent', sysCommandReceipt.auditId)
          expect(JSON.stringify(sysAuditEvent)).toContain(init.hospitalOrganizationId)
          expect(JSON.stringify(sysAuditEvent)).not.toContain('organization-clinmesh')
        }

        // PUT /api/assembly/v1/profile in live × specialist-lite:
        // 1) Enabling sandbox-only modules (`case-simulation`, `agent-mirage`) MUST be rejected (409 WORLD_NOT_SUPPORTED)
        for (const sandboxOnly of ['case-simulation', 'agent-mirage'] as const) {
          const rejectRes = await serverRuntime.app.request('/api/assembly/v1/profile', {
            method: 'PUT',
            headers: {
              'content-type': 'application/json',
              cookie: adminLogin.cookie,
              origin: ORIGIN,
              ...practitionerRoleHeader(adminLogin.cookie),
            },
            body: JSON.stringify({
              enabledModules: [...expectedDefaultModules, sandboxOnly],
            }),
          })
          expect(rejectRes.status, `Enabling ${sandboxOnly} in live must fail`).toBe(409)
          expect(apiErrorSchema.parse(await rejectRes.json()).error.code).toBe('WORLD_NOT_SUPPORTED')
        }

        // 2) Toggling `fhir-interop` ON succeeds (200) without requiring disabled domain modules
        const enableFhirRes = await serverRuntime.app.request('/api/assembly/v1/profile', {
          method: 'PUT',
          headers: {
            'content-type': 'application/json',
            cookie: adminLogin.cookie,
            origin: ORIGIN,
            ...practitionerRoleHeader(adminLogin.cookie),
          },
          body: JSON.stringify({
            enabledModules: [...expectedDefaultModules, 'fhir-interop'],
          }),
        })
        expect(enableFhirRes.status, await enableFhirRes.clone().text()).toBe(200)
        const enableFhirBody = await enableFhirRes.json() as {
          requiresRestart: boolean
          profile: { enabledModules: string[]; preset?: string; worldMode: string; capabilityScope: string }
        }
        expect(enableFhirBody.requiresRestart).toBe(true)
        expect(enableFhirBody.profile.preset).toBe(preset)
        expect(enableFhirBody.profile.worldMode).toBe('live')
        expect(enableFhirBody.profile.capabilityScope).toBe('specialist-lite')
        expect(enableFhirBody.profile.enabledModules).toContain('fhir-interop')
      } finally {
        await serverRuntime.close()
      }

      // Rebooting via createClinMeshServerRuntime activates `fhir-interop` directly from persisted runtime-assembly.json
      const rebootedWithFhir = await createClinMeshServerRuntime({
        authBaseUrl: ORIGIN,
        authSecret: AUTH_SECRET,
        cursorSecret: CURSOR_SECRET,
        databasePath: dbPath,
        databaseSynchronous: 'NORMAL',
        dataGovernance: { runtimeDataDir: dir, runtimeAssemblyPath: assemblyPath, syncOnBoot: false },
        migrationMode: 'verify',
        passwordHasher: FAST_TEST_PASSWORD_HASHER,
        skipStartupExamVerification: true,
        trustedOrigins: [ORIGIN],
      })
      try {
        expect(rebootedWithFhir.bootedModules).toContain('fhir-interop')
        const adminLogin = await signIn(rebootedWithFhir.app, `admin@${preset}-server.example`, LIVE_ADMIN_PASSWORD)
        const metaRes = await rebootedWithFhir.app.request('/fhir/R5/metadata', { headers: { cookie: adminLogin.cookie } })
        expect(metaRes.status).toBe(200)
        const statement = capabilityStatementSchema.parse(await metaRes.json())
        assertCapabilityStatementTargetsClosed(
          statement,
          preset === 'p-01' ? P01_FHIR_EXPOSED_RESOURCES : P02_FHIR_EXPOSED_RESOURCES,
        )

        // Toggling `fhir-interop` back OFF also succeeds
        const disableFhirRes = await rebootedWithFhir.app.request('/api/assembly/v1/profile', {
          method: 'PUT',
          headers: {
            'content-type': 'application/json',
            cookie: adminLogin.cookie,
            origin: ORIGIN,
            ...practitionerRoleHeader(adminLogin.cookie),
          },
          body: JSON.stringify({
            enabledModules: [...expectedDefaultModules],
          }),
        })
        expect(disableFhirRes.status, await disableFhirRes.clone().text()).toBe(200)
      } finally {
        await rebootedWithFhir.close()
      }
    }
  }, 60_000)

  it('rejects half-initialized live DBs (active admin present but active_epoch IS NULL or missing scenario_run) in a single read-only snapshot with LIVE_ADMINISTRATOR_REQUIRED and zero writes', async () => {
    for (const corruption of ['null-active-epoch', 'missing-scenario-run'] as const) {
      const dir = await makeTempDir(`clinmesh-w2-18-half-init-${corruption}-`)
      const dbPath = join(dir, 'half-live.sqlite')
      const assemblyPath = join(dir, 'runtime-assembly.json')

      const init = await initializeLiveWorld({
        databasePath: dbPath,
        adminEmail: `admin@${corruption}.example`,
        adminDisplayName: '半成品库管理员',
        adminPassword: LIVE_ADMIN_PASSWORD,
        passwordHasher: FAST_TEST_PASSWORD_HASHER,
      })

      // Mutate DB into a half-initialized state while keeping the active admin user intact
      {
        const db = openClinMeshDatabase({ databasePath: dbPath, busyTimeoutMs: 5_000 })
        try {
          if (corruption === 'null-active-epoch') {
            db.driver.prepare('UPDATE workspace SET active_epoch = NULL WHERE workspace_id = ?').run(init.workspaceId)
          } else {
            db.driver.pragma('foreign_keys = OFF')
            db.driver.prepare('DELETE FROM scenario_run WHERE workspace_id = ?').run(init.workspaceId)
            db.driver.pragma('foreign_keys = ON')
          }
          db.driver.pragma('wal_checkpoint(TRUNCATE)')
        } finally {
          db.close()
        }
      }

      const store = new RuntimeAssemblyStore({ filePath: assemblyPath })
      store.write(createDefaultRuntimeAssemblyProfile({
        preset: 'p-01',
        now: () => new Date('2026-12-09T02:00:00.000Z'),
      }))

      const dbHashBefore = fileSha256(dbPath)
      const dbMtimeBefore = statSync(dbPath).mtimeMs
      const assemblyHashBefore = fileSha256(assemblyPath)
      const assemblyMtimeBefore = statSync(assemblyPath).mtimeMs

      await expect(createClinMeshServerRuntime({
        authBaseUrl: ORIGIN,
        authSecret: AUTH_SECRET,
        cursorSecret: CURSOR_SECRET,
        databasePath: dbPath,
        dataGovernance: { runtimeDataDir: dir, runtimeAssemblyPath: assemblyPath, syncOnBoot: false },
        migrationMode: 'verify',
        passwordHasher: FAST_TEST_PASSWORD_HASHER,
        skipStartupExamVerification: true,
        trustedOrigins: [ORIGIN],
      })).rejects.toSatisfy(
        (error: unknown) => error instanceof WorldModeBootError && error.code === 'LIVE_ADMINISTRATOR_REQUIRED',
      )

      expect(fileSha256(dbPath)).toBe(dbHashBefore)
      expect(statSync(dbPath).mtimeMs).toBe(dbMtimeBefore)
      expect(fileSha256(assemblyPath)).toBe(assemblyHashBefore)
      expect(statSync(assemblyPath).mtimeMs).toBe(assemblyMtimeBefore)
      expect(existsSync(`${dbPath}-wal`)).toBe(false)
      expect(existsSync(`${dbPath}-shm`)).toBe(false)
    }

    // Also verify live-init rejects duplicate & reserved 'visit-outpatient' department IDs cleanly
    const badDeptDir = await makeTempDir('clinmesh-w2-18-bad-dept-')
    await expect(initializeLiveWorld({
      databasePath: join(badDeptDir, 'dup.sqlite'),
      adminEmail: 'admin@bad-dept.example',
      adminDisplayName: '院管',
      adminPassword: LIVE_ADMIN_PASSWORD,
      departments: [
        { id: 'dept-a', name: '科室甲' },
        { id: 'dept-a', name: '科室乙' },
      ],
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof LiveWorldInitError && error.code === 'LIVE_INIT_INVALID_INPUT',
    )
    await expect(initializeLiveWorld({
      databasePath: join(badDeptDir, 'reserved.sqlite'),
      adminEmail: 'admin@bad-dept.example',
      adminDisplayName: '院管',
      adminPassword: LIVE_ADMIN_PASSWORD,
      departments: [{ id: 'visit-outpatient', name: '冲突科室' }],
      passwordHasher: FAST_TEST_PASSWORD_HASHER,
    })).rejects.toSatisfy(
      (error: unknown) => error instanceof LiveWorldInitError && error.code === 'LIVE_INIT_INVALID_INPUT',
    )
  }, 45_000)
})
