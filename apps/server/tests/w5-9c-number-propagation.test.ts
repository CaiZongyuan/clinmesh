import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { z } from 'zod'
import { fhirResourceSchema } from '@clinmesh/contracts/fhir'
import { createStaffAccountResponseSchema } from '@clinmesh/contracts/staff-accounts'
import { createPatientResponseSchema, directIntakeResponseSchema, patientSearchSchema, registrationCatalogSchema,
  registrationQueueSchema, registrationResponseSchema } from '@clinmesh/contracts/his'
import { registrationTakeoverProtectedHash } from '../src/infrastructure/sqlite/database.ts'
import { runDatabaseCli } from '../src/database-cli.ts'
import { initializeLiveWorld } from '../src/live-init.ts'
import { createClinMeshRuntime, type ClinMeshSliceRuntime } from '../src/runtime.ts'
import { getPresetDefaultEnabledModuleIds } from '../src/kernel/module-catalog.ts'
import { FAST_TEST_PASSWORD_HASHER } from './fixtures/test-runtime.ts'

const directories: string[] = []
const runtimes: ClinMeshSliceRuntime[] = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0).reverse()) await runtime.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

it('销毁临时 live 源后经真实进程 CLI 接管，挂号、直入、API/FHIR 与检索保留完整代次，旧回执重放不领号', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'clinmesh-832-http-'))
  directories.push(directory)
  const databasePath = join(directory, 'main.sqlite')
  const password = 'Synthetic-Password-832!'
  const initialized = await initializeLiveWorld({ databasePath, adminEmail: 'admin832@example.test', adminDisplayName: '合成管理员',
    adminPassword: password, passwordHasher: FAST_TEST_PASSWORD_HASHER })
  async function open(path: string) {
    const runtime = await createClinMeshRuntime({
      assembly: { preset: 'p-01', enabledModules: [...getPresetDefaultEnabledModuleIds({ preset: 'p-01' }), 'fhir-interop'] },
      authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-secret-832-at-least-32', cursorSecret: 'synthetic-cursor-secret-832-at-least-32',
      databasePath: path, migrationMode: 'verify', dataGovernance: { runtimeDataDir: directory, syncOnBoot: false },
      passwordHasher: FAST_TEST_PASSWORD_HASHER, skipStartupExamVerification: true, trustedOrigins: ['http://localhost'],
    })
    runtimes.push(runtime)
    return runtime
  }
  type Runtime = Awaited<ReturnType<typeof open>>
  async function login(runtime: Runtime, email: string, practitionerRoleId: string) {
    const response = await runtime.app.request('/api/auth/sign-in/email', { method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) })
    expect(response.status, await response.clone().text()).toBe(200)
    return { cookie: response.headers.getSetCookie().map(value => value.split(';')[0]).join('; '),
      origin: 'http://localhost', 'content-type': 'application/json', 'X-ClinMesh-Practitioner-Role': practitionerRoleId }
  }
  const first = await open(databasePath)
  first.fhir.forModule('hospital-catalog').create(initialized, { resourceType: 'Location', id: 'clinic-832', status: 'active',
    name: '合成诊室', managingOrganization: { reference: `Organization/${initialized.hospitalOrganizationId}` },
    type: [{ coding: [{ code: 'outpatient-registration', system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/location-purpose' }] }],
  })
  first.fhir.forModule('identity').create(initialized, { resourceType: 'PractitionerRole', id: 'practitioner-role-triage-nurse', active: true })
  const adminHeaders = await login(first, 'admin832@example.test', initialized.admin.practitionerRoleId)
  const staff = []
  for (const roleCode of ['registrar', 'outpatient-doctor'] as const) {
    const response = await first.app.request('/api/his/v1/identity/staff-accounts', { method: 'POST', headers: { ...adminHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ input: { email: `${roleCode}832@example.test`, displayName: `合成${roleCode}`,
        roleAssignments: [{ roleCode, departmentId: initialized.hospitalOrganizationId }] } }) })
    expect(response.status, await response.clone().text()).toBe(200)
    const created = createStaffAccountResponseSchema.parse(await response.json()).data
    expect((await first.app.request('/api/auth/staff-activation/complete', { method: 'POST', headers: adminHeaders,
      body: JSON.stringify({ activationCode: created.activationCode, password }) })).status).toBe(200)
    staff.push({ email: `${roleCode}832@example.test`, role: created.roles[0]! })
  }
  const registrar = staff[0]!, doctor = staff[1]!
  const registrarHeaders = await login(first, registrar.email, registrar.role.practitionerRoleId)
  const catalog = registrationCatalogSchema.parse(await (await first.app.request('/api/his/v1/catalogs/registration', { headers: registrarHeaders })).json())
  const inputFor = (patientId: string) => ({ departmentId: initialized.hospitalOrganizationId, locationId: catalog.locations[0]!.id,
    patientId, visitTypeId: catalog.visitTypes[0]!.id, visitDate: catalog.virtualDate })
  async function patient(runtime: Runtime, headers: Record<string, string>) {
    const response = await runtime.app.request('/api/his/v1/patients', { method: 'POST', headers: { ...headers, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ expectedVersions: {}, input: { name: '合成灾备患者', birthDate: '1990-01-01', gender: 'female', identifier: `SYN-${randomUUID()}` } }) })
    expect(response.status, await response.clone().text()).toBe(200)
    return createPatientResponseSchema.parse(await response.json()).data.patient.id
  }
  const historicalPatient = await patient(first, registrarHeaders)
  const oldKey = randomUUID()
  const register = async (runtime: Runtime, headers: Record<string, string>, patientId: string, key = randomUUID()) => {
    const response = await runtime.app.request('/api/his/v1/registrations/actions/register', {
      method: 'POST', headers: { ...headers, 'idempotency-key': key },
      body: JSON.stringify({ expectedVersions: { [`Patient/${patientId}`]: '1' }, input: inputFor(patientId) }),
    })
    expect(response.status, await response.clone().text()).toBe(200)
    return response
  }
  const historical = registrationResponseSchema.parse(await (await register(first, registrarHeaders, historicalPatient, oldKey)).json())
  const backup = join(directory, 'set')
  await first.close()
  await runDatabaseCli(['backup', '--database', databasePath, '--output', backup], {})
  for (const path of [databasePath, `${databasePath}.sessions.sqlite`, `${databasePath}.session-store.json`]) rmSync(path)
  const destination = join(directory, 'recovered.sqlite')
  const cli = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../src/database-cli.ts', import.meta.url)), 'restore',
    '--backup', backup, '--destination', destination, '--takeover', 'disaster-recovery', '--reason', '合成源销毁演练',
    '--executed-by', '运维甲', '--isolation-confirmation', 'SYN-832 / 运维乙：旧节点断电断网、旧盘封存、已排查其他实例并确认唯一接管'],
  { encoding: 'utf8', timeout: 20000 })
  expect(cli.status, cli.stderr).toBe(0)
  const generation = z.object({ takeover: z.object({ recoveryGeneration: z.uuid() }) }).parse(JSON.parse(cli.stdout)).takeover.recoveryGeneration
  const recovered = await open(destination)
  const rh = await login(recovered, registrar.email, registrar.role.practitionerRoleId)
  const dh = await login(recovered, doctor.email, doctor.role.practitionerRoleId)
  expect(registrationResponseSchema.parse(await (await register(recovered, rh, historicalPatient, oldKey)).json())).toEqual(historical)
  const newPatient = await patient(recovered, rh)
  const newKey = randomUUID()
  const registered = registrationResponseSchema.parse(await (await register(recovered, rh, newPatient, newKey)).json())
  expect(registrationResponseSchema.parse(await (await register(recovered, rh, newPatient, newKey)).json())).toEqual(registered)
  const directPatient = await patient(recovered, rh)
  const directResponse = await recovered.app.request('/api/his/v1/outpatient/cases/actions/direct-intake', { method: 'POST',
    headers: { ...dh, 'idempotency-key': randomUUID() }, body: JSON.stringify({ expectedVersions: { [`Patient/${directPatient}`]: '1' },
      input: { ...inputFor(directPatient), locationId: doctor.role.locationId, initialStatus: 'first-visit' } }) })
  expect(directResponse.status, await directResponse.clone().text()).toBe(200)
  const direct = directIntakeResponseSchema.parse(await directResponse.json()).data
  const numbers = registrationQueueSchema.parse(await (await recovered.app.request('/api/his/v1/registrations?pageSize=100', { headers: rh })).json()).items
  const date = catalog.virtualDate.replaceAll('-', '')
  for (const [encounterId, number] of [[historical.data.encounterId, `CM-OP-${date}-000001`],
    [registered.data.encounterId, `CM-OP-R${generation}-${date}-000002`], [direct.encounterId, `CM-OP-R${generation}-${date}-000003`]]) {
    expect(numbers.find(item => item.encounterId === encounterId)?.registrationNumber).toBe(number)
    const fhir = await recovered.app.request(`/fhir/R5/Encounter/${encounterId}`, { headers: dh })
    expect(fhir.status).toBe(200)
    expect(fhirResourceSchema.parse(await fhir.json())).toMatchObject({ resourceType: 'Encounter', id: encounterId, identifier: [{ value: number }] })
    const found = await recovered.app.request(`/api/his/v1/patients?query=${encodeURIComponent(number!)}`, { headers: rh })
    expect(found.status).toBe(200)
    expect(patientSearchSchema.parse(await found.json()).total).toBe(1)
  }
  for (const sql of ["UPDATE workspace SET name='合成污染'", "UPDATE command_receipt SET response_json=json_set(response_json,'$.syntheticDamage',1)",
    "UPDATE fhir_resource SET content_json=json_set(content_json,'$.syntheticDamage',1)", "UPDATE audit_log SET outcome='synthetic-damage'"]) {
    const protectedHash = registrationTakeoverProtectedHash(recovered.database)
    recovered.database.driver.exec('BEGIN IMMEDIATE')
    try {
      expect(recovered.database.driver.prepare(sql).run().changes, sql).toBeGreaterThan(0)
      expect(registrationTakeoverProtectedHash(recovered.database), sql).not.toBe(protectedHash)
    } finally { recovered.database.driver.exec('ROLLBACK') }
  }
}, 60000)
