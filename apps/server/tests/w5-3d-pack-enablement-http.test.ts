import { directIntakeResponseSchema } from '@clinmesh/contracts/his'
import { subjectPackWriteResponseSchema, subjectPackReadResponseSchema, readPatientPackBindingsResponseSchema, confirmPatientPackBindingResponseSchema } from '@clinmesh/contracts/patient-pack-binding'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { installAndEnableFixturePack } from './fixtures/disease-pack-install.ts'
import { DiseasePackInstallService, ClinicalEvidenceService, QuickJsOperatorSandbox, assembleDiseasePackArtifact, CLINICAL_EVIDENCE_PORT, DISEASE_PACK_DECLARATION_READ_PORT, encodeDiseasePackArchive, type LoadedDiseasePackArtifact } from '../src/modules/clinical-evidence/index.ts'
import { runCli } from '../../cli/src/cli.ts'
import { createRuntimeDependencies } from '../../cli/src/runtime.ts'
import { apiErrorSchema, commandResponseSchema, createPatientResponseSchema, doctorQueueSchema, registrationCatalogSchema, registrationResponseSchema, triageResponseSchema, startVisitResponseSchema } from '@clinmesh/contracts/his'
import { commandReceiptLookupSchema } from '@clinmesh/contracts/his-operations'
import { adminDiseasePackEnablementResponseSchema, adminDiseasePackInstallResponseSchema, adminDiseasePackVersionsResponseSchema, diseasePackCatalogListSchema, diseasePackRuntimeBundleSchema } from '@clinmesh/contracts/disease-pack'
import { guidelineTopicBundleSchema } from '@clinmesh/contracts/guideline-topics'
import { orderSetDraftBundleSchema } from '@clinmesh/contracts/order-set-templates'
import { createHash, randomUUID } from 'node:crypto'
import { artifactExamFixture } from './fixtures/artifact-exam.ts'
import { WorkspaceRepository } from '../src/kernel/index.ts'
import { backupDatabase, canonicalStateHash, expectedSchemaVersion, openClinMeshDatabase, restoreDatabase } from '../src/infrastructure/sqlite/database.ts'
import { HOSPITAL_CATALOG_PORT } from '../src/modules/hospital-catalog/index.ts'

function signal() {
  let resolve!: () => void
  const promise = new Promise<void>(release => { resolve = release })
  return { promise, resolve }
}

const roots: string[] = []
const runtimes: Awaited<ReturnType<typeof createClinMeshRuntime>>[] = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
async function open(existingRoot?: string, options: { includeBuiltinDraftDiseasePacks?: boolean } = {}) {
  const root = existingRoot ?? mkdtempSync(join(tmpdir(), 'clinmesh-842-'))
  roots.push(root)
  const runtime = await createClinMeshRuntime({
    databasePath: join(root, 'main.sqlite'), authBaseUrl: 'http://localhost', authSecret: 'synthetic-auth-secret-842',
    cursorSecret: 'synthetic-cursor-secret-842', demoPassword: 'Synthetic-Password-Aa1!', migrationMode: 'apply',
    trustedOrigins: ['http://localhost'], skipStartupExamVerification: true,
    chatCompletionsProvider: { completeJson: async () => { throw new Error('禁止模型调用') } },
    ...options,
  })
  runtimes.push(runtime)
  const login = async (email = 'admin@demo.clinmesh.local') => {
    const response = await runtime.app.request('/api/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' }, body: JSON.stringify({ email, password: 'Synthetic-Password-Aa1!' }) })
    expect(response.status).toBe(200)
    const cookie = response.headers.get('set-cookie')!.split(';')[0]!
    return { cookie, actor: (await runtime.identity.resolveSessionContext(new Headers({ cookie }))).actor }
  }
  const admin = await login()
  const mutate = async (action: 'enable' | 'disable', body: Record<string, unknown>, key: string, session = admin, origin = 'http://localhost') => {
    const response = await runtime.app.request(`/api/his/v1/admin/disease-packs/coronary-cad/${action}`, {
      method: 'POST', headers: { cookie: session.cookie, origin, 'content-type': 'application/json', 'idempotency-key': key, 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId! }, body: JSON.stringify(body),
    })
    if (response.ok) adminDiseasePackEnablementResponseSchema.parse(await response.clone().json())
    return response
  }
  const declarations = runtime.moduleHost.ports.resolve(DISEASE_PACK_DECLARATION_READ_PORT)
  const catalog = runtime.moduleHost.ports.resolve(HOSPITAL_CATALOG_PORT)
  const clinical = runtime.moduleHost.ports.resolve(CLINICAL_EVIDENCE_PORT)
  return { root, runtime, admin, login, mutate, declarations, catalog, clinical }
}

async function startCase(w: Awaited<ReturnType<typeof open>>, chiefComplaint = '胸痛') {
  const post = async (email: string, path: string, input: unknown, expectedVersions?: Record<string, string>) => {
    const session = await w.login(email)
    const response = await w.runtime.app.request(path, { method: 'POST', headers: { cookie: session.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': randomUUID(), 'x-clinmesh-practitioner-role': session.actor.practitionerRoleId! }, body: JSON.stringify({ input, expectedVersions }) })
    expect(response.status, await response.clone().text()).toBe(200)
    return response.json() as Promise<unknown>
  }
  const registrar = 'registrar@demo.clinmesh.local'
  const patient = createPatientResponseSchema.parse(await post(registrar, '/api/his/v1/patients', { birthDate: '1964-06-15', gender: 'male', identifier: `SYN-842-${randomUUID()}`, name: '合成范围患者' }, {})).data.patient
  const session = await w.login(registrar)
  const catalog = registrationCatalogSchema.parse(await (await w.runtime.app.request('/api/his/v1/catalogs/registration', { headers: { cookie: session.cookie } })).json())
  const registered = registrationResponseSchema.parse(await post(registrar, '/api/his/v1/registrations/actions/register', {
    departmentId: catalog.departments[0]!.id, locationId: catalog.locations[0]!.id, patientId: patient.id,
    visitDate: catalog.virtualDate, visitTypeId: catalog.visitTypes[0]!.id,
  }, { [`Patient/${patient.id}`]: patient.versionId })).data
  const triaged = triageResponseSchema.parse(await post('triage@demo.clinmesh.local', `/api/his/v1/encounters/${registered.encounterId}/actions/record-triage`, {
    acuityCode: 'level-2', chiefComplaint, pulseBpm: 72, temperatureC: 36.5, respirationBpm: 18,
    bloodPressure: { systolicMmHg: 120, diastolicMmHg: 80 }, oxygenSaturationPct: 98,
  }, { [`Encounter/${registered.encounterId}`]: '1', [`Task/${registered.queueTaskId}`]: '1' })).data
  startVisitResponseSchema.parse(await post('doctor@demo.clinmesh.local', `/api/his/v1/encounters/${registered.encounterId}/actions/start-first-visit`, {}, { [`Encounter/${registered.encounterId}`]: triaged.encounterVersion, [`Task/${triaged.doctorTaskId}`]: '1' }))
  const doctor = await w.login('doctor@demo.clinmesh.local')
  const queue = doctorQueueSchema.parse(await (await w.runtime.app.request('/api/his/v1/doctor/queue', { headers: { cookie: doctor.cookie } })).json())
  return { patientId: patient.id, caseId: queue.items.find(item => item.encounterId === registered.encounterId)!.caseId, departmentId: catalog.departments[0]!.id, doctor, post, locationId: catalog.locations[0]!.id }
}

function candidate(version: string, options: Parameters<typeof artifactExamFixture>[0] = {}): LoadedDiseasePackArtifact {
  const base = artifactExamFixture({ ...options, version })
  const files = new Map(base.files)
  files.set('manifest.json', Buffer.from(JSON.stringify({ ...base.manifest, platformVersionRange: '>=0.0.0', terminologyDependencies: [], referenceDataDependencies: [] })))
  return assembleDiseasePackArtifact(files)
}
function saveArtifact(root: string, artifact: LoadedDiseasePackArtifact) {
  const path = join(root, `legacy-${artifact.manifest.version}`)
  for (const [name, bytes] of artifact.files) {
    mkdirSync(dirname(join(path, name)), { recursive: true })
    writeFileSync(join(path, name), bytes)
  }
  return path
}
async function close(runtime: Awaited<ReturnType<typeof createClinMeshRuntime>>) {
  await runtime.close()
  runtimes.splice(runtimes.indexOf(runtime), 1)
}

it('启动公共陷阱拒绝的精确版本不能被范围启用复活，另一版本仍可独立启用', async () => {
  const w = await open(undefined, { includeBuiltinDraftDiseasePacks: false })
  if (!(w.clinical instanceof ClinicalEvidenceService)) throw new Error('需要真实循证服务')
  const packs = w.clinical.diseasePacks
  const base = candidate('1.0.0')
  const files = new Map(base.files)
  files.set('manifest.json', Buffer.from(JSON.stringify({ ...base.manifest, status: 'active' })))
  const rejected = assembleDiseasePackArtifact(files)
  const installation = await installAndEnableFixturePack(w.runtime, w.admin.cookie, rejected)
  expect(installation.installed.version.examResult.passed).toBe(true)
  packs.registry.registerArtifact(rejected)
  const subject = await startCase(w)
  const pinned = await startCase(w)
  const key = { patientId: pinned.patientId, subjectKind: 'outpatient' as const, subjectId: pinned.caseId }
  const adopted = subjectPackWriteResponseSchema.parse(await pinned.post('doctor@demo.clinmesh.local', `/api/his/v1/patients/${pinned.patientId}/disease-pack-bindings/adopt`, {
    subjectKind: key.subjectKind, subjectId: key.subjectId, packId: rejected.manifest.id, packVersion: '1.0.0', expectedRevision: 0, reason: '启动核验前采用',
  })).data.binding
  const readPinned = async () => {
    const response = await w.runtime.app.request(`/api/his/v1/outpatient/cases/${pinned.caseId}/disease-packs`, { headers: { cookie: pinned.doctor.cookie } })
    expect(response.status, await response.clone().text()).toBe(200)
    return diseasePackRuntimeBundleSchema.parse(await response.json()).packs.find(pack => pack.packId === rejected.manifest.id)
  }
  expect(await readPinned()).toMatchObject({ version: '1.0.0', activationStatus: 'active', bindingStatus: 'adopted' })
  const scope = { kind: 'hospital' as const }
  expect(w.declarations.listEnabledDeclarations(w.admin.actor, scope).map(pack => pack.manifest.id)).toContain(rejected.manifest.id)

  const result = w.clinical.verifyStartupActivePacks()
  expect(result.demotedPackIds).toContain(rejected.manifest.id)
  expect(packs.registry.startupDemotionReasons(rejected.manifest.id)?.length).toBeGreaterThan(0)
  expect(w.declarations.listEnabledDeclarations(w.admin.actor, scope).some(pack => pack.manifest.id === rejected.manifest.id)).toBe(false)
  const catalog = await w.runtime.app.request('/api/his/v1/catalogs/disease-packs', { headers: { cookie: w.admin.cookie } })
  expect(catalog.status).toBe(200)
  expect(diseasePackCatalogListSchema.parse(await catalog.json()).items.some(pack => pack.id === rejected.manifest.id)).toBe(false)
  const clinical = await w.runtime.app.request(`/api/his/v1/outpatient/cases/${subject.caseId}/disease-packs`, { headers: { cookie: subject.doctor.cookie } })
  expect(clinical.status).toBe(200)
  expect(diseasePackRuntimeBundleSchema.parse(await clinical.json()).packs.some(pack => pack.packId === rejected.manifest.id)).toBe(false)
  expect(await readPinned()).toBeUndefined()

  const reenabled = await w.runtime.app.request(`/api/his/v1/admin/disease-packs/${rejected.manifest.id}/enable`, {
    method: 'POST', headers: { cookie: w.admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': 're-enable-startup-rejected', 'x-clinmesh-practitioner-role': w.admin.actor.practitionerRoleId! },
    body: JSON.stringify({ scope, packVersion: '1.0.0', expectedRevision: 1 }),
  })
  expect(reenabled.status).toBe(200)
  expect(adminDiseasePackEnablementResponseSchema.parse(await reenabled.json()).enablement.revision).toBe(2)
  packs.registry.activatePack(rejected.manifest.id, { packVersion: '1.0.0' })
  expect(w.declarations.listEnabledDeclarations(w.admin.actor, scope).some(pack => pack.manifest.id === rejected.manifest.id)).toBe(false)
  const newer = candidate('2.0.0')
  await installAndEnableFixturePack(w.runtime, w.admin.cookie, newer, 2)
  expect(w.declarations.listEnabledDeclarations(w.admin.actor, scope).find(pack => pack.manifest.id === rejected.manifest.id)?.manifest.version).toBe('2.0.0')
  expect(await readPinned()).toBeUndefined()
  expect(w.declarations.readSubjectBindings!(pinned.doctor.actor, key).items.map(item => item.binding)).toEqual([adopted])
  expect(packs.registryForSubject(subject.doctor.actor, { id: subject.caseId, kind: 'outpatient' }).getEffective(rejected.manifest.id).pack.manifest.version).toBe('2.0.0')
  expect(packs.registry.getArtifact(rejected.manifest.id, '1.0.0').contentHash).toBe(rejected.contentHash)
}, 60_000)

it('CLI 启用换版不重启，在途沙箱持有旧版本，随后计算取得新版本且通知只发一次', async () => {
  const w = await open()
  const subject = await startCase(w)
  if (!(w.clinical instanceof ClinicalEvidenceService)) throw new Error('需要真实循证服务')
  const packs = w.clinical.diseasePacks
  const old = candidate('1.0.0', { source: 'function evaluate() { return JSON.stringify({ kind: "quantity", value: 1, unit: "mmol/L" }) }', expectedValue: 1 })
  const newer = candidate('2.0.0', { operatorId: 'new-quantity', source: 'function evaluate() { return JSON.stringify({ kind: "quantity", value: 2, unit: "mmol/L" }) }', expectedValue: 2 })
  for (const artifact of [old, newer]) {
    const response = await w.runtime.app.request('/api/his/v1/admin/disease-packs/install', { method: 'POST', headers: { cookie: w.admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': `install-${artifact.manifest.version}`, 'x-clinmesh-practitioner-role': w.admin.actor.practitionerRoleId! }, body: JSON.stringify({ archiveBase64: Buffer.from(await encodeDiseasePackArchive(artifact)).toString('base64') }) })
    expect(response.status, await response.clone().text()).toBe(200)
    adminDiseasePackInstallResponseSchema.parse(await response.json())
  }
  expect(w.declarations.listEnabledDeclarations(w.admin.actor, { kind: 'hospital' }).some(pack => pack.manifest.id === old.manifest.id)).toBe(false)
  const dependencies = createRuntimeDependencies({ env: { CLINMESH_PROFILE: 'admin' },
    fetch: async (input, init) => w.runtime.app.fetch(input instanceof Request && init === undefined ? input : new Request(input, init)),
    profiles: { load: async () => ({ cookie: w.admin.cookie, serverUrl: 'http://localhost', practitionerRoleId: w.admin.actor.practitionerRoleId }), save: async () => undefined, remove: async () => undefined },
  })
  const enable = async (version: string, revision: number) => {
    let error = ''
    const exit = await runCli(['admin', 'disease-packs', 'enable', '--input', '-', '--idempotency-key', `enable-${version}`, '--yes'], { stdout: { write: () => undefined }, stderr: { write: text => { error += text } } }, { ...dependencies, readStdin: async () => JSON.stringify({ packId: old.manifest.id, packVersion: version, scope: { kind: 'hospital' }, expectedRevision: revision }) })
    expect(exit, error).toBe(0)
  }
  let notifications = 0
  const unsubscribe = packs.registry.subscribeToChanges(() => { notifications += 1 })
  await enable('1.0.0', 0)
  const pinned = await startCase(w, '常规复诊')
  const doctorEmail = 'doctor@demo.clinmesh.local'
  const base = (patientId: string) => `/api/his/v1/patients/${patientId}/disease-pack-bindings`
  const write = async (visit: Pick<typeof subject, 'caseId' | 'patientId'>, packVersion: string, action: 'adopt' | 'disable', expectedRevision = 0) => {
    const result = await pinned.post(doctorEmail, `${base(visit.patientId)}/${action}`, {
      subjectKind: 'outpatient', subjectId: visit.caseId, packId: old.manifest.id, packVersion, expectedRevision, reason: '合成版本锁定',
    })
    const { binding } = subjectPackWriteResponseSchema.parse(result).data
    expect(binding).toMatchObject({ subjectId: visit.caseId, patientId: visit.patientId, packVersion, revision: expectedRevision + 1, status: action === 'adopt' ? 'adopted' : 'disabled' })
    return binding
  }
  const get = async (suffix: string) => {
    const response = await w.runtime.app.request(base(pinned.patientId) + suffix, { headers: { cookie: pinned.doctor.cookie, 'x-clinmesh-practitioner-role': pinned.doctor.actor.practitionerRoleId! } })
    expect(response.status, await response.clone().text()).toBe(200)
    return response.json() as Promise<unknown>
  }
  const enrollment = confirmPatientPackBindingResponseSchema.parse(await pinned.post(doctorEmail, `${base(pinned.patientId)}/confirm`, {
    packId: old.manifest.id, responsibility: { kind: 'outpatient', id: pinned.caseId }, expectedRevision: 0,
    reason: '合成长期入组', evidence: [{ kind: 'clinician-assessment', note: '核对长期管理依据' }],
  })).data.binding
  const pending = subjectPackReadResponseSchema.parse(await get(`/subjects/outpatient/${pinned.caseId}`)).items
  expect(pending).toMatchObject([{ packId: old.manifest.id, status: 'suggested', revision: 1 }])
  const first = await write(pinned, '1.0.0', 'adopt', pending[0]!.revision)
  const selected = packs.registryForSubject(subject.doctor.actor, { id: subject.caseId, kind: 'outpatient' }).getEffective(old.manifest.id)
  const entered = signal()
  const release = signal()
  const original = QuickJsOperatorSandbox.prototype.execute
  const barrier = vi.spyOn(QuickJsOperatorSandbox.prototype, 'execute').mockImplementationOnce(async function (this: QuickJsOperatorSandbox, request) {
    entered.resolve()
    await release.promise
    return original.call(this, request)
  })
  const input = { context: subject.doctor.actor, patientId: subject.patientId, asOf: '2026-12-11T00:00:00Z', packId: old.manifest.id, packVersion: selected.pack.manifest.version, operatorId: 'double-ldl' }
  const inFlight = packs.executePackOperator(input)
  try {
    await entered.promise
    await enable('2.0.0', 1)
    expect(selected.pack.manifest.version).toBe('1.0.0')
  } finally { release.resolve(); barrier.mockRestore() }
  expect(await inFlight).toEqual({ kind: 'quantity', value: 1, unit: 'mmol/L' })
  const next = packs.registryForSubject(subject.doctor.actor, { id: subject.caseId, kind: 'outpatient' }).getEffective(old.manifest.id)
  expect(next.pack.manifest.version).toBe('2.0.0')
  await write(subject, '2.0.0', 'adopt')
  const departmentId = 'other-department-867'
  const actor = pinned.doctor.actor
  expect(departmentId).not.toBe(pinned.departmentId)
  w.runtime.fhir.create(actor, { resourceType: 'Organization', id: departmentId, active: true, name: '合成第二科室', partOf: { reference: `Organization/${actor.organizationId}` } })
  w.runtime.database.driver.prepare(`INSERT INTO outpatient_catalog (workspace_id,epoch,item_id,kind,code,name_zh,name_en) VALUES (?,?,?,'department','other-867','合成第二科室','Synthetic')`).run(actor.workspaceId, actor.epoch, departmentId)
  w.runtime.database.driver.prepare("UPDATE outpatient_case SET status='completed' WHERE case_id=?").run(pinned.caseId)
  const second = directIntakeResponseSchema.parse(await pinned.post(doctorEmail, '/api/his/v1/outpatient/cases/actions/direct-intake', {
    patientId: pinned.patientId, departmentId, locationId: pinned.locationId, initialStatus: 'first-visit', intakeSource: 'direct-intake',
  }, { [`Patient/${pinned.patientId}`]: '1' })).data
  expect(second.patientId).toBe(pinned.patientId)
  expect(second.caseId).not.toBe(pinned.caseId)
  const disabledBinding = await write(second, '2.0.0', 'disable')
  for (const row of [first, disabledBinding]) {
    expect(subjectPackReadResponseSchema.parse(await get(`/subjects/outpatient/${row.subjectId}`)).items).toEqual([row])
  }
  expect(readPatientPackBindingsResponseSchema.parse(await get('')).items).toEqual([enrollment])
  expect(packs.registryForSubject(pinned.doctor.actor, { kind: 'outpatient', id: pinned.caseId }).getEffective(old.manifest.id).pack.manifest.version).toBe('1.0.0')
  expect(w.declarations.readSubjectBindings!(pinned.doctor.actor, { patientId: pinned.patientId, subjectKind: 'outpatient', subjectId: pinned.caseId }).items[0]?.declaration.contentHash).toBe(old.contentHash)
  expect(await packs.executePackOperator({ ...input, packVersion: next.pack.manifest.version, operatorId: 'new-quantity' })).toEqual({ kind: 'quantity', value: 2, unit: 'mmol/L' })
  await enable('2.0.0', 1)
  expect(notifications).toBe(2)
  const failingObserver = packs.registry.subscribeToChanges(() => { throw new Error('synthetic observer failure') })
  const disabled = await w.runtime.app.request(`/api/his/v1/admin/disease-packs/${old.manifest.id}/disable`, {
    method: 'POST', headers: { cookie: w.admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': 'disable-with-observer-failure', 'x-clinmesh-practitioner-role': w.admin.actor.practitionerRoleId! },
    body: JSON.stringify({ scope: { kind: 'hospital' }, expectedRevision: 2 }),
  })
  expect(disabled.status, await disabled.clone().text()).toBe(200)
  expect(adminDiseasePackEnablementResponseSchema.parse(await disabled.json())).toMatchObject({ enablement: { status: 'disabled', revision: 3 } })
  expect(notifications).toBe(3)
  failingObserver()
  unsubscribe()
}, 60_000)

it('范围换版保留医院禁用动作、红线和有效期收紧，精确历史版本仍可读取', async () => {
  const w = await open()
  const subject = await startCase(w)
  if (!(w.clinical instanceof ClinicalEvidenceService)) throw new Error('需要真实循证服务')
  const packs = w.clinical.diseasePacks
  const old = candidate('1.0.0')
  const newer = candidate('2.0.0')
  await installAndEnableFixturePack(w.runtime, w.admin.cookie, old)
  packs.registry.registerArtifact(old)
  const redLine = { id: 'synthetic-hospital-red-line', itemCode: '13457-7', conditionSummary: '合成医院必须人工复核' }
  packs.registry.applyHospitalOverlay({
    hospitalId: 'synthetic-hospital', packId: old.manifest.id,
    safetyAdjustments: { forbiddenActionAdditions: ['synthetic-hospital-denied'], redLineAdditions: [redLine], validityOverrides: [{ itemCode: '13457-7', maxValidityDays: 1 }] },
  })
  const before = packs.registryForSubject(subject.doctor.actor, { id: subject.caseId, kind: 'outpatient' }).getEffective(old.manifest.id)
  expect(before.effectiveForbiddenActions).toContain('synthetic-hospital-denied')
  await installAndEnableFixturePack(w.runtime, w.admin.cookie, newer, 1)
  const after = packs.registryForSubject(subject.doctor.actor, { id: subject.caseId, kind: 'outpatient' }).getEffective(old.manifest.id)
  expect(after.pack.manifest.version).toBe('2.0.0')
  expect(after.effectiveForbiddenActions).toContain('synthetic-hospital-denied')
  expect(after.effectiveRedLines).toContainEqual(redLine)
  expect(after.effectiveValidityDaysByItemCode['13457-7']).toBe(1)
  expect(after.hospitalOverlay).toEqual(before.hospitalOverlay)
  const response = await w.runtime.app.request(`/api/his/v1/outpatient/cases/${subject.caseId}/disease-packs`, { headers: { cookie: subject.doctor.cookie } })
  expect(response.status).toBe(200)
  expect(diseasePackRuntimeBundleSchema.parse(await response.json()).packs.find(pack => pack.packId === old.manifest.id)).toMatchObject({
    version: '2.0.0', forbiddenActions: expect.arrayContaining(['synthetic-hospital-denied']),
  })
  expect(packs.registry.getArtifact(old.manifest.id, '1.0.0').contentHash).toBe(old.contentHash)
  expect(packs.registry.getArtifact(old.manifest.id, '2.0.0').contentHash).toBe(newer.contentHash)
  expect(before.pack.manifest.version).toBe('1.0.0')
}, 60_000)

it.each(['validity', 'exam-threshold', 'red-line'] as const)('目标版本与医院层发生 %s 冲突时拒绝换版，原范围与临床读取保持可用', async conflict => {
  const w = await open()
  const subject = await startCase(w)
  if (!(w.clinical instanceof ClinicalEvidenceService)) throw new Error('需要真实循证服务')
  const packs = w.clinical.diseasePacks
  const old = candidate('1.0.0')
  const base = candidate('2.0.0')
  const redLine = { id: 'synthetic-shared-red-line', itemCode: '13457-7', conditionSummary: '合成医院必须人工复核' }
  const files = new Map(base.files)
  files.set('data/clinical.json', Buffer.from(JSON.stringify({
    toolPolicy: base.pack.toolPolicy,
    qualityTightenings: {
      ...base.pack.qualityTightenings,
      ...(conflict === 'validity' ? { validityOverrides: [{ itemCode: '13457-7', maxValidityDays: 1 }] } : {}),
      ...(conflict === 'exam-threshold' ? { examPassThreshold: 1 } : {}),
      ...(conflict === 'red-line' ? { redLineRules: [{ ...redLine, conditionSummary: '合成新版红线要求专科复核' }] } : {}),
    },
  })))
  files.set('checksums.json', Buffer.from(JSON.stringify({ files: [...files]
    .filter(([path]) => path !== 'manifest.json' && path !== 'checksums.json')
    .map(([path, bytes]) => ({ path, sha256: createHash('sha256').update(bytes).digest('hex') })) })))
  const newer = assembleDiseasePackArtifact(files)
  await installAndEnableFixturePack(w.runtime, w.admin.cookie, old)
  packs.registry.registerArtifact(old)
  packs.registry.applyHospitalOverlay({
    hospitalId: 'synthetic-hospital', packId: old.manifest.id,
    safetyAdjustments: { validityOverrides: [{ itemCode: '13457-7', maxValidityDays: 2 }], examPassThreshold: 0.9, redLineAdditions: [redLine] },
  })
  const scope = conflict === 'exam-threshold'
    ? { kind: 'department' as const, departmentCode: w.catalog.getEpochBoundPack(w.admin.actor.workspaceId, w.admin.actor.epoch)!.organization.departments.find(item => item.id === subject.departmentId)!.code }
    : { kind: 'hospital' as const }
  const headers = { cookie: w.admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'x-clinmesh-practitioner-role': w.admin.actor.practitionerRoleId! }
  const enable = (version: string, expectedRevision: number, key: string) => w.runtime.app.request(`/api/his/v1/admin/disease-packs/${old.manifest.id}/enable`, {
    method: 'POST', headers: { ...headers, 'idempotency-key': key }, body: JSON.stringify({ scope, packVersion: version, expectedRevision }),
  })
  if (scope.kind === 'department') {
    const response = await enable('1.0.0', 0, 'department-old-version')
    expect(response.status).toBe(200)
    adminDiseasePackEnablementResponseSchema.parse(await response.json())
  }
  const versions = async () => {
    const response = await w.runtime.app.request(`/api/his/v1/admin/disease-packs/versions?packId=${old.manifest.id}`, { headers })
    expect(response.status).toBe(200)
    return adminDiseasePackVersionsResponseSchema.parse(await response.json())
  }
  const before = (await versions()).items.find(item => item.packVersion === '1.0.0')!.enablements
  const installed = await w.runtime.app.request('/api/his/v1/admin/disease-packs/install', {
    method: 'POST', headers: { ...headers, 'idempotency-key': 'install-stricter-version' },
    body: JSON.stringify({ archiveBase64: Buffer.from(await encodeDiseasePackArchive(newer)).toString('base64') }),
  })
  expect(installed.status, await installed.clone().text()).toBe(200)
  expect(adminDiseasePackInstallResponseSchema.parse(await installed.json()).version.examResult.passed).toBe(true)
  let notifications = 0
  const unsubscribe = packs.registry.subscribeToChanges(() => { notifications += 1 })
  try {
    const response = await enable('2.0.0', 1, 'incompatible-upgrade')
    expect(response.status, await response.clone().text()).toBe(400)
    expect(apiErrorSchema.parse(await response.json()).error.code).toBe('HOSPITAL_OVERLAY_SAFETY_RELAXATION_FORBIDDEN')
    const after = await versions()
    expect(after.items.find(item => item.packVersion === '1.0.0')!.enablements).toEqual(before)
    expect(after.items.find(item => item.packVersion === '2.0.0')!.enablements).toEqual([])
    expect(notifications).toBe(0)
    expect(w.declarations.listEnabledDeclarations(w.admin.actor, scope).find(pack => pack.manifest.id === old.manifest.id)?.manifest.version).toBe('1.0.0')
    const clinical = await w.runtime.app.request(`/api/his/v1/outpatient/cases/${subject.caseId}/disease-packs`, { headers: { cookie: subject.doctor.cookie } })
    expect(clinical.status).toBe(200)
    expect(diseasePackRuntimeBundleSchema.parse(await clinical.json()).packs.find(pack => pack.packId === old.manifest.id)?.version).toBe('1.0.0')
    const retained = packs.registryForSubject(subject.doctor.actor, { id: subject.caseId, kind: 'outpatient' }).getEffective(old.manifest.id)
    expect(retained.effectiveValidityDaysByItemCode['13457-7']).toBe(2)
    expect(retained.effectiveExamPassThreshold).toBe(0.9)
    expect(retained.effectiveRedLines).toContainEqual(redLine)
  } finally { unsubscribe() }
}, 60_000)

it('真实临床查询按主体科室读取运行时、组套和指南，不受全院或操作者其他页面范围覆盖', async () => {
  const w = await open()
  const subject = await startCase(w, '常规复诊')
  const departmentCode = w.catalog.getEpochBoundPack(w.admin.actor.workspaceId, w.admin.actor.epoch)!.organization.departments.find(item => item.id === subject.departmentId)!.code
  const scope = { kind: 'department', departmentCode }
  const get = async (path: string) => {
    const response = await w.runtime.app.request(path, { headers: { cookie: subject.doctor.cookie, 'x-clinmesh-practitioner-role': subject.doctor.actor.practitionerRoleId! } })
    expect(response.status, await response.clone().text()).toBe(200)
    return response.json() as Promise<unknown>
  }
  const runtimePath = `/api/his/v1/outpatient/cases/${subject.caseId}/disease-packs`
  expect(diseasePackRuntimeBundleSchema.parse(await get(runtimePath)).packs.some(pack => pack.packId === 'coronary-cad')).toBe(true)
  const sourceIds = (bundle: Pick<ReturnType<typeof orderSetDraftBundleSchema.parse>, 'packId' | 'sourcePacks'>) => [bundle.packId, ...(bundle.sourcePacks ?? []).map(pack => pack.packId)]
  const initialDrafts = orderSetDraftBundleSchema.parse(await get(`/api/his/v1/doctor/cases/${subject.caseId}/order-set-drafts`))
  expect(sourceIds(initialDrafts).concat(initialDrafts.drafts.map(draft => draft.packId))).toContain('coronary-cad')
  expect(sourceIds(guidelineTopicBundleSchema.parse(await get(`/api/his/v1/doctor/cases/${subject.caseId}/guideline-topics`)))).toContain('coronary-cad')
  expect((await w.mutate('disable', { scope, expectedRevision: 0 }, 'subject-department-disable')).status).toBe(200)
  expect(diseasePackRuntimeBundleSchema.parse(await get(runtimePath)).packs.some(pack => pack.packId === 'coronary-cad')).toBe(false)
  const drafts = orderSetDraftBundleSchema.parse(await get(`/api/his/v1/doctor/cases/${subject.caseId}/order-set-drafts`))
  expect(sourceIds(drafts)).not.toContain('coronary-cad')
  expect(drafts.drafts.some(draft => draft.packId === 'coronary-cad')).toBe(false)
  const topics = guidelineTopicBundleSchema.parse(await get(`/api/his/v1/doctor/cases/${subject.caseId}/guideline-topics`))
  expect(sourceIds(topics)).not.toContain('coronary-cad')
  expect(topics.items.some(item => item.packId === 'coronary-cad')).toBe(false)
  expect(diseasePackCatalogListSchema.parse(await get(`/api/his/v1/catalogs/disease-packs?subjectKind=outpatient&subjectId=${subject.caseId}`)).items.some(pack => pack.id === 'coronary-cad')).toBe(false)
  expect(diseasePackCatalogListSchema.parse(await get('/api/his/v1/catalogs/disease-packs')).items.some(pack => pack.id === 'coronary-cad')).toBe(true)
  expect(w.declarations.listEnabledDeclarations(w.admin.actor, { kind: 'hospital' }).some(pack => pack.manifest.id === 'coronary-cad')).toBe(true)
}, 60_000)

it('旧多 Epoch 版本全部登记，当前 Epoch 明确批准胜过历史更新时间，关停后旧版本仍可恢复', async () => {
  const w = await open()
  const old = candidate('1.0.0')
  const newer = candidate('2.0.0')
  const oldDir = saveArtifact(w.root, old)
  const newerDir = saveArtifact(w.root, newer)
  const actor = w.admin.actor
  const workspaces = new WorkspaceRepository(w.runtime.database)
  workspaces.install({ workspaceId: actor.workspaceId, workspaceName: '合成迁移', epoch: 'historical-epoch', scenarioRunId: 'historical-run', scenarioId: 'synthetic' })
  w.runtime.database.driver.prepare('UPDATE workspace SET active_epoch=? WHERE workspace_id=?').run(actor.epoch, actor.workspaceId)
  w.runtime.database.driver.prepare("UPDATE workspace_epoch SET state='closed' WHERE epoch='historical-epoch'").run()
  w.runtime.database.driver.prepare("UPDATE scenario_run SET status='closed' WHERE scenario_run_id='historical-run'").run()
  w.runtime.database.driver.exec(readFileSync(new URL('../drizzle/0131_disease-pack-activation.sql', import.meta.url), 'utf8'))
  const insert = w.runtime.database.driver.prepare('INSERT INTO disease_pack_registry_activation VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
  insert.run(actor.workspaceId, actor.epoch, old.manifest.id, old.manifest.version, old.contentHash, oldDir, actor.actorId, '2026-12-01T00:00:00.000Z', '当前批准')
  insert.run(actor.workspaceId, 'historical-epoch', newer.manifest.id, newer.manifest.version, newer.contentHash, newerDir, actor.actorId, '2026-12-12T00:00:00.000Z', '关闭 Epoch 的较晚记录')
  w.runtime.database.driver.prepare('DELETE FROM runtime_metadata WHERE key=?').run('clinical-evidence.pack-activation-conversion.v1')
  await close(w.runtime)
  const converted = await open(w.root)
  const installed = await converted.runtime.app.request('/api/his/v1/admin/disease-packs/versions?packId=independent-exam', { headers: { cookie: converted.admin.cookie } })
  expect(adminDiseasePackVersionsResponseSchema.parse(await installed.json())).toMatchObject({ items: [
    { packVersion: '1.0.0', installedByActorId: actor.actorId, enablements: [{ packVersion: '1.0.0', enabledByActorId: actor.actorId, enabledAt: '2026-12-01T00:00:00.000Z', revision: 1 }] },
    { packVersion: '2.0.0', installedByActorId: actor.actorId, enablements: [] },
  ] })
  expect(converted.declarations.listEnabledDeclarations(converted.admin.actor, { kind: 'hospital' }).find(pack => pack.manifest.id === old.manifest.id)?.contentHash).toBe(old.contentHash)
  const proof = JSON.parse(new WorkspaceRepository(converted.runtime.database).readRuntimeMetadata('clinical-evidence.pack-activation-conversion.v1')!) as unknown
  expect(proof).toMatchObject({ version: 1, sources: [expect.objectContaining({ epoch: actor.epoch, source_fingerprint: old.contentHash }), expect.objectContaining({ epoch: 'historical-epoch', source_fingerprint: newer.contentHash })] })
  await close(converted.runtime)
  rmSync(oldDir, { recursive: true })
  rmSync(newerDir, { recursive: true })
  const restarted = await open(w.root)
  expect(restarted.declarations.getDeclaration(old.manifest.id, '1.0.0')?.contentHash).toBe(old.contentHash)
  expect(restarted.declarations.getDeclaration(old.manifest.id, '2.0.0')?.contentHash).toBe(newer.contentHash)
  const backup = join(w.root, 'scope-backup.sqlite')
  const snapshot = await backupDatabase(restarted.runtime.database, backup)
  const restoredRoot = mkdtempSync(join(tmpdir(), 'clinmesh-842-restored-'))
  roots.push(restoredRoot)
  await restoreDatabase({ authorityDatabasePath: restarted.runtime.database.databasePath, backupPath: backup, destinationPath: join(restoredRoot, 'main.sqlite'), busyTimeoutMs: 5000, expectedSchemaVersion: expectedSchemaVersion() })
  cpSync(join(w.root, 'disease-pack-artifacts'), join(restoredRoot, 'disease-pack-artifacts'), { recursive: true })
  const restoredDb = openClinMeshDatabase({ databasePath: join(restoredRoot, 'main.sqlite'), busyTimeoutMs: 5000 })
  try {
    expect(canonicalStateHash(restoredDb)).toBe(snapshot.canonicalStateHash)
    expect(restoredDb.driver.pragma('foreign_key_check')).toEqual([])
  } finally { restoredDb.close() }
  const restored = await open(restoredRoot)
  expect(restored.declarations.listEnabledDeclarations(restored.admin.actor, { kind: 'hospital' }).find(pack => pack.manifest.id === old.manifest.id)?.contentHash).toBe(old.contentHash)
  expect(restored.declarations.getDeclaration(old.manifest.id, '2.0.0')?.contentHash).toBe(newer.contentHash)
}, 60_000)

it('缺件或批准指纹不符不发布转换完成，保留原来源，修复后可重试', async () => {
  const w = await open()
  const artifact = candidate('1.0.0')
  const path = join(w.root, 'legacy-1.0.0')
  const actor = w.admin.actor
  w.runtime.database.driver.exec(readFileSync(new URL('../drizzle/0131_disease-pack-activation.sql', import.meta.url), 'utf8'))
  w.runtime.database.driver.prepare('INSERT INTO disease_pack_registry_activation VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(actor.workspaceId, actor.epoch, artifact.manifest.id, artifact.manifest.version, artifact.contentHash, path, actor.actorId, '2026-12-01T00:00:00.000Z', '保留缺件来源')
  w.runtime.database.driver.prepare('DELETE FROM runtime_metadata WHERE key=?').run('clinical-evidence.pack-activation-conversion.v1')
  await close(w.runtime)
  await expect(open(w.root)).rejects.toMatchObject({ code: 'PACK_LEGACY_CONVERSION_FAILED' })
  const db = openClinMeshDatabase({ databasePath: join(w.root, 'main.sqlite'), busyTimeoutMs: 5000 })
  try {
    expect(db.driver.prepare('SELECT note FROM disease_pack_registry_activation').all()).toEqual([{ note: '保留缺件来源' }])
    expect(new WorkspaceRepository(db).readRuntimeMetadata('clinical-evidence.pack-activation-conversion.v1')).toBeUndefined()
    expect(db.driver.prepare("SELECT count(*) AS count FROM disease_pack_version WHERE pack_id='independent-exam'").get()).toEqual({ count: 0 })
  } finally { db.close() }
  saveArtifact(w.root, artifact)
  const retry = await open(w.root)
  expect(retry.declarations.listEnabledDeclarations(retry.admin.actor, { kind: 'hospital' }).some(pack => pack.manifest.id === artifact.manifest.id)).toBe(true)
}, 60_000)

it.each(['fingerprint', 'tampered', 'actor', 'live-trust', 'conflict', 'commit'] as const)('旧转换 %s 故障保留原来源和完成边界', async fault => {
  const w = await open()
  if (!(w.clinical instanceof ClinicalEvidenceService)) throw new Error('需要真实循证服务')
  const artifact = candidate(fault === 'conflict' ? '2.0.0' : '1.0.0')
  if (fault === 'conflict') await installAndEnableFixturePack(w.runtime, w.admin.cookie, candidate('1.0.0'))
  const path = saveArtifact(w.root, artifact)
  if (fault === 'tampered') writeFileSync(join(path, 'operators/double.js'), 'tampered')
  const actor = w.admin.actor
  w.runtime.database.driver.exec(readFileSync(new URL('../drizzle/0131_disease-pack-activation.sql', import.meta.url), 'utf8'))
  w.runtime.database.driver.prepare('INSERT INTO disease_pack_registry_activation VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(actor.workspaceId, actor.epoch, artifact.manifest.id, artifact.manifest.version,
    fault === 'fingerprint' ? '0'.repeat(64) : artifact.contentHash, path, fault === 'actor' ? 'unprovable-actor' : actor.actorId, '2026-12-01T00:00:00.000Z', '必须保留的原批准来源')
  w.runtime.database.driver.prepare('DELETE FROM runtime_metadata WHERE key=?').run('clinical-evidence.pack-activation-conversion.v1')
  if (fault === 'live-trust') w.runtime.database.driver.prepare("UPDATE workspace SET world_mode='live' WHERE workspace_id=?").run(actor.workspaceId)
  if (fault === 'commit') w.runtime.database.driver.exec("CREATE TRIGGER synthetic_conversion_fault BEFORE INSERT ON disease_pack_enablement WHEN NEW.pack_id='independent-exam' BEGIN SELECT RAISE(ABORT, 'synthetic commit failure'); END")
  const service = new DiseasePackInstallService({ database: w.runtime.database, commands: w.runtime.commands, registry: w.clinical.diseasePacks.registry,
    exam: w.clinical.diseasePackExam, artifactRoot: join(w.root, 'disease-pack-artifacts') })
  if (fault === 'commit') await expect(service.convertLegacyActivations()).rejects.toThrow('synthetic commit failure')
  else await expect(service.convertLegacyActivations()).rejects.toMatchObject({ code: fault === 'conflict' ? 'PACK_LEGACY_CONVERSION_CONFLICT' : 'PACK_LEGACY_CONVERSION_FAILED' })
  expect(w.runtime.database.driver.prepare('SELECT note FROM disease_pack_registry_activation').all()).toEqual([{ note: '必须保留的原批准来源' }])
  expect(new WorkspaceRepository(w.runtime.database).readRuntimeMetadata('clinical-evidence.pack-activation-conversion.v1')).toBeUndefined()
  expect(w.declarations.getDeclaration(artifact.manifest.id, artifact.manifest.version)).toBeUndefined()
  if (fault === 'commit') {
    w.runtime.database.driver.exec('DROP TRIGGER synthetic_conversion_fault')
    await service.convertLegacyActivations()
    expect(w.declarations.getDeclaration(artifact.manifest.id, artifact.manifest.version)?.contentHash).toBe(artifact.contentHash)
    expect(w.runtime.database.driver.prepare("SELECT name FROM sqlite_master WHERE name='disease_pack_registry_activation'").get()).toBeUndefined()
  }
}, 60_000)

it('旧激活相互依赖的版本在同一完成边界核验，不由来源行排序决定成败', async () => {
  const w = await open()
  if (!(w.clinical instanceof ClinicalEvidenceService)) throw new Error('需要真实循证服务')
  const make = (id: string, dependencies: { packId: string; minVersion: string }[]) => {
    const base = candidate('1.0.0')
    const files = new Map(base.files)
    files.set('manifest.json', Buffer.from(JSON.stringify({ ...base.manifest, id, dependencies })))
    return assembleDiseasePackArtifact(files)
  }
  const provider = make('z-provider', [])
  const dependent = make('a-dependent', [{ packId: 'z-provider', minVersion: '1.0.0' }])
  w.runtime.database.driver.exec(readFileSync(new URL('../drizzle/0131_disease-pack-activation.sql', import.meta.url), 'utf8'))
  for (const artifact of [dependent, provider]) {
    const path = join(w.root, artifact.manifest.id)
    for (const [name, bytes] of artifact.files) { mkdirSync(dirname(join(path, name)), { recursive: true }); writeFileSync(join(path, name), bytes) }
    w.runtime.database.driver.prepare('INSERT INTO disease_pack_registry_activation VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(w.admin.actor.workspaceId, w.admin.actor.epoch, artifact.manifest.id, '1.0.0', artifact.contentHash, path, w.admin.actor.actorId, '2026-12-01T00:00:00Z', null)
  }
  w.runtime.database.driver.prepare('DELETE FROM runtime_metadata WHERE key=?').run('clinical-evidence.pack-activation-conversion.v1')
  await new DiseasePackInstallService({ database: w.runtime.database, commands: w.runtime.commands, registry: w.clinical.diseasePacks.registry, exam: w.clinical.diseasePackExam, artifactRoot: join(w.root, 'disease-pack-artifacts') }).convertLegacyActivations()
  const response = await w.runtime.app.request('/api/his/v1/admin/disease-packs/versions?packId=a-dependent', { headers: { cookie: w.admin.cookie } })
  expect(adminDiseasePackVersionsResponseSchema.parse(await response.json())).toMatchObject({ items: [{ compatibility: { packDependencies: [{ packId: 'z-provider', version: '1.0.0', contentHash: provider.contentHash }] }, enablements: [{ enabledAt: '2026-12-01T00:00:00.000Z' }] }] })
}, 60_000)

it('成功启动后退役旧激活、病例覆盖与退出表，保留阶段审计', async () => {
  const w = await open()
  const tables = w.runtime.database.driver.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'disease_pack_%'").all()
  expect(tables).not.toContainEqual({ name: 'disease_pack_registry_activation' })
  expect(tables).not.toContainEqual({ name: 'disease_pack_activation_override' })
  expect(tables).not.toContainEqual({ name: 'disease_pack_exit_state' })
  expect(tables).toEqual(expect.arrayContaining([
    { name: 'disease_pack_stage_audit' },
    { name: 'disease_pack_version' }, { name: 'disease_pack_enablement' },
  ]))
  expect((await w.runtime.app.request('/api/his/v1/admin/disease-packs/coronary-cad/activate', { method: 'POST' })).status).toBe(404)
}, 60_000)

it('管理员按修订停用和启用全院包，声明即时生效且原键只恢复旧回执', async () => {
  const w = await open()
  const scope = { kind: 'hospital' as const }
  const before = w.declarations.listEnabledDeclarations(w.admin.actor, scope)
  const cad = before.find(pack => pack.manifest.id === 'coronary-cad')!
  expect(cad).toBeDefined()
  const disabled = await w.mutate('disable', { scope, expectedRevision: 1, note: '合成停用' }, 'disable-1')
  expect(disabled.status, await disabled.clone().text()).toBe(200)
  const receipt = adminDiseasePackEnablementResponseSchema.parse(await disabled.json())
  expect(receipt).toMatchObject({ enablement: { packId: 'coronary-cad', packVersion: cad.manifest.version, status: 'disabled', revision: 2 } })
  expect(w.declarations.listEnabledDeclarations(w.admin.actor, scope).some(pack => pack.manifest.id === 'coronary-cad')).toBe(false)
  const stale = await w.mutate('enable', { scope, packVersion: cad.manifest.version, expectedRevision: 1 }, 'stale-enable')
  expect(stale.status).toBe(409)
  expect(apiErrorSchema.parse(await stale.json())).toMatchObject({ error: { code: 'PACK_ENABLEMENT_REV_CONFLICT' } })
  const enabled = await w.mutate('enable', { scope, packVersion: cad.manifest.version, expectedRevision: 2 }, 'enable-2')
  expect(enabled.status, await enabled.clone().text()).toBe(200)
  expect(adminDiseasePackEnablementResponseSchema.parse(await enabled.json())).toMatchObject({ enablement: { status: 'enabled', revision: 3 } })
  expect(w.declarations.listEnabledDeclarations(w.admin.actor, scope).find(pack => pack.manifest.id === 'coronary-cad')?.contentHash).toBe(cad.contentHash)
  expect(adminDiseasePackEnablementResponseSchema.parse(await (await w.mutate('disable', { scope, expectedRevision: 1, note: '合成停用' }, 'disable-1')).json())).toEqual(receipt)
  expect(w.declarations.listEnabledDeclarations(w.admin.actor, scope).some(pack => pack.manifest.id === 'coronary-cad')).toBe(true)
  expect(w.declarations.getDeclaration(cad.manifest.id, cad.manifest.version)).toEqual(cad)
  const reset = await w.runtime.app.request(`/api/sim/v1/scenario-runs/${w.admin.actor.scenarioRunId}/actions/reset`, {
    method: 'POST', headers: { cookie: w.admin.cookie, origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': 'scope-epoch-reset', 'x-clinmesh-practitioner-role': w.admin.actor.practitionerRoleId! }, body: '{}',
  })
  expect(reset.status, await reset.clone().text()).toBe(200)
  const current = (await w.runtime.identity.resolveSessionContext(new Headers({ cookie: w.admin.cookie }))).actor
  expect(current.epoch).not.toBe(w.admin.actor.epoch)
  expect(w.declarations.listEnabledDeclarations(current, scope).find(pack => pack.manifest.id === 'coronary-cad')?.contentHash).toBe(cad.contentHash)
  const restoredReceipt = await w.runtime.app.request('/api/his/v1/command-receipts?operationId=admin.disease-packs.disable&idempotencyKey=disable-1', {
    headers: { cookie: w.admin.cookie, 'x-clinmesh-practitioner-role': w.admin.actor.practitionerRoleId! },
  })
  expect(restoredReceipt.status).toBe(200)
  const lookup = commandReceiptLookupSchema.parse(await restoredReceipt.json())
  expect(lookup).toMatchObject({ operationId: 'admin.disease-packs.disable', idempotencyKey: 'disable-1', status: 'completed' })
  expect(commandResponseSchema(adminDiseasePackEnablementResponseSchema).parse(lookup.response).data).toEqual(receipt)
  expect(adminDiseasePackEnablementResponseSchema.parse(await (await w.mutate('disable', { scope, expectedRevision: 1, note: '合成停用' }, 'disable-1')).json())).toEqual(receipt)
}, 60_000)

it('科室明确停用优先、无记录继承、全院停用保留科室启用，并隔离工作区', async () => {
  const w = await open()
  const other = await open()
  const departments = w.catalog.getEpochBoundPack(w.admin.actor.workspaceId, w.admin.actor.epoch)!.organization.departments
  const a = { kind: 'department' as const, departmentCode: departments[0]!.code }
  const b = { kind: 'department' as const, departmentCode: departments[1]!.code }
  const hospital = { kind: 'hospital' as const }
  const cad = w.declarations.listEnabledDeclarations(w.admin.actor, hospital).find(pack => pack.manifest.id === 'coronary-cad')!
  const enabled = (scope: typeof a | typeof hospital) => w.declarations.listEnabledDeclarations(w.admin.actor, scope).some(pack => pack.manifest.id === 'coronary-cad')
  expect(enabled(a)).toBe(true)
  expect((await w.mutate('disable', { scope: a, expectedRevision: 0 }, 'department-disable')).status).toBe(200)
  expect(enabled(a)).toBe(false)
  expect(enabled(b)).toBe(true)
  expect(w.declarations.findTriggerCandidates({ context: w.admin.actor, scope: a, chiefComplaintText: '胸痛' })).not.toEqual(expect.arrayContaining([expect.objectContaining({ packId: 'coronary-cad' })]))
  expect((await w.mutate('enable', { scope: b, packVersion: cad.manifest.version, expectedRevision: 0 }, 'department-enable')).status).toBe(200)
  expect((await w.mutate('disable', { scope: hospital, expectedRevision: 1 }, 'hospital-disable')).status).toBe(200)
  expect(enabled(hospital)).toBe(false)
  expect(enabled(a)).toBe(false)
  expect(enabled(b)).toBe(true)
  expect(other.declarations.listEnabledDeclarations(other.admin.actor, hospital).some(pack => pack.manifest.id === 'coronary-cad')).toBe(true)
  const response = await w.runtime.app.request('/api/his/v1/admin/disease-packs/versions?packId=coronary-cad', { headers: { cookie: w.admin.cookie } })
  expect(adminDiseasePackVersionsResponseSchema.parse(await response.json())).toMatchObject({ items: [{ enablements: expect.arrayContaining([
    expect.objectContaining({ scope: a, status: 'disabled', revision: 1 }),
    expect.objectContaining({ scope: b, status: 'enabled', revision: 1 }),
    expect.objectContaining({ scope: hospital, status: 'disabled', revision: 2 }),
  ]) }] })
  const raced = await Promise.all([
    w.mutate('enable', { scope: b, packVersion: cad.manifest.version, expectedRevision: 1 }, 'scope-race-enable'),
    w.mutate('disable', { scope: b, expectedRevision: 1 }, 'scope-race-disable'),
  ])
  expect(raced.map(response => response.status).sort()).toEqual([200, 409])
  expect(adminDiseasePackEnablementResponseSchema.parse(await raced.find(response => response.status === 200)!.json())).toMatchObject({ enablement: { revision: 2 } })
  expect(apiErrorSchema.parse(await raced.find(response => response.status === 409)!.json())).toMatchObject({ error: { code: 'PACK_ENABLEMENT_REV_CONFLICT' } })
  if (!(w.clinical instanceof ClinicalEvidenceService)) throw new Error('需要真实循证服务')
  const otherScope = { ...w.admin.actor, workspaceId: 'workspace-other-842', epoch: 'epoch-other-842', scenarioRunId: 'run-other-842' }
  new WorkspaceRepository(w.runtime.database).install({ ...otherScope, workspaceName: '同库合成工作区', scenarioId: 'synthetic-842' })
  w.runtime.database.driver.prepare("INSERT INTO workspace_actor (workspace_id, actor_id, kind, status, created_at) VALUES (?, ?, 'human', 'active', ?)").run(otherScope.workspaceId, otherScope.actorId, '2026-12-11T00:00:00.000Z')
  const service = new DiseasePackInstallService({ database: w.runtime.database, commands: w.runtime.commands, registry: w.clinical.diseasePacks.registry,
    exam: w.clinical.diseasePackExam, artifactRoot: join(w.root, 'disease-pack-artifacts'), referenceData: w.runtime.referenceData })
  await service.preinstallBuiltins()
  expect(w.declarations.listEnabledDeclarations(otherScope, hospital)).toEqual([])
  expect(service.changeEnablement(otherScope, { packId: 'coronary-cad', packVersion: cad.manifest.version, scope: hospital, expectedRevision: 0 }, 'enable', 'other-workspace-enable').enablement.revision).toBe(1)
  expect(w.declarations.listEnabledDeclarations(otherScope, hospital).some(pack => pack.manifest.id === 'coronary-cad')).toBe(true)
  expect(enabled(hospital)).toBe(false)
}, 60_000)

it('普通岗位、智能体、不可信来源、未知科室和未安装版本不能变更启停', async () => {
  const w = await open()
  const body = { scope: { kind: 'hospital' }, packVersion: 'not-installed', expectedRevision: 1 }
  expect((await w.mutate('enable', body, 'missing-version')).status).toBe(409)
  expect((await w.mutate('enable', body, 'bad-origin', w.admin, 'https://untrusted.example')).status).toBe(403)
  expect((await w.mutate('enable', body, 'doctor', await w.login('doctor@demo.clinmesh.local'))).status).toBe(403)
  if (!(w.clinical instanceof ClinicalEvidenceService)) throw new Error('需要真实循证服务')
  const service = new DiseasePackInstallService({ database: w.runtime.database, commands: w.runtime.commands, registry: w.clinical.diseasePacks.registry,
    exam: w.clinical.diseasePackExam, artifactRoot: join(w.root, 'disease-pack-artifacts') })
  expect(() => service.changeEnablement({ ...w.admin.actor, actorKind: 'agent' }, { ...body, packId: 'coronary-cad' }, 'enable', 'direct-agent-write')).toThrowError(expect.objectContaining({ code: 'ROLE_NOT_ALLOWED' }))
  const response = await w.mutate('disable', { scope: { kind: 'department', departmentCode: 'missing' }, expectedRevision: 0 }, 'missing-department')
  expect(response.status).toBe(404)
  expect(apiErrorSchema.parse(await response.json())).toMatchObject({ error: { code: 'PACK_DEPARTMENT_NOT_FOUND' } })
}, 60_000)
